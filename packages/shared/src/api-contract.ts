/**
 * HTTP contract between apps/api (server) and apps/desktop (client).
 *
 * Rules both sides rely on:
 * - JSON everywhere, `Content-Type: application/json`. CORS is open.
 * - Champion ids are Riot numeric ids (e.g. 266), item/rune/spell ids are numeric Data Dragon ids.
 * - Rates are fractions in [0, 1] (0.513 = 51.3 %); deltas are win-rate differences (+0.028 = +2.8 points).
 * - Timestamps are ISO-8601 strings.
 * - Errors: any non-2xx response has an `ApiErrorResponse` body.
 * - This module is runtime-agnostic (no Bun/Node APIs) so the Electron renderer can import it.
 */

import { z } from 'zod';
import { POSITIONS, type Position, type SoloTier } from './domain.ts';
import type { ImpactAxis, ImpactScore } from './impact-score.ts';
import type { PatchId } from './patch.ts';
import { PLATFORMS, type Platform } from './platform.ts';
import type {
  ChampionInfo,
  StaticItem,
  StaticRune,
  StaticRuneTree,
  StaticSummonerSpell,
  StatShardRow,
} from './static-data.ts';

export const API_DEFAULT_PORT = 3000;
/**
 * Where clients reach the API by default: the public gateway, which forwards the API's own paths
 * and bodies (e.g. `GET <url>/tierlist?…`). A local API is `http://localhost:${API_DEFAULT_PORT}`.
 */
export const API_DEFAULT_URL = 'https://pick-league.vercel.app/api/v1';

