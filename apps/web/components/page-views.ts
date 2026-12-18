'use client';

import type { WebPage } from '@pick-league/shared';
import { useEffect, useRef } from 'react';

/**
 * Tells the server once per page view which view is shown: when the app opens, then at each
 * navigation to another view. Only the view name goes out (never the path, which may hold a
 * Riot ID); fire-and-forget, a failure is ignored.
 */
export function usePageViews(view: WebPage, record: (page: WebPage) => Promise<unknown>): void {
  const recordRef = useRef(record);
  recordRef.current = record;
  useEffect(() => {
    recordRef.current(view).catch(() => {});
  }, [view]);
}
