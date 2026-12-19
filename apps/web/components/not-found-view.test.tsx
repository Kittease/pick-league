import { afterEach, expect, test } from 'bun:test';
import { page } from '@pick-league/ui/test/dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NotFoundView } from './not-found-view';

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

test('says there is no page here, with the emote and a way back to the tier list', async () => {
  await show(<NotFoundView />);
  expect(page().getByRole('region', { name: 'Page not found' })).toBeTruthy();
  expect(page().getByRole('heading', { name: 'Does not compute' })).toBeTruthy();
  expect(document.body.textContent).toContain('404');
  expect(document.body.textContent).toContain('There is no page at this address.');
  expect(page().getByRole('img').getAttribute('alt')).toMatch(/blitzcrank/i);
  const back = page().getByRole('link', { name: 'Back to the tier list' });
  expect(back.getAttribute('href')).toBe('/');
});