export const API_ROUTES = {
  health: '/health',
  patches: '/patches',
  /** `patch` = a patch id ('15.22') or 'latest'. */
  static: (patch: PatchId | 'latest') => `/static/${patch}`,
  picks: '/recommendations/picks',
  build: '/recommendations/build',
  draft: '/recommendations/draft',
  statsStatus: '/stats/status',
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const API_ERROR_CODES = [
  /** 400: invalid body/params (details = zod issues). */
  'BAD_REQUEST',
  /** 401: missing or wrong `Authorization: Bearer` token (only when the API has `API_TOKEN`). */
  'UNAUTHORIZED',
  /** 404: unknown route, unknown patch, unknown champion. */
  'NOT_FOUND',
  /** 413: request body over `MAX_REQUEST_BODY_BYTES`. */
  'PAYLOAD_TOO_LARGE',
  /** 429: per-IP rate limit; see `Retry-After` header. */
  'RATE_LIMITED',
  /** 503: the database has no usable data yet (no patch / no matches ingested). */
  'NO_DATA',
  /**
   * 426: the calling desktop version is below the gateway's minimum (the gateway answers it,
   * never the API).
   */
  'UPDATE_REQUIRED',
  /** 500 */
  'INTERNAL',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorResponse {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: unknown;
  };
}

// ---------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------

export const REASON_KINDS = [
  /** Champion's own baseline (win rate / most common winning choice for champion+role). */
  'base',
  /** Lane matchup vs. the enemy in the same role (or a known enemy when roles are unknown). */
  'matchup',
  /** Synergy with the duo ally (UTILITY↔BOTTOM, MIDDLE↔JUNGLE, TOP↔JUNGLE). */
  'duo',
  /** Against an enemy composition trait (e.g. "vs AD-heavy"). */
  'vs_comp',
  /** With an ally composition trait. */
  'with_comp',
  /** Build: an item replaced by another, backed by match data. */
  'item_swap',
  /** Build: adaptation from Data Dragon item tags when samples are too small (delta = 0, games = 0). */
  'tag_rule',
  /** How often high-elo players make this choice (delta = 0 unless meaningful). */
  'popularity',
  /** Previous patch data added to the current one because the current has too few games. */
  'patch_fallback',
  /**
   * How the lane phase goes vs the lane opponent (gold / XP / CS difference at 10 or 15 min, see
   * `Reason.lane`). It explains, it does not score: delta = 0, games = matchups behind it.
   */
  'lane_phase',
  /** Draft evaluation: the edge of the side (blue or red) the team plays on. */
  'side',
  /**
   * Picks with `masteries`: how players with the user's mastery of the champion do compared
   * with the champion's average (games = the sample behind it).
   */
  'mastery',
  /**
   * Picks with `experience`: how players with as many recent games on their champion do compared
   * with the champion's average (games = the sample behind it).
   */
  'experience',
] as const;
export type ReasonKind = (typeof REASON_KINDS)[number];

/** Composition traits computed from match data (see architecture.md "Engine"). */
export const COMP_TRAITS = [
  'AD_HEAVY',
  'AP_HEAVY',
  'HIGH_CC',
  'HIGH_HEALING',
  'TANKY',
  'POKE_RANGED',
  'MELEE_HEAVY',
] as const;
export type CompTrait = (typeof COMP_TRAITS)[number];

/**
 * Average lane-phase difference vs a lane opponent at one minute, from the timeline frames:
 * own minus opponent, shrunk toward 0 by sample size (`x * n / (n + k)`, like the deltas).
 * Bot lane (BOTTOM / UTILITY) is 2v2: the player + duo partner vs both enemy bot laners.
 */
export interface LanePhaseDiff {
  minute: 10 | 15;
  /** Total gold difference (e.g. -420). */
  gold: number;
  /** Experience difference. */
  xp: number;
  /** Creep score (lane + jungle minions) difference, one decimal. */
  cs: number;
  /** True for the bot lane 2v2 difference. */
  duo: boolean;
  /** Matchups with frames at that minute behind the averages. */
  games: number;
}

/** Game-length buckets of the early / late profile: under 25 min, 32 min or more. */
export const GAME_LENGTH_MINUTES = { earlyUnder: 25, lateFrom: 32 } as const;

/** Minutes summed by each band of a power curve. */
export const POWER_BAND_MINUTES = { early: [0, 13], mid: [14, 23], late: [24, 35] } as const;

/** Early / mid / late power: Σ of the minute curve over the band, win-probability units (0.012 = +1.2 points). */
export interface PowerBands {
  early: number;
  mid: number;
  late: number;
  /** 'early' / 'late' when late − early is in the role's lowest / highest third (champions with a curve), else 'even'. */
  style: 'early' | 'late' | 'even';
}

/**
 * How a champion+role's team win probability moves, minute by minute (and level by level), compared
 * with the role, from a champion-blind gold/XP model. Explains, never scores.
 */
export interface PowerCurve {
  /** Index = minute 0..35; win probability per minute vs the role (0.004 = +0.4 pts/min), shrunk; null = too few games. */
  byMinute: (number | null)[];
  /** Index 0 = level 1 … 17 = level 18, same unit. Absent when level curves are not served. */
  byLevel?: (number | null)[];
  bands: PowerBands;
  games: number;
}

/** A team's power bands: the sums of its champions' bands (a champion without a curve counts 0). */
export interface TeamPower {
  early: number;
  mid: number;
  late: number;
  /** Champions of the team that have a curve. */
  champions: number;
}

/**
 * How a champion+role does in short and long games: its win rate in games under 25 min (`early`)
 * and of 32 min or more (`late`) minus its overall win rate, each compared with what the role does
 * in those games, shrunk toward 0 by sample size. Explains, never scores.
 */
export interface GameLengthProfile {
  /** Win-rate delta (0.028 = +2.8 points); null when the sample is too small. */
  early: number | null;
  late: number | null;
  /** Games of champion+role under 25 min / of 32 min or more behind the deltas. */
  earlyGames: number;
  lateGames: number;
}

/** A team's early / late profile: the sum of its champions' deltas (a missing one counts 0). */
export interface TeamGameLength {
  early: number;
  late: number;
  /** Champions of the team that have a profile. */
  champions: number;
}

export interface Reason {
  kind: ReasonKind;
  /** Human-readable, ready to display, e.g. "+2.8% vs Nautilus (bot lane, 412 games)". */
  label: string;
  /** Win-rate delta after shrinkage (0.028 = +2.8 points). 0 when not applicable. */
  delta: number;
  /**
   * Sample size behind the delta. 0 when not applicable. `base` / `patch_fallback`: the
   * champion+role's real games on its patches used; pair reasons: the weighted sample.
   */
  games: number;
  /** Other champion(s) involved (matchup opponent, duo partner…) — lets the UI show icons. */
  championIds?: number[];
  /** Item involved (the recommended one for item_swap/tag_rule). */
  itemId?: number;
  /** item_swap: the base-build item this one replaces. */
  replacesItemId?: number;
  /** vs_comp / with_comp / tag_rule: the trait that triggered the reason. */
  trait?: CompTrait;
  /** lane_phase: the numbers behind the label, so the UI can format them. */
  lane?: LanePhaseDiff;
}

// ---------------------------------------------------------------------------
// GET /health
// ---------------------------------------------------------------------------

export interface HealthResponse {
  /** true when the API is up and the database answered. */
  ok: boolean;
  /** Database reachable. */
  db: boolean;
  /**
   * Patch the stats are served from: the newest kept patch with matches in the refreshed stats
   * (the newest kept patch while none has any). Null before the first Data Dragon ingest.
   * `/static/latest` can be one patch ahead of it.
   */
  latestPatch: PatchId | null;
  /** Matches stored across kept patches. */
  matchCount: number;
  /** Matches stored on `latestPatch`; 0 without one. */
  patchMatchCount: number;
}

// ---------------------------------------------------------------------------
// GET /stats/status
// ---------------------------------------------------------------------------

/** Freshness of the stats views the recommendations are computed from. */
export interface StatsStatusResponse {
  /** A refresh is running (on any API instance sharing the database). */
  refreshing: boolean;
  /** End of the last successful refresh; null before the first one. */
  lastRefreshedAt: string | null;
  lastRefreshDurationMs: number | null;
  /** Matches stored when the last successful refresh started (what the stats include). */
  matchesIncluded: number;
  /** Matches stored now. */
  matchesStored: number;
  /** `max(0, matchesStored - matchesIncluded)`: matches a refresh would add. */
  pendingMatches: number;
  /** Whether the worker is still collecting matches (from its `worker_status` rows). */
  collection: CollectionStatus;
}

export const COLLECTION_STATES = [
  /** The worker heartbeats and Riot accepts the key. */
  'collecting',
  /** Riot rejects the API key (401/403) on at least one platform: collection stopped. */
  'key_rejected',
  /** No platform loop heartbeated for `COLLECTION_STALL_MS`: the worker is not running. */
  'stalled',
  /** No `worker_status` row (worker never ran, or predates it). */
  'unknown',
] as const;
export type CollectionState = (typeof COLLECTION_STATES)[number];

/** Without a heartbeat for this long on every platform, collection counts as stalled. */
export const COLLECTION_STALL_MS = 3 * 60_000;

/** Health of one platform loop of the worker. */
export interface PlatformCollectionStatus {
  platform: Platform;
  /** Last heartbeat (every 30 s while the platform's loop runs). */
  heartbeatAt: string;
  /** Riot rejects the API key since then; null while it is accepted. */
  authRejectedSince: string | null;
  /** Last error of the loop ('kind: message'), kept after recovery. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** Newest stored match of that platform (`max(matches.fetched_at)`); null when none. */
  lastMatchStoredAt: string | null;
}

export interface CollectionStatus {
  state: CollectionState;
  /** One entry per platform the worker has run, sorted by platform. */
  platforms: PlatformCollectionStatus[];
}

// ---------------------------------------------------------------------------
// GET /patches
// ---------------------------------------------------------------------------

export interface PatchSummary {
  patch: PatchId;
  ddragonVersion: string;
  detectedAt: string;
  /** Total matches of this patch (all platforms). */
  matchCount: number;
  /** Every crawled platform is present (0 when none). */
  matchCountByPlatform: Record<Platform, number>;
}

export interface PatchesResponse {
  /** Kept patches, newest first (at most 2). */
  patches: PatchSummary[];
}

// ---------------------------------------------------------------------------
// GET /static/:patch
// ---------------------------------------------------------------------------

export interface StaticChampionSpellDto {
  /** 1=Q 2=W 3=E 4=R */
  slot: number;
  name: string;
  iconUrl: string;
}

export interface StaticChampionDto {
  id: number;
  slug: string;
  name: string;
  tags: string[];
  attackRange: number;
  info: ChampionInfo;
  iconUrl: string;
  /** Q, W, E, R. */
  spells: StaticChampionSpellDto[];
}

export interface StaticItemDto extends StaticItem {
  iconUrl: string;
}

export interface StaticRuneTreeDto extends StaticRuneTree {
  iconUrl: string;
}

export interface StaticRuneDto extends StaticRune {
  iconUrl: string;
}

export interface StaticStatShardDto {
  id: number;
  name: string;
  iconUrl: string;
}

export interface StaticSummonerSpellDto extends StaticSummonerSpell {
  iconUrl: string;
}

/** Everything the desktop needs to render names and icons for one patch. Image URLs are Data Dragon CDN URLs. */
export interface StaticDataResponse {
  patch: PatchId;
  ddragonVersion: string;
  /** Sorted by name. */
  champions: StaticChampionDto[];
  items: StaticItemDto[];
  runeTrees: StaticRuneTreeDto[];
  runes: StaticRuneDto[];
  /** Options per row, in display order. */
  statShards: Record<StatShardRow, StaticStatShardDto[]>;
  summonerSpells: StaticSummonerSpellDto[];
}

// ---------------------------------------------------------------------------
// Request schemas (zod v4) — the API validates bodies with these.
// ---------------------------------------------------------------------------

/** Largest JSON body the API accepts (POST routes); bigger bodies get 413 PAYLOAD_TOO_LARGE. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** Max `availableChampionIds` of a picks request (there are ~170 champions). */
export const MAX_AVAILABLE_CHAMPION_IDS = 1000;
/** Max `masteries` of a picks request (one per champion the user has played). */
export const MAX_MASTERIES = 400;
/**
 * The experience term counts the user's ranked games on each champion over this many days
 * before champion select (the desktop counts them, the API's curve counts the same window).
 */
export const EXPERIENCE_WINDOW_DAYS = 14;
/** Max `experience` entries of a picks request (one per champion the user played). */
export const MAX_EXPERIENCE = 400;
/** Max `includeChampionIds` of a picks request (the user's own champions, one per champion). */
export const MAX_INCLUDE_CHAMPION_IDS = 400;

/**
 * Pick tiers: a candidate's tier says how far its score is below the best candidate's, in steps
 * of `PICK_TIER_WIDTH` (a win-rate difference: 0.025 = 2.5 points). Tier 1 = within 2.5 points of
 * the best (edge included), tier 2 = 2.5–5, tier 3 = 5–7.5, tier 4 = below. Measured on the
 * engine's refits (Dec 2026): two candidates are reliably ordered (≥ 90 % of the refits) only
 * about 2–2.5 points apart, so candidates of one tier are not reliably distinguishable.
 */
export const PICK_TIERS = [1, 2, 3, 4] as const;
export type PickTier = (typeof PICK_TIERS)[number];
export const PICK_TIER_WIDTH = 0.025;

/**
 * The tier of a candidate `gap` below the best score (both win-rate differences, `gap` ≥ 0).
 * A tiny tolerance keeps the exact edges (2.5, 5, 7.5 points) in the better tier despite floats.
 */
export function pickTierOf(gap: number, width: number = PICK_TIER_WIDTH): PickTier {
  const steps = gap / width - 1e-9;
  if (steps <= 1) return 1;
  if (steps <= 2) return 2;
  if (steps <= 3) return 3;
  return 4;
}

export const positionSchema = z.enum(POSITIONS);
export const championIdSchema = z.number().int().positive();
export const patchIdSchema = z.string().regex(/^\d+\.\d+$/, 'expected a patch id like "15.22"');

/** A teammate in champion select. `championId` null = not picked/hovered yet; `role` null = unknown. */
export const pickAllySchema = z.object({
  championId: championIdSchema.nullable(),
  role: positionSchema.nullable(),
});

/** The user's mastery of one champion (League client only). */
export const masterySchema = z.object({
  championId: championIdSchema,
  points: z.number().int().min(0),
});

/** The user's ranked games on one champion over the last `EXPERIENCE_WINDOW_DAYS` days. */
export const experienceSchema = z.object({
  championId: championIdSchema,
  games: z.number().int().min(0).max(10_000),
});

export const picksRequestSchema = z.object({
  /** Role the user is picking for. */
  role: positionSchema,
  /** The user's 4 teammates (the user excluded), in any order. */
  allies: z.array(pickAllySchema).max(4).default([]),
  /** Enemy champions (roles are unknown during champ select); null = not picked yet. */
  enemies: z.array(championIdSchema.nullable()).max(5).default([]),
  /** All bans of both teams; excluded from candidates. */
  bans: z.array(championIdSchema).max(10).default([]),
  /** If given, candidates are restricted to these (e.g. the user's owned champions). */
  availableChampionIds: z.array(championIdSchema).max(MAX_AVAILABLE_CHAMPION_IDS).optional(),
  /**
   * The user's own mastery points per champion (desktop, champion select). When given, each
   * candidate's score includes a `mastery` reason; a champion not listed counts as 0 points.
   * Absent: no mastery term (same answer as before the field existed).
   */
  masteries: z.array(masterySchema).max(MAX_MASTERIES).optional(),
  /**
   * The user's own ranked games per champion over the last `EXPERIENCE_WINDOW_DAYS` days
   * (desktop, champion select). When given, each candidate's score includes an `experience`
   * reason; a champion not listed counts as 0 games. Absent: no experience term.
   */
  experience: z.array(experienceSchema).max(MAX_EXPERIENCE).optional(),
  /** Max candidates returned (default 20). */
  limit: z.number().int().min(1).max(100).optional(),
  /**
   * The user's own champion (hovered or locked): always among the candidates when it has data,
   * even past `limit` or outside `availableChampionIds`, with its standing in `pinned`.
   */
  pinnedChampionId: championIdSchema.optional(),
  /**
   * Champions to return whatever `limit` (the desktop's "my champions": the ones the user plays),
   * each with its score and tier, in `candidates` among the others (still sorted by score). Unlike
   * the pinned champion they keep the other filters: banned, picked, outside
   * `availableChampionIds` or without data in the role, they are left out. Unknown ids are
   * ignored. Absent: the top `limit` only (same answer as before the field existed).
   */
  includeChampionIds: z.array(championIdSchema).max(MAX_INCLUDE_CHAMPION_IDS).optional(),
  /** Force a patch instead of the automatic current/previous fallback. */
  patch: patchIdSchema.optional(),
});

/** Parsed body of `POST /recommendations/picks` (defaults applied). */
export type PicksRequest = z.infer<typeof picksRequestSchema>;
/** What a client may send (defaulted fields optional). */
export type PicksRequestInput = z.input<typeof picksRequestSchema>;

export const buildParticipantSchema = z.object({
  championId: championIdSchema,
  role: positionSchema.nullable(),
});

export const buildRequestSchema = z.object({
  /** The champion the user picked. */
  championId: championIdSchema,
  role: positionSchema,
  /** Picked teammates (the user excluded). */
  allies: z.array(buildParticipantSchema).max(4).default([]),
  /** Picked enemies; `role` null when unknown (the API then guesses the lane opponent). */
  enemies: z.array(buildParticipantSchema).max(5).default([]),
  patch: patchIdSchema.optional(),
});

/** Parsed body of `POST /recommendations/build` (defaults applied). */
export type BuildRequest = z.infer<typeof buildRequestSchema>;
export type BuildRequestInput = z.input<typeof buildRequestSchema>;

// ---------------------------------------------------------------------------
// POST /recommendations/picks
// ---------------------------------------------------------------------------

/**
 * What produced the scores of a picks answer or the win chance of a draft evaluation (absent from
 * APIs older than Dec 2026). `model`: the draft pair model (docs/architecture.md, Draft pair
 * model), fitted on `games` games of `patch` at `fittedAt`; `previousPatch` when that is an earlier
 * patch's model applied as is (the asked patch has none yet). `statistics`: the engine's summed
 * statistics of `patch` (no model, or the model is switched off).
 */
export interface ScoringSource {
  kind: 'model' | 'statistics';
  patch: PatchId;
  /** model only: games the model was fitted on. */
  games?: number;
  /** model only: ISO time of the fit. */
  fittedAt?: string;
  /** model only: true when `patch` is earlier than the answer's patch. */
  previousPatch?: boolean;
}

export interface PickCandidate {
  championId: number;
  /**
   * Sum of shrunk win-rate deltas (higher = better), including the `mastery` term when the
   * request has `masteries`; candidates are sorted by it, descending. Scored by the draft model
   * (`PicksResponse.scoring`): its logit contribution × 0.25 (own strength and pairs with the
   * known allies and enemies), plus the player's terms.
   */
  score: number;
  /**
   * How far `score` is below the best candidate of the request (every candidate, before
   * `limit`), in steps of `PICK_TIER_WIDTH` (see `pickTierOf`): 1 = within 2.5 points. Optional
   * only for answers of APIs older than Dec 2026; clients then compute it with `pickTierOf`.
   */
  tier?: PickTier;
  /** 0..1, derived from sample sizes. */
  confidence: number;
  /**
   * Patches whose data is used for this champion, newest first: the current one, plus the
   * previous one while it still weighs at least 10 % (the previous patch counts as a prior worth a
   * capped number of games).
   */
  patchesUsed: PatchId[];
  /**
   * Real games of champion+role on `patchesUsed`: the current patch's, plus all of the previous
   * patch's when it is listed. Shrinkage and confidence use the effective games instead (the
   * previous patch counting for at most the prior's cap).
   */
  games: number;
  /** Baseline win rate of champion+role on `patchesUsed`. */
  winRate: number;
  /** Ordered by importance (matchup, duo, vs_comp, with_comp, …). */
  reasons: Reason[];
  /** Power curve of champion+role (current and previous patch summed). Explains, never changes `score`. */
  power?: PowerCurve;
}

export interface PicksResponse {
  role: Position;
  /** Current patch at request time (candidates may add the previous one, see `PickCandidate.patchesUsed`). */
  patch: PatchId;
  candidates: PickCandidate[];
  /**
   * The request's allies in a duo role of `role` whose champion is known and has a power curve,
   * with that curve (to compare a candidate's timing with its duo's).
   */
  partners?: { championId: number; role: Position; power: PowerCurve }[];
  /**
   * Where the request's `pinnedChampionId` stands among every candidate, before the `limit`:
   * its `tier` and `pointsBelowBest` (the best score minus its own, in points: 3.1 = 3.1 points
   * of win rate). No rank: a rank claims a precision the scores do not have. Absent without one,
   * or when that champion has too few games in the role.
   */
  pinned?: {
    championId: number;
    tier?: PickTier;
    pointsBelowBest?: number;
  };
  /** What scored the candidates (absent from older APIs). */
  scoring?: ScoringSource;
}

// ---------------------------------------------------------------------------
// POST /recommendations/build
// ---------------------------------------------------------------------------

export interface RecommendedItem {
  itemId: number;
  /** Situational items: the core item it would replace, null if it is an addition. */
  replacesItemId?: number | null;
  reasons: Reason[];
}

/**
 * A late-game swap: a completed item players of the champion + role sell once their build is
 * full (6 completed items bought, boots included) and the completed item they buy in its place.
 * Explains, never scores: no win rate (only players in long games they are winning can afford
 * one).
 */
export interface LateSwap {
  sellItemId: number;
  buyItemId: number;
  /** Games (participants) where the pair was sold then bought, on the two kept patches. */
  games: number;
  /** Average game minute of the sale, one decimal. */
  minute: number;
}

/**
 * One option of an item list (starters, boots, legendary items), a rune cell or a spell pair. No
 * context of the game enters any number.
 */
export interface ItemOptionBase {
  /** Games (participants) that took it. */
  games: number;
  /** Share of the champion + role's games that took it, 0..1. */
  share: number;
  /** Win rate of those games, 0..1 (raw: items bought late win more, it is not their value). */
  winRate: number;
  /**
   * Starters: shrunk win-rate delta vs the other starts. Boots and legendary items: the win
   * probability added at the usual stage (`ItemFlag`), shrunk, whether clear or not (0 without
   * the data).
   */
  delta: number;
  /** 0..1, from `games`. */
  confidence: number;
  /** The flag (if any), then the purchase adaptations, then the record. */
  reasons: Reason[];
}

/** A starting purchase, e.g. [Doran's Blade, Health Potion]: duplicates allowed. */
export interface StarterOption extends ItemOptionBase {
  itemIds: number[];
  /** How players start against this game's lane opponent(s); absent when none is clear. */
  adaptations?: ChoiceAdaptation[];
}

/**
 * A clear win-probability difference of buying the item at its usual stage, compared with the
 * other items bought at that point of the build (most items have none: no measurable
 * difference). Per purchase: (buyer won) − the team's win probability at that moment from the
 * game state (gold, experience), averaged and shrunk.
 */
export interface ItemFlag {
  kind: 'avoid' | 'underrated';
  /** Points of win probability (−2.4 = 2.4 points less often than expected), one decimal. */
  points: number;
  /** ± uncertainty of `points` (one standard deviation), one decimal. */
  uncertainty: number;
  /** Purchases behind it at that stage (the previous patch weighted), rounded. */
  purchases: number;
}

/**
 * What players of the champion + role do in one context of this game, e.g. "Bought in 57% of
 * games against AD-heavy teams (24% otherwise)" or "Taken in 63% of games against Leona (8%
 * otherwise)". Describes, never a win effect. Items, boots, starting purchases, keystones and
 * summoner spell pairs carry them; in the bot lane each of the two enemy bot laners is a context
 * of its own.
 */
export interface ChoiceAdaptation {
  /** `vs_comp`: an enemy composition trait (`trait`); `matchup`: a lane opponent (`championId`). */
  kind: 'vs_comp' | 'matchup';
  label: string;
  /** Share of the games in that context in which it was bought / taken, 0..1. */
  share: number;
  /** Share in the champion + role's other games, 0..1. */
  otherShare: number;
  /** Games of the champion + role in that context. */
  games: number;
  trait?: CompTrait;
  championId?: number;
}

/** The name before 2026-12-11, when only items carried adaptations. */
export type ItemAdaptation = ChoiceAdaptation;

export interface ItemOption extends ItemOptionBase {
  itemId: number;
  /**
   * Mean slot among the completed items (1 = first completed item, boots counted apart), null
   * when unknown. Boots: the mean number of completed items before them.
   */
  avgPos: number | null;
  /**
   * Build stage this row describes: legendary items completed before the purchase (0 = bought as
   * the first legendary item, shown "item 1"; boots: 0 = before the first item). A legendary item
   * has one row per slot where it is a regular choice (since 2026-12-11; before, one row at its
   * most frequent stage); boots have one row, at their most frequent stage. From the purchases'
   * table, else from `avgPos` rounded; null when unknown.
   */
  stage?: number | null;
  /** Share of the purchases at `stage` that were this item, 0..1 (absent without the data). */
  stageShare?: number;
  /** Purchases at `stage` behind `stageShare` (the previous patch weighted), rounded. */
  stagePurchases?: number;
  /** Clear win-probability difference at `stage`; absent for most items. */
  flag?: ItemFlag;
  /** Purchase adaptations to this game (largest difference first); absent when none is clear. */
  adaptations?: ChoiceAdaptation[];
}

export interface ItemsRecommendation {
  /**
   * Every starting purchase taken often enough, by `delta` (vs the other starts, shrunk; no
   * context of the game).
   */
  starters: StarterOption[];
  /**
   * Every pair of boots bought often enough, in the usual build order: `stage`, then the most
   * bought at that stage. `flag` where the win probability added is clearly non-zero.
   */
  boots: ItemOption[];
  /**
   * The completed (non-boots) items slot by slot: for each slot (`stage`), the items players
   * complete there, the most bought first (`stageShare` of the slot's purchases; an item appears
   * in every slot where it is a regular choice). `flag` where the win probability added in that
   * slot is clearly non-zero, `adaptations` where players clearly buy the item more (or less) in
   * a context of this game.
   */
  legendary: ItemOption[];
  /**
   * Late-game swaps of the champion + role (at most 3, each seen in at least 10 games), in
   * reading order: a swap only sells an item of the champion + role's usual builds (the first
   * four completed items of its most successful item paths) or one of the items they most often
   * complete after those, a pair of boots, or the item bought by a swap before it; among those,
   * the most frequent first. Empty for most rarely played champions.
   */
  lateSwaps: LateSwap[];
  /**
   * Supports: upgrade to pick when the support item's quest completes (e.g. Celestial
   * Opposition), adapted to the lane opponent and enemy composition. Absent for other roles.
   */
  questUpgrade?: RecommendedItem;
}

/**
 * A cell of the rune page heatmap (keystone, rune, secondary tree or stat shard): `share` is of
 * its slot (see `RunePageOptions`), `delta` vs the other choices of that slot, on every game,
 * shrunk toward the same choice's record over every champion (no context of this game moves a
 * rune). `reasons` hold the base record, then for a keystone what players take in this game
 * (`KeystoneOption.adaptations`, descriptive).
 */
export interface RuneCell extends ItemOptionBase {
  /** Rune, tree or shard id. */
  id: number;
}

export interface SecondaryTreeOption extends RuneCell {
  /** Its runes taken as secondaries with the keystone (share of this tree's games, 2 per page). */
  runes: RuneCell[];
}

export interface KeystoneOption extends RuneCell {
  primaryTreeId: number;
  /**
   * How often the keystone is taken against this game's lane opponent(s) and enemy team profile
   * (largest difference first); absent when none is clear. Also among `reasons`.
   */
  adaptations?: ChoiceAdaptation[];
  /** Primary minor runes taken with this keystone, any row (share of the keystone's games). */
  minors: RuneCell[];
  /** Secondary trees taken with this keystone (share of the keystone's games). */
  secondaryTrees: SecondaryTreeOption[];
  /** The page recommended with this keystone: secondary tree and the 5 runes after the keystone. */
  page: { secondaryTreeId: number; runeIds: number[] };
}

/**
 * Everything the champion + role takes on its rune pages, for a heatmap of the real page: each
 * keystone taken in at least 0.5 % of the games (share of all pages, `delta` order) with what is
 * taken under it, and the stat shards of each row (share of all pages, whatever the keystone).
 */
export interface RunePageOptions {
  keystones: KeystoneOption[];
  /** Per stat shard row (0 offense, 1 flex, 2 defense): every shard taken there, `delta` order. */
  shards: RuneCell[][];
}

export interface RunesRecommendation {
  primaryTreeId: number;
  secondaryTreeId: number;
  /** 6 ids: keystone, 3 primary, 2 secondary (same order as Riot's perks). */
  runeIds: number[];
  /** 3 ids: offense, flex, defense. */
  statShardIds: number[];
  /** LCU-ready `selectedPerkIds`: `[...runeIds, ...statShardIds]` (9 ids). */
  selectedPerkIds: number[];
  games: number;
  winRate: number;
  reasons: Reason[];
  /** The heatmap of the rune page (absent from APIs older than desktop 0.11.0). */
  options?: RunePageOptions;
}

/**
 * A pair of summoner spells scored on every game (`delta`), `reasons` the base record, then what
 * players take in this game.
 */
export interface SpellOption extends ItemOptionBase {
  /** Flash first when taken. */
  spellIds: [number, number];
  /**
   * How often the pair is taken against this game's lane opponent(s) and enemy team profile
   * (largest difference first); absent when none is clear. Also among `reasons`.
   */
  adaptations?: ChoiceAdaptation[];
}

export interface SummonerSpellsRecommendation {
  /** Two spell ids, most common D/F order (the desktop puts Flash on the user's chosen key). */
  spellIds: [number, number];
  games: number;
  winRate: number;
  reasons: Reason[];
  /**
   * Every pair taken in at least 0.5 % of the games, and any rarer pair players clearly take
   * more in this game (it has `adaptations`), ranked by delta (absent from APIs older than
   * desktop 0.11.0).
   */
  options?: SpellOption[];
}

export interface SkillOrderRecommendation {
  /** Skill slots (1=Q 2=W 3=E 4=R) taken at levels 1, 2, 3. */
  firstLevels: number[];
  /** Basic abilities in max order, e.g. [1, 3, 2] = max Q, then E, then W. */
  maxOrder: number[];
  /** Full level 1..18 sequence when available (may be shorter). */
  sequence: number[];
  games: number;
  winRate: number;
  reasons: Reason[];
}

export interface BuildResponse {
  championId: number;
  role: Position;
  /** Patches whose data was used, newest first (see `PickCandidate.patchesUsed`). */
  patchesUsed: PatchId[];
  /**
   * Effective games of champion+role: the current patch's, plus the previous patch's up to the
   * prior's cap.
   */
  games: number;
  /** 0..1 */
  confidence: number;
  items: ItemsRecommendation;
  runes: RunesRecommendation;
  summonerSpells: SummonerSpellsRecommendation;
  skillOrder: SkillOrderRecommendation;
  /**
   * How the lane phase goes for this champion vs the lane opponent (the one the build adapts
   * to, guessed when enemy roles are unknown): `lane_phase` reasons at 10 min, then 15 min, each
   * only with enough matchups. Absent when there is no lane opponent or too few matchups.
   */
  lanePhase?: Reason[];
}

// ---------------------------------------------------------------------------
// POST /recommendations/draft
// Win probability and damage profile of a draft in any state (draft planner, champion select).
// ---------------------------------------------------------------------------

export const DRAFT_SIDES = ['blue', 'red'] as const;
export type DraftSide = (typeof DRAFT_SIDES)[number];

export const draftRequestSchema = z.object({
  /** "Our" team: the win probability is theirs. Champions picked so far; `role` null = unknown. */
  allies: z.array(buildParticipantSchema).max(5).default([]),
  /** The other team's picks so far; `role` null = unknown. */
  enemies: z.array(buildParticipantSchema).max(5).default([]),
  /** Side of `allies` when known: the sides do not win as often. */
  side: z.enum(DRAFT_SIDES).nullable().default(null),
  /**
   * Platform the match is played on, when known: the side edge is then that platform's (the
   * sides do not win as often on every server). Absent or null: every platform.
   */
  platform: z.enum(PLATFORMS).nullable().optional(),
  patch: patchIdSchema.optional(),
});

/** Parsed body of `POST /recommendations/draft` (defaults applied). */
export type DraftRequest = z.infer<typeof draftRequestSchema>;
export type DraftRequestInput = z.input<typeof draftRequestSchema>;

/** Average damage to champions per minute of one champion, split by type. */
export interface ChampionDamage {
  championId: number;
  physical: number;
  magic: number;
  true: number;
}

/** A team's damage: the sum of its picked champions' average damage per minute, by type. */
export interface TeamDamage {
  physical: number;
  magic: number;
  true: number;
  champions: ChampionDamage[];
}

export interface DraftEvaluationResponse {
  /** Current patch at request time. */
  patch: PatchId;
  /** Patches whose data was used (newest first); the previous one when a champion needed it. */
  patchesUsed: PatchId[];
  /** Probability that `allies` win (0.05–0.95), 0.5 ± the side edge with no champion picked. */
  winProbability: number;
  /**
   * What moves the probability, largest first, from the allies' point of view (`delta` > 0
   * helps them): each champion's strength (`base`), lane matchups and other enemy pairs
   * (`matchup`), duos and other ally pairs (`duo` / `with_comp`), the side (`side`).
   */
  reasons: Reason[];
  damage: { allies: TeamDamage; enemies: TeamDamage };
  /**
   * Each team's early / late profile: the sum of its known champions' game-length deltas in their
   * given or guessed roles. Explains, never changes `winProbability`.
   */
  gameLength?: { allies: TeamGameLength; enemies: TeamGameLength };
  /**
   * The role each champion was evaluated in: the given one (`known`), else guessed from the
   * champions' play rates among the roles left. Absent from servers older than this field.
   */
  roles?: { allies: DraftRole[]; enemies: DraftRole[] };
  /**
   * Each team's early / mid / late power: the sums of its champions' power bands in their given or
   * guessed roles. Explains, never changes `winProbability`.
   */
  power?: { allies: TeamPower; enemies: TeamPower };
  /**
   * What produced `winProbability` (absent from older APIs). With the draft model the
   * probability is σ(logit) of the known champions and the reasons are its exact terms, each
   * logit × 0.25.
   */
  scoring?: ScoringSource;
}

/** A drafted champion's role in the evaluation. */
export interface DraftRole {
  championId: number;
  role: Position;
  /** Given in the request (false: guessed). */
  known: boolean;
}

// ---------------------------------------------------------------------------
// GET /tierlist?role=UTILITY&patch=latest
// (kept in its own block: route, query schema and response types)
// ---------------------------------------------------------------------------

export const TIER_LIST_ROUTE = '/tierlist';

export const TIERS = ['S', 'A', 'B', 'C', 'D'] as const;
export type Tier = (typeof TIERS)[number];

/** Server filter of the tier list: one platform, or 'ALL' (default). */
export const TIER_LIST_PLATFORMS = ['ALL', ...PLATFORMS] as const;
export type TierListPlatform = (typeof TIER_LIST_PLATFORMS)[number];

/**
 * Rank filter of the tier list, on the rounded average rank of each game's ten players
 * (Challenger 3, Grandmaster 2, Master 1, anything else 0; each player's current solo tier, not
 * the tier at match time), so whole lobbies are counted and a filtered role averages 50 %:
 * 'DIAMOND' = Diamond+ (default, every stored game: the matches come from the Master+ ladders and
 * the tracked Diamond players), 'MASTER' = games averaging Master or above, 'GRANDMASTER' =
 * Grandmaster or above, 'CHALLENGER' = Challenger. Under any server/rank filter a champion's score
 * is its unfiltered score moved toward its filtered delta; win/pick/ban rates and games are the
 * filtered ones.
 */
export const TIER_LIST_RANKS = ['DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'] as const;
export type TierListRank = (typeof TIER_LIST_RANKS)[number];

export interface TierListFilters {
  platform: TierListPlatform;
  rank: TierListRank;
}

export const DEFAULT_TIER_LIST_FILTERS: TierListFilters = { platform: 'ALL', rank: 'DIAMOND' };

/** Filters from untrusted input (IPC, local storage): unknown values fall back to the defaults. */
export function toTierListFilters(value: unknown): TierListFilters {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const pick = <T extends string>(list: readonly T[], x: unknown, fallback: T): T =>
    list.includes(x as T) ? (x as T) : fallback;
  return {
    platform: pick(TIER_LIST_PLATFORMS, v.platform, DEFAULT_TIER_LIST_FILTERS.platform),
    rank: pick(TIER_LIST_RANKS, v.rank, DEFAULT_TIER_LIST_FILTERS.rank),
  };
}

/**
 * Query string of `GET /tierlist`. `patch` = a patch id or 'latest' (default). `platform` and
 * `rank` filter the counted players (defaults: every server, Diamond+ = no rank filter).
 */
export const tierListQuerySchema = z.object({
  role: positionSchema,
  patch: z.union([z.literal('latest'), patchIdSchema]).default('latest'),
  platform: z.enum(TIER_LIST_PLATFORMS).default('ALL'),
  rank: z.enum(TIER_LIST_RANKS).default('DIAMOND'),
});
export type TierListQuery = z.infer<typeof tierListQuerySchema>;
export type TierListQueryInput = z.input<typeof tierListQuerySchema>;

/** A lane opponent, duo partner or other ally of a tier list champion. */
export interface TierListRelation {
  championId: number;
  /** Role of the opponent / ally (bot lane opponents can be BOTTOM or UTILITY). */
  role: Position;
  /** Win-rate delta vs the champion's own baseline, shrunk by sample size like the picks engine. */
  delta: number;
  /** Raw win rate of the champion in those games. */
  winRate: number;
  /** Games (matchups) the champion played vs / with this one. */
  games: number;
  /** 0..1, derived from `games` (same scale as the picks engine's matchup / duo / pair parts). */
  confidence: number;
  /**
   * Matchups only: lane-phase difference at 10 min vs this opponent. Omitted with server/rank
   * filters (unfiltered data only) or when the sample is too small.
   */
  lane?: LanePhaseDiff;
}

export interface TierListEntry {
  championId: number;
  tier: Tier;
  /** Shrunk win-rate delta vs the role average (higher = better); entries are sorted by it. */
  score: number;
  /** Win rate of champion+role on `patchesUsed`. */
  winRate: number;
  /**
   * Real games of champion+role on `patchesUsed`: the current patch's, plus all of the previous
   * patch's when it is listed. Shrinkage and confidence use the effective games instead (the
   * previous patch counting for at most the prior's cap).
   */
  games: number;
  /** Share of the matches where this champion was picked in the role, on the patches used, weighted like the games (its games / half the role's games: two players per role per match; ~2 summed over a role). */
  pickRate: number;
  /**
   * Share of matches where this champion was banned (by either team), on the patches used,
   * weighted like the games. With a rank
   * filter: share of the counted players' matches (a match counts once per counted player in it).
   */
  banRate: number;
  /** 0..1, derived from the sample size. */
  confidence: number;
  /** Current patch, plus the previous one while it still weighs at least 10 % (like the picks engine). */
  patchesUsed: PatchId[];
}

export interface TierListResponse {
  role: Position;
  /** Requested patch ('latest' resolved to the current patch). */
  patch: PatchId;
  /** Filters applied (defaults filled in). Every count and rate below is restricted to them. */
  filters: TierListFilters;
  /** Games played in this role on `patch` (one per team per match) by the counted players. */
  roleGames: number;
  /** Sorted by score, descending. */
  entries: TierListEntry[];
}

// ---------------------------------------------------------------------------
// GET /tierlist/champion?role=UTILITY&championId=111&patch=latest
// Matchups, duos and synergies of one tier list champion, fetched when it is selected (the
// tier list stays light). Same query as /tierlist plus the champion, so a filter added to
// `tierListQuerySchema` applies here too.
// ---------------------------------------------------------------------------

export const TIER_LIST_CHAMPION_ROUTE = '/tierlist/champion';

export const tierListChampionQuerySchema = tierListQuerySchema.extend({
  championId: z.coerce.number().pipe(championIdSchema),
});
export type TierListChampionQuery = z.infer<typeof tierListChampionQuerySchema>;
export type TierListChampionQueryInput = z.input<typeof tierListChampionQuerySchema>;

export interface TierListChampionResponse {
  role: Position;
  /** Requested patch ('latest' resolved to the current patch). */
  patch: PatchId;
  championId: number;
  /** Same per-champion patch choice as its tier list entry. */
  patchesUsed: PatchId[];
  /**
   * Real games of champion+role on `patchesUsed` (as `TierListEntry.games`), and its win rate:
   * the baseline of every delta below.
   */
  games: number;
  winRate: number;
  /**
   * Lane opponents (bot lane: both enemy bot laners) with enough games, sorted by shrunk delta,
   * best first: the worst ones are at the end.
   */
  matchups: TierListRelation[];
  /** Duo partners (UTILITY↔BOTTOM, MIDDLE↔JUNGLE, TOP↔JUNGLE), best first. */
  duos: TierListRelation[];
  /**
   * Allies in the other (non-duo) roles, best first. Null with server/rank filters: the filtered
   * stats only keep lane opponents and duo partners.
   */
  synergies: TierListRelation[] | null;
  /** Filters applied (defaults filled in). */
  filters: TierListFilters;
  /**
   * Early / late game profile of champion+role (current and previous patch summed, or the
   * requested patch alone). Omitted with server/rank filters (unfiltered data only) and when
   * both deltas lack games.
   */
  gameLength?: GameLengthProfile;
  /**
   * Power curve of champion+role (current and previous patch summed, or the requested patch
   * alone). Omitted with server/rank filters (unfiltered data only) and under
   * `power.minGames` games.
   */
  powerCurve?: PowerCurve;
}

// ---------------------------------------------------------------------------
// GET /patch-changes/index and GET /patch-changes?patch=latest[&build=16.23.8418428]
// Champion and item values changed by each game build, from the game files (Community Dragon).
// ---------------------------------------------------------------------------

export const PATCH_CHANGES_ROUTE = '/patch-changes';
export const PATCH_CHANGES_INDEX_ROUTE = '/patch-changes/index';

/** A game build: Community Dragon's content version without its branch ('16.23.8418428'). */
export const gameBuildSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, 'expected a game build like "16.23.8418428"');

