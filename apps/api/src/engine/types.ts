/**
 * Rows of the stats materialized views (packages/db/migrations/0002_stats_views.sql), camelCased.
 * The engine is pure: it only sees these rows and static lookups.
 */
import type { CompTrait, PatchId, Position } from '@pick-league/shared';

export interface GamesWins {
  games: number;
  wins: number;
}

/** stats_champion_roles */
export interface RoleStatRow extends GamesWins {
  patch: PatchId;
  championId: number;
  position: Position;
}

/** stats_champion_vs */
export interface VsRow extends GamesWins {
  patch: PatchId;
  position: Position;
  championId: number;
  enemyPosition: Position;
  enemyId: number;
}

/** stats_champion_with */
export interface WithRow extends GamesWins {
  patch: PatchId;
  position: Position;
  championId: number;
  allyPosition: Position;
  allyId: number;
}

export type CompSide = 'enemy' | 'ally';

/** stats_champion_comp_traits */
export interface CompTraitRow extends GamesWins {
  patch: PatchId;
  position: Position;
  championId: number;
  side: CompSide;
  trait: CompTrait;
}

/** stats_champion_traits */
export interface ChampionTraitRow {
  patch: PatchId;
  championId: number;
  games: number;
  physicalShare: number;
  magicShare: number;
  trueShare: number;
  damagePerMin: number;
  ccPerMin: number;
  healingPerMin: number;
  tankinessPerMin: number;
  attackRange: number;
  isRanged: boolean;
}

/** stats_comp_thresholds */
export interface CompThresholdRow {
  patch: PatchId;
  teams: number;
  physicalShare: number;
  magicShare: number;
  ccPerMin: number;
  healingPerMin: number;
  tankinessPerMin: number;
  ranged: number;
  melee: number;
}

export type ChoiceKind =
  | 'rune_page'
  | 'keystone'
  | 'spells'
  | 'starter'
  | 'boots'
  | 'core3'
  | 'skill_first3'
  | 'skill_max'
  | 'skill_seq'
  | 'item'
  | 'early_item'
  /** Support quest upgrade picked when the support item's quest completes. */
  | 'quest_item'
  /** Completed items of the player (choice = count, 0–6): the build stage of an item (0015). */
  | 'items_done'
  /** Stat shard of a row (choice = '<row>:<shard id>', enemy traits only: 0046). */
  | 'shard';

/** stats_choices */
export interface ChoiceRow extends GamesWins {
  kind: ChoiceKind;
  choice: string;
  /** Mean position in buy order (items), completed items before (boots); null otherwise. */
  avgPos: number | null;
}

/** stats_choice_matchups (for one champion + role + patch) */
export interface ChoiceMatchupRow extends GamesWins {
  opponentId: number;
  opponentPosition: Position;
  kind: ChoiceKind;
  choice: string;
}

/** stats_choice_duos (for one champion + role + patch): items with a duo partner. */
export interface ChoiceDuoRow extends GamesWins {
  partnerId: number;
  partnerPosition: Position;
  kind: ChoiceKind;
  choice: string;
}

/**
 * stats_choice_traits (enemy composition) or stats_choice_ally_traits (ally composition, items
 * only), for one champion + role + patch.
 */
export interface ChoiceTraitRow extends GamesWins {
  trait: CompTrait;
  kind: ChoiceKind;
  choice: string;
}

/**
 * stats_champion_lane_phase (0010_lane_phase.sql): average lane-phase differences (own − lane
 * opponent; bot lane 2v2) at 10 and 15 min, per patch.
 */
export interface LanePhaseRow {
  patch: PatchId;
  position: Position;
  championId: number;
  enemyPosition: Position;
  enemyId: number;
  /** Matchups with frames at 10 min. */
  games: number;
  goldDiff10: number;
  xpDiff10: number;
  csDiff10: number;
  /** Matchups with frames at 15 min (≤ games). */
  games15: number;
  /** Null when `games15` is 0. */
  goldDiff15: number | null;
  xpDiff15: number | null;
  csDiff15: number | null;
}

/** stats_champion_game_length: bucket 0 = under 25 min, 1 = 25 to under 32 min, 2 = 32 min or more. */
export interface GameLengthRow extends GamesWins {
  patch: PatchId;
  position: Position;
  championId: number;
  bucket: 0 | 1 | 2;
}

/**
 * stats_champion_power_sums (0045_power_curves.sql): axis 0 = minute (x = 0..35), 1 = level
 * (x = 1..18); `dwpSum` = Σ of the own side's change of win probability, in millionths.
 */
export interface PowerRow {
  patch: PatchId;
  position: Position;
  championId: number;
  axis: 0 | 1;
  x: number;
  games: number;
  steps: number;
  dwpSum: number;
}

/**
 * stats_item_wpa_sums (0048_item_wpa_sums.sql), for one champion + role: the purchases of an item
 * at a build stage and the sum of their residuals (buyer won ? 1 : 0, minus the buyer's team win
 * probability at the purchase from the champion-blind model), in millionths. `kind` 'item' = a
 * completed non-boots item, `stage` = completed non-boots items before it (0..4); 'boots' = the
 * first finished boots, `stage` = completed non-boots items before them, capped at 4.
 */
export interface ItemWpaRow {
  patch: PatchId;
  kind: 'item' | 'boots';
  stage: number;
  itemId: number;
  purchases: number;
  /** Σ (won − p), millionths. */
  resSum: number;
}

/**
 * stats_item_swaps (0022_item_swaps.sql), for one champion + role: participants who sold a
 * completed item at full build and bought another one in its place, per patch.
 */
export interface ItemSwapRow {
  patch: PatchId;
  soldItemId: number;
  boughtItemId: number;
  /** Participants who made the swap (a pair counts once per participant). */
  games: number;
  /** Sum of the game minutes of those swaps (average = minuteSum / games). */
  minuteSum: number;
}

/**
 * Win probability added by completed-item purchases, for one champion + role, per patch: per
 * purchase, residual = (buyer won) − (the buyer's team win probability at purchase time, from the
 * champion-blind gold / XP model), summed per item and build stage. Every legendary and boots
 * purchase is in it, whatever the item's popularity.
 */
export interface ItemWpaRow {
  patch: PatchId;
  /** Legendary (non-boots completed) items, or the first finished boots of the game. */
  kind: 'item' | 'boots';
  /** Legendary items completed before the purchase, 0..4 (boots: capped at 4). */
  stage: number;
  itemId: number;
  /** Purchases of that item at that stage. */
  purchases: number;
  /** Σ residuals × 1e6 (integer). */
  resSum: number;
}

/**
 * stats_champion_mastery (0018_mastery_curve.sql, pre-game masteries since 0035): games of
 * champion + role by the player's mastery points on the champion (`bucket` 0–6, see
 * `ENGINE_CONFIG.mastery.bucketEdges`).
 */
export interface MasteryRow extends GamesWins {
  patch: PatchId;
  position: Position;
  championId: number;
  bucket: number;
}

/**
 * stats_champion_experience (0040_experience_curve.sql): same shape as the mastery rows, the
 * bucket being the player's games on the champion in the window (see
 * `ENGINE_CONFIG.experience.bucketEdges`).
 */
export type ExperienceRow = MasteryRow;

/** Static item info the build engine needs. */
export interface ItemInfo {
  id: number;
  name: string;
  tags: readonly string[];
  isBoots: boolean;
  isCompleted: boolean;
}

/** Display names for reasons. */
export interface NameLookup {
  champion(id: number): string;
  item(id: number): string;
  rune(id: number): string;
  summonerSpell(id: number): string;
}
