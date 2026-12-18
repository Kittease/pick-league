import type { Metadata } from 'next';
import { parseHistoryPath } from '@/lib/history-path';

type Params = Promise<{ segments: string[] }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { segments } = await params;
  const [platform, gameName, tagLine] = segments;
  const player =
    segments.length === 3 && platform && gameName && tagLine
      ? parseHistoryPath(platform, gameName, tagLine)
      : null;
  return {
    title: player ? `${player.gameName}#${player.tagLine} · Ranked history` : 'Ranked history',
    // Reachable by whoever has the link, not offered to search engines.
    robots: { index: false },
  };
}

/**
 * Everything under `/history`: a player's ranked history (`/history/EUW1/Fake%20Me/TEST`, the
 * API's path), or a link that names no one, which shows the search with an error rather than a
 * 404. Rendered by the root layout's shell, which reads the player from the URL.
 */
export default function PlayerHistoryRoute() {
  return null;
}
