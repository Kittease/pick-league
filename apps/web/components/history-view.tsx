'use client';

import type { HistoryPlayer, HistoryRanksResponse } from '@pick-league/shared';
import {
  PickLeagueDataProvider,
  usePickLeagueData,
} from '@pick-league/ui/components/data-provider';
import { RankedHistoryPage } from '@pick-league/ui/components/ranked-history';
import { Button } from '@pick-league/ui/components/ui/button';
import { Skeleton } from '@pick-league/ui/components/ui/skeleton';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import type { ApiResult } from '@pick-league/ui/lib/types';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { type ReactNode, type Ref, useEffect, useMemo, useRef, useState } from 'react';
import { historyTargetOf, riotIdText } from '@/lib/history-path';
import { HistorySearch, storedPlatform } from './history-search';

/** The desktop app's installer (Windows), on the project's GitHub releases. */
export const DOWNLOAD_URL = 'https://github.com/Kittease/pick-league/releases/latest';

/** League's "What Just Happened?" summoner emote (Naafiri; Community Dragon), shipped with the web app. */
const EMOTE = { src: '/emotes/what-just-happened.webp', size: 160 } as const;

/** What a player's page shows, from the first read of their rank cards. */
export type HistoryState = 'found' | 'not-using' | 'error';

/** `NOT_FOUND`: the API keeps no history for this Riot ID, so its player never used the app. */
export function historyStateOf(result: ApiResult<unknown>): HistoryState {
  if (result.ok) return 'found';
  return result.code === 'NOT_FOUND' ? 'not-using' : 'error';
}

/**
 * The ranked history page: the look-up on top in every state, under it the search screen, or
 * the player of the URL (`/history/<platform>/<gameName>/<tagLine>`).
 */
export function HistoryView({
  pathname,
  lookup,
  dataKey,
  active,
  inputRef,
}: {
  pathname: string;
  lookup: StaticLookup | null;
  dataKey: string;
  /** The view is on screen: a sync in progress is only polled then. */
  active: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const router = useRouter();
  // One player object per URL: the page reads again only when the URL names another player.
  const target = useMemo(() => historyTargetOf(pathname), [pathname]);
  const player = target.kind === 'player' ? target.player : null;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <HistorySearch
        // A new URL starts the field again from it.
        key={pathname}
        defaultPlatform={player?.platform ?? storedPlatform()}
        defaultText={player ? riotIdText(player) : ''}
        initialError={
          target.kind === 'invalid' ? 'This link names no player: enter a Riot ID.' : null
        }
        onNavigate={(href) => router.push(href)}
        inputRef={inputRef}
      />
      {player ? (
        <PlayerHistory
          key={JSON.stringify(player)}
          player={player}
          lookup={lookup}
          dataKey={dataKey}
          active={active}
        />
      ) : (
        <SearchIntro />
      )}
    </div>
  );
}

/**
 * One player's page. Their rank cards are read first: no history means they do not use the app
 * (the invitation), a failure shows the error, otherwise the desktop's shared view takes over
 * and is handed that first answer, so it does not ask again.
 */
export function PlayerHistory({
  player,
  lookup,
  dataKey,
  active,
}: {
  player: HistoryPlayer;
  lookup: StaticLookup | null;
  dataKey: string;
  active: boolean;
}) {
  const api = usePickLeagueData();
  const [attempt, setAttempt] = useState(0);
  const [first, setFirst] = useState<{
    attempt: number;
    result: ApiResult<HistoryRanksResponse>;
  } | null>(null);

  useEffect(() => {
    const read = api.getRankedHistoryRanks;
    if (!read) return;
    let alive = true;
    void read(player).then((result) => {
      if (alive) setFirst({ attempt, result });
    });
    return () => {
      alive = false;
    };
  }, [api, player, attempt]);

  const result = first?.attempt === attempt ? first.result : null;
  const handed = useFirstAnswer(api, result?.ok ? result.data : null);
  if (!result) return <HistorySkeleton player={player} />;
  if (!result.ok) {
    return historyStateOf(result) === 'not-using' ? (
      <NotUsingPickLeague player={player} />
    ) : (
      <HistoryError message={result.message} onRetry={() => setAttempt((n) => n + 1)} />
    );
  }
  return (
    <PickLeagueDataProvider value={handed}>
      <RankedHistoryPage
        // Riot's spelling of the Riot ID, whatever case the link used.
        player={result.data.player}
        lookup={lookup}
        dataKey={dataKey}
        active={active}
        own={false}
      />
    </PickLeagueDataProvider>
  );
}

