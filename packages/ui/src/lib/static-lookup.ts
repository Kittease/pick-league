import type {
  StaticChampionDto,
  StaticDataResponse,
  StaticItemDto,
  StaticRuneDto,
  StaticRuneTreeDto,
  StaticStatShardDto,
  StaticSummonerSpellDto,
} from '@pick-league/shared';
import { RUNE_TREE_ORDER, STAT_SHARD_ROWS } from '@pick-league/shared';

/** Static data (names + icon URLs) indexed by id, as the views read it. */
export interface StaticLookup {
  version: string;
  patch: string;
  /** Every champion, sorted by name. */
  champions: readonly StaticChampionDto[];
  champion(id: number | null | undefined): StaticChampionDto | undefined;
  item(id: number | null | undefined): StaticItemDto | undefined;
  rune(id: number): StaticRuneDto | undefined;
  tree(id: number): StaticRuneTreeDto | undefined;
  shard(id: number): StaticStatShardDto | undefined;
  spell(id: number): StaticSummonerSpellDto | undefined;
  /** The five rune trees, in the client's order. */
  trees: readonly StaticRuneTreeDto[];
  /** A tree's runes by row (0 = keystones, 1..3 = minor rows), each row left to right as in the client. */
  treeRows(treeId: number): readonly (readonly StaticRuneDto[])[];
  /** Stat shards of each row: offense, flex, defense. */
  shardRows: readonly (readonly StaticStatShardDto[])[];
}

/** A tree's place in the client; trees it does not know go last. */
const treeRank = (id: number) => {
  const i = RUNE_TREE_ORDER.indexOf(id);
  return i === -1 ? RUNE_TREE_ORDER.length : i;
};

export function createStaticLookup(data: StaticDataResponse): StaticLookup {
  const by = <T extends { id: number }>(list: T[]) => new Map(list.map((x) => [x.id, x]));
  const champions = by(data.champions);
  const items = by(data.items);
  const runes = by(data.runes);
  const trees = by(data.runeTrees);
  const shards = by(Object.values(data.statShards).flat());
  const spells = by(data.summonerSpells);
  return {
    version: data.ddragonVersion,
    patch: data.patch,
    champions: [...data.champions].sort((a, b) => a.name.localeCompare(b.name)),
    champion: (id) => (id ? champions.get(id) : undefined),
    item: (id) => (id ? items.get(id) : undefined),
    rune: (id) => runes.get(id),
    tree: (id) => trees.get(id),
    shard: (id) => shards.get(id),
    spell: (id) => spells.get(id),
    trees: [...data.runeTrees].sort((a, b) => treeRank(a.id) - treeRank(b.id) || a.id - b.id),
    treeRows: (treeId) => {
      const rows: StaticRuneDto[][] = [[], [], [], []];
      for (const r of data.runes) if (r.treeId === treeId) rows[r.row]?.push(r);
      return rows.map((row) => row.sort((a, b) => a.col - b.col || a.id - b.id));
    },
    shardRows: STAT_SHARD_ROWS.map((row) => data.statShards[row] ?? []),
  };
}
