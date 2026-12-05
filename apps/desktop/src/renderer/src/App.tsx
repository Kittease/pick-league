import type { HistoryGame } from '@pick-league/shared';
import { AgentBridge } from '@pick-league/ui/components/agent-bridge';
import { PickLeagueDataProvider } from '@pick-league/ui/components/data-provider';
import { type DraftHandle, DraftPlanner } from '@pick-league/ui/components/draft-planner';
import { PatchNotesPage } from '@pick-league/ui/components/patch-notes';
import { RankedHistoryPage } from '@pick-league/ui/components/ranked-history';
import { type TierListHandle, TierListPage } from '@pick-league/ui/components/tier-list';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@pick-league/ui/components/ui/tabs';
import { Toaster, toast } from '@pick-league/ui/components/ui/toast';
import { apiDataKey } from '@pick-league/ui/hooks/use-api-call';
import { useShortcuts } from '@pick-league/ui/hooks/use-shortcuts';
import { draftEscapeAction, escapeAction } from '@pick-league/ui/lib/shortcuts';
import { cn } from '@pick-league/ui/lib/utils';
import { TabsPanel, Tabs as ViewTabs } from '@ui-sdk/react/tabs';
import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../../core/app-state.ts';
import { BuildPanel } from './components/build-panel';
import { ChampSelectBoard } from './components/champ-select-board';
import { LobbyPanel } from './components/lobby-panel';
import { PicksPanel } from './components/picks-panel';
import { PostGame, usePostGame } from './components/post-game';
import { StatusBar } from './components/status-bar';
import { useAutoView, type View, ViewNav } from './components/view-nav';
import { type StaticLookup, useAppState, useStatic } from './hooks/use-app';

type Tab = 'picks' | 'build' | 'lobby';

const PANEL = 'flex min-h-0 min-w-0 flex-1 outline-none';

function isTab(value: string | null): value is Tab {
  return value === 'picks' || value === 'build' || value === 'lobby';
}

function Waiting({
  state,
  lastGame,
  lookup,
}: {
  state: AppState;
  /** The game just played, once the history lists it. */
  lastGame: HistoryGame | null;
  lookup: StaticLookup | null;
}) {
  const connected = state.lcu.state === 'connected';
  if (connected && state.unsupportedQueue !== null) {
    return (
      <main className="grid flex-1 place-items-center p-8">
        <div className="flex max-w-md flex-col gap-3">
          <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
            {state.unsupportedQueue || 'Other game mode'}
          </span>
          <h1 className="text-2xl font-semibold">Only Summoner's Rift is supported.</h1>
          <p className="text-sm text-muted-foreground">
            PickLeague only collects ranked matches on Summoner's Rift, so it has no picks or builds
            for this mode. It comes back on its own in your next Summoner's Rift champ select.
          </p>
        </div>
      </main>
    );
  }
  if (lastGame) {
    // After a game: that game, opened, under a line about the next champion select.
    return (
      <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-x-hidden overflow-y-auto p-4">
        <div className="flex flex-col gap-1">
          <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
            Out of champion select
          </span>
          <p className="text-sm text-muted-foreground">
            Queue up — picks show here in champ select.
          </p>
        </div>
        <PostGame game={lastGame} lookup={lookup} />
      </main>
    );
  }
  return (
    <main className="grid flex-1 place-items-center p-8">
      <div className="flex max-w-md flex-col gap-3">
        <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {connected ? 'Out of champion select' : 'League client'}
        </span>
        <h1 className="text-2xl font-semibold">
          {connected ? 'Queue up — picks show here in champ select.' : 'Open League of Legends.'}
        </h1>
        <p className="text-sm text-muted-foreground">
          {connected
            ? 'When champion select starts, you get ranked picks for your role with the reasons behind them, then your build once you lock in.'
            : 'The helper finds the client by itself and reconnects if it restarts.'}
        </p>
        {state.api.state === 'down' && (
          <p className="text-sm text-down">
            PickLeague's server at <span className="num">{state.api.url}</span> isn't answering —
            check your internet connection, or the address in settings.
          </p>
        )}
      </div>
    </main>
  );
}

