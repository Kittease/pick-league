import { expect, test } from 'bun:test';
import type { ChoiceAdaptation } from '@pick-league/shared';
import { visibleAdaptations } from '@pick-league/ui/lib/adaptations';

const vsChampion = (championId: number, share: number): ChoiceAdaptation => ({
  kind: 'matchup',
  label: `Taken in ${share * 100}% of games against champion ${championId}`,
  share,
  otherShare: 0.1,
  games: 1000,
  championId,
});
const vsTeams = (trait: 'TANKY' | 'HIGH_CC', share: number): ChoiceAdaptation => ({
  kind: 'vs_comp',
  label: `Taken in ${share * 100}% of games against ${trait} teams`,
  share,
  otherShare: 0.1,
  games: 5000,
  trait,
});

test('nothing to show without adaptations', () => {
  expect(visibleAdaptations(undefined)).toEqual([]);
  expect(visibleAdaptations([])).toEqual([]);
});

test('the clearest line only, when the others are team profiles', () => {
  const lines = [vsTeams('TANKY', 0.6), vsTeams('HIGH_CC', 0.4)];
  expect(visibleAdaptations(lines)).toEqual([lines[0] as ChoiceAdaptation]);
  const lane = [vsChampion(89, 0.6), vsTeams('HIGH_CC', 0.4)];
  expect(visibleAdaptations(lane)).toEqual([lane[0] as ChoiceAdaptation]);
});

test('bot lane: the second lane opponent is shown too, wherever it comes in the list', () => {
  const leona = vsChampion(89, 0.63);
  const ashe = vsChampion(22, 0.42);
  expect(visibleAdaptations([leona, ashe])).toEqual([leona, ashe]);
  // A team profile first, then both enemy bot laners.
  const tanky = vsTeams('TANKY', 0.7);
  expect(visibleAdaptations([tanky, leona, vsTeams('HIGH_CC', 0.5), ashe])).toEqual([
    tanky,
    leona,
    ashe,
  ]);
});
