import { autoView, type View } from '@pick-league/ui/lib/views';
import { TabsList, TabsTab } from '@ui-sdk/react/tabs';
import {
  HistoryIcon,
  LayoutGridIcon,
  ListOrderedIcon,
  ScrollTextIcon,
  SwordsIcon,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

export type { View };

/**
 * Current view, moved by the app only when a champion select starts or ends (see `autoView`):
 * champion select as soon as one starts — unless the user is looking at a champion in the tier
 * list (`setBusy(true)`): then the nav only shows a live dot and the user switches when ready —
 * and when it ends (after the game it led to) back to the tier list, or to the ranked history
 * when `finishedGame` (the key of the game just played, null when none) is new, unless the user
 * left the champion select view. Each finished game moves it once. Leaving it in between (nav,
 * Escape) is not undone.
 */
export function useAutoView(inSelect: boolean, finishedGame: string | null = null) {
  const [view, setView] = useState<View>(inSelect ? 'select' : 'tierlist');
  const busy = useRef(false);
  const prev = useRef(inSelect);
  const finished = useRef(finishedGame);
  finished.current = finishedGame;
  const shown = useRef<string | null>(null);
  useEffect(() => {
    const game = finished.current;
    const gameEnded = !inSelect && game !== null && game !== shown.current;
    const change = { wasInSelect: prev.current, inSelect, busy: busy.current, gameEnded };
    if (prev.current && gameEnded) shown.current = game;
    prev.current = inSelect;
    setView((v) => autoView(v, change));
  }, [inSelect]);
  const setBusy = useCallback((b: boolean) => {
    busy.current = b;
  }, []);
  return { view, setView, setBusy };
}

const ITEMS: { view: View; label: string; Icon: typeof SwordsIcon }[] = [
  { view: 'select', label: 'Champ select', Icon: SwordsIcon },
  { view: 'tierlist', label: 'Tier list', Icon: ListOrderedIcon },
  { view: 'draft', label: 'Draft', Icon: LayoutGridIcon },
  { view: 'patches', label: 'Patches', Icon: ScrollTextIcon },
  { view: 'history', label: 'History', Icon: HistoryIcon },
];

/**
 * Slim left rail switching between the champion select view, the tier list, the draft planner, the
 * patch notes and the ranked history: the tab list of the app's `Tabs`, whose panels hold the views.
 */
export function ViewNav({
  liveSelect,
  inGame,
}: {
  /** Champion select is running (or its game): a dot on its item. */
  liveSelect: boolean;
  inGame: boolean;
}) {
  return (
    <TabsList
      aria-label="Views"
      className="flex w-14 shrink-0 flex-col border-r border-border py-1"
    >
      {ITEMS.map(({ view: v, label, Icon }) => (
        <TabsTab
          key={v}
          value={v}
          className="relative flex flex-col items-center gap-1 px-0.5 py-2.5 text-[9px] font-semibold tracking-wide text-muted-foreground uppercase outline-none hover:text-foreground focus-visible:text-foreground data-[selected]:bg-card data-[selected]:text-foreground data-[selected]:shadow-[inset_2px_0_0_var(--primary)]"
        >
          <Icon className="size-4" aria-hidden="true" />
          <span className="leading-tight">{label}</span>
          {v === 'select' && liveSelect && (
            <span
              title={inGame ? 'Game in progress' : 'Champion select in progress'}
              className="absolute top-2 right-2.5 size-1.5 animate-pulse rounded-full bg-up"
            />
          )}
        </TabsTab>
      ))}
    </TabsList>
  );
}
