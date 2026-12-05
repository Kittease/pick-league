/**
 * DOM for component tests. Make `import '@pick-league/ui/test/dom';` the first line of each
 * `*.test.tsx`: ui-sdk reads browser globals when it loads, so a component imported before this
 * file breaks focus handling without an error. Run tests with `bun test --isolate`
 * (`bun run test`) so every file gets its own globals and this DOM never reaches other files.
 */
import { afterEach } from 'bun:test';
import { cleanup, within } from '@testing-library/react';
import type { AgentStep, createAgent } from '@ui-sdk/react/agent';
import globalJsdom from 'global-jsdom';

globalJsdom('<!doctype html><html lang="en"><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});

// Bun has its own event classes and global-jsdom keeps globals that exist: jsdom elements then
// reject the events ui-sdk dispatches.
const g = globalThis as unknown as Record<string, unknown>;
const jsdomWindow = window as unknown as Record<string, unknown>;
const EVENT_CLASSES = [
  'Event',
  'CustomEvent',
  'EventTarget',
  'AbortController',
  'AbortSignal',
] as const;
for (const name of EVENT_CLASSES) g[name] = jsdomWindow[name];

declare global {
  var __UI_SDK_STRICT__: boolean | undefined;
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.__UI_SDK_STRICT__ = true;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom gaps ui-sdk needs (see the ui-sdk testing docs).
HTMLElement.prototype.showPopover = () => {};
HTMLElement.prototype.hidePopover = () => {};
Element.prototype.getAnimations = () => [];
Element.prototype.scrollIntoView = () => {};
Element.prototype.checkVisibility = () => true;
Element.prototype.getClientRects = () => [] as unknown as DOMRectList;
document.elementFromPoint = () => null;
document.elementsFromPoint = () => [];
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
document.head.append(
  Object.assign(document.createElement('style'), {
    textContent: '[popover] { display: block !important }',
  }),
);

afterEach(cleanup);

/** Testing Library queries on the page (`screen` binds to `document` before this file runs). */
export function page() {
  return within(document.body);
}

/**
 * Runs agent steps as in a browser. Inside React's `act` scope, renders wait for the scope to end,
 * so the agent would check a controlled value before the app's state update reaches the DOM.
 */
export async function runAgent(agent: ReturnType<typeof createAgent>, steps: AgentStep[]) {
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const result = await agent.act({ steps });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return result;
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  }
}