function ChampSelect({ state, lookup }: { state: AppState; lookup: StaticLookup | null }) {
  const view = state.champSelect;
  const [tab, setTab] = useState<Tab>('picks');
  const locked = view?.lockedIn ?? false;
  const target = state.buildTarget;

  // Lock-in → show the build; a new preview request → show the build too.
  const lastLocked = useRef(false);
  const lastPreview = useRef<number | null>(null);
  useEffect(() => {
    if (locked && !lastLocked.current) setTab('build');
    lastLocked.current = locked;
  }, [locked]);
  useEffect(() => {
    const preview = target?.preview ? target.championId : null;
    if (preview !== null && preview !== lastPreview.current) setTab('build');
    lastPreview.current = preview;
  }, [target]);

  // The game starts: the lobby first.
  const inGame = state.inGame;
  const lastInGame = useRef(false);
  useEffect(() => {
    if (inGame && !lastInGame.current) setTab('lobby');
    lastInGame.current = inGame;
  }, [inGame]);

  if (!view) return null;
  // In game: no picks, nothing to apply; the lobby, and the build that stays until the game ends.
  const shown: Tab = inGame
    ? tab === 'build'
      ? 'build'
      : 'lobby'
    : tab === 'picks'
      ? 'picks'
      : 'build';
  return (
    <div className="flex min-h-0 flex-1 tall:flex-col">
      <ChampSelectBoard
        view={view}
        lookup={lookup}
        mastery={state.mastery}
        inGame={inGame}
        gameOver={state.gameOver}
        lobby={state.lobby}
        apiKey={apiDataKey(state)}
      />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Tabs
          value={shown}
          onValueChange={(v) => isTab(v) && setTab(v)}
          className="min-h-0 flex-1 gap-0"
        >
          <TabsList variant="line" className="mx-3 mt-2">
            {!inGame && <TabsTrigger value="picks">Picks</TabsTrigger>}
            {inGame && <TabsTrigger value="lobby">Lobby</TabsTrigger>}
            <TabsTrigger value="build">
              Build
              {!inGame && target && !target.preview && (
                <span className="size-1.5 rounded-full bg-primary" />
              )}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="picks" className={cn(PANEL, 'flex-col')}>
            <PicksPanel state={state} lookup={lookup} />
          </TabsContent>
          <TabsContent value="lobby" className={cn(PANEL, 'flex-col')}>
            <LobbyPanel view={view} lobby={state.lobby} lookup={lookup} gameOver={state.gameOver} />
          </TabsContent>
          <TabsContent value="build" className={cn(PANEL, 'flex-col')}>
            <BuildPanel state={state} lookup={lookup} />
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}

export function App() {
  const state = useAppState();
  const lookup = useStatic(state?.staticVersion);
  const { view, setView, setBusy } = useAutoView(Boolean(state?.champSelect));
  // Asked from here, not from the waiting view: the game is looked for while other views show.
  const lastGame = usePostGame(state?.lastGame ?? null);
  const [patchesVisited, setPatchesVisited] = useState(false);
  if (view === 'patches' && !patchesVisited) setPatchesVisited(true);
  const [historyVisited, setHistoryVisited] = useState(false);
  if (view === 'history' && !historyVisited) setHistoryVisited(true);

  // Escape steps back (search text, build page, details, champion select → tier list); Ctrl/Cmd+K
  // or F jumps to the tier list search. See `escapeAction` for the order. The draft planner
  // keeps both to itself (`draftEscapeAction`, its own search).
  const tierList = useRef<TierListHandle>(null);
  const draft = useRef<DraftHandle>(null);
  useShortcuts((shortcut) => {
    const list = tierList.current;
    if (!state || !list) return false;
    if (view === 'patches' || view === 'history') {
      if (shortcut !== 'focus-search') return false;
      setView('tierlist');
      list.focusSearch();
      return true;
    }
    if (view === 'draft') {
      const planner = draft.current;
      if (!planner) return false;
      if (shortcut === 'focus-search') {
        planner.focusSearch();
        return true;
      }
      const action = draftEscapeAction(planner.escapeState());
      if (action === null) return false;
      planner.escape(action);
      return true;
    }
    if (shortcut === 'focus-search') {
      setView('tierlist');
      list.focusSearch();
      return true;
    }
    const action = escapeAction({ view, ...list.escapeState() });
    if (action === null) return false;
    if (action === 'show-tier-list') setView('tierlist');
    else list.escape(action);
    return true;
  });

  // Toast each finished apply once.
  const lastApplyAt = useRef<string | null>(null);
  useEffect(() => {
    const apply = state?.apply;
    if (!apply?.at || apply.at === lastApplyAt.current) return;
    lastApplyAt.current = apply.at;
    const text = apply.messages.join(' · ');
    const title = apply.auto ? 'Applied on lock-in' : 'Applied';
    if (apply.state === 'done') toast.success(title, { description: text });
    else if (apply.state === 'warning') toast.warning('Partly applied', { description: text });
    else if (apply.state === 'error') toast.error('Not applied', { description: text });
  }, [state?.apply]);

  if (!state) return <div className="h-full bg-background" />;
  return (
    <PickLeagueDataProvider value={window.pickleague}>
      <div className="flex h-full flex-col bg-background text-foreground">
        <StatusBar state={state} />
        <ViewTabs<View>
          value={view}
          onValueChange={(v) => v && setView(v)}
          orientation="vertical"
          className="flex min-h-0 flex-1"
        >
          <ViewNav liveSelect={state.champSelect !== null} inGame={state.inGame} />
          {/* Kept mounted so role, filters and selection survive a trip to champ select. */}
          <TabsPanel value="tierlist" keepMounted className={PANEL}>
            <TierListPage
              lookup={lookup}
              dataKey={apiDataKey(state)}
              initialRole={state.settings.fallbackRole}
              mastery={state.mastery}
              ownedChampionIds={state.ownedChampionIds}
              flashKey={state.settings.flashKey}
              onBusyChange={setBusy}
              handleRef={tierList}
            />
          </TabsPanel>
          {/* Kept mounted too: the draft survives a trip to the other views. */}
          <TabsPanel value="draft" keepMounted className={PANEL}>
            <DraftPlanner
              lookup={lookup}
              dataKey={apiDataKey(state)}
              mastery={state.mastery}
              flashKey={state.settings.flashKey}
              handleRef={draft}
            />
          </TabsPanel>
          {/* Mounted on its first visit, then kept: the selected patch survives the other views. */}
          <TabsPanel value="patches" keepMounted={patchesVisited} className={PANEL}>
            <PatchNotesPage lookup={lookup} dataKey={apiDataKey(state)} />
          </TabsPanel>
          {/* Mounted on its first visit, then kept: the games loaded survive the other views. */}
          <TabsPanel value="history" keepMounted={historyVisited} className={PANEL}>
            <RankedHistoryPage
              player={state.settings.lastAccount}
              lookup={lookup}
              dataKey={apiDataKey(state)}
              active={view === 'history'}
              clientKey={state.lcu.state === 'connected' ? state.lcu.account : null}
            />
          </TabsPanel>
          <TabsPanel value="select" className={cn(PANEL, 'flex-col')}>
            {state.champSelect ? (
              <ChampSelect state={state} lookup={lookup} />
            ) : (
              <Waiting state={state} lastGame={lastGame} lookup={lookup} />
            )}
          </TabsPanel>
        </ViewTabs>
      </div>
      <Toaster side="bottom" align="end" />
      <AgentBridge />
    </PickLeagueDataProvider>
  );
}
