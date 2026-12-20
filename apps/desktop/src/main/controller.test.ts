import { afterEach, describe, expect, test } from 'bun:test';
import type {
  BuildRequestInput,
  BuildResponse,
  DraftRequestInput,
  GameEndedRequest,
  HistoryRegisterRequest,
  HistoryRegisterResponse,
  LobbyRequest,
  LobbyResponse,
  PicksRequestInput,
  StaticDataResponse,
} from '@pick-league/shared';
import { type AppState, parseApplyChoice } from '../core/app-state.ts';
import {
  ALLY_PICKS,
  CHAMPION_SLUGS,
  champSelectSession,
  clientQueue,
  clientRankedStats,
  ENEMY_PICKS,
  FAKE_SUMMONER,
  gameflowSession,
  LOCAL_CELL,
  LOCKED_CHAMPION,
  livePlayerList,
  lobbySummoner,
  swiftplayGameflowMissingPlayer,
  swiftplayGameflowWithBots,
  swiftplaySession,
} from '../core/fixtures.ts';
import type {
  LcuChampSelectSession,
  LcuGameflowPhase,
  LcuGameflowSession,
} from '../core/lcu-types.ts';
import { type ApiClient, ApiClientError } from './api-client.ts';
import { Controller } from './controller.ts';
import type { LcuApi } from './lcu/api.ts';
import type { LcuListener, LcuSource } from './lcu/source.ts';
import { DEFAULT_SETTINGS } from './settings.ts';

/** Longer than the controller's request debounce. */
const settle = () => new Promise((r) => setTimeout(r, 350));

function buildFor(req: BuildRequestInput): BuildResponse {
  return {
    championId: req.championId,
    role: req.role,
    patchesUsed: ['15.22'],
    games: 500,
    confidence: 0.8,
    items: {
      starters: [],
      boots: [],
      legendary: [],
      lateSwaps: [],
    },
    runes: {
      primaryTreeId: 8200,
      secondaryTreeId: 8400,
      runeIds: [8214, 8226, 8210, 8237, 8473, 8453],
      statShardIds: [5008, 5008, 5011],
      selectedPerkIds: [8214, 8226, 8210, 8237, 8473, 8453, 5008, 5008, 5011],
      games: 400,
      winRate: 0.53,
      reasons: [],
    },
    summonerSpells: { spellIds: [4, 3], games: 400, winRate: 0.52, reasons: [] },
    skillOrder: {
      firstLevels: [1, 3, 2],
      maxOrder: [1, 3, 2],
      sequence: [],
      games: 0,
      winRate: 0,
      reasons: [],
    },
  };
}

/** A promise resolved from outside, to hold a League client call in flight. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

let current: Controller | null = null;
afterEach(() => {
  current?.stop();
  current = null;
});

/**
 * Controller wired to an in-memory API and a stand-in League client: tests push client events
 * (`lcu.session`, `lcu.phase`, `lcu.disconnect`…) and count the calls it receives.
 */
function setup(
  options: {
    lcu?: Partial<LcuApi>;
    api?: Partial<ApiClient>;
    registerThrottleMs?: number;
    onUpdateRequired?: () => void;
  } = {},
) {
  const calls = { picks: 0, build: 0, draft: 0, spells: 0, applies: 0 };
  /** Every picks request received, in order. */
  const picksRequests: PicksRequestInput[] = [];
  /** Every draft evaluation request received, in order. */
  const draftRequests: DraftRequestInput[] = [];
  const api: ApiClient = {
    baseUrl: 'http://api.test',
    health: async () => ({
      ok: true,
      db: true,
      latestPatch: '15.22',
      matchCount: 10,
      patchMatchCount: 6,
    }),
    staticData: async () => Promise.reject(new Error('no static data in tests')),
    picks: async (req) => {
      calls.picks++;
      picksRequests.push(req);
      return { role: req.role, patch: '15.22', candidates: [] };
    },
    build: async (req) => {
      calls.build++;
      return buildFor(req);
    },
    draft: async (req) => {
      calls.draft++;
      draftRequests.push(req);
      const none = { physical: 0, magic: 0, true: 0, champions: [] };
      return {
        patch: '15.22',
        patchesUsed: ['15.22'],
        winProbability: req.side === 'red' ? 0.52 : 0.48,
        reasons: [],
        damage: { allies: none, enemies: none },
      };
    },
    statsStatus: async () => Promise.reject(new Error('no stats in tests')),
    tierList: async () => Promise.reject(new Error('no tier list in tests')),
    tierListChampion: async () => Promise.reject(new Error('no tier list in tests')),
    patchNotesIndex: async () => Promise.reject(new Error('no patch notes in tests')),
    patchNotes: async () => Promise.reject(new Error('no patch notes in tests')),
    lobby: async () => Promise.reject(new Error('no lobby in tests')),
    gameEnded: async () => Promise.reject(new Error('no lobby in tests')),
    history: async () => Promise.reject(new Error('no history in tests')),
    historyRanks: async () => Promise.reject(new Error('no history in tests')),
    registerHistory: async () => Promise.reject(new Error('no history in tests')),
    ...options.api,
  };
  const lcu: LcuApi = {
    getChampSelectSession: async () => null,
    getGameflowPhase: async () => null,
    getGameflowSession: async () => gameflowSession([14, 4]),
    getOwnedChampions: async () => [],
    getMastery: async () => [],
    getRecentGames: async () => null,
    getCurrentSummoner: async () => FAKE_SUMMONER,
    getSummonerByPuuid: async () => null,
    getRankedStats: async () => null,
    getMasteryOf: async () => null,
    getPlatformId: async () => null,
    getLivePlayers: async () => null,
    getPerkPages: async () => {
      calls.applies++;
      return [];
    },
    getPerkInventory: async () => ({ ownedPageCount: 2 }),
    createPerkPage: async (page) => ({ ...page, id: 99, isEditable: true, isDeletable: true }),
    replacePerkPage: async () => undefined,
    setCurrentPerkPage: async () => undefined,
    patchMySelection: async () => {
      calls.spells++;
    },
    ...options.lcu,
  };
  const logs: string[] = [];
  let listener: LcuListener | null = null;
  const source: LcuSource = {
    start(l) {
      listener = l;
      l.onStatus({ state: 'connected', api: lcu });
    },
    stop() {},
  };
  const controller = new Controller({
    settings: { ...DEFAULT_SETTINGS, ownedOnly: false },
    createSource: () => source,
    createApi: () => api,
    loadDdragonStatic: async () => Promise.reject(new Error('offline')),
    saveSettings: async () => undefined,
    log: (message) => logs.push(message),
    autoApplyRetryMs: 20,
    lobbyTimings: { retryMs: 40, pollMs: 20, pollMaxMs: 5_000 },
    historyRegisterThrottleMs: options.registerThrottleMs,
    onUpdateRequired: options.onUpdateRequired,
  });
  current = controller;
  controller.start();
  const lcuEvents = {
    session: (s: LcuChampSelectSession | null) => listener?.onSession(s),
    phase: (p: LcuGameflowPhase | null) => listener?.onPhase(p),
    /** What the real source reports when the client closes. */
    disconnect: () => {
      listener?.onSession(null);
      listener?.onPhase(null);
      listener?.onStatus({ state: 'searching', message: 'League client disconnected' });
    },
    /** Reconnected client, then its current phase (no champion select). */
    reconnect: (phase: LcuGameflowPhase) => {
      listener?.onStatus({ state: 'connected', api: lcu });
      listener?.onPhase(phase);
      listener?.onSession(null);
    },
  };
  const state = (): AppState => controller.getState();
  return { controller, calls, picksRequests, draftRequests, lcu: lcuEvents, state, logs };
}

