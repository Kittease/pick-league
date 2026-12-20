/**
 * Test fixtures: League client payloads with made-up players. The local player is the support
 * (cell 4) of the blue side; every other pick is locked.
 */

import type {
  LcuChampSelectAction,
  LcuChampSelectPlayer,
  LcuChampSelectSession,
  LcuCurrentSummoner,
  LcuGameflowSession,
  LiveGamePlayer,
} from './lcu-types.ts';

export const LOCAL_CELL = 4;
export const LOCKED_CHAMPION = 267;
export const ALLY_PICKS = [516, 64, 103, 222];
export const ENEMY_PICKS = [122, 254, 134, 145, 111];
const POSITIONS = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const LOCAL_PUUID = 'fake-puuid-local';

export const FAKE_SUMMONER: LcuCurrentSummoner = {
  summonerId: 1,
  puuid: LOCAL_PUUID,
  gameName: 'FakePlayer',
  tagLine: 'TEST',
};

export interface LocalPick {
  /** Hovered or locked champion; 0 = none yet. */
  championId: number;
  locked: boolean;
}

/** Champion select where the local player hovers or locks `me.championId`. */
export function champSelectSession(
  me: LocalPick = { championId: LOCKED_CHAMPION, locked: true },
  spells: [number, number] = [14, 4],
): LcuChampSelectSession {
  const player = (cellId: number, championId: number): LcuChampSelectPlayer => ({
    cellId,
    championId,
    championPickIntent: 0,
    assignedPosition: cellId < 5 ? (POSITIONS[cellId] ?? '') : '',
    spell1Id: cellId === LOCAL_CELL ? spells[0] : 0,
    spell2Id: cellId === LOCAL_CELL ? spells[1] : 0,
    team: cellId < 5 ? 1 : 2,
  });
  const myTeam = [...ALLY_PICKS, me.championId].map((id, cell) => player(cell, id));
  const theirTeam = ENEMY_PICKS.map((id, i) => player(5 + i, id));
  const pick = (p: LcuChampSelectPlayer): LcuChampSelectAction => {
    const local = p.cellId === LOCAL_CELL;
    return {
      id: p.cellId + 1,
      actorCellId: p.cellId,
      championId: p.championId,
      completed: !local || me.locked,
      isAllyAction: p.team === 1,
      isInProgress: local && !me.locked,
      type: 'pick',
    };
  };
  return {
    gameId: 1,
    localPlayerCellId: LOCAL_CELL,
    myTeam,
    theirTeam,
    actions: [...myTeam, ...theirTeam].map((p) => [pick(p)]),
    bans: { myTeamBans: [], theirTeamBans: [], numBans: 0 },
    timer: { phase: me.locked ? 'FINALIZATION' : 'BAN_PICK', adjustedTimeLeftInPhase: 30_000 },
  };
}

/**
 * Swiftplay's champion select: the champions were chosen before queueing, so there is nothing to
 * pick (no action, no bans) and the enemies are not shown.
 */
export function swiftplaySession(spells: [number, number] = [14, 4]): LcuChampSelectSession {
  const session = champSelectSession({ championId: LOCKED_CHAMPION, locked: false }, spells);
  return {
    ...session,
    theirTeam: session.theirTeam.map((p) => ({ ...p, championId: 0 })),
    actions: [],
    timer: { phase: 'FINALIZATION', adjustedTimeLeftInPhase: 5_000 },
  };
}

/** `/lol-gameflow/v1/session` of the game that follows; `spells` = the local player's [D, F]. */
export function gameflowSession(spells: [number, number]): LcuGameflowSession {
  const team = (ids: number[], first: number) =>
    ids.map((championId, i) => ({
      championId,
      selectedPosition: (POSITIONS[i] ?? '').toUpperCase(),
      puuid: first + i === LOCAL_CELL ? LOCAL_PUUID : `fake-puuid-${first + i}`,
    }));
  return {
    phase: 'InProgress',
    gameData: {
      gameId: 1,
      teamOne: team([...ALLY_PICKS, LOCKED_CHAMPION], 0),
      teamTwo: team(ENEMY_PICKS, 5),
      // Every human of the game, as the client lists them.
      playerChampionSelections: [
        ...[...ALLY_PICKS, LOCKED_CHAMPION].map((championId, i) => ({ championId, cell: i })),
        ...ENEMY_PICKS.map((championId, i) => ({ championId, cell: 5 + i })),
      ].map(({ championId, cell }) => ({
        championId,
        puuid: cell === LOCAL_CELL ? LOCAL_PUUID : `fake-puuid-${cell}`,
        spell1Id: cell === LOCAL_CELL ? spells[0] : 4,
        spell2Id: cell === LOCAL_CELL ? spells[1] : 12,
      })),
    },
  };
}

