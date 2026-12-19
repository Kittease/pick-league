'use client';

import type { StaticDataResponse, TierListResponse, WebPage } from '@pick-league/shared';
import { AgentBridge } from '@pick-league/ui/components/agent-bridge';
import { createStaticLookup } from '@pick-league/ui/lib/static-lookup';
import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ServerStatus } from '@/app/actions';
import { type DataActions, DataProvider } from './data';
import { ViewNav, viewOf } from './nav';
import { NotFoundView } from './not-found-view';
import { usePageViews } from './page-views';
import { StatusHeader } from './status-header';

/** Header status refresh, as the desktop polls `GET /stats/status`. */
const STATUS_POLL_MS = 60_000;

const Views = dynamic(() => import('./views'), {
  ssr: false,
  loading: () => <div className="flex-1" />,
});

const noSubscribe = () => () => {};

/** True once rendered in the browser (false in the server's HTML and while hydrating). */
function useInBrowser(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/** Header status, refreshed every minute while the page is visible. */
function useServerStatus(initial: ServerStatus, poll: () => Promise<ServerStatus>): ServerStatus {
  const [status, setStatus] = useState(initial);
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      void poll().then(
        (s) => alive && setStatus(s),
        () => {},
      );
    };
    const timer = setInterval(refresh, STATUS_POLL_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [poll]);
  return status;
}

/**
 * The app around the routes' views: header, navigation, the shared views and their data
 * (Server Actions), or the 404 for an address that is no page (`app/not-found.tsx`). Rendered once
 * by the root layout, so the views stay mounted across routes.
 */
export function AppShell({
  staticData,
  initialStatus,
  initialTierList,
  actions,
  getServerStatus,
  recordVisit,
}: {
  staticData: StaticDataResponse | null;
  initialStatus: ServerStatus;
  initialTierList: TierListResponse | null;
  actions: DataActions;
  getServerStatus: () => Promise<ServerStatus>;
  /** Counts a page view (the view name only). */
  recordVisit: (page: WebPage) => Promise<void>;
}) {
  const pathname = usePathname();
  const view = viewOf(pathname);
  usePageViews(view, recordVisit);
  const live = useInBrowser();
  const status = useServerStatus(initialStatus, getServerStatus);
  const lookup = useMemo(() => (staticData ? createStaticLookup(staticData) : null), [staticData]);
  // A new patch or stats refresh drops the views' cached answers.
  const dataKey = `${status.health?.latestPatch ?? ''}|${status.stats?.lastRefreshedAt ?? ''}|${status.health !== null}`;

  return (
    <DataProvider actions={actions} initialTierList={initialTierList}>
      <StatusHeader status={status} live={live} />
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <ViewNav view={view} />
        <main className="flex min-h-0 min-w-0 flex-1">
          {/* The 404 is in the server's HTML, unlike the views, which render in the browser only. */}
          {view === 'not-found' ? (
            <NotFoundView />
          ) : (
            <Views view={view} pathname={pathname} lookup={lookup} dataKey={dataKey} />
          )}
        </main>
      </div>
      <AgentBridge />
    </DataProvider>
  );
}
