import type { Metadata } from 'next';
import { parseHistoryPath } from '@/lib/history-path';

type Params = Promise<{ platform: string; riotId: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { platform, riotId } = await params;
  const player = parseHistoryPath(platform, riotId);
  return {
    title: player ? `${player.gameName}#${player.tagLine} · Ranked history` : 'Ranked history',
    // Reachable by whoever has the link, not offered to search engines.
    robots: { index: false },
  };
}

/**
 * A player's ranked history (`/history/euw1/Fake%20Me-TEST`): rendered by the root layout's shell,
 * which reads the player from the URL.
 */
export default function PlayerHistoryRoute() {
  return null;
}