describe('controller: mastery-aware picks', () => {
  test("champion select picks carry the user's mastery until the setting is turned off", async () => {
    const { controller, calls, picksRequests, lcu } = setup({
      lcu: {
        getMastery: async () => [{ championId: 89, championLevel: 7, championPoints: 123456 }],
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(calls.picks).toBeGreaterThan(0);
    expect(picksRequests.at(-1)?.masteries).toEqual([{ championId: 89, points: 123456 }]);

    const sent = picksRequests.length;
    await controller.updateSettings({ masteryPicks: false });
    await settle();
    expect(picksRequests.length).toBeGreaterThan(sent);
    expect(picksRequests.at(-1)).not.toHaveProperty('masteries');
  });

  test("the user's champions are asked for whatever the mastery switch, until their own setting is off", async () => {
    const { controller, picksRequests, lcu } = setup({
      lcu: {
        getMastery: async () => [
          { championId: 89, championLevel: 7, championPoints: 123456 },
          { championId: 40, championLevel: 3, championPoints: 8000 },
        ],
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(picksRequests.at(-1)?.includeChampionIds).toEqual([89]);

    await controller.updateSettings({ masteryPicks: false });
    await settle();
    expect(picksRequests.at(-1)).not.toHaveProperty('masteries');
    expect(picksRequests.at(-1)?.includeChampionIds).toEqual([89]);

    const sent = picksRequests.length;
    await controller.updateSettings({ myChampionsFirst: false });
    await settle();
    expect(picksRequests.length).toBeGreaterThan(sent);
    expect(picksRequests.at(-1)).not.toHaveProperty('includeChampionIds');
  });

  test("champion select picks carry the user's recent games until the setting is turned off", async () => {
    const now = Date.now();
    const asked: { puuid: string | null; sinceMs: number }[] = [];
    const { controller, picksRequests, lcu, state } = setup({
      lcu: {
        getRecentGames: async (puuid, sinceMs) => {
          asked.push({ puuid, sinceMs });
          return [
            { championId: 89, queueId: 420, startedAt: now - 3_600_000 },
            { championId: 89, queueId: 420, startedAt: now - 7_200_000 },
            { championId: 40, queueId: 450, startedAt: now - 3_600_000 },
            { championId: 40, queueId: 420, startedAt: now - 30 * 86_400_000 },
          ];
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0]?.puuid).toBe(FAKE_SUMMONER.puuid ?? null);
    expect(state().experience).toEqual([{ championId: 89, games: 2 }]);
    expect(picksRequests.at(-1)?.experience).toEqual([{ championId: 89, games: 2 }]);

    const sent = picksRequests.length;
    await controller.updateSettings({ masteryPicks: false });
    await settle();
    expect(picksRequests.length).toBeGreaterThan(sent);
    expect(picksRequests.at(-1)).not.toHaveProperty('experience');
    expect(picksRequests.at(-1)).not.toHaveProperty('masteries');
  });

  test('a history the client would not give sends no experience', async () => {
    const { picksRequests, lcu, state } = setup({});
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(picksRequests.length).toBeGreaterThan(0);
    expect(state().experience).toBeNull();
    expect(picksRequests.at(-1)).not.toHaveProperty('experience');
  });

  test('a history with no ranked game is sent as an empty list', async () => {
    const { picksRequests, lcu } = setup({ lcu: { getRecentGames: async () => [] } });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(picksRequests.at(-1)?.experience).toEqual([]);
  });
});

describe('controller: queue map', () => {
  const aram = (): LcuGameflowSession => ({
    ...gameflowSession([32, 4]),
    phase: 'ChampSelect',
    map: { id: 12, name: 'Howling Abyss' },
    gameData: {
      ...gameflowSession([32, 4]).gameData,
      queue: { id: 450, mapId: 12, gameMode: 'ARAM', description: 'ARAM' },
    },
  });

  test("a champion select off Summoner's Rift is ignored: nothing shown, fetched or applied", async () => {
    const { calls, lcu, state } = setup({ lcu: { getGameflowSession: async () => aram() } });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state()).toMatchObject({ champSelect: null, unsupportedQueue: 'ARAM' });
    expect(calls).toMatchObject({ picks: 0, build: 0, applies: 0, spells: 0 });

    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
    expect(state()).toMatchObject({ champSelect: null, inGame: false });

    lcu.phase('EndOfGame');
    expect(state().unsupportedQueue).toBeNull();
  });

  test("a Summoner's Rift queue is shown as usual", async () => {
    const rift = (): LcuGameflowSession => {
      const s = aram();
      return { ...s, map: { id: 11 }, gameData: { ...s.gameData, queue: { id: 420, mapId: 11 } } };
    };
    const { lcu, state } = setup({ lcu: { getGameflowSession: async () => rift() } });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().unsupportedQueue).toBeNull();
    expect(state().champSelect).not.toBeNull();
  });
});

describe("controller: the user's own page and spells", () => {
  test('a manual apply writes the chosen page and spells; auto-apply wrote the recommendation', async () => {
    const pages: number[][] = [];
    const spells: unknown[] = [];
    const { controller, lcu } = setup({
      lcu: {
        createPerkPage: async (page) => {
          pages.push(page.selectedPerkIds);
          return { ...page, id: 99, isEditable: true, isDeletable: true };
        },
        patchMySelection: async (patch) => {
          spells.push(patch);
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(pages).toHaveLength(1);
    expect(pages[0]?.slice(-3)).toEqual([5008, 5008, 5011]);

    const mine = [8214, 8226, 8210, 8237, 8473, 8453, 5008, 5008, 5013];
    const status = await controller.applyNow({
      runes: { primaryTreeId: 8200, secondaryTreeId: 8400, selectedPerkIds: mine },
      spellIds: [4, 21],
    });
    expect(status.state).not.toBe('error');
    expect(pages.at(-1)).toEqual(mine);
    expect(Object.values(spells.at(-1) as object).sort()).toEqual([21, 4]);
  });
});

describe('parseApplyChoice', () => {
  const page = {
    primaryTreeId: 8200,
    secondaryTreeId: 8400,
    selectedPerkIds: [8214, 8226, 8210, 8237, 8473, 8453, 5008, 5008, 5011],
  };
  test('keeps a full page and a pair of spells', () => {
    expect(parseApplyChoice({ runes: page, spellIds: [4, 14] })).toEqual({
      runes: page,
      spellIds: [4, 14],
    });
  });
  test('leaves out malformed parts', () => {
    expect(parseApplyChoice(null)).toEqual({});
    expect(parseApplyChoice({ runes: { ...page, selectedPerkIds: [1, 2] } })).toEqual({});
    expect(parseApplyChoice({ runes: { ...page, secondaryTreeId: 8200 } })).toEqual({});
    expect(parseApplyChoice({ spellIds: [4, 4] })).toEqual({});
    expect(parseApplyChoice({ spellIds: ['4', 14] })).toEqual({});
  });
});

describe('controller: champion select → game', () => {
  test('keeps the locked build through the game without refetching or applying again', async () => {
    const { controller, calls, lcu, state } = setup();
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().build).toMatchObject({
      status: 'ok',
      data: { championId: LOCKED_CHAMPION },
    });
    expect(state().apply.state).toBe('done');
    const before = { ...calls };

    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
    expect(state()).toMatchObject({
      inGame: true,
      champSelect: { lockedChampionId: LOCKED_CHAMPION },
      picks: { status: 'idle' },
      build: { status: 'ok', data: { championId: LOCKED_CHAMPION } },
      buildTarget: { championId: LOCKED_CHAMPION, preview: false },
    });

    // Stats refresh / Retry, previews and the Apply button do nothing in game.
    controller.refresh();
    controller.previewBuild(40);
    const apply = await controller.applyNow();
    lcu.phase('InProgress');
    await settle();
    expect(calls).toEqual(before);
    expect(apply.state).toBe('error');
    expect(state().build.status).toBe('ok');

    lcu.phase('EndOfGame');
    expect(state()).toMatchObject({ inGame: false, champSelect: null, build: { status: 'idle' } });
  });

  test('the client closed during the game: the build stays until the client says it is over', async () => {
    const { calls, lcu, state } = setup();
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
    const before = { ...calls };

    lcu.disconnect();
    await settle();
    const kept = {
      inGame: true,
      champSelect: { lockedChampionId: LOCKED_CHAMPION },
      build: { status: 'ok', data: { championId: LOCKED_CHAMPION } },
      buildTarget: { championId: LOCKED_CHAMPION, preview: false },
    };
    expect(state()).toMatchObject({ lcu: { state: 'searching' }, ...kept });

    lcu.reconnect('InProgress');
    await settle();
    expect(state()).toMatchObject({ lcu: { state: 'connected' }, ...kept });
    expect(calls).toEqual(before);

    lcu.disconnect();
    lcu.reconnect('EndOfGame');
    expect(state()).toMatchObject({ inGame: false, champSelect: null, build: { status: 'idle' } });
  });

  test('a dodge drops the champion select as soon as the client leaves it', async () => {
    const { lcu, state } = setup();
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    lcu.session(null);
    // The client has not said where it goes yet: nothing changes.
    expect(state().champSelect).not.toBeNull();
    lcu.phase('Lobby');
    expect(state()).toMatchObject({ inGame: false, champSelect: null, build: { status: 'idle' } });
  });

  test('started in game: reads the teams from the client, fetches the build, applies nothing', async () => {
    const { calls, lcu, state } = setup();
    lcu.phase('InProgress');
    lcu.session(null);
    await settle();
    expect(state()).toMatchObject({
      inGame: true,
      champSelect: { lockedChampionId: LOCKED_CHAMPION, role: 'UTILITY', mySpells: [14, 4] },
      build: { status: 'ok', data: { championId: LOCKED_CHAMPION } },
      apply: { state: 'idle' },
    });
    expect(calls).toEqual({ picks: 0, build: 1, draft: 0, spells: 0, applies: 0 });
  });
});

describe('controller: auto-apply', () => {
  test('previewing a champion, then locking it in, applies its build once', async () => {
    const { controller, calls, lcu, state } = setup();
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession({ championId: LOCKED_CHAMPION, locked: false }));
    controller.previewBuild(LOCKED_CHAMPION);
    await settle();
    expect(state()).toMatchObject({
      build: { status: 'ok', data: { championId: LOCKED_CHAMPION } },
      buildTarget: { championId: LOCKED_CHAMPION, preview: true },
      apply: { state: 'idle' },
    });

    lcu.session(champSelectSession({ championId: LOCKED_CHAMPION, locked: true }));
    await settle();
    expect(state()).toMatchObject({
      buildTarget: { championId: LOCKED_CHAMPION, preview: false },
      apply: { state: 'done', auto: true, championId: LOCKED_CHAMPION },
    });
    // Same request: the previewed build is reused, and applied exactly once.
    expect(calls.build).toBe(1);
    expect(calls.applies).toBe(1);
    lcu.session(champSelectSession({ championId: LOCKED_CHAMPION, locked: true }));
    await settle();
    expect(calls.applies).toBe(1);
  });

  test('the Apply button during an auto-apply waits for it instead of writing again', async () => {
    const held = gate();
    let applies = 0;
    const { controller, lcu, state } = setup({
      lcu: {
        getPerkPages: async () => {
          applies++;
          await held.opened;
          return [];
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().apply).toMatchObject({ state: 'applying', auto: true });

    const manual = controller.applyNow();
    held.open();
    expect(await manual).toMatchObject({ state: 'done', auto: true });
    await settle();
    expect(applies).toBe(1);
  });

  test("a previous champion select's apply result does not show in the next one", async () => {
    const held = gate();
    const { lcu, state } = setup({
      lcu: {
        getPerkPages: async () => {
          await held.opened;
          return [];
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().apply.state).toBe('applying');

    // Someone dodges, the next champion select starts before the client answers.
    lcu.session(null);
    lcu.phase('Lobby');
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession({ championId: 40, locked: false }));
    held.open();
    await settle();
    expect(state()).toMatchObject({
      champSelect: { lockedIn: false },
      apply: { state: 'idle', championId: null },
    });
  });

  test('a failed auto-apply is tried again until it works', async () => {
    let applies = 0;
    const { lcu, state } = setup({
      lcu: {
        getPerkPages: async () => {
          applies++;
          if (applies < 3) throw new Error('client busy');
          return [];
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().apply).toMatchObject({ state: 'done', auto: true });
    expect(applies).toBe(3);
    lcu.session(champSelectSession());
    await settle();
    expect(applies).toBe(3);
  });

  test('a failing auto-apply gives up after three attempts', async () => {
    let applies = 0;
    const { lcu, state } = setup({
      lcu: {
        getPerkPages: async () => {
          applies++;
          throw new Error('client busy');
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().apply).toMatchObject({ state: 'error', auto: true });
    expect(applies).toBe(3);
    lcu.session(champSelectSession());
    await settle();
    expect(applies).toBe(3);
  });

  test('a failed auto-apply is not tried again once the game started', async () => {
    const held = gate();
    let applies = 0;
    const { lcu, state } = setup({
      lcu: {
        getPerkPages: async () => {
          applies++;
          await held.opened;
          throw new Error('client busy');
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    lcu.phase('GameStart');
    held.open();
    await settle();
    expect(state()).toMatchObject({ inGame: true, apply: { state: 'error' } });
    expect(applies).toBe(1);
  });
});

describe('controller: draft planner', () => {
  test('forwards a valid picks request, without any champion select', async () => {
    const { controller, calls } = setup();
    const result = await controller.draftPicks({
      role: 'MIDDLE',
      allies: [{ championId: 1, role: 'TOP' }],
      enemies: [11],
      bans: [101],
      limit: 100,
    });
    expect(result).toEqual({ ok: true, data: { role: 'MIDDLE', patch: '15.22', candidates: [] } });
    expect(calls.picks).toBe(1);
  });

  test('forwards a valid build request', async () => {
    const { controller, calls } = setup();
    const result = await controller.draftBuild({
      championId: 14,
      role: 'UTILITY',
      allies: [{ championId: 15, role: 'BOTTOM' }],
      enemies: [{ championId: 4, role: 'BOTTOM' }],
    });
    expect(result.ok && result.data.championId).toBe(14);
    expect(calls.build).toBe(1);
  });

  test('forwards a valid draft evaluation request', async () => {
    const { controller, calls } = setup();
    const result = await controller.evaluateDraft({
      allies: [{ championId: 14, role: 'UTILITY' }],
      enemies: [{ championId: 4, role: null }],
      side: 'red',
    });
    expect(result.ok && result.data.winProbability).toBe(0.52);
    expect(calls.draft).toBe(1);
    for (const bad of [null, { side: 'green' }, { allies: [{ championId: 0, role: null }] }]) {
      expect(await controller.evaluateDraft(bad)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect(calls.draft).toBe(1);
  });

  test("draft evaluations carry the account's platform when the client gives a crawled one", async () => {
    const body = { allies: [], enemies: [], side: 'blue' };
    const platformOf = async (platformId: string | null, request: object = body) => {
      const { controller, draftRequests } = setup({
        lcu: { getPlatformId: async () => platformId },
      });
      await settle();
      await controller.evaluateDraft(request);
      return draftRequests[0]?.platform;
    };
    expect(await platformOf('EUW1')).toBe('EUW1');
    expect(await platformOf(null)).toBeNull();
    // A platform PickLeague does not crawl: every platform's side edge.
    expect(await platformOf('OC1')).toBeNull();
    // The request's own platform wins.
    expect(await platformOf('EUW1', { ...body, platform: 'KR' })).toBe('KR');
  });

  test('refuses malformed bodies from the renderer without calling the API', async () => {
    const { controller, calls } = setup();
    for (const bad of [null, 'MIDDLE', { role: 'MID' }, { role: 'TOP', enemies: [-1] }]) {
      expect(await controller.draftPicks(bad)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    for (const bad of [undefined, { role: 'TOP' }, { championId: 1.5, role: 'TOP' }]) {
      expect(await controller.draftBuild(bad)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect(calls.picks).toBe(0);
    expect(calls.build).toBe(0);
  });
});

describe('controller: a version too old for the server', () => {
  const refused = () =>
    new ApiClientError('UPDATE_REQUIRED', 'This version of PickLeague is too old.', 426);

  test('a refused picks request shows the update message and asks for the update once', async () => {
    let updateChecks = 0;
    const { controller, calls, lcu, state } = setup({
      api: {
        picks: async () => {
          calls.picks++;
          throw refused();
        },
      },
      onUpdateRequired: () => updateChecks++,
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(calls.picks).toBe(1);
    expect(state().picks).toMatchObject({
      status: 'error',
      code: 'UPDATE_REQUIRED',
      message:
        'This version of PickLeague is too old for the server. Restart the app to install the update.',
    });
    expect(updateChecks).toBe(1);

    // Refused again, by another call: the update was already asked for.
    controller.refresh();
    await settle();
    expect(calls.picks).toBe(2);
    expect(await controller.draftPicks({ role: 'MIDDLE', allies: [], enemies: [] })).toMatchObject({
      ok: false,
      code: 'UPDATE_REQUIRED',
    });
    expect(calls.picks).toBe(3);
    expect(updateChecks).toBe(1);
  });

  test('other failures do not ask for an update', async () => {
    let updateChecks = 0;
    const { controller } = setup({
      api: {
        picks: async () => {
          throw new ApiClientError('RATE_LIMITED', 'Too many requests', 429);
        },
      },
      onUpdateRequired: () => updateChecks++,
    });
    await settle();
    expect(await controller.draftPicks({ role: 'MIDDLE', allies: [], enemies: [] })).toMatchObject({
      ok: false,
      code: 'RATE_LIMITED',
    });
    expect(updateChecks).toBe(0);
  });
});

describe('controller: in-game lobby', () => {
  /** Every League client read about a player of the game, as `kind puuid`. */
  type Reads = string[];

  /** A client answering for the ten made-up players (everyone public, Gold I in solo/duo). */
  function lobbyLcu(reads: Reads, over: Partial<LcuApi> = {}): Partial<LcuApi> {
    return {
      getPlatformId: async () => 'EUW1',
      getSummonerByPuuid: async (puuid) => {
        reads.push(`summoner ${puuid}`);
        return lobbySummoner(puuid);
      },
      getRankedStats: async (puuid) => {
        reads.push(`ranked ${puuid}`);
        return clientRankedStats();
      },
      getMasteryOf: async (puuid) => {
        reads.push(`mastery ${puuid}`);
        return [{ championId: ENEMY_PICKS[0], championLevel: 7, championPoints: 85_000 }];
      },
      ...over,
    };
  }

  const queueRank = (wins: number, losses: number) => ({
    tier: 'PLATINUM' as const,
    division: 4,
    lp: 12,
    wins,
    losses,
    winRate: wins / (wins + losses),
  });

  /** A server answering `done`, every player Platinum IV 30W 20L in solo/duo. */
  function doneLobby(request: LobbyRequest): LobbyResponse {
    return {
      status: 'done',
      worker: 'ok',
      queueId: 420,
      players: request.players.map((_, index) => ({
        index,
        matched: true,
        loaded: true,
        rank: { solo: queueRank(30, 20), flex: null },
      })),
    };
  }

  const enemyCell = (i: number) => 5 + i;

  async function toGame(lcu: ReturnType<typeof setup>['lcu']) {
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
  }

  test('reads the players once the game starts, never during champion select', async () => {
    const reads: Reads = [];
    const requests: LobbyRequest[] = [];
    const { lcu, state, logs } = setup({
      lcu: lobbyLcu(reads),
      api: {
        lobby: async (req) => {
          requests.push(req);
          return doneLobby(req);
        },
      },
    });
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    lcu.session(champSelectSession());
    await settle();
    expect(reads).toEqual([]);
    expect(requests).toEqual([]);
    expect(state().lobby).toBeNull();

    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
    const lobby = state().lobby ?? {};
    expect(Object.keys(lobby)).toHaveLength(10);
    expect(lobby[enemyCell(0)]).toEqual({
      status: 'done',
      info: {
        riotId: { gameName: 'Fake 5', tagLine: 'TEST' },
        level: 100,
        mastery: { level: 7, points: 85_000 },
        rank: {
          queue: 'solo',
          record: { tier: 'PLATINUM', division: 4, lp: 12, wins: 30, losses: 20 },
          source: 'server',
        },
      },
      serverPending: false,
    });
    expect(lobby[LOCAL_CELL]).toMatchObject({
      status: 'done',
      info: { riotId: { gameName: 'Fake local' } },
    });
    // One read of each kind per player, and the server asked until it said `done`.
    expect(reads).toHaveLength(30);
    expect(new Set(reads).size).toBe(30);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      platform: 'EUW1',
      gameId: 1,
      me: { gameName: 'FakePlayer', tagLine: 'TEST' },
    });
    expect(requests[0]?.players).toHaveLength(10);

    // No player id leaves the main process: not in the state, not in the request, not in logs.
    expect(JSON.stringify(state())).not.toContain('puuid');
    expect(JSON.stringify(requests)).not.toContain('puuid');
    expect(logs.join('\n')).not.toContain('Fake');

    // More gameflow phases of the same game read nothing again.
    lcu.phase('InProgress');
    await settle();
    expect(reads).toHaveLength(30);
    expect(requests).toHaveLength(1);
  });

  test('at most four League client requests at a time', async () => {
    let running = 0;
    let most = 0;
    const slow = async <T>(answer: T): Promise<T> => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return answer;
    };
    const { lcu, state } = setup({
      lcu: lobbyLcu([], {
        getSummonerByPuuid: (puuid) => slow(lobbySummoner(puuid)),
        getRankedStats: () => slow(clientRankedStats()),
        getMasteryOf: () => slow([]),
      }),
    });
    await toGame(lcu);
    expect(Object.values(state().lobby ?? {}).every((e) => e.status === 'done')).toBe(true);
    expect(most).toBe(4);
  });

  test('not on another map: an ARAM game is never looked up', async () => {
    const reads: Reads = [];
    let asked = 0;
    const aram = (): LcuGameflowSession => {
      const g = gameflowSession([32, 4]);
      return {
        ...g,
        map: { id: 12, name: 'Howling Abyss' },
        gameData: { ...g.gameData, queue: { id: 450, mapId: 12, description: 'ARAM' } },
      };
    };
    const { lcu, state } = setup({
      lcu: lobbyLcu(reads, { getGameflowSession: async () => aram() }),
      api: {
        lobby: async (req) => {
          asked++;
          return doneLobby(req);
        },
      },
    });
    await toGame(lcu);
    // Started in game, too.
    lcu.phase('EndOfGame');
    lcu.phase('InProgress');
    await settle();
    expect(state().lobby).toBeNull();
    expect(reads).toEqual([]);
    expect(asked).toBe(0);
  });

  test('hidden players stay hidden: no Riot ID, no rank, not even the server rank; mastery only with a puuid', async () => {
    const reads: Reads = [];
    const requests: LobbyRequest[] = [];
    const hiddenGameflow = (): LcuGameflowSession => {
      const g = gameflowSession([14, 4]);
      const teamTwo = g.gameData.teamTwo.map((p, i) => (i === 0 ? { ...p, puuid: undefined } : p));
      return { ...g, gameData: { ...g.gameData, teamTwo } };
    };
    const { lcu, state } = setup({
      lcu: lobbyLcu(reads, {
        getGameflowSession: async () => hiddenGameflow(),
        getSummonerByPuuid: async (puuid) => {
          reads.push(`summoner ${puuid}`);
          if (puuid === 'fake-puuid-6') return lobbySummoner(puuid, { privacy: 'PRIVATE' });
          if (puuid === 'fake-puuid-7') return lobbySummoner(puuid, { gameName: '' });
          return lobbySummoner(puuid);
        },
        getMasteryOf: async (puuid) => {
          reads.push(`mastery ${puuid}`);
          return ENEMY_PICKS.map((championId) => ({
            championId,
            championLevel: 12,
            championPoints: 140_000,
          }));
        },
      }),
      api: {
        lobby: async (req) => {
          requests.push(req);
          return doneLobby(req);
        },
      },
    });
    await toGame(lcu);
    const lobby = state().lobby ?? {};
    // No puuid, a private profile, no Riot ID: one of each.
    expect(lobby[enemyCell(0)]).toEqual({ status: 'hidden', mastery: null });
    // The loading screen shows everyone's mastery: so does the board (on the champion played).
    const mastery = { level: 12, points: 140_000 };
    expect(lobby[enemyCell(1)]).toEqual({ status: 'hidden', mastery });
    expect(lobby[enemyCell(2)]).toEqual({ status: 'hidden', mastery });
    expect(lobby[enemyCell(3)]).toMatchObject({ status: 'done' });
    expect(reads).not.toContain('mastery fake-puuid-5');
    for (const puuid of ['fake-puuid-6', 'fake-puuid-7']) {
      expect(reads).toContain(`summoner ${puuid}`);
      expect(reads).not.toContain(`ranked ${puuid}`);
      expect(reads).toContain(`mastery ${puuid}`);
    }
    // The player the client gave no puuid for is not even asked about.
    expect(requests[0]?.players).toHaveLength(9);
    expect(requests[0]?.players).not.toContainEqual({ team: 'enemy', championId: ENEMY_PICKS[0] });
  });

  test("a server rank replaces the client's, with the season record", async () => {
    const held = gate();
    let calls = 0;
    const { lcu, state } = setup({
      lcu: lobbyLcu([]),
      api: {
        lobby: async (req) => {
          calls++;
          if (calls === 1) {
            await held.opened;
            return { status: 'finding', worker: 'ok', queueId: null, players: [] };
          }
          return doneLobby(req);
        },
      },
    });
    await toGame(lcu);
    expect(state().lobby?.[enemyCell(1)]).toEqual({
      status: 'done',
      info: {
        riotId: { gameName: 'Fake 6', tagLine: 'TEST' },
        level: 100,
        mastery: null,
        rank: {
          queue: 'solo',
          record: { tier: 'GOLD', division: 1, lp: 71, wins: 73, losses: null },
          source: 'client',
        },
      },
      serverPending: true,
    });
    held.open();
    await settle();
    expect(state().lobby?.[enemyCell(1)]).toMatchObject({
      info: { rank: { source: 'server', record: { tier: 'PLATINUM', losses: 20 } } },
      serverPending: false,
    });
    expect(calls).toBe(2);
  });

  test('a flex game shows the flex queue', async () => {
    const flex = (): LcuGameflowSession => {
      const g = gameflowSession([14, 4]);
      return { ...g, gameData: { ...g.gameData, queue: { id: 440, mapId: 11 } } };
    };
    const { lcu, state } = setup({
      lcu: lobbyLcu([], {
        getGameflowSession: async () => flex(),
        getRankedStats: async () =>
          clientRankedStats(undefined, clientQueue('SILVER', 'II', 10, 2)),
      }),
    });
    await toGame(lcu);
    expect(state().lobby?.[enemyCell(0)]).toMatchObject({
      info: { rank: { queue: 'flex', record: { tier: 'SILVER', division: 2 }, source: 'client' } },
    });
  });

  test('a server that fails, or cannot serve the lookup, keeps the client data', async () => {
    let failing = 0;
    const down = setup({
      lcu: lobbyLcu([]),
      api: {
        lobby: async () => {
          failing++;
          throw new Error('API unreachable');
        },
      },
    });
    await toGame(down.lcu);
    expect(failing).toBe(3);
    expect(down.state().lobby?.[enemyCell(0)]).toMatchObject({
      status: 'done',
      info: { rank: { source: 'client', record: { tier: 'GOLD' } } },
      serverPending: false,
    });
    down.controller.stop();

    for (const status of ['unsupported', 'refused', 'not_found', 'failed'] as const) {
      let asked = 0;
      const { controller, lcu, state } = setup({
        lcu: lobbyLcu([]),
        api: {
          lobby: async (req) => {
            asked++;
            return {
              status,
              worker: status === 'unsupported' ? 'unsupported' : 'ok',
              queueId: null,
              players: req.players.map((_, index) => ({
                index,
                matched: false,
                loaded: true,
                rank: null,
              })),
            };
          },
        },
      });
      await toGame(lcu);
      expect(asked).toBe(1);
      expect(state().lobby?.[enemyCell(0)]).toMatchObject({
        info: { rank: { source: 'client' } },
        serverPending: false,
      });
      controller.stop();
    }
  });

  test('a platform PickLeague does not crawl: the client data only, the server never asked', async () => {
    let asked = 0;
    const { lcu, state } = setup({
      lcu: lobbyLcu([], { getPlatformId: async () => 'OC1' }),
      api: {
        lobby: async (req) => {
          asked++;
          return doneLobby(req);
        },
      },
    });
    await toGame(lcu);
    expect(asked).toBe(0);
    expect(state().lobby?.[enemyCell(0)]).toMatchObject({
      info: { rank: { source: 'client' } },
      serverPending: false,
    });
  });

  test('an answer arriving after the game ended is dropped', async () => {
    const held = gate();
    let asked = 0;
    const { lcu, state } = setup({
      lcu: lobbyLcu([], {
        getSummonerByPuuid: async (puuid) => {
          await held.opened;
          return lobbySummoner(puuid);
        },
      }),
      api: {
        lobby: async () => {
          asked++;
          return { status: 'finding', worker: 'ok', queueId: null, players: [] };
        },
      },
    });
    await toGame(lcu);
    expect(state().lobby?.[enemyCell(0)]).toEqual({ status: 'loading' });
    const askedInGame = asked;
    expect(askedInGame).toBeGreaterThan(1);

    lcu.phase('EndOfGame');
    held.open();
    await settle();
    expect(state()).toMatchObject({ inGame: false, lobby: null });
    expect(asked).toBe(askedInGame);
  });

  test('failed reads are tried once more, and empty teams are read again', async () => {
    const reads: Reads = [];
    let gameflows = 0;
    let rankedFailures = 0;
    const { lcu, state } = setup({
      lcu: lobbyLcu(reads, {
        getGameflowSession: async () => {
          gameflows++;
          const g = gameflowSession([14, 4]);
          // The first read at game start (after champion select's): no teams yet.
          return gameflows === 2
            ? { ...g, gameData: { ...g.gameData, teamOne: [], teamTwo: [] } }
            : g;
        },
        getRankedStats: async (puuid) => {
          reads.push(`ranked ${puuid}`);
          if (puuid === 'fake-puuid-5' && rankedFailures++ === 0) throw new Error('timeout');
          if (puuid === 'fake-puuid-6') throw new Error('timeout');
          return clientRankedStats();
        },
      }),
    });
    await toGame(lcu);
    await settle();
    expect(gameflows).toBe(3);
    const lobby = state().lobby ?? {};
    expect(lobby[enemyCell(0)]).toMatchObject({ info: { rank: { record: { tier: 'GOLD' } } } });
    // Failing twice: no rank, the rest of the row is shown.
    expect(lobby[enemyCell(1)]).toMatchObject({
      status: 'done',
      info: { riotId: { gameName: 'Fake 6' }, rank: null },
    });
    expect(reads.filter((r) => r === 'ranked fake-puuid-5')).toHaveLength(2);
    expect(reads.filter((r) => r === 'ranked fake-puuid-6')).toHaveLength(2);
    expect(reads.filter((r) => r === 'summoner fake-puuid-5')).toHaveLength(1);
  });

  test('POST /games/ended is sent once when the game is over', async () => {
    const ended: GameEndedRequest[] = [];
    const { lcu, state } = setup({
      lcu: lobbyLcu([]),
      api: {
        lobby: async (req) => doneLobby(req),
        gameEnded: async (req) => {
          ended.push(req);
          return { status: 'scheduled' };
        },
      },
    });
    await toGame(lcu);
    lcu.phase('InProgress');
    expect(ended).toEqual([]);
    expect(state().gameOver).toBe(false);
    lcu.phase('PreEndOfGame');
    lcu.phase('WaitingForStats');
    // The board stays up, as the game that is over, until the end of game screen.
    expect(state().lobby).not.toBeNull();
    expect(state()).toMatchObject({ inGame: true, gameOver: true });
    lcu.phase('EndOfGame');
    await settle();
    expect(ended).toEqual([
      { platform: 'EUW1', gameId: 1, me: { gameName: 'FakePlayer', tagLine: 'TEST' } },
    ]);
    // The finished game is kept for the history until the next champion select, with the ten
    // players as the board showed them: blue side first, Riot IDs, no puuid.
    expect(state()).toMatchObject({
      inGame: false,
      gameOver: false,
      lastGame: {
        player: { platform: 'EUW1', gameName: 'FakePlayer', tagLine: 'TEST' },
        matchId: 'EUW1_1',
        queueId: null,
      },
    });
    const players = state().lastGame?.players ?? [];
    expect(players.map((p) => p.teamId)).toEqual([
      100, 100, 100, 100, 100, 200, 200, 200, 200, 200,
    ]);
    expect(players.map((p) => p.championId)).toEqual([
      ...ALLY_PICKS,
      LOCKED_CHAMPION,
      ...ENEMY_PICKS,
    ]);
    expect(players.find((p) => p.me)).toMatchObject({ championId: LOCKED_CHAMPION });
    expect(players[5]).toMatchObject({ riotId: { gameName: 'Fake 5', tagLine: 'TEST' } });
    expect(JSON.stringify(players)).not.toContain('puuid');
    lcu.phase('ChampSelect');
    lcu.session(champSelectSession());
    await settle();
    expect(state().lastGame).toBeNull();
  });

  test('a game the ranked history cannot list is not kept as the last game', async () => {
    const ended: GameEndedRequest[] = [];
    const normal = (): LcuGameflowSession => {
      const g = gameflowSession([14, 4]);
      return { ...g, gameData: { ...g.gameData, queue: { id: 400, mapId: 11 } } };
    };
    const { lcu, state } = setup({
      lcu: lobbyLcu([], { getGameflowSession: async () => normal() }),
      api: {
        lobby: async (req) => doneLobby(req),
        gameEnded: async (req) => {
          ended.push(req);
          return { status: 'ignored' };
        },
      },
    });
    await toGame(lcu);
    lcu.phase('InProgress');
    lcu.phase('EndOfGame');
    await settle();
    // The server still hears of it; the history will not list it.
    expect(ended).toHaveLength(1);
    expect(state().lastGame).toBeNull();
  });

  test('started in game: the lobby is read from the game in progress', async () => {
    const reads: Reads = [];
    const { lcu, state } = setup({ lcu: lobbyLcu(reads) });
    lcu.phase('InProgress');
    lcu.session(null);
    await settle();
    expect(state().inGame).toBe(true);
    expect(state().lobby?.[enemyCell(4)]).toMatchObject({
      status: 'done',
      info: { riotId: { gameName: 'Fake 9' } },
    });
    expect(reads).toHaveLength(30);
  });

  test("Swiftplay: the game's teams complete the board, its build follows the champion played", async () => {
    const { calls, lcu, state } = setup({ lcu: lobbyLcu([]) });
    lcu.phase('ChampSelect');
    lcu.session(swiftplaySession());
    await settle();
    // Nothing to lock in Swiftplay's champion select: no build, nothing applied.
    expect(state()).toMatchObject({ inGame: false, champSelect: { lockedIn: false } });
    expect(calls.build).toBe(0);
    expect(calls.spells).toBe(0);

    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
    expect(state()).toMatchObject({
      inGame: true,
      champSelect: { lockedIn: true, lockedChampionId: LOCKED_CHAMPION, mySpells: [14, 4] },
      build: { status: 'ok', data: { championId: LOCKED_CHAMPION } },
      buildTarget: { championId: LOCKED_CHAMPION, preview: false },
    });
    expect(state().champSelect?.enemies.map((e) => e.championId)).toEqual(ENEMY_PICKS);
    // Every player of the game on a row of the board.
    const lobby = state().lobby ?? {};
    expect(Object.keys(lobby)).toHaveLength(10);
    expect(lobby[enemyCell(4)]).toMatchObject({ info: { riotId: { gameName: 'Fake 9' } } });
    expect(calls.spells).toBe(0);

    // A late update of Swiftplay's champion select does not take the game's teams back.
    lcu.session(swiftplaySession());
    await settle();
    expect(state().champSelect).toMatchObject({
      lockedIn: true,
      lockedChampionId: LOCKED_CHAMPION,
    });
    expect(calls.build).toBe(1);

    lcu.phase('EndOfGame');
    expect(state()).toMatchObject({ inGame: false, champSelect: null });
  });

  /** Static data with the fixtures' champions only (their Data Dragon ids and names). */
  const fixtureStatic = async () =>
    ({
      ddragonVersion: '15.22.1',
      champions: Object.entries(CHAMPION_SLUGS).map(([id, slug]) => ({
        id: Number(id),
        slug,
        name: slug,
      })),
    }) as unknown as StaticDataResponse;

  test("Swiftplay against bots: the board waits for the game's own player list", async () => {
    let loaded = false;
    const requests: LobbyRequest[] = [];
    const { lcu, state, logs } = setup({
      api: {
        staticData: fixtureStatic,
        lobby: async (req) => {
          requests.push(req);
          return Promise.reject(new Error('no lobby in tests'));
        },
      },
      lcu: lobbyLcu([], {
        // The client lists the user alone, and the other side of the user's last game.
        getGameflowSession: async () => swiftplayGameflowWithBots(),
        getLivePlayers: async () => (loaded ? livePlayerList(true) : null),
      }),
    });
    lcu.phase('ChampSelect');
    lcu.session(swiftplaySession());
    await settle();
    lcu.phase('GameStart');
    lcu.session(null);
    await settle();
    // Loading screen: the client's teams do not add up, the game's own list is not up yet.
    expect(state()).toMatchObject({ inGame: true, lobby: null });
    expect(state().champSelect?.enemies.every((e) => e.championId === null)).toBe(true);

    loaded = true;
    lcu.phase('InProgress');
    await settle();
    const view = state().champSelect;
    expect(view).toMatchObject({ lockedChampionId: LOCKED_CHAMPION, role: 'UTILITY' });
    expect(view?.allies.map((a) => a.championId)).toEqual(ALLY_PICKS);
    expect(view?.enemies.map((e) => e.championId)).toEqual(ENEMY_PICKS);
    // The bots shown as bots: the enemy support is not the user (their last game's champion).
    const lobby = state().lobby ?? {};
    expect(Object.keys(lobby)).toHaveLength(10);
    const support = view?.enemies[4]?.cellId ?? -1;
    expect(lobby[support]).toEqual({ status: 'bot' });
    expect(Object.values(lobby).filter((e) => e.status === 'bot')).toHaveLength(9);
    expect(lobby[view?.me.cellId ?? -1]).toMatchObject({
      info: { riotId: { gameName: 'Fake local' } },
    });
    // Only the user is looked up on the server.
    expect(requests.at(-1)?.players).toEqual([{ championId: LOCKED_CHAMPION, team: 'ally' }]);
    expect(logs.join('\n')).toContain("game's player list");
  });

  test("started during a Swiftplay game a player is missing from: the game's list tells", async () => {
    const { lcu, state } = setup({
      api: { staticData: fixtureStatic },
      lcu: lobbyLcu([], {
        getGameflowSession: async () => swiftplayGameflowMissingPlayer(),
        getLivePlayers: async () => livePlayerList(),
      }),
    });
    lcu.phase('InProgress');
    lcu.session(null);
    await settle();
    expect(state()).toMatchObject({
      inGame: true,
      champSelect: { lockedChampionId: LOCKED_CHAMPION },
      build: { status: 'ok', data: { championId: LOCKED_CHAMPION } },
    });
    expect(state().champSelect?.allies.map((a) => a.championId)).toEqual(ALLY_PICKS);
    expect(Object.keys(state().lobby ?? {})).toHaveLength(10);
  });

  test('started at the end of a game: nobody is looked up', async () => {
    const reads: Reads = [];
    const { lcu, state } = setup({ lcu: lobbyLcu(reads) });
    lcu.phase('WaitingForStats');
    lcu.session(null);
    await settle();
    expect(state().inGame).toBe(true);
    expect(state().lobby).toBeNull();
    expect(reads).toEqual([]);
  });
});

const DONE = { state: 'done', games: 0, seasonGames: null } as const;

describe('controller: ranked history', () => {
  test('the account level is shown with the Riot ID, and dropped when the client goes', async () => {
    const { lcu, state } = setup({
      lcu: { getCurrentSummoner: async () => ({ ...FAKE_SUMMONER, summonerLevel: 312 }) },
    });
    await settle();
    expect(state().lcu).toMatchObject({ account: 'FakePlayer#TEST', level: 312 });
    lcu.disconnect();
    expect(state().lcu).toMatchObject({ account: null, level: null });

    const unknown = setup();
    await settle();
    expect(unknown.state().lcu).toMatchObject({ account: 'FakePlayer#TEST', level: null });
  });

  test("the account logged in is remembered as the history's player, with its platform", async () => {
    const { state } = setup({ lcu: { getPlatformId: async () => 'EUW1' } });
    await settle();
    expect(state().settings.lastAccount).toEqual({
      platform: 'EUW1',
      gameName: 'FakePlayer',
      tagLine: 'TEST',
    });
    // A platform PickLeague does not crawl has no history: nothing remembered.
    const other = setup({ lcu: { getPlatformId: async () => 'OC1' } });
    await settle();
    expect(other.state().settings.lastAccount).toBeNull();
  });

  test('history calls are validated, then forwarded to the API', async () => {
    const asked: unknown[] = [];
    const { controller } = setup({
      api: {
        history: async (player, query) => {
          asked.push([player, query]);
          return { player, games: [], nextBefore: null, sync: DONE };
        },
        historyRanks: async (player) => ({ player, queues: [], sync: DONE }),
      },
    });
    const player = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' };
    expect(
      await controller.rankedHistory(player, { queue: '440', before: 'EUW1_1' }),
    ).toMatchObject({
      ok: true,
    });
    expect(asked).toEqual([[player, { queue: '440', before: 'EUW1_1', limit: 20 }]]);
    expect(await controller.rankedHistoryRanks(player)).toMatchObject({ ok: true });
    for (const bad of [null, { ...player, platform: 'OC1' }, { ...player, gameName: '' }]) {
      expect(await controller.rankedHistory(bad, {})).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
      });
      expect(await controller.rankedHistoryRanks(bad)).toMatchObject({
        ok: false,
        code: 'BAD_REQUEST',
      });
    }
    expect(await controller.rankedHistory(player, { queue: '400' })).toMatchObject({ ok: false });
    expect(asked).toHaveLength(1);
  });

  test('opening the History tab registers the account logged into the client, throttled', async () => {
    const sent: HistoryRegisterRequest[] = [];
    let status: HistoryRegisterResponse['status'] = 'pending';
    const { controller, lcu } = setup({
      lcu: { getPlatformId: async () => 'EUW1' },
      api: {
        registerHistory: async (request) => {
          sent.push(request);
          return { status, sync: null };
        },
      },
      registerThrottleMs: 60_000,
    });
    await settle();
    const me: HistoryRegisterRequest = {
      platform: 'EUW1',
      me: { gameName: 'FakePlayer', tagLine: 'TEST' },
    };
    // Pending: asked again each time (the view polls it until it is final).
    expect(await controller.registerRankedHistory()).toMatchObject({
      ok: true,
      data: { status: 'pending', player: { platform: 'EUW1', gameName: 'FakePlayer' } },
    });
    await controller.registerRankedHistory();
    expect(sent).toEqual([me, me]);
    // Final: reused while the throttle lasts, for the same account.
    status = 'registered';
    expect((await controller.registerRankedHistory()).ok).toBe(true);
    expect(await controller.registerRankedHistory()).toMatchObject({
      data: { status: 'registered' },
    });
    expect(sent).toHaveLength(3);

    // No client: nothing sent, the view shows the last account's stored history.
    lcu.disconnect();
    expect(await controller.registerRankedHistory()).toEqual({ ok: true, data: null });
    expect(sent).toHaveLength(3);
  });

  test('a final register answer is asked again once the throttle is over; errors are results', async () => {
    let calls = 0;
    const { controller } = setup({
      lcu: { getPlatformId: async () => 'EUW1' },
      api: {
        registerHistory: async () => {
          calls++;
          if (calls === 3) throw new Error('offline');
          return { status: 'registered', sync: DONE };
        },
      },
      registerThrottleMs: 30,
    });
    await settle();
    await controller.registerRankedHistory();
    await controller.registerRankedHistory();
    expect(calls).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    await controller.registerRankedHistory();
    expect(calls).toBe(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(await controller.registerRankedHistory()).toMatchObject({ ok: false });
  });

  test('a platform PickLeague does not crawl sends no registration', async () => {
    let calls = 0;
    const { controller } = setup({
      lcu: { getPlatformId: async () => 'OC1' },
      api: {
        registerHistory: async () => {
          calls++;
          return { status: 'registered', sync: DONE };
        },
      },
    });
    await settle();
    expect(await controller.registerRankedHistory()).toEqual({ ok: true, data: null });
    expect(calls).toBe(0);
  });
});
