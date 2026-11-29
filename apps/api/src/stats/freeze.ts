/**
 * Freezes the statistics of a patch that is no longer current (0041_frozen_patches.sql): its rows
 * of every served stats view are copied into the `_frozen` tables, and from then on nothing of it
 * is recomputed. The previous patch stops receiving matches a day or two after a new one starts,
 * so its statistics no longer move; the worker then deletes its raw matches.
 */
import { type Db, listPatches, listUnfrozenPatchIds } from '@pick-league/db';
import type { PatchId } from '@pick-league/shared';
import { statsPatches } from '../services/stats-patches.ts';
import { STATS_FROZEN_VIEWS } from './refresh.ts';

/** A patch older than the current one is frozen this long after the current one was detected (72 h). */
export const DEFAULT_FREEZE_AFTER_HOURS = 72;

/**
 * The games of the frozen patch kept for the experience view: those of the 14-day window before
 * the current patch's first game, plus a day for games of the current patch stored late with an
 * earlier start.
 */
const EXPERIENCE_HISTORY_DAYS = 15;

/**
 * Copies `patch`'s rows of every served stats view into its `_frozen` table, keeps its games of
 * the last 15 days before the current patch's first game for the experience view, and marks the
 * patch frozen, in one transaction. Does nothing if it is already frozen.
 */
export async function freezePatch(
  db: Db,
  patch: PatchId,
  current: PatchId,
  now: Date,
): Promise<boolean> {
  const frozen = await db.begin(async (tx) => {
    const [row] = await tx<{ frozen_at: Date | null }[]>`
      SELECT frozen_at FROM patches WHERE id = ${patch} FOR UPDATE`;
    if (!row || row.frozen_at !== null) return false;
    const [first] = await tx<{ first: Date | null }[]>`
      SELECT min(started_at) AS first FROM matches WHERE patch = ${current}`;
    if (!first?.first) return false;
    const cutoff = new Date(first.first.getTime() - EXPERIENCE_HISTORY_DAYS * 86_400_000);
    for (const v of STATS_FROZEN_VIEWS) {
      await tx.unsafe(`DELETE FROM ${v}_frozen WHERE patch = $1`, [patch]);
      await tx.unsafe(`INSERT INTO ${v}_frozen SELECT * FROM ${v}_live WHERE patch = $1`, [patch]);
    }
    // Same row filter as stats_champion_experience_live, the players excepted: the view joins
    // them when it is refreshed. Only the newest frozen patch's games can reach into the window
    // of a game that is not frozen.
    await tx`
      INSERT INTO stats_experience_history (patch, puuid, champion_id, started_at)
      SELECT m.patch, p.puuid, p.champion_id, m.started_at
      FROM participants p JOIN matches m ON m.id = p.match_id
      WHERE m.patch = ${patch} AND NOT m.is_remake AND p.position IS NOT NULL
        AND m.started_at >= ${cutoff}`;
    await tx`DELETE FROM stats_experience_history WHERE started_at < ${cutoff}`;
    await tx`UPDATE patches SET frozen_at = ${now} WHERE id = ${patch}`;
    return true;
  });
  if (frozen) {
    for (const v of STATS_FROZEN_VIEWS) await db.unsafe(`ANALYZE ${v}_frozen`);
    await db.unsafe('ANALYZE stats_experience_history');
  }
  return frozen;
}

/**
 * Freezes every kept patch older than the stats' current one once the current one was detected
 * `afterHours` ago. Returns the patches frozen.
 */
export async function freezeOldPatches(
  db: Db,
  now: Date,
  afterHours = DEFAULT_FREEZE_AFTER_HOURS,
): Promise<PatchId[]> {
  const kept = await listPatches(db);
  const stats = await statsPatches(
    db,
    kept.map((p) => p.id),
  );
  if (!stats) return [];
  const at = kept.findIndex((p) => p.id === stats.current);
  const current = kept[at];
  if (!current || current.detectedAt.getTime() > now.getTime() - afterHours * 3_600_000) return [];
  const unfrozen = new Set(await listUnfrozenPatchIds(db));
  const older = kept
    .slice(at + 1)
    .filter((p) => unfrozen.has(p.id))
    .reverse();
  const done: PatchId[] = [];
  for (const p of older) {
    if (await freezePatch(db, p.id, stats.current, now)) done.push(p.id);
  }
  return done;
}
