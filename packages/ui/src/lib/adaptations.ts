import type { ChoiceAdaptation } from '@pick-league/shared';

/**
 * The adaptation lines a row shows without opening its details: the clearest one, then the
 * clearest one of each other lane opponent (the bot lane has two: both are said when both
 * matter). The others (more team profiles) stay in the details.
 */
export function visibleAdaptations(
  adaptations: readonly ChoiceAdaptation[] | undefined,
): ChoiceAdaptation[] {
  const [first, ...rest] = adaptations ?? [];
  if (!first) return [];
  const opponents = new Set(first.championId === undefined ? [] : [first.championId]);
  const shown = [first];
  for (const x of rest) {
    if (x.kind !== 'matchup' || x.championId === undefined || opponents.has(x.championId)) continue;
    opponents.add(x.championId);
    shown.push(x);
  }
  return shown;
}
