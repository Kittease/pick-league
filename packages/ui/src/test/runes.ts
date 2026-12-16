import type { StaticDataResponse } from '@pick-league/shared';
import { createStaticLookup, type StaticLookup } from '@pick-league/ui/lib/static-lookup';

/** Rune ids of each tree by row (0 = keystones), each row left to right as in the client. */
export const RUNES: Record<number, number[][]> = {
  8000: [
    [8005, 8008, 8021, 8010],
    [9101, 9111, 8009],
    [9104, 9105, 9103],
    [8014, 8017, 8299],
  ],
  8100: [
    [8112, 8128, 9923],
    [8126, 8139, 8143],
    [8137, 8140, 8141],
    [8135, 8105, 8106],
  ],
  8200: [
    [8214, 8229, 8230, 8992],
    [8224, 8226, 8275],
    [8210, 8234, 8233],
    [8237, 8232, 8236],
  ],
  8400: [
    [8437, 8439, 8465],
    [8446, 8463, 8401],
    [8429, 8444, 8473],
    [8451, 8453, 8242],
  ],
  8300: [
    [8351, 8360, 8369],
    [8306, 8304, 8321],
    [8313, 8352, 8345],
    [8347, 8410, 8316],
  ],
};

const shard = (id: number, name: string) => ({
  id,
  name,
  iconUrl: `https://example.test/${id}.png`,
});

/** A static lookup holding the five trees, their runes and the stat shards (fake names). */
export function runeLookup(): StaticLookup {
  const data: StaticDataResponse = {
    patch: '99.1',
    ddragonVersion: '99.1.1',
    champions: [],
    items: [],
    runeTrees: Object.keys(RUNES).map((id) => ({
      id: Number(id),
      name: `Tree ${id}`,
      icon: '',
      iconUrl: `https://example.test/${id}.png`,
    })),
    runes: Object.entries(RUNES).flatMap(([treeId, rows]) =>
      rows.flatMap((ids, row) =>
        ids.map((id, col) => ({
          id,
          treeId: Number(treeId),
          row,
          col,
          name: `Rune ${id}`,
          icon: '',
          iconUrl: `https://example.test/${id}.png`,
        })),
      ),
    ),
    statShards: {
      offense: [
        shard(5008, 'Adaptive Force'),
        shard(5005, 'Attack Speed'),
        shard(5007, 'Ability Haste'),
      ],
      flex: [
        shard(5008, 'Adaptive Force'),
        shard(5010, 'Move Speed'),
        shard(5001, 'Health Scaling'),
      ],
      defense: [shard(5011, 'Health'), shard(5013, 'Tenacity'), shard(5001, 'Health Scaling')],
    },
    summonerSpells: [
      { id: 4, name: 'Flash', image: '', iconUrl: 'https://example.test/flash.png' },
      { id: 14, name: 'Ignite', image: '', iconUrl: 'https://example.test/ignite.png' },
      { id: 3, name: 'Exhaust', image: '', iconUrl: 'https://example.test/exhaust.png' },
    ],
  };
  return createStaticLookup(data);
}
