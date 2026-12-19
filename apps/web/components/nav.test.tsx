import { afterEach, describe, expect, test } from 'bun:test';
import { page } from '@pick-league/ui/test/dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { type ShellView, ViewNav, viewOf } from './nav';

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

/**
 * Renders, then lets Next's links settle inside `act`: without IntersectionObserver in the test
 * DOM, a mounted link marks itself visible from a timer.
 */
async function show(node: ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(node));
  await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
}

describe('viewOf', () => {
  test('each page, with or without a trailing slash', () => {
    const pages: [string, ShellView][] = [
      ['/', 'tierlist'],
      ['/draft', 'draft'],
      ['/patch-notes', 'patches'],
      ['/history', 'history'],
    ];
    for (const [path, view] of pages) {
      expect(viewOf(path)).toBe(view);
      expect(viewOf(`${path.replace(/\/$/, '')}/`)).toBe(view);
    }
  });

  test("every link under /history is the history's, a player's page or not", () => {
    expect(viewOf('/history/EUW1/Fake%20Me/TEST')).toBe('history');
    expect(viewOf('/history/EUW1/Fake%20Me/TEST/')).toBe('history');
    expect(viewOf('/history/x')).toBe('history');
  });

  test('any other path is a 404', () => {
    expect(viewOf('/nope')).toBe('not-found');
    expect(viewOf('/draft/extra')).toBe('not-found');
    expect(viewOf('/tierlist')).toBe('not-found');
    expect(viewOf('/historyx')).toBe('not-found');
  });
});

describe('ViewNav', () => {
  async function nav(view: ShellView) {
    await show(<ViewNav view={view} />);
    return page()
      .getAllByRole('link')
      .filter((link) => link.getAttribute('aria-current') === 'page')
      .map((link) => link.textContent);
  }

  test("marks the shown view's item as the current page", async () => {
    expect(await nav('patches')).toEqual(['Patches']);
  });

  test('marks no item on a 404', async () => {
    expect(await nav('not-found')).toEqual([]);
    expect(page().getAllByRole('link')).toHaveLength(4);
  });
});
