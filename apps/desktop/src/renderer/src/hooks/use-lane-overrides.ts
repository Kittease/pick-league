import { useCallback, useState } from 'react';
import type { LaneOverrides } from '../../../core/lanes.ts';

const NONE: LaneOverrides = {};

// Outside React so the rows the user fixed survive a trip to the other views; only the last
// game is kept.
let saved: { gameId: number; overrides: LaneOverrides } | null = null;

/** The roles the user set on the in-game board, kept per game id. */
export function useLaneOverrides(gameId: number): [LaneOverrides, (next: LaneOverrides) => void] {
  const [, rerender] = useState(0);
  const overrides = saved?.gameId === gameId ? saved.overrides : NONE;
  const set = useCallback(
    (next: LaneOverrides) => {
      saved = { gameId, overrides: next };
      rerender((n) => n + 1);
    },
    [gameId],
  );
  return [overrides, set];
}
