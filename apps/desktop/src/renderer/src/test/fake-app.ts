import type { PowerBands, PowerCurve } from '@pick-league/shared';
import type { AppState, Settings } from '../../../core/app-state.ts';
import type { UpdateState } from '../../../core/update.ts';

/**
 * A power curve of the given style, minute by minute: strong early then fading, weak early then
 * scaling, or flat (pts/min / 100).
 */
export function fakePowerCurve(style: PowerBands['style']): PowerCurve {
  const at = (m: number) =>
    style === 'early' ? 0.008 - m * 0.0004 : style === 'late' ? -0.006 + m * 0.0004 : 0.0005;
  const byMinute = Array.from({ length: 36 }, (_, m) => at(m));
  const sum = (from: number, to: number) => byMinute.slice(from, to + 1).reduce((a, b) => a + b, 0);
  return {
    byMinute,
    bands: { early: sum(0, 13), mid: sum(14, 23), late: sum(24, 35), style },
    games: 4000,
  };
}

/** App state with obviously fake values, for renderer component tests. */
export function fakeState(settings: Partial<Settings> = {}): AppState {
  return {
    settings: {
      apiUrl: 'https://api.example.test/api/v1',
      autoApply: true,
      fallbackRole: 'MIDDLE',
      ownedOnly: false,
      masteryPicks: true,
      myChampionsFirst: true,
      zoom: 1,
      flashKey: 'F',
      lastAccount: null,
      ...settings,
    },
    lcu: { state: 'connected', account: 'Tester#0000', message: null },
    api: {
      state: 'ok',
      url: 'https://api.example.test/api/v1',
      latestPatch: '99.1',
      matchCount: 1000,
      patchMatchCount: 1000,
      message: null,
    },
    stats: { status: null, refreshing: false },
    champSelect: null,
    unsupportedQueue: null,
    lobby: null,
    inGame: false,
    gameOver: false,
    lastGame: null,
    mastery: {},
    experience: null,
    availableCount: null,
    ownedChampionIds: null,
    picks: { status: 'idle' },
    build: { status: 'idle' },
    buildTarget: null,
    apply: { state: 'idle', messages: [], auto: false, championId: null, at: null },
    staticVersion: null,
  };
}

export interface FakeBridge {
  /** Settings patches the renderer sent, in order. */
  settings: Partial<Settings>[];
  installs: number;
  checks: number;
  previews: (number | null)[];
  /** Called with each settings patch, to feed it back into the rendered state. */
  onSettings: (patch: Partial<Settings>) => void;
}

/** Installs a fake `window.pickleague`; `update` is the auto-update state it reports. */
export function installFakeBridge(update: UpdateState): FakeBridge {
  const bridge: FakeBridge = {
    settings: [],
    installs: 0,
    checks: 0,
    previews: [],
    onSettings: () => {},
  };
  const fail = async () => ({ ok: false, code: 'TEST', message: 'not in this test' });
  Object.assign(window, {
    pickleague: {
      updateSettings: async (patch: Partial<Settings>) => {
        bridge.settings.push(patch);
        bridge.onSettings(patch);
      },
      previewBuild: async (championId: number | null) => {
        bridge.previews.push(championId);
      },
      refresh: async () => {},
      applyNow: async () => {},
      update: {
        getState: async () => update,
        onState: () => () => {},
        check: () => {
          bridge.checks++;
        },
        install: () => {
          bridge.installs++;
        },
      },
      getTierList: fail,
      getTierListChampion: fail,
      getGenericBuild: fail,
      draftPicks: fail,
      draftBuild: fail,
      evaluateDraft: fail,
      getPatchNotesIndex: fail,
      getPatchNotes: fail,
      getRankedHistory: fail,
      getRankedHistoryChampions: fail,
      getRankedHistoryRanks: fail,
      registerRankedHistory: async () => ({ ok: true, data: null }),
    },
  });
  return bridge;
}
