import { describe, expect, test } from 'bun:test';
import type { KeystoneOption, RunePageOptions, RunesRecommendation } from '@pick-league/shared';
import {
  choiceEdited,
  choiceOf,
  chooseKeystone,
  chooseMinor,
  choosePrimaryTree,
  chooseSecondaryRune,
  chooseSecondaryTree,
  chooseShard,
  draftComplete,
  draftOf,
  draftPerks,
  sameDraft,
} from '@pick-league/ui/lib/rune-draft';
import { runeLookup } from '@pick-league/ui/test/runes';

const cell = (id: number, share: number) => ({
  id,
  games: 1000,
  share,
  winRate: 0.5,
  delta: 0,
  impact: 0,
  confidence: 0.8,
  reasons: [],
});

const keystone = (
  id: number,
  primaryTreeId: number,
  page: KeystoneOption['page'],
  secondary: { id: number; runes: [number, number][] }[] = [],
): KeystoneOption => ({
  ...cell(id, 0.5),
  primaryTreeId,
  minors: [],
  secondaryTrees: secondary.map((t) => ({
    ...cell(t.id, 0.5),
    runes: t.runes.map(([r, share]) => cell(r, share)),
  })),
  page,
});

const OPTIONS: RunePageOptions = {
  keystones: [
    keystone(8010, 8000, { secondaryTreeId: 8400, runeIds: [9111, 9104, 8299, 8444, 8242] }, [
      // Most taken: two runes of row 1, then one of row 2 (picks the first of each row).
      {
        id: 8300,
        runes: [
          [8304, 0.6],
          [8306, 0.5],
          [8345, 0.4],
        ],
      },
    ]),
  ],
  shards: [[], [], []],
};

const RECOMMENDED: RunesRecommendation = {
  primaryTreeId: 8000,
  secondaryTreeId: 8400,
  runeIds: [8010, 9111, 9104, 8299, 8444, 8242],
  statShardIds: [5008, 5008, 5011],
  selectedPerkIds: [8010, 9111, 9104, 8299, 8444, 8242, 5008, 5008, 5011],
  games: 1000,
  winRate: 0.5,
  reasons: [],
  options: OPTIONS,
};

const lookup = runeLookup();
const base = draftOf(RECOMMENDED);

describe('rune draft', () => {
  test('the recommended page as a draft, and back to the LCU perks', () => {
    expect(draftPerks(base)).toEqual({
      primaryTreeId: 8000,
      secondaryTreeId: 8400,
      selectedPerkIds: RECOMMENDED.selectedPerkIds,
    });
    expect(draftComplete(base)).toBe(true);
  });

  test('a keystone with data takes the page recommended with it', () => {
    const d = chooseKeystone({ ...base, minorIds: [9101, 9105, 8014] }, 8010, OPTIONS, lookup);
    expect(d.minorIds).toEqual([9111, 9104, 8299]);
    expect(d.secondaryTreeId).toBe(8400);
  });

  test('a keystone of the secondary tree without data moves the secondary tree away', () => {
    const d = chooseKeystone(base, 8437, OPTIONS, lookup);
    expect(d).toMatchObject({ primaryTreeId: 8400, keystoneId: 8437 });
    expect(d.minorIds).toEqual([8401, 8429, 8242]);
    expect(d.secondaryTreeId).not.toBe(8400);
    expect(draftComplete(d)).toBe(true);
  });

  test('a primary tree takes its keystone with data, else its first one', () => {
    expect(choosePrimaryTree(base, 8000, OPTIONS, lookup)).toBe(base);
    expect(choosePrimaryTree(base, 8300, OPTIONS, lookup).keystoneId).toBe(8351);
  });

  test('one minor rune per row', () => {
    expect(chooseMinor(base, 9105, lookup).minorIds).toEqual([9111, 9105, 8299]);
    expect(chooseMinor(base, 8010, lookup)).toBe(base);
  });

  test('a secondary tree takes its two most taken runes of different rows', () => {
    const d = chooseSecondaryTree(base, 8300, OPTIONS, lookup);
    expect(d.secondaryIds).toEqual([8304, 8345]);
    expect(chooseSecondaryTree(base, 8000, OPTIONS, lookup)).toBe(base);
  });

  test('a secondary rune replaces its row, else the oldest choice', () => {
    // 8444 is row 2, 8242 row 3.
    expect(chooseSecondaryRune(base, 8429, lookup).secondaryIds).toEqual([8242, 8429]);
    expect(chooseSecondaryRune(base, 8446, lookup).secondaryIds).toEqual([8242, 8446]);
    expect(chooseSecondaryRune(base, 8437, lookup)).toBe(base);
  });

  test('shards, sameness and what differs from the recommendation', () => {
    const d = chooseShard(base, 2, 5013);
    expect(d.shardIds).toEqual([5008, 5008, 5013]);
    expect(sameDraft(base, { ...base, secondaryIds: [8242, 8444] })).toBe(true);
    const build = { runes: RECOMMENDED, summonerSpells: { spellIds: [4, 14] as [number, number] } };
    const choice = choiceOf(build);
    expect(choiceEdited(choice, build)).toEqual({ runes: false, spells: false });
    expect(choiceEdited({ runes: d, spellIds: [14, 4] }, build)).toEqual({
      runes: true,
      spells: false,
    });
  });
});