/**
 * Query string of `GET /patch-changes`. `patch` = a patch id or 'latest' (default: the newest
 * patch with a patch diff). Without `build`: the patch diff; with it: that build's diff (the patch
 * diff or a hotfix) of the patch.
 */
export const patchChangesQuerySchema = z.object({
  patch: z.union([z.literal('latest'), patchIdSchema]).default('latest'),
  build: gameBuildSchema.optional(),
});
export type PatchChangesQuery = z.infer<typeof patchChangesQuerySchema>;
export type PatchChangesQueryInput = z.input<typeof patchChangesQuerySchema>;

/**
 * One diff. `patch`: the first build read of a patch vs the newest build of the previous patch.
 * `hotfix`: a later build vs the build before it (most change nothing: `gameplayChanged` false).
 */
export interface PatchChangeSetSummary {
  patch: PatchId;
  build: string;
  kind: 'patch' | 'hotfix';
  /**
   * 'live': read when the build came out. 'backfill': read afterwards from both patches' final
   * builds, so the patch's mid-patch changes are merged in ("final build, includes mid-patch
   * changes").
   */
  source: 'live' | 'backfill';
  basePatch: PatchId;
  baseBuild: string;
  /** When the worker first read the build (ISO 8601); for a backfill, when it was backfilled. */
  detectedAt: string;
  changedChampions: number;
  changedItems: number;
  gameplayChanged: boolean;
}

