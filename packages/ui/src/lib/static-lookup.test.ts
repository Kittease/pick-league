import { describe, expect, test } from 'bun:test';
import { RUNES, runeLookup } from '@pick-league/ui/test/runes';

describe('createStaticLookup', () => {
  const lookup = runeLookup();

  test("lists the rune trees in the client's order", () => {
    expect(lookup.trees.map((t) => t.id)).toEqual([8000, 8100, 8200, 8400, 8300]);
  });

  test('lays each row out as the client does, not by id', () => {
    expect(lookup.treeRows(8300).map((row) => row.map((r) => r.id))).toEqual(RUNES[8300] ?? []);
    expect(lookup.treeRows(8200)[3]?.map((r) => r.id)).toEqual([8237, 8232, 8236]);
  });
});
