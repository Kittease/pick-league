/** /health, /patches and /static/:patch. */
import { listPatches, type Queryable } from '@pick-league/db';
import {
  ddragonChampionIconUrl,
  ddragonItemIconUrl,
  ddragonRuneIconUrl,
  ddragonSpellImageUrl,
  type HealthResponse,
  type PatchesResponse,
  PLATFORMS,
  type Platform,
  STAT_SHARD_ROWS,
  STAT_SHARDS,
  type StaticDataResponse,
  type StaticStatShardDto,
  type StatShardRow,
} from '@pick-league/shared';
import { ApiError } from '../errors.ts';
import { pickStatsPatches, statsPatches } from './stats-patches.ts';

export interface MatchCounts {
  /** Every stored match. */
  n: number;
  /** The matches of the patch the stats are served from. */
  onPatch: number;
}

async function countMatches(q: Queryable, patch: string | null): Promise<MatchCounts> {
  const [row] = await q<MatchCounts[]>`
    SELECT count(*)::int AS n,
           count(*) FILTER (WHERE patch = ${patch ?? ''})::int AS "onPatch"
    FROM matches`;
  return { n: row?.n ?? 0, onPatch: row?.onPatch ?? 0 };
}

/** How long /health shows the same match counts. */
export const HEALTH_COUNTS_TTL_MS = 60_000;

/**
 * The match counts /health shows, read at most once a minute per patch: they count every match,
 * which takes seconds on a busy database, and Docker asks for /health every 30 s. Concurrent
 * callers share one query; a failed one is not kept.
 */
export class HealthCounts {
  private memo: { patch: string | null; at: number; counts: Promise<MatchCounts> } | null = null;
  private settled: { patch: string | null; counts: MatchCounts } | null = null;