export interface PatchChangesIndexResponse {
  /** Newest patch first; each patch's sets in build order (the patch diff first). */
  patches: { patch: PatchId; sets: PatchChangeSetSummary[] }[];
}

/** One changed value. */
export interface PatchValueChange {
  /** Champions: Q W E R, P (passive), base (base stats), other; items: null. */
  slot: string | null;
  /** The game object holding the value ('EzrealR', 'EzrealEMissile'); null for base stats and items. */
  spellName: string | null;
  /** The spell calculation of a ratio ('Damage'), else null. */
  calculation: string | null;
  /**
   * 'BaseDamage', 'Cooldown', 'Cost', a ratio ('bonusAdRatio', 'apRatio'…), a base stat
   * ('attackRange'); 'added' / 'removed' for a whole spell object (no values).
   */
  valueName: string;
  /** Per rank (rank 1 first) for a spell value, else one value; null when absent on that side. */
  oldValues: number[] | null;
  newValues: number[] | null;
  /** Where in the game file (debugging). */
  path: string;
}

export interface PatchEntityChange {
  /** 'new' / 'removed' (no values) or 'changed'. */
  status: 'changed' | 'new' | 'removed';
  name: string;
  changes: PatchValueChange[];
}

export interface PatchChampionChange extends PatchEntityChange {
  championId: number;
}

