import { afterEach, expect, test } from 'bun:test';
import type { WebPage } from '@pick-league/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { usePageViews } from './page-views';

// Set by the DOM preload (`packages/ui/src/test/dom-env.ts`, outside this package's typecheck).
declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

function Shell({ view, record }: { view: WebPage; record: (page: WebPage) => Promise<void> }) {
  usePageViews(view, record);
  return null;
}

test('one page view on mount, one per change of view, none for a re-render', async () => {
  const views: WebPage[] = [];
  const record = async (page: WebPage) => {
    views.push(page);
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(<Shell view="tierlist" record={record} />));
  await act(async () => root?.render(<Shell view="tierlist" record={record} />));
  await act(async () => root?.render(<Shell view="history" record={record} />));
  // Another player's history is the same view: not a new page view.
  await act(async () => root?.render(<Shell view="history" record={async (p) => record(p)} />));
  await act(async () => root?.render(<Shell view="draft" record={record} />));
  // An address that is no page counts under its own name, not as the tier list.
  await act(async () => root?.render(<Shell view="not-found" record={record} />));
  expect(views).toEqual(['tierlist', 'history', 'draft', 'not-found']);
});

test('a failing record is ignored', async () => {
  let calls = 0;
  const failing = async () => {
    calls++;
    throw new Error('offline');
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(<Shell view="patches" record={failing} />));
  expect(calls).toBe(1);
});
