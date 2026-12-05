import { isMacPlatform, type Shortcut, shortcutOf } from '@pick-league/ui/lib/shortcuts';
import { useEffect, useRef } from 'react';

/**
 * Open ui-sdk popups (select lists, popovers, hover cards, sheets, dialogs) sit in the top layer
 * with `data-open` and handle Escape themselves. The toast region is always there and doesn't.
 */
const OPEN_POPUP = ':is([popover][data-open], dialog[open]):not([data-slot="toast-region"])';

function popupOpen(): boolean {
  return document.querySelector(OPEN_POPUP) !== null;
}

export const IS_MAC = isMacPlatform(
  typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent,
);

/**
 * App-wide shortcuts. `onShortcut` returns true when it used the key (its default action is
 * then prevented). Nothing happens while a popup is open: whether one is open is read
 * before any handler runs (capture), and a key a handler already used (a popup closing calls
 * `preventDefault`) is skipped.
 */
export function useShortcuts(onShortcut: (shortcut: Shortcut) => boolean) {
  const handler = useRef(onShortcut);
  handler.current = onShortcut;
  useEffect(() => {
    const blocked = new WeakSet<KeyboardEvent>();
    const capture = (e: KeyboardEvent) => {
      if (popupOpen()) blocked.add(e);
    };
    const bubble = (e: KeyboardEvent) => {
      if (blocked.has(e)) return;
      const shortcut = shortcutOf(e, IS_MAC);
      if (shortcut && handler.current(shortcut)) e.preventDefault();
    };
    window.addEventListener('keydown', capture, true);
    window.addEventListener('keydown', bubble);
    return () => {
      window.removeEventListener('keydown', capture, true);
      window.removeEventListener('keydown', bubble);
    };
  }, []);
}