export interface PatchItemChange extends PatchEntityChange {
  itemId: number;
}

export interface PatchChangesResponse extends PatchChangeSetSummary {
  /** By name. */
  champions: PatchChampionChange[];
  items: PatchItemChange[];
  /** The hotfixes of the patch (summaries), in build order: fetch one with `build`. */
  hotfixes: PatchChangeSetSummary[];
}

// ---------------------------------------------------------------------------
// GET /patch-notes?patch=latest[&build=16.23.8418428]
// The patch changes classified for the patch notes page: buff / nerf per value, weighted per
// champion by how it deals damage, the changed items, and who builds them.
// ---------------------------------------------------------------------------

export const PATCH_NOTES_ROUTE = '/patch-notes';

/** Same query as `GET /patch-changes`. */
export const patchNotesQuerySchema = patchChangesQuerySchema;
export type PatchNotesQuery = PatchChangesQuery;
export type PatchNotesQueryInput = PatchChangesQueryInput;

/** What a change does for the champion (or for the item's buyers). */
export type PatchNoteDirection = 'buff' | 'nerf' | 'neutral';

/**
 * How to show a value: `percent` = a fraction shown ×100 (1.15 → 115%), `percentPoints` = already
 * in percent (9 → 9%), `seconds`, `flat` (damage, range, gold…).
 */
