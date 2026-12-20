/**
 * Who plays in which team, when the League client's gameflow session cannot be trusted with it.
 * Its team lists only hold humans, and in Swiftplay (which Riot fills with bots for new accounts)
 * they were captured wrong: a side with no human kept the list of the user's previous game, and
 * a human of the game was left out of their team. `playerChampionSelections` (no team) listed
 * the game's humans right. The game's own player list (Live Client Data API, up once the game
 * has loaded) is then the truth: the teams are rebuilt from it, bots included, each human's puuid
 * taken from the champion selections. Pure (used by the main process and its tests).
 */

import { isMe } from './game-flow.ts';
import type {
  LcuCurrentSummoner,
  LcuGameflowPlayer,
  LcuGameflowSession,
  LiveGamePlayer,
} from './lcu-types.ts';

const nonEmpty = (x: unknown): string | null =>
  typeof x === 'string' && x.trim() !== '' ? x : null;

/** Ranked solo/duo and flex: ten humans, never a bot; their teams were always seen right. */
const RANKED_QUEUES = new Set([420, 440]);

/**
 * Whether the gameflow's teams agree with its champion selections both ways: every player listed
 * (with a puuid) has a selection on the same champion, every selection's player is listed once,
 * the user among them. Hidden players (no puuid) are not checked. Ranked games are trusted as
 * before, the user in them.
 */
export function gameflowTeamsTrusted(
  gameflow: LcuGameflowSession,
  me: LcuCurrentSummoner,
): boolean {
  const { teamOne = [], teamTwo = [], playerChampionSelections = [] } = gameflow.gameData ?? {};
  if (teamOne.length > 5 || teamTwo.length > 5) return false;
  const players = [...teamOne, ...teamTwo];
  if (players.filter((p) => isMe(p, me)).length !== 1) return false;
  if (RANKED_QUEUES.has(gameflow.gameData.queue?.id ?? -1)) return true;
  const teamOf = new Map<string, LcuGameflowPlayer>();
  for (const p of players) {
    const puuid = nonEmpty(p.puuid);
    if (!puuid) continue;
    if (teamOf.has(puuid)) return false;
    teamOf.set(puuid, p);
  }
  const selected = new Map<string, number>();
  for (const s of playerChampionSelections) {
    const puuid = nonEmpty(s.puuid);
    if (puuid) selected.set(puuid, s.championId);
  }
  // A listed player without a selection: a list kept from another game.
  for (const [puuid, p] of teamOf) {
    if (selected.size > 0 && selected.get(puuid) !== p.championId) return false;
  }
  // A selection without its player: left out of their team (unless a hidden player is on it).
  const hiddenOn = players.filter((p) => !nonEmpty(p.puuid)).map((p) => p.championId);
  for (const [puuid, championId] of selected) {
    const listed = teamOf.get(puuid);
    if (listed ? listed.championId !== championId : !hiddenOn.includes(championId)) return false;
  }
  return true;
}

/**
 * The Data Dragon id of a live player's champion (`LeeSin`), from its localization key:
 * `game_character_displayname_LeeSin`, or `Character_Seraphine_Name` for some champions.
 */
export function liveChampionSlug(raw: string | undefined): string | null {
  if (!raw) return null;
  const match =
    /^game_character_displayname_(\w+)$/i.exec(raw) ?? /^Character_(\w+)_Name$/i.exec(raw);
  return match?.[1] ?? null;
}

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/**
 * The gameflow session with its teams rebuilt from the game's player list: the team, role and
 * champion the game shows; for a human, the puuid of the champion selection of that champion
 * (the user's own on the user, found by Riot ID), else of the gameflow's own entry for that team
 * and champion; bots marked as such, with no puuid. A human whose puuid cannot be told (the same
 * champion selected twice) is left without one: hidden. Null when the list cannot be read (a team
 * or champion unknown) or the user is not in it (spectating).
 *
 * `championId` turns a live player's champion into its id (Data Dragon id, then the name shown).
 */
