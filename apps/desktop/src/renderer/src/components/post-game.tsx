import type { HistoryGame } from '@pick-league/shared';
import { GameCard } from '@pick-league/ui/components/ranked-history';
import { useEffect, useState } from 'react';
import type { AppState } from '../../../core/app-state.ts';
import type { StaticLookup } from '../hooks/use-app';

/** The server lists a finished game a few minutes after it; asked again this often… */
export const POST_GAME_POLL_MS = 20_000;
/** …for at most this long after the game ended. */
export const POST_GAME_POLL_MAX_MS = 10 * 60_000;

/**
 * The game just played, from the ranked history once the server lists it: the first page is asked
 * when the game ends, then every `pollMs` until the game is in it, for at most `maxMs` after the
 * game ended. Null until then, and for good when it never shows up.
 */
export function usePostGame(
  lastGame: AppState['lastGame'],
  pollMs = POST_GAME_POLL_MS,
  maxMs = POST_GAME_POLL_MAX_MS,
): HistoryGame | null {
  const [found, setFound] = useState<HistoryGame | null>(null);
  const key = lastGame ? `${lastGame.matchId}|${lastGame.endedAt}` : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the game asked for
  useEffect(() => {
    setFound(null);
    if (!lastGame) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = async () => {
      const r = await window.pickleague.getRankedHistory?.(lastGame.player, { queue: 'all' });
      if (stopped) return;
      const game = r?.ok ? r.data.games.find((g) => g.matchId === lastGame.matchId) : undefined;
      if (game) {
        setFound(game);
        return;
      }
      if (Date.now() + pollMs - lastGame.endedAt > maxMs) return;
      timer = setTimeout(() => void ask(), pollMs);
    };
    void ask();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, pollMs, maxMs]);
  return found;
}

/** The game just played, expanded, as the History view shows it. */
export function PostGame({ game, lookup }: { game: HistoryGame; lookup: StaticLookup | null }) {
  return (
    <section aria-label="Your last game" className="flex w-full min-w-0 flex-col gap-2">
      <h2 className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
        Your last game
      </h2>
      <GameCard game={game} lookup={lookup} defaultOpen />
    </section>
  );
}