export type PatchNoteUnit = 'percent' | 'percentPoints' | 'seconds' | 'flat';

/**
 * What kind of value changed (the rule that classified it). `technical`: file data with no
 * gameplay meaning we can tell (flags, unnamed values); `other`: a gameplay value whose direction
 * is unclear.
 */
export type PatchNoteCategory =
  | 'damage'
  | 'ratio'
  | 'scaling'
  | 'healing'
  | 'shield'
  | 'cooldown'
  | 'cost'
  | 'castTime'
  | 'range'
  | 'cc'
  | 'duration'
  | 'speed'
  | 'stat'
  | 'price'
  | 'minion'
  | 'other'
  | 'technical';

export interface PatchNoteChange {
  /** Readable name ('Bonus AD ratio', 'Tibbers total HP · level 1 value'). */
  label: string;
  /** Game objects holding this same change (duplicates such as SyndraE / SyndraE5 merged). */
  spellNames: string[];
  calculation: string | null;
  valueName: string;
  /** Per rank (rank 1 first) or one value; null when absent on that side. */
  oldValues: number[] | null;
  newValues: number[] | null;
  unit: PatchNoteUnit;
  category: PatchNoteCategory;
  direction: PatchNoteDirection;
  /**
   * Relative change of the value, ranks averaged ((new − old) / |old|, each rank capped at
   * ±100 %), signed for the champion: positive = buff. 0 when neutral.
   */
  magnitude: number;
  /**
   * How much the value matters to this champion (0–2): a ratio's damage type weighed by the
   * champion's damage split (10 % + 90 % × share), 0.3 for mana costs and minion values, 2 for
   * attack range, 0 for technical values, else 1.
   */
  relevance: number;
  /** `magnitude × relevance`: what the verdict sums. */
  weight: number;
  /** |weight| under 5 %: a small change. */
  minor: boolean;
}

/** Overall verdict of a champion or an item. */
export type PatchNoteVerdict =
  'buff' | 'nerf' | 'mixed' | 'adjusted' | 'reworked' | 'new' | 'removed';

export interface PatchNoteVerdictSummary {
  verdict: PatchNoteVerdict;
  /** Σ of the weights: positive = buff. */
  score: number;
  /** Σ of the positive weights, and Σ of the sizes of the negative ones. */
  buffWeight: number;
  nerfWeight: number;
}

/** The champion's damage split used to weigh its ratios. */
export interface PatchNoteDamageSplit {
  physical: number;
  magic: number;
  true: number;
  /**
   * 'stats': measured (`stats_champion_traits` of `patch`: the patch's own when the stats keep
   * it, else the newest kept one); 'ddragon': Data Dragon's attack / magic ratings; 'none':
   * unknown (half and half).
   */
  source: 'stats' | 'ddragon' | 'none';
  patch: PatchId | null;
  games: number;
}

/** P (passive), Q, W, E, R, base (base stats), other. */
export type PatchNoteSlot = 'P' | 'Q' | 'W' | 'E' | 'R' | 'base' | 'other';

/**
 * Win rate of the champion in one of its main roles on the patch vs the previous patch, each
 * centred on the role's average: positive = it wins more than before, relative to its role.
 */
export interface PatchNoteObserved {
  role: Position;
  delta: number;
  winRate: number;
  previousWinRate: number;
  games: number;
  previousGames: number;
}

export interface PatchNotesChampion extends PatchNoteVerdictSummary {
  championId: number;
  name: string;
  status: 'changed' | 'new' | 'removed';
  damage: PatchNoteDamageSplit;
  /** In slot order P, Q, W, E, R, base, other. */
  spells: { slot: PatchNoteSlot; changes: PatchNoteChange[] }[];
  /** Main roles with enough games on both patches; empty when the stats cannot tell. */
  observed: PatchNoteObserved[];
}

export interface PatchNotesItem extends PatchNoteVerdictSummary {
  itemId: number;
  name: string;
  status: 'changed' | 'new' | 'removed';
  changes: PatchNoteChange[];
}

/** A champion + role that builds a changed item. */
export interface PatchNoteItemUser {
  championId: number;
  role: Position;
  /** Share of the champion + role's games where the item was completed (or started with). */
  share: number;
  games: number;
}

export interface PatchNotesItemUsers {
  itemId: number;
  name: string;
  verdict: PatchNoteVerdict;
  /** Most frequent first. */
  users: PatchNoteItemUser[];
}

export interface PatchNotesResponse extends PatchChangeSetSummary {
  /** The patch's hotfixes, in build order. */
  hotfixes: PatchChangeSetSummary[];
  /** Buffs first, then mixed / adjusted / reworked / new, then nerfs; by score inside each. */
  champions: PatchNotesChampion[];
  /** Same order as the champions. */
  items: PatchNotesItem[];
  /** Each changed item with the champions + roles that build it (stats of `statsPatch`). */
  itemUsers: PatchNotesItemUsers[];
  /** Patch the build shares come from (the stats' current one), null without stats. */
  statsPatch: PatchId | null;
  /** The two patches compared by `observed`, null when not shown. */
  observedPatches: { current: PatchId; previous: PatchId } | null;
  /** The thresholds behind `itemUsers` and `observed`. */
  thresholds: { minItemShare: number; minRoleGames: number; minObservedGames: number };
}

// ---------------------------------------------------------------------------
// POST /lobby and POST /games/ended
// The season record of the ten players of the user's game, for the desktop's lobby view. Only
// once the game has started (never in champion select, where Riot hides who the players are).
// The API only queues the work: the worker finds the game from the user's own Riot ID
// (account-v1, then spectator-v5, whose participants carry the Riot API puuids: the League
// client's player ids are not the API's), then reads each player's ranks (league-v4). The
// desktop repeats the same request every `LOBBY_POLL_MS` until a final status, for at most
// `LOBBY_POLL_MAX_MS`. Never cached. No player id goes in or comes out: players are named by
// team and champion, answered by their index in the request.
//
// A lookup registers its Riot ID (its rank polled, its ranked history kept) once it found it in a
// Summoner's Rift game (the History tab registers one without a game: POST /history/register);
// an IP may bring at most `LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY` new Riot IDs a day, lookups and
// registrations together (`refused` beyond that).
// ---------------------------------------------------------------------------

