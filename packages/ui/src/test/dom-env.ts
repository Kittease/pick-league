/**
 * The DOM component tests run in, installed by `preload.ts` before any module loads: React and
 * ui-sdk read browser globals when they load. Keep it free of React imports.
 */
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
