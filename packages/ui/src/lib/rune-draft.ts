import type { KeystoneOption, RunePageOptions, RunesRecommendation } from '@pick-league/shared';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';

/**
 * A rune page being edited, slot by slot like the League client: a keystone and one rune per
 * minor row of its tree, a secondary tree with two runes of different rows (the oldest choice goes
 * when a third row is picked), one stat shard per row.
 */
export interface RuneDraft {
  primaryTreeId: number;
  keystoneId: number;
  /** Primary minor runes of rows 1, 2, 3. */
  minorIds: number[];
  secondaryTreeId: number;
  /** Two runes, oldest choice first. */
  secondaryIds: number[];
  /** Offense, flex, defense. */
  shardIds: number[];
}

/** The page a build recommends, as a draft. */
export function draftOf(r: RunesRecommendation): RuneDraft {
  const [keystoneId = 0, m1 = 0, m2 = 0, m3 = 0, s1 = 0, s2 = 0] = r.runeIds;
  return {
    primaryTreeId: r.primaryTreeId,
    keystoneId,
    minorIds: [m1, m2, m3],
    secondaryTreeId: r.secondaryTreeId,
    secondaryIds: [s1, s2],
    shardIds: [...r.statShardIds],
  };
}

/** LCU page fields: `selectedPerkIds` = keystone, 3 primary, 2 secondary, 3 shards. */
export function draftPerks(d: RuneDraft): {
  primaryTreeId: number;
  secondaryTreeId: number;
  selectedPerkIds: number[];
} {
  return {
    primaryTreeId: d.primaryTreeId,
    secondaryTreeId: d.secondaryTreeId,
    selectedPerkIds: [d.keystoneId, ...d.minorIds, ...d.secondaryIds, ...d.shardIds],
  };
}

/** Every slot filled: the page can be written to the client. */
export function draftComplete(d: RuneDraft): boolean {
  const perks = draftPerks(d).selectedPerkIds;
  return perks.length === 9 && perks.every((id) => id > 0) && d.primaryTreeId !== d.secondaryTreeId;
}

/** Same runes and shards (the secondary runes in any order). */
export function sameDraft(a: RuneDraft, b: RuneDraft): boolean {
  const pair = (ids: number[]) => [...ids].sort((x, y) => x - y).join(',');
  return (
    a.primaryTreeId === b.primaryTreeId &&
    a.keystoneId === b.keystoneId &&
    a.minorIds.join(',') === b.minorIds.join(',') &&
    a.secondaryTreeId === b.secondaryTreeId &&
    pair(a.secondaryIds) === pair(b.secondaryIds) &&
    a.shardIds.join(',') === b.shardIds.join(',')
  );
}

const keystoneOf = (options: RunePageOptions | undefined, id: number) =>
  options?.keystones.find((k) => k.id === id);

/** The two most taken runes of a secondary tree from different rows, else its first two rows'. */
function secondaryPick(
  treeId: number,
  keystone: KeystoneOption | undefined,
  lookup: StaticLookup,
): number[] {
  const rowOf = (id: number) => lookup.rune(id)?.row ?? 0;
  const taken = [...(keystone?.secondaryTrees.find((t) => t.id === treeId)?.runes ?? [])].sort(
    (a, b) => b.share - a.share,
  );
  const [first] = taken;
  const second = taken.find((r) => first && rowOf(r.id) !== rowOf(first.id));
  if (first && second) return [first.id, second.id];
  const rows = lookup.treeRows(treeId);
  return [rows[1]?.[0]?.id ?? 0, rows[2]?.[0]?.id ?? 0];
}

/**
 * A keystone chosen: the page recommended with it when there is one, else the current minor
 * runes when the tree stays (each tree's first rune per row otherwise) and a secondary tree other
 * than the new primary one.
 */