export const LOBBY_ROUTE = '/lobby';
export const GAME_ENDED_ROUTE = '/games/ended';

/** The desktop asks again this often… */
export const LOBBY_POLL_MS = 3_000;
/** …for at most this long. */
export const LOBBY_POLL_MAX_MS = 5 * 60_000;
/** Riot IDs not registered yet that one IP may ask about in a day. */
export const LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY = 3;

export const LOBBY_TEAMS = ['ally', 'enemy'] as const;
export type LobbyTeam = (typeof LOBBY_TEAMS)[number];

/** The user's own Riot ID (`gameName#tagLine`), as the League client shows it. */
export const riotIdSchema = z.object({
  gameName: z.string().trim().min(1).max(64),
  tagLine: z.string().trim().min(1).max(16),
});
export type RiotId = z.infer<typeof riotIdSchema>;

/** The game in progress (League client `gameData.gameId`). */
export const gameIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const lobbyPlayerRequestSchema = z.object({
  /** Champion the player has in this game (identifies the player within its team). */
  championId: championIdSchema,
  /** Relative to the user. */
  team: z.enum(LOBBY_TEAMS),
});

export const lobbyRequestSchema = z.object({
  /** The user's platform (from the League client). */
  platform: z.enum(PLATFORMS),
  gameId: gameIdSchema,
  /** The user, to find the game (spectator-v5 by the user's account). */
  me: riotIdSchema,
  /** The players of the game (the user included): at most 10, each team + champion once. */
  players: z
    .array(lobbyPlayerRequestSchema)
    .min(1)
    .max(10)
    .refine((list) => new Set(list.map((p) => `${p.team}:${p.championId}`)).size === list.length, {
      message: 'each champion at most once per team',
    }),
});
export type LobbyPlayerRequest = z.infer<typeof lobbyPlayerRequestSchema>;
export type LobbyRequest = z.infer<typeof lobbyRequestSchema>;

export const LOBBY_STATUSES = [
  /** The worker is finding the game (Riot's spectator data can lag the client by a minute). */
  'finding',
  /** Found: the players' ranks are being read. */
  'found',
  /** Every player is in (or the game is not on Summoner's Rift: no players). Final. */
  'done',
  /** Riot does not show this game (custom games, some queues). Final. */
  'not_found',
  /** Unknown Riot ID, or Riot kept failing. Final. */
  'failed',
  /** No worker collects this platform: nothing is queued. Final. */
  'unsupported',
  /** This IP asked about too many new Riot IDs today: nothing is queued. Final. */
  'refused',
] as const;
export type LobbyStatus = (typeof LOBBY_STATUSES)[number];

/** Statuses after which nothing changes: the desktop stops asking. */
export const LOBBY_FINAL_STATUSES: readonly LobbyStatus[] = [
  'done',
  'not_found',
  'failed',
  'unsupported',
  'refused',
];

/** Whether the worker can serve the lookups of this platform right now. */
export const LOBBY_WORKER_STATES = [
  'ok',
  /** No heartbeat for `COLLECTION_STALL_MS`: the worker is not running. */
  'stalled',
  /** Riot rejects the API key. */
  'key_rejected',
  /** The worker does not run this platform (`PLATFORMS`). */
  'unsupported',
] as const;
export type LobbyWorkerState = (typeof LOBBY_WORKER_STATES)[number];

/** A player's rank in one ranked queue this season. */
export interface LobbyQueueRank {
  tier: SoloTier;
  /** 1..4; null for Master+. */
  division: number | null;
  lp: number;
  wins: number;
  losses: number;
  /** wins / (wins + losses); 0 without games. */
  winRate: number;
}

/** Both ranked queues, from the same league-v4 answer; null = unranked in that queue. */
export interface LobbyPlayerRank {
  solo: LobbyQueueRank | null;
  flex: LobbyQueueRank | null;
}

export interface LobbyPlayerResult {
  /** Index of the player in the request. */
  index: number;
  /** Matched to a player of the game Riot shows (same team and champion). */
  matched: boolean;
  /** Nothing more will come for this player (rank read, Riot refused it, or not in the game). */
  loaded: boolean;
  /** Null while unknown (not read yet, refused, not matched). */
  rank: LobbyPlayerRank | null;
}

export interface LobbyResponse {
  status: LobbyStatus;
  worker: LobbyWorkerState;
  /** Queue of the game as Riot shows it (420 solo/duo, 440 flex…); null until found. */
  queueId: number | null;
  /** Same order as the request. */
  players: LobbyPlayerResult[];
}

/**
 * `POST /games/ended`: the user's game is over (League client gameflow `PreEndOfGame`,
 * `WaitingForStats` or `EndOfGame`). For a registered user's ranked game (420 / 440), the
 * worker reads the user's rank again until the game is counted (`game_end` rank snapshots).
 * Idempotent.
 */
export const gameEndedRequestSchema = z.object({
  platform: z.enum(PLATFORMS),
  gameId: gameIdSchema,
  me: riotIdSchema,
});
export type GameEndedRequest = z.infer<typeof gameEndedRequestSchema>;

export const GAME_ENDED_STATUSES = [
  /** The worker will read the user's rank after the game. */
  'scheduled',
  /** Nothing to do: not a registered user, no lookup of this game, or not a ranked queue. */
  'ignored',
  /** No worker collects this platform. */
  'unsupported',
] as const;
export type GameEndedStatus = (typeof GAME_ENDED_STATUSES)[number];

export interface GameEndedResponse {
  status: GameEndedStatus;
}

// ---------------------------------------------------------------------------
// GET /history/:platform/:gameName/:tagLine and GET /history/:platform/:gameName/:tagLine/ranks
// The ranked history (solo/duo and flex) of a player who uses the desktop app, public by Riot ID
// (matched case-insensitively). Games come from match-v5: the last 20 at registration, then the
// rest of the season in the background, and the new ones after each game; the LP of each game is
// computed on read from the player's rank snapshots (`lp-timeline.ts`), and every player's rank
// at the time of the game from the lobby lookup made when it started. Games the snapshots or
// lookups do not cover show without them.
//
// POST /history/register: the desktop's History tab opened. The account logged into the League
// client is registered (or, registered already, its rank and games are read again), counted
// with the lobby lookups in the `LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY` limit. Never cached.
// ---------------------------------------------------------------------------

export const HISTORY_ROUTE = '/history';

/** `/history/EUW1/Fake%20Name/TEST`: the Riot ID parts are URL-encoded. */
export function historyRoute(platform: Platform, gameName: string, tagLine: string): string {
  return `${HISTORY_ROUTE}/${platform}/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`;
}

/** The rank cards of the same player. */
export function historyRanksRoute(platform: Platform, gameName: string, tagLine: string): string {
  return `${historyRoute(platform, gameName, tagLine)}/ranks`;
}

/** The same player's games as the champion stats read them, and their masteries. */
export function historyChampionsRoute(
  platform: Platform,
  gameName: string,
  tagLine: string,
): string {
  return `${historyRoute(platform, gameName, tagLine)}/champions`;
}

/** Games a history page holds by default, and at most. */
export const HISTORY_PAGE_SIZE = 20;
export const HISTORY_MAX_PAGE_SIZE = 50;
/** Games with a known rank after them on a rank card's graph. */
export const HISTORY_SERIES_GAMES = 50;

export const HISTORY_QUEUES = ['420', '440', 'all'] as const;
export type HistoryQueue = (typeof HISTORY_QUEUES)[number];

/** A match-v5 id such as 'EUW1_7234567890'. */
export const matchIdSchema = z.string().regex(/^[A-Z0-9]{2,6}_\d{1,20}$/, 'expected a match id');

export const historyQuerySchema = z.object({
  /** Solo/duo (420), flex (440) or both. */
  queue: z.enum(HISTORY_QUEUES).default('all'),
  /** The page after this game (the last one of the previous page). */
  before: matchIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(HISTORY_MAX_PAGE_SIZE).default(HISTORY_PAGE_SIZE),
});
export type HistoryQuery = z.infer<typeof historyQuerySchema>;
export type HistoryQueryInput = z.input<typeof historyQuerySchema>;

/** The Riot ID and platform of a history request (the path). */
export const historyPlayerSchema = riotIdSchema.extend({ platform: z.enum(PLATFORMS) });
export type HistoryPlayer = z.infer<typeof historyPlayerSchema>;

/** A rank in one queue: tier, division (1..4, null for Master and above) and LP. */
export interface HistoryRank {
  tier: SoloTier;
  division: number | null;
  lp: number;
}

/** A player's record in the game's queue when it started; `tier` null = unranked then. */
export interface HistoryRankAtGame {
  tier: SoloTier | null;
  division: number | null;
  lp: number;
  wins: number;
  losses: number;
  /** wins / (wins + losses); 0 without games. */
  winRate: number;
}

/**
 * The LP the game gave or took. `exact`: this game alone; `combined`: `games` games between the
 * same two snapshots share `delta`; `placement`: no rank before or after it; `unknown`: not
 * covered by the snapshots.
 */
export interface HistoryLp {
  kind: 'exact' | 'combined' | 'placement' | 'unknown';
  delta: number | null;
  /** How many games share `delta` (1 for `exact`). */
  games: number | null;
  before: HistoryRank | null;
  after: HistoryRank | null;
  /** A change of tier or division ('up' to `after`). */
  promotion: 'up' | 'down' | null;
}