/** Data Dragon ids of the fixtures' champions (`StaticChampionDto.slug`). */
export const CHAMPION_SLUGS: Record<number, string> = {
  516: 'Ornn',
  64: 'LeeSin',
  103: 'Ahri',
  222: 'Jinx',
  267: 'Nami',
  122: 'Darius',
  254: 'Vi',
  134: 'Syndra',
  145: 'Kaisa',
  111: 'Nautilus',
};

const SWIFTPLAY = { id: 480, mapId: 11, gameMode: 'SWIFTPLAY', description: 'Swiftplay' };

/**
 * Swiftplay's gameflow as captured from a real client in a game of ten humans: one of them (the
 * ally jungler) left out of their team's list, still in the champion selections.
 */
export function swiftplayGameflowMissingPlayer(): LcuGameflowSession {
  const session = gameflowSession([14, 4]);
  session.gameData.queue = SWIFTPLAY;
  session.gameData.teamOne = session.gameData.teamOne.filter((p) => p.puuid !== 'fake-puuid-1');
  return session;
}

/**
 * Swiftplay's gameflow as captured from a real client in a game against bots, the user the only
 * human: their team lists only them (bots are never listed), the other side still lists the
 * user's previous game (where the user played Nautilus), the champion selections only the user.
 */
export function swiftplayGameflowWithBots(): LcuGameflowSession {
  const session = gameflowSession([14, 4]);
  const [me] = session.gameData.teamOne.filter((p) => p.puuid === LOCAL_PUUID);
  const previous = [17, 238, 99, 81, 111].map((championId, i) => ({
    championId,
    selectedPosition: (POSITIONS[i] ?? '').toUpperCase(),
    puuid: i === 4 ? LOCAL_PUUID : `fake-puuid-previous-${i}`,
  }));
  session.gameData.queue = SWIFTPLAY;
  session.gameData.teamOne = me ? [me] : [];
  session.gameData.teamTwo = previous;
  session.gameData.playerChampionSelections = session.gameData.playerChampionSelections?.filter(
    (s) => s.puuid === LOCAL_PUUID,
  );
  return session;
}

/** The game's own player list (Live Client Data API) of the fixtures' game; `bots`: all but the user. */
export function livePlayerList(bots = false): LiveGamePlayer[] {
  const player = (championId: number, i: number, team: string): LiveGamePlayer => {
    const me = championId === LOCKED_CHAMPION && team === 'ORDER';
    const slug = CHAMPION_SLUGS[championId] ?? '';
    return {
      team,
      position: (POSITIONS[i] ?? '').toUpperCase(),
      rawChampionName: `game_character_displayname_${slug}`,
      championName: slug,
      riotIdGameName: me ? (FAKE_SUMMONER.gameName ?? '') : `Fake ${team === 'ORDER' ? i : 5 + i}`,
      riotIdTagLine: 'TEST',
      isBot: bots && !me,
    };
  };
  return [
    ...[...ALLY_PICKS, LOCKED_CHAMPION].map((id, i) => player(id, i, 'ORDER')),
    ...ENEMY_PICKS.map((id, i) => player(id, i, 'CHAOS')),
  ];
}

/** `/lol-summoner/v2/summoners/puuid/{puuid}` of a made-up player (`privacy` public). */
export function lobbySummoner(puuid: string, overrides: Record<string, unknown> = {}) {
  return {
    gameName: `Fake ${puuid.replace('fake-puuid-', '')}`,
    tagLine: 'TEST',
    privacy: 'PUBLIC',
    puuid,
    summonerLevel: 100,
    ...overrides,
  };
}

/** A queue of `/lol-ranked/v1/ranked-stats/{puuid}`; unranked = `tier: ''`, `division: 'NA'`. */
export function clientQueue(tier: string, division: string, leaguePoints: number, wins: number) {
  // The client says 0 losses for anyone but the user.
  return { tier, division, leaguePoints, wins, losses: 0, queueType: '' };
}

/** `/lol-ranked/v1/ranked-stats/{puuid}` with a solo and a flex queue. */
export function clientRankedStats(
  solo = clientQueue('GOLD', 'I', 71, 73),
  flex = clientQueue('', 'NA', 0, 0),
) {
  return { queueMap: { RANKED_SOLO_5x5: solo, RANKED_FLEX_SR: flex } };
}
