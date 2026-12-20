import { describe, expect, test } from 'bun:test';
import { deriveChampSelect } from './champ-select.ts';
import {
  ALLY_PICKS,
  CHAMPION_SLUGS,
  ENEMY_PICKS,
  FAKE_SUMMONER,
  gameflowSession,
  LOCKED_CHAMPION,
  livePlayerList,
  swiftplayGameflowMissingPlayer,
  swiftplayGameflowWithBots,
} from './fixtures.ts';
import { sessionFromGameflow } from './game-flow.ts';
import type { LcuGameflowSession } from './lcu-types.ts';
import { gameflowTeamsTrusted, liveChampionSlug, teamsFromLive } from './live-game.ts';
import { lobbyPlayers } from './lobby-info.ts';

const me = FAKE_SUMMONER;
const idOf = (slug: string | null) =>
  Number(Object.entries(CHAMPION_SLUGS).find(([, s]) => s === slug)?.[0]) || null;

/** The board a gameflow session gives: the user's champion, then allies' and enemies'. */
function board(gameflow: LcuGameflowSession | null) {
  const session = gameflow && sessionFromGameflow(gameflow, me);
  if (!session) return null;
  const view = deriveChampSelect(session, 'MIDDLE');
  return {
    me: view.me.championId,
    role: view.role,
    allies: view.allies.map((p) => p.championId),
    enemies: view.enemies.map((p) => p.championId),
  };
}

const EXPECTED_BOARD = {
  me: LOCKED_CHAMPION,
  role: 'UTILITY' as const,
  allies: ALLY_PICKS,
  enemies: ENEMY_PICKS,
};

describe("the gameflow's teams are checked against its champion selections", () => {
  test('a game whose teams add up is trusted, hidden players and all', () => {
    expect(gameflowTeamsTrusted(gameflowSession([14, 4]), me)).toBe(true);
    const hidden = gameflowSession([14, 4]);
    hidden.gameData.teamTwo = hidden.gameData.teamTwo.map(({ puuid: _, ...p }) => p);
    hidden.gameData.playerChampionSelections = hidden.gameData.playerChampionSelections?.map(
      (s, i) => (i >= 5 ? { ...s, puuid: '' } : s),
    );
    expect(gameflowTeamsTrusted(hidden, me)).toBe(true);
    // The client may still give a hidden player's selection its puuid.
    const selected = gameflowSession([14, 4]);
    selected.gameData.teamTwo = selected.gameData.teamTwo.map(({ puuid: _, ...p }) => p);
    expect(gameflowTeamsTrusted(selected, me)).toBe(true);
  });

  test("Swiftplay's teams as captured are not: a human left out, a list from the last game", () => {
    expect(gameflowTeamsTrusted(swiftplayGameflowMissingPlayer(), me)).toBe(false);
    expect(gameflowTeamsTrusted(swiftplayGameflowWithBots(), me)).toBe(false);
    const swapped = gameflowSession([14, 4]);
    const [first] = swapped.gameData.teamOne;
    if (first) first.championId = 1;
    expect(gameflowTeamsTrusted(swapped, me)).toBe(false);
  });

  test('ranked teams are trusted as before, the user in them', () => {
    // Even from a client listing only the user's selection.
    const ranked = gameflowSession([14, 4]);
    ranked.gameData.queue = { id: 420, mapId: 11 };
    ranked.gameData.playerChampionSelections = ranked.gameData.playerChampionSelections?.filter(
      (s) => s.puuid === me.puuid,
    );
    expect(gameflowTeamsTrusted(ranked, me)).toBe(true);
    ranked.gameData.queue = { id: 480, mapId: 11 };
    expect(gameflowTeamsTrusted(ranked, me)).toBe(false);
    ranked.gameData.queue = { id: 420, mapId: 11 };
    ranked.gameData.teamOne = [];
    expect(gameflowTeamsTrusted(ranked, me)).toBe(false);
  });
});

