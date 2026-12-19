'use client';

import { cn } from '@pick-league/ui/lib/utils';
import { Button } from '@ui-sdk/react/button';
import { HistoryIcon, LayoutGridIcon, ListOrderedIcon, ScrollTextIcon } from 'lucide-react';
import Link from 'next/link';

/** The web app's views, one route each. */
export type WebView = 'tierlist' | 'draft' | 'patches' | 'history';

export const VIEW_HREF: Record<WebView, string> = {
  tierlist: '/',
  draft: '/draft',
  patches: '/patch-notes',
  history: '/history',
};

/** What the shell shows: one of the views, or the 404 for an address that is no page. */
export type ShellView = WebView | 'not-found';

/** The shell's view for a path, matching the app's routes (`app/`): any other path is a 404. */
export function viewOf(pathname: string): ShellView {
  const path = pathname.replace(/\/+$/, '');
  if (path === '') return 'tierlist';
  if (path === VIEW_HREF.draft) return 'draft';
  if (path === VIEW_HREF.patches) return 'patches';
  // The search and every link under it: a player's page (`/history/<platform>/<gameName>/<tagLine>`),
  // or a link that names no one, which the history view answers itself.
  if (path === VIEW_HREF.history || path.startsWith(`${VIEW_HREF.history}/`)) return 'history';
  return 'not-found';
}

const ITEMS: { view: WebView; label: string; Icon: typeof ListOrderedIcon }[] = [
  { view: 'tierlist', label: 'Tier list', Icon: ListOrderedIcon },
  { view: 'draft', label: 'Draft', Icon: LayoutGridIcon },
  { view: 'patches', label: 'Patches', Icon: ScrollTextIcon },
  { view: 'history', label: 'History', Icon: HistoryIcon },
];

/**
 * Switches between the tier list, the draft planner, the patch notes and the ranked history: the desktop's slim left rail from
 * tablet width up, a bottom bar on phones. On a 404 no item is the current one.
 */
export function ViewNav({ view }: { view: ShellView }) {
  return (
    <nav
      aria-label="Views"
      className="order-last flex shrink-0 border-t border-border md:order-first md:w-14 md:flex-col md:border-t-0 md:border-r md:py-1"
    >
      {ITEMS.map(({ view: v, label, Icon }) => {
        const active = v === view;
        return (
          <Button
            key={v}
            render={<Link href={VIEW_HREF[v]} />}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'relative flex flex-1 flex-col items-center gap-1 px-0.5 py-2 text-[9px] font-semibold tracking-wide text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:text-foreground md:flex-none md:py-2.5',
              active &&
                'bg-card text-foreground shadow-[inset_0_2px_0_var(--primary)] md:shadow-[inset_2px_0_0_var(--primary)]',
            )}
          >
            <Icon className="size-4" />
            <span className="leading-tight">{label}</span>
          </Button>
        );
      })}
    </nav>
  );
}
