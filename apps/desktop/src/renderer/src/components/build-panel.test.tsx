import { expect, test } from 'bun:test';
import type { BuildResponse } from '@pick-league/shared';
import { choiceOf, chooseShard } from '@pick-league/ui/lib/rune-draft';
import { applyChoiceOf } from './build-panel';

const build = {
  runes: {
    primaryTreeId: 8000,
    secondaryTreeId: 8400,
    runeIds: [8010, 9111, 9104, 8299, 8444, 8242],
    statShardIds: [5008, 5008, 5011],
    selectedPerkIds: [8010, 9111, 9104, 8299, 8444, 8242, 5008, 5008, 5011],
    games: 1000,
    winRate: 0.5,
    reasons: [],
  },
  summonerSpells: { spellIds: [4, 14], games: 1000, winRate: 0.5, reasons: [] },
} as unknown as BuildResponse;

test('a manual apply sends only what the user changed', () => {
  const choice = choiceOf(build);
  expect(applyChoiceOf(null, build)).toEqual({});
  expect(applyChoiceOf(choice, build)).toEqual({});
  // Same pair in the other D/F order: nothing to override.
  expect(applyChoiceOf({ ...choice, spellIds: [14, 4] }, build)).toEqual({});
  expect(applyChoiceOf({ ...choice, spellIds: [4, 3] }, build)).toEqual({ spellIds: [4, 3] });
  expect(applyChoiceOf({ ...choice, runes: chooseShard(choice.runes, 2, 5013) }, build)).toEqual({
    runes: {
      primaryTreeId: 8000,
      secondaryTreeId: 8400,
      selectedPerkIds: [8010, 9111, 9104, 8299, 8444, 8242, 5008, 5008, 5013],
    },
  });
});