describe("the teams rebuilt from the game's own player list", () => {
  test('champions are read from their localization keys', () => {
    expect(liveChampionSlug('game_character_displayname_LeeSin')).toBe('LeeSin');
    expect(liveChampionSlug('Character_Seraphine_Name')).toBe('Seraphine');
    expect(liveChampionSlug('Seraphine')).toBeNull();
    expect(liveChampionSlug(undefined)).toBeNull();
  });

  test('a human left out of their team: back on the board, under their own puuid', () => {
    const rebuilt = teamsFromLive(swiftplayGameflowMissingPlayer(), livePlayerList(), me, idOf);
    expect(board(rebuilt)).toEqual(EXPECTED_BOARD);
    expect(rebuilt && lobbyPlayers(rebuilt, me)).toEqual(
      lobbyPlayers(gameflowSession([14, 4]), me),
    );
  });

  test("against bots: the game's bots on the board, nothing of the last game's players", () => {
    const rebuilt = teamsFromLive(swiftplayGameflowWithBots(), livePlayerList(true), me, idOf);
    expect(board(rebuilt)).toEqual(EXPECTED_BOARD);
    const players = (rebuilt && lobbyPlayers(rebuilt, me)) ?? [];
    expect(players).toHaveLength(10);
    // The user once, on their own champion; everyone else a bot, with no one's puuid.
    expect(players.filter((p) => p.puuid !== null)).toEqual([
      expect.objectContaining({ me: true, championId: LOCKED_CHAMPION, team: 'ally', bot: false }),
    ]);
    expect(players.filter((p) => p.bot)).toHaveLength(9);
  });

  test('the user is found by champion when the game does not give their Riot ID', () => {
    const live = livePlayerList().map((p) => ({ ...p, riotIdGameName: '', riotIdTagLine: '' }));
    const rebuilt = teamsFromLive(swiftplayGameflowMissingPlayer(), live, me, idOf);
    expect(board(rebuilt)?.me).toBe(LOCKED_CHAMPION);
  });

  test("the same champion on both sides: the client's lists tell whose puuid is whose", () => {
    const gameflow = swiftplayGameflowMissingPlayer();
    const enemy = gameflow.gameData.teamTwo[0];
    const selection = gameflow.gameData.playerChampionSelections?.[5];
    if (!enemy || !selection) throw new Error('fixture');
    // The enemy top plays the ally top's champion.
    enemy.championId = ALLY_PICKS[0] ?? 0;
    selection.championId = ALLY_PICKS[0] ?? 0;
    const live = livePlayerList().map((p, i) =>
      i === 5 ? { ...p, rawChampionName: 'game_character_displayname_Ornn' } : p,
    );
    const rebuilt = teamsFromLive(gameflow, live, me, idOf);
    expect(rebuilt?.gameData.teamOne[0]?.puuid).toBe('fake-puuid-0');
    expect(rebuilt?.gameData.teamTwo[0]?.puuid).toBe('fake-puuid-5');
  });

  test("a bot on a champion a human selected gets no one's puuid", () => {
    const live = livePlayerList().map((p, i) => (i === 5 ? { ...p, isBot: true } : p));
    const rebuilt = teamsFromLive(swiftplayGameflowMissingPlayer(), live, me, idOf);
    expect(rebuilt?.gameData.teamTwo[0]).toMatchObject({ bot: true });
    expect(rebuilt?.gameData.teamTwo[0]).not.toHaveProperty('puuid');
  });

  test('no board when the list cannot be read or the user is not in it', () => {
    const gameflow = swiftplayGameflowMissingPlayer();
    const unknown = livePlayerList().map((p, i) =>
      i === 0 ? { ...p, rawChampionName: 'game_character_displayname_Unknown' } : p,
    );
    expect(teamsFromLive(gameflow, unknown, me, idOf)).toBeNull();
    expect(teamsFromLive(gameflow, [], me, idOf)).toBeNull();
    const spectator = { summonerId: 999, puuid: 'fake-puuid-someone-else', gameName: 'Other' };
    expect(teamsFromLive(gameflow, livePlayerList(), spectator, idOf)).toBeNull();
  });
});