  constructor(
    private readonly ttlMs = HEALTH_COUNTS_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  get(q: Queryable, patch: string | null): Promise<MatchCounts> {
    const at = this.now();
    const memo = this.memo;
    if (memo && memo.patch === patch && at - memo.at < this.ttlMs) return memo.counts;
    const fresh = { patch, at, counts: countMatches(q, patch) };
    this.memo = fresh;
    fresh.counts.then(
      (counts) => {
        if (this.memo === fresh) this.settled = { patch, counts };
      },
      () => {
        if (this.memo === fresh) this.memo = null;
      },
    );
    return fresh.counts;
  }

  /** The counts last read, without a query (the metrics show them): null before the first. */
  last(): { patch: string | null; counts: MatchCounts } | null {
    return this.settled;
  }
}

/**
 * The database is checked at each call (the patch list read); the match counts come from `counts`
 * when given (kept a minute), else are read now.
 */
export async function health(q: Queryable, counts?: HealthCounts): Promise<HealthResponse> {
  try {
    const kept = (await listPatches(q)).map((p) => p.id);
    // The stats views being unreadable must not make the API unhealthy: the newest patch then.
    const stats = await statsPatches(q, kept).catch(() => pickStatsPatches(kept, []));
    const current = stats?.current ?? null;
    const { n, onPatch } = await (counts ? counts.get(q, current) : countMatches(q, current));
    return { ok: true, db: true, latestPatch: current, matchCount: n, patchMatchCount: onPatch };
  } catch {
    return { ok: false, db: false, latestPatch: null, matchCount: 0, patchMatchCount: 0 };
  }
}

export async function patches(q: Queryable): Promise<PatchesResponse> {
  const [kept, counts] = await Promise.all([
    listPatches(q),
    q<{ patch: string; platform: Platform; n: number }[]>`
      SELECT patch, platform, count(*)::int AS n FROM matches GROUP BY patch, platform`,
  ]);
  return {
    patches: kept.map((p) => {
      const byPlatform = Object.fromEntries(PLATFORMS.map((pl) => [pl, 0])) as Record<
        Platform,
        number
      >;
      for (const c of counts) if (c.patch === p.id) byPlatform[c.platform] = c.n;
      return {
        patch: p.id,
        ddragonVersion: p.ddragonVersion,
        detectedAt: p.detectedAt.toISOString(),
        matchCount: Object.values(byPlatform).reduce((s, n) => s + n, 0),
        matchCountByPlatform: byPlatform,
      };
    }),
  };
}

export async function staticData(q: Queryable, patchParam: string): Promise<StaticDataResponse> {
  const kept = await listPatches(q);
  const patch = patchParam === 'latest' ? kept[0] : kept.find((p) => p.id === patchParam);
  if (!patch) {
    if (patchParam === 'latest') throw new ApiError('NO_DATA', 'No patch ingested yet');
    throw new ApiError('NOT_FOUND', `Unknown patch ${patchParam}`);
  }
  const v = patch.ddragonVersion;
  const [champions, spells, items, trees, runes, summoners] = await Promise.all([
    q<
      {
        id: number;
        slug: string;
        name: string;
        tags: string[];
        attack_range: number;
        info: { attack: number; defense: number; magic: number; difficulty: number };
      }[]
    >`SELECT id, slug, name, tags, attack_range, info FROM champions WHERE patch = ${patch.id} ORDER BY name`,
    q<{ champion_id: number; slot: number; name: string; image: string }[]>`
      SELECT champion_id, slot, name, image FROM champion_spells WHERE patch = ${patch.id} ORDER BY champion_id, slot`,
    q<
      {
        id: number;
        name: string;
        gold_total: number;
        tags: string[];
        builds_from: number[];
        builds_into: number[];
        is_boots: boolean;
        is_completed: boolean;
        is_consumable: boolean;
        stats: Record<string, number>;
      }[]
    >`SELECT id, name, gold_total, tags, builds_from, builds_into, is_boots, is_completed, is_consumable, stats
      FROM items WHERE patch = ${patch.id} ORDER BY id`,
    q<{ id: number; name: string; icon: string }[]>`
      SELECT id, name, icon FROM rune_trees WHERE patch = ${patch.id} ORDER BY id`,
    q<{ id: number; tree_id: number; row: number; col: number; name: string; icon: string }[]>`
      SELECT id, tree_id, row, col, name, icon FROM runes WHERE patch = ${patch.id}
      ORDER BY tree_id, row, col, id`,
    q<{ id: number; name: string; image: string }[]>`
      SELECT id, name, image FROM summoner_spells WHERE patch = ${patch.id} ORDER BY id`,
  ]);
  const spellsByChampion = new Map<number, { slot: number; name: string; image: string }[]>();
  for (const s of spells) {
    const list = spellsByChampion.get(s.champion_id) ?? [];
    list.push(s);
    spellsByChampion.set(s.champion_id, list);
  }
  const shard = (row: StatShardRow): StaticStatShardDto[] =>
    STAT_SHARDS[row].map((s) => ({ id: s.id, name: s.name, iconUrl: ddragonRuneIconUrl(s.icon) }));

  return {
    patch: patch.id,
    ddragonVersion: v,
    champions: champions.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      tags: c.tags,
      attackRange: c.attack_range,
      info: c.info,
      iconUrl: ddragonChampionIconUrl(v, c.slug),
      spells: (spellsByChampion.get(c.id) ?? []).map((s) => ({
        slot: s.slot,
        name: s.name,
        iconUrl: ddragonSpellImageUrl(v, s.image),
      })),
    })),
    items: items.map((i) => ({
      id: i.id,
      name: i.name,
      goldTotal: i.gold_total,
      tags: i.tags,
      buildsFrom: i.builds_from,
      buildsInto: i.builds_into,
      isBoots: i.is_boots,
      isCompleted: i.is_completed,
      isConsumable: i.is_consumable,
      stats: i.stats,
      iconUrl: ddragonItemIconUrl(v, i.id),
    })),
    runeTrees: trees.map((t) => ({
      id: t.id,
      name: t.name,
      icon: t.icon,
      iconUrl: ddragonRuneIconUrl(t.icon),
    })),
    runes: runes.map((r) => ({
      id: r.id,
      treeId: r.tree_id,
      row: r.row,
      col: r.col,
      name: r.name,
      icon: r.icon,
      iconUrl: ddragonRuneIconUrl(r.icon),
    })),
    statShards: Object.fromEntries(STAT_SHARD_ROWS.map((row) => [row, shard(row)])) as Record<
      StatShardRow,
      StaticStatShardDto[]
    >,
    summonerSpells: summoners.map((s) => ({
      id: s.id,
      name: s.name,
      image: s.image,
      iconUrl: ddragonSpellImageUrl(v, s.image),
    })),
  };
}