/**
 * The host's calls, the next rank cards read answered from `ranks` once (later ones, the view's
 * polls and refreshes, are asked). A new answer (a retry) is handed over once again.
 */
function useFirstAnswer(api: PickLeagueData, ranks: HistoryRanksResponse | null): PickLeagueData {
  const handedFor = useRef<HistoryRanksResponse | null>(null);
  const pending = useRef<HistoryRanksResponse | null>(null);
  if (ranks !== handedFor.current) {
    handedFor.current = ranks;
    pending.current = ranks;
  }
  return useMemo<PickLeagueData>(
    () => ({
      ...api,
      getRankedHistoryRanks: (p) => {
        const first = pending.current;
        pending.current = null;
        if (first) return Promise.resolve({ ok: true, data: first });
        return api.getRankedHistoryRanks
          ? api.getRankedHistoryRanks(p)
          : Promise.resolve({ ok: false, code: null, message: 'Not available' });
      },
    }),
    [api],
  );
}

/** A centred block under the search: the states without a history to show. */
function Centered({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section
      aria-label={label}
      className="relative grid min-h-0 flex-1 place-items-center overflow-y-auto p-6"
    >
      <div className="flex max-w-md min-w-0 flex-col items-center gap-3 text-center">
        {children}
      </div>
    </section>
  );
}

function SearchIntro() {
  return (
    <Centered label="Ranked history">
      <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
        Ranked history
      </span>
      <p className="text-lg font-semibold text-balance">Look up a PickLeague player</p>
      <p className="text-sm text-balance text-muted-foreground">
        Enter a Riot ID to see the rank, LP graph and ranked games of a player who uses the
        PickLeague desktop app.
      </p>
    </Centered>
  );
}

/** The player has no history: they never opened the desktop app's History tab. */
export function NotUsingPickLeague({ player }: { player: HistoryPlayer }) {
  return (
    <Centered label="Not using PickLeague">
      <Image
        // Served as shipped: a small webp, twice the size shown for sharp high-DPI screens.
        unoptimized
        src={EMOTE.src}
        width={EMOTE.size}
        height={EMOTE.size}
        alt={'A puzzled Naafiri under a question mark, League\'s "What Just Happened?" emote'}
        className="size-40 object-contain"
      />
      <p className="text-xl font-semibold text-balance">
        Not using PickLeague yet? Download it{' '}
        <a
          href={DOWNLOAD_URL}
          aria-label="Download PickLeague here"
          target="_blank"
          rel="noreferrer"
          className="text-primary underline underline-offset-4 hover:text-primary/80 focus-visible:outline-2 focus-visible:outline-ring"
        >
          here
        </a>
        !
      </p>
      <p className="text-sm text-balance text-muted-foreground [overflow-wrap:anywhere]">
        PickLeague shows the ranked history of players who use the desktop app.{' '}
        <span className="text-foreground">{riotIdText(player)}</span> has not opened it yet.
      </p>
    </Centered>
  );
}

export function HistoryError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Centered label="Ranked history unavailable">
      <p className="text-lg font-semibold">Ranked history unavailable</p>
      <p className="text-sm text-balance text-muted-foreground">{message}</p>
      <Button variant="outline" size="sm" className="mt-1 h-8" onClick={onRetry}>
        Try again
      </Button>
    </Centered>
  );
}

/**
 * The first read in flight: the shared view's frame (name, rank cards beside or above the games)
 * in grey, so the page does not jump when it lands.
 */
function HistorySkeleton({ player }: { player: HistoryPlayer }) {
  return (
    <div
      aria-busy="true"
      className="@container/page relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <span className="sr-only">Loading the ranked history…</span>
      <header className="flex items-baseline gap-x-2 px-4 pt-3">
        <h1 className="truncate text-lg font-semibold">
          {player.gameName}
          <span className="text-muted-foreground"> #{player.tagLine}</span>
        </h1>
        <span className="text-xs text-muted-foreground">{player.platform}</span>
      </header>
      <div className="flex min-w-0 flex-col gap-3 p-3 @min-[880px]/page:flex-row @min-[880px]/page:items-start">
        <div className="grid grid-cols-2 gap-3 @min-[880px]/page:flex @min-[880px]/page:w-72 @min-[880px]/page:shrink-0 @min-[880px]/page:flex-col">
          <Skeleton className="h-72" />
          <Skeleton className="h-72" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Skeleton className="h-8" />
          {[0, 1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      </div>
    </div>
  );
}