export function chooseKeystone(
  d: RuneDraft,
  keystoneId: number,
  options: RunePageOptions | undefined,
  lookup: StaticLookup,
): RuneDraft {
  const treeId = lookup.rune(keystoneId)?.treeId ?? d.primaryTreeId;
  const option = keystoneOf(options, keystoneId);
  if (option) {
    const [m1 = 0, m2 = 0, m3 = 0, s1 = 0, s2 = 0] = option.page.runeIds;
    return {
      ...d,
      primaryTreeId: option.primaryTreeId,
      keystoneId,
      minorIds: [m1, m2, m3],
      secondaryTreeId: option.page.secondaryTreeId,
      secondaryIds: [s1, s2],
    };
  }
  const rows = lookup.treeRows(treeId);
  const minorIds =
    treeId === d.primaryTreeId ? d.minorIds : [1, 2, 3].map((row) => rows[row]?.[0]?.id ?? 0);
  if (d.secondaryTreeId !== treeId) return { ...d, primaryTreeId: treeId, keystoneId, minorIds };
  const secondaryTreeId = lookup.trees.find((t) => t.id !== treeId)?.id ?? 0;
  return {
    ...d,
    primaryTreeId: treeId,
    keystoneId,
    minorIds,
    secondaryTreeId,
    secondaryIds: secondaryPick(secondaryTreeId, undefined, lookup),
  };
}

/** A primary tree chosen: its best keystone (most taken with data, else its first). */
export function choosePrimaryTree(
  d: RuneDraft,
  treeId: number,
  options: RunePageOptions | undefined,
  lookup: StaticLookup,
): RuneDraft {
  if (treeId === d.primaryTreeId) return d;
  const best = [...(options?.keystones ?? [])]
    .filter((k) => k.primaryTreeId === treeId)
    .sort((a, b) => b.share - a.share)[0];
  const keystoneId = best?.id ?? lookup.treeRows(treeId)[0]?.[0]?.id ?? 0;
  return chooseKeystone(d, keystoneId, options, lookup);
}

export function chooseMinor(d: RuneDraft, runeId: number, lookup: StaticLookup): RuneDraft {
  const row = lookup.rune(runeId)?.row ?? 0;
  if (row < 1 || row > 3) return d;
  const minorIds = [...d.minorIds];
  minorIds[row - 1] = runeId;
  return { ...d, minorIds };
}

export function chooseSecondaryTree(
  d: RuneDraft,
  treeId: number,
  options: RunePageOptions | undefined,
  lookup: StaticLookup,
): RuneDraft {
  if (treeId === d.primaryTreeId || treeId === d.secondaryTreeId) return d;
  return {
    ...d,
    secondaryTreeId: treeId,
    secondaryIds: secondaryPick(treeId, keystoneOf(options, d.keystoneId), lookup),
  };
}

/**
 * A secondary rune chosen: it replaces the chosen rune of its row, else the oldest of the two
 * (the League client's rule). Its keystone row cannot be taken.
 */
export function chooseSecondaryRune(d: RuneDraft, runeId: number, lookup: StaticLookup): RuneDraft {
  const rowOf = (id: number) => lookup.rune(id)?.row ?? 0;
  const row = rowOf(runeId);
  if (row < 1 || d.secondaryIds.includes(runeId)) return d;
  const kept = d.secondaryIds.filter((id) => rowOf(id) !== row);
  const secondaryIds =
    kept.length < d.secondaryIds.length ? [...kept, runeId] : [...d.secondaryIds.slice(1), runeId];
  return { ...d, secondaryIds };
}

export function chooseShard(d: RuneDraft, row: number, shardId: number): RuneDraft {
  const shardIds = [...d.shardIds];
  shardIds[row] = shardId;
  return { ...d, shardIds };
}

/** What the user picks on a build's page before applying it: runes and summoner spells. */
export interface BuildChoice {
  runes: RuneDraft;
  spellIds: [number, number];
}

/** The build's own recommendation, as a choice. */
export function choiceOf(build: {
  runes: RunesRecommendation;
  summonerSpells: { spellIds: [number, number] };
}): BuildChoice {
  return { runes: draftOf(build.runes), spellIds: [...build.summonerSpells.spellIds] };
}

const pair = (ids: readonly number[]) => [...ids].sort((a, b) => a - b).join(',');

/** Differs from what the build recommends (spells in any D/F order). */
export function choiceEdited(
  choice: BuildChoice,
  build: { runes: RunesRecommendation; summonerSpells: { spellIds: [number, number] } },
): { runes: boolean; spells: boolean } {
  return {
    runes: !sameDraft(choice.runes, draftOf(build.runes)),
    spells: pair(choice.spellIds) !== pair(build.summonerSpells.spellIds),
  };
}