/** A player's impact score in one game. */
export interface HistoryImpact {
  /** 0..100. */
  score: number;
  /** 1 = the best score of the game's players who have one. */
  rank: number;
  axes: Record<ImpactAxis, number>;
}

export interface HistoryParticipant {
  /** 1..10. */
  participantId: number;
  /** The player whose history this is. */
  me: boolean;
  gameName: string | null;
  tagLine: string | null;
  /** 100 (blue) or 200 (red). */
  teamId: number;
  win: boolean;
  championId: number;
  /** Null when Riot could not tell the lane, or the game was not read for it yet. */
  position: Position | null;
  champLevel: number;
  spell1Id: number;
  spell2Id: number;
  keystoneId: number | null;
  primaryStyleId: number | null;
  subStyleId: number | null;
  /** item0..item6 (the trinket last); 0 = empty slot. */
  items: number[];
  kills: number;
  deaths: number;
  assists: number;
  damageToChampions: number;
  goldEarned: number;
  /** Lane minions + monsters. */
  cs: number;
  visionScore: number;
  wardsPlaced: number;
  wardsKilled: number;
  controlWardsPlaced: number;
  /** Null in a remake, without a position, or when the game was not read for it. */
  impact: HistoryImpact | null;
  /** Rank in the game's queue when the game started; null when no lookup read it. */
  rankAtGame: HistoryRankAtGame | null;
}

export interface HistoryGame {
  matchId: string;
  /** 420 solo/duo or 440 flex. */
  queueId: number;
  /** ISO time the game started. */
  startedAt: string;
  durationS: number;
  win: boolean;
  remake: boolean;
  lp: HistoryLp;
  /** The player's own participant (also in `participants`). */
  me: HistoryParticipant;
  /** All ten, by participant id. */
  participants: HistoryParticipant[];
}

export interface HistoryPlayerInfo {
  /** Riot's spelling of the Riot ID. */
  gameName: string;
  tagLine: string;
  platform: Platform;
}

export const HISTORY_SYNC_STATES = [
  /** The Riot ID is being registered (the register answer only: the reads are 404 until then). */
  'registering',
  /** The last 20 ranked games are being fetched. */
  'first_page',
  /** The rank and the games since the last read are being fetched. */
  'updating',
  /** The rest of the season's games are being fetched in the background, oldest last. */
  'season',
  /** Every game of the season Riot lists is stored. */
  'done',
] as const;
export type HistorySyncState = (typeof HISTORY_SYNC_STATES)[number];

/** States where the answer is about to change: the desktop asks again every `HISTORY_SYNC_POLL_MS`. */
export const HISTORY_SYNC_ACTIVE_STATES: readonly HistorySyncState[] = [
  'registering',
  'first_page',
  'updating',
];
/** The desktop asks again this often while a sync is active… */
export const HISTORY_SYNC_POLL_MS = 5_000;
/** …for at most this long. */
export const HISTORY_SYNC_POLL_MAX_MS = 10 * 60_000;

/** Where the server stands in fetching a player's history (no puuid, no IP). */
export interface HistorySync {
  state: HistorySyncState;
  /** Ranked games stored. */
  games: number;
  /** The season's ranked games Riot counts (solo + flex wins + losses); null while not read. */
  seasonGames: number | null;
}

export interface HistoryResponse {
  player: HistoryPlayerInfo;
  /** Newest first. */
  games: HistoryGame[];
  /**
   * `before` of the next page; null when this page is the last one stored (while `sync.state` is
   * `season`, asking for the page after the last game makes the next ones come sooner).
   */
  nextBefore: string | null;
  sync: HistorySync;
}

/** A point of a rank card's graph: the rank after a game (`matchId`) or an adjustment (null). */
export interface HistorySeriesPoint {
  /** ISO time. */
  at: string;
  /** One scale across tiers (`ladderLp`): Iron IV 0, +100 a division, +400 a tier. */
  ladderLp: number;
  tier: SoloTier;
  division: number | null;
  lp: number;
  matchId: string | null;
}

export interface HistoryQueueRanks {
  /** 420 or 440. */
  queueId: number;
  /** From the latest snapshot; null when unranked or never read. */
  current: (HistoryRank & { wins: number; losses: number; winRate: number }) | null;
  /**
   * The last `HISTORY_SERIES_GAMES` games with a known rank after them and the adjustments among
   * them, after the point just before them (the rank the first one started from), oldest first.
   */
  series: HistorySeriesPoint[];
}

export interface HistoryRanksResponse {
  player: HistoryPlayerInfo;
  /** Solo/duo, then flex. */
  queues: HistoryQueueRanks[];
  sync: HistorySync;
}

/**
 * The LP change a champion's games are summed from. Games between the same two snapshots (a
 * `run`) share one change: it belongs to a champion only when every game of the run does.
 */
export interface HistoryChampionLp {
  /** The LP of the whole run. */
  delta: number;
  /** The run's id and how many games it holds (1: the game's own LP). */
  run: string;
  games: number;
}

/** One ranked game from the player's side only (remakes left out). */
export interface HistoryChampionGame {
  matchId: string;
  /** 420 solo/duo or 440 flex. */
  queueId: number;
  /** The year of the ranked season (2026: the patches 16.x). */
  season: number;
  /** ISO time the game started. */
  startedAt: string;
  durationS: number;
  championId: number;
  /** Null when Riot could not tell the lane, or the game was not read for it yet. */
  position: Position | null;
  win: boolean;
  kills: number;
  deaths: number;
  assists: number;
  /** Kills of the player's team. */
  teamKills: number;
  goldEarned: number;
  cs: number;
  visionScore: number;
  wardsPlaced: number;
  wardsKilled: number;
  /** Null when the game was not read for them yet. */
  controlWardsBought: number | null;
  /** Null when the rank snapshots do not cover the game. */
  lp: HistoryChampionLp | null;
  /** The player's impact score; null without a position, or when the game was not read for it. */
  impact: ImpactScore | null;
  /** Their lane opponent's; null without one, too. */
  opponentImpact: ImpactScore | null;
}

export interface HistoryMasteryDto {
  championId: number;
  level: number;
  points: number;
}

/**
 * Every stored game of the player, for the champion stats: the view filters (lane, queue,
 * season) and sums them itself, so changing a filter asks nothing.
 */
export interface HistoryChampionsResponse {
  player: HistoryPlayerInfo;
  /** Oldest first. */
  games: HistoryChampionGame[];
  /** Null while never read. */
  masteries: HistoryMasteryDto[] | null;
  sync: HistorySync;
}

export const HISTORY_REGISTER_ROUTE = '/history/register';

/** The account logged into the League client, as the desktop's main process reads it. */
export const historyRegisterRequestSchema = z.object({
  platform: z.enum(PLATFORMS),
  me: riotIdSchema,
});
export type HistoryRegisterRequest = z.infer<typeof historyRegisterRequestSchema>;

export const HISTORY_REGISTER_STATUSES = [
  /** Registered: the history reads answer (a refresh is under way when `sync` says so). */
  'registered',
  /** Queued: the worker is resolving the Riot ID; ask again. */
  'pending',
  /** This IP brought too many new Riot IDs today: nothing is queued. Final. */
  'refused',
  /** No worker collects this platform: nothing is queued. Final. */
  'unsupported',
  /** Unknown Riot ID, or Riot kept failing. Final. */
  'failed',
] as const;
export type HistoryRegisterStatus = (typeof HISTORY_REGISTER_STATUSES)[number];

export interface HistoryRegisterResponse {
  status: HistoryRegisterStatus;
  /** Null when nothing is registered nor queued (`refused`, `unsupported`, `failed`). */
  sync: HistorySync | null;
}

// ---------------------------------------------------------------------------
// Web page views and who calls (usage counts)
//
// The web app tells the API which of its views a visitor opened (one POST per page view, through
// a Server Action: no cookie, no identifier), and the gateway tells it which client and country
// a request comes from. The API keeps aggregate counts only (docs/monitoring.md).
// ---------------------------------------------------------------------------

export const VISIT_ROUTE = '/visit';

/** The web app's views, and its 404 (an address that is no page). */
export const WEB_PAGES = ['tierlist', 'draft', 'patches', 'history', 'not-found'] as const;
export type WebPage = (typeof WEB_PAGES)[number];

export const visitRequestSchema = z.object({ page: z.enum(WEB_PAGES) });
export type VisitRequest = z.infer<typeof visitRequestSchema>;

export interface VisitResponse {
  ok: true;
}

/**
 * Gateway → API: the caller's country, two capital letters (Vercel's `x-vercel-ip-country`).
 * Like `X-Client-IP`, the API reads it only on requests that carry the gateway token.
 */
export const CLIENT_COUNTRY_HEADER = 'X-Client-Country';

/**
 * Gateway → API values of `CLIENT_HEADER`: the web app's own posts, and a desktop that sent no
 * readable header (versions up to 0.13.3).
 */
export const WEB_CLIENT_HEADER_VALUE = 'web';
export const UNKNOWN_DESKTOP_HEADER_VALUE = 'desktop/unknown';
