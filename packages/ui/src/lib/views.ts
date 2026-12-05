/**
 * Main views of the window: champion select (or the screen waiting for it), the tier list, the
 * draft planner, the patch notes and the ranked history.
 */
export type View = 'select' | 'tierlist' | 'draft' | 'patches' | 'history';

/** Views only a champion select starting leaves (its end keeps them). */
const STAYING_VIEWS: readonly View[] = ['draft', 'patches', 'history'];

/**
 * View after a champion select starts or ends, or `view` unchanged. The app only moves on these
 * two edges: a champion select starting shows it (unless the user is reading a champion in the
 * tier list: `busy`), its end shows the tier list — or the ranked history when it ends a game
 * the history will list (`gameEnded`), to show that game — except from the draft planner, the
 * patch notes and the ranked history, which only a champion select starting leaves. The history
 * only replaces the champion select view itself: a user who went elsewhere stays there. In
 * between, the view stays wherever the user put it (nav, Escape), so leaving a running champion
 * select is never undone until the next one starts.
 */
export function autoView(
  view: View,
  change: { wasInSelect: boolean; inSelect: boolean; busy: boolean; gameEnded?: boolean },
): View {
  const { wasInSelect, inSelect, busy, gameEnded = false } = change;
  if (inSelect === wasInSelect) return view;
  if (!inSelect) {
    if (view === 'select' && gameEnded) return 'history';
    return STAYING_VIEWS.includes(view) ? view : 'tierlist';
  }
  return view === 'tierlist' && busy ? view : 'select';
}