export function teamsFromLive(
  gameflow: LcuGameflowSession,
  live: readonly LiveGamePlayer[],
  me: LcuCurrentSummoner,
  championId: (slug: string | null, name: string | null) => number | null,
): LcuGameflowSession | null {
  const players: {
    team: 'one' | 'two';
    championId: number;
    position: string | null;
    bot: boolean;
  }[] = [];
  for (const p of live) {
    const team = p.team === 'ORDER' ? 'one' : p.team === 'CHAOS' ? 'two' : null;
    const id = championId(liveChampionSlug(p.rawChampionName), nonEmpty(p.championName));
    if (!team || !id) return null;
    players.push({ team, championId: id, position: nonEmpty(p.position), bot: p.isBot === true });
  }
  if (players.length === 0) return null;

  const { teamOne = [], teamTwo = [], playerChampionSelections = [] } = gameflow.gameData ?? {};
  const selections = playerChampionSelections.flatMap((s) => {
    const puuid = nonEmpty(s.puuid);
    return puuid ? [{ puuid, championId: s.championId }] : [];
  });
  const myPuuid = nonEmpty(me.puuid);
  const mine = selections.find((s) => s.puuid === myPuuid);
  // The user: by Riot ID, else the only player on the champion they selected.
  let meIndex = live.findIndex(
    (p) =>
      p.isBot !== true &&
      sameText(p.riotIdGameName, me.gameName) &&
      sameText(p.riotIdTagLine, me.tagLine),
  );
  if (meIndex < 0 && mine) {
    const onMine = players.flatMap((p, i) =>
      !p.bot && p.championId === mine.championId ? [i] : [],
    );
    if (onMine.length === 1) meIndex = onMine[0] ?? -1;
  }
  if (meIndex < 0) return null;

  // Every other player: the selection of their champion; the gameflow's own team lists only
  // settle the same champion played on both sides.
  const listed = (team: 'one' | 'two', puuid: string) =>
    (team === 'one' ? teamOne : teamTwo).some((p) => p.puuid === puuid);
  const used = new Set(myPuuid ? [myPuuid] : []);
  // A bot has no puuid of its own: never one of the players' (Riot fills Swiftplay with bots).
  const puuids = players.map((p, i) => {
    if (p.bot) return null;
    if (i === meIndex) return myPuuid;
    const candidates = selections.filter(
      (s) => s.championId === p.championId && !used.has(s.puuid),
    );
    const pick =
      candidates.length === 1
        ? candidates[0]
        : candidates.filter((s) => listed(p.team, s.puuid)).length === 1
          ? candidates.find((s) => listed(p.team, s.puuid))
          : undefined;
    // No selection to tell (a client that lists only the user's): the team list's own entry.
    const entry =
      pick ??
      (candidates.length === 0
        ? (p.team === 'one' ? teamOne : teamTwo).find(
            (q) => q.championId === p.championId && nonEmpty(q.puuid) && !used.has(q.puuid ?? ''),
          )
        : undefined);
    const puuid = nonEmpty(entry?.puuid);
    if (puuid) used.add(puuid);
    return puuid;
  });

  const entry = (i: number): LcuGameflowPlayer => {
    const p = players[i];
    const puuid = puuids[i];
    return {
      championId: p?.championId ?? 0,
      ...(p?.position ? { selectedPosition: p.position } : {}),
      ...(puuid ? { puuid } : {}),
      ...(i === meIndex ? { summonerId: me.summonerId } : {}),
      ...(p?.bot ? { bot: true } : {}),
    };
  };
  const indexes = players.map((_, i) => i);
  return {
    ...gameflow,
    gameData: {
      ...gameflow.gameData,
      teamOne: indexes.filter((i) => players[i]?.team === 'one').map(entry),
      teamTwo: indexes.filter((i) => players[i]?.team === 'two').map(entry),
    },
  };
}
