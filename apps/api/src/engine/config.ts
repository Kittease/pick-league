/**
 * Every weight and threshold of the recommendation engine, in one place.
 *
 * Deltas are win-rate differences (0.028 = +2.8 points). Each delta is shrunk toward 0 with
 * `delta * n / (n + k)` (empirical-Bayes style), where `k` is the "prior strength" below: a delta
 * backed by `k` games keeps half of its value.
 *
 * The `k` values come from the data. First (patch 16.22, ~300k matches, Nov 2026) a held-out fit
 * (statistics from a random 80 % of the matches, the other 20 % scored) picked, for each kind of
 * delta, the `k` at which that component's fitted weight is 1. A random split flatters the engine
 * (matches of the same day and players on both sides), so the picks' pair `k` were refit on a
 * replay of production over 16.23 (Nov 2026, 665k stored matches): for each of its 8 days, the
 * stats of all of 16.22 + the earlier days of 16.23 predict that day's matches (346k in all); `k`
 * fit by log-loss on days 1–4, checked on days 5–8. Re-measure them with
 * `apps/api/scripts/calibrate.ts` (statistics from the earlier matches of a patch, the latest
 * ones scored).
 */
import { COMP_TRAITS, type CompTrait, PICK_TIER_WIDTH, type Position } from '@pick-league/shared';

export const ENGINE_CONFIG = {
  /**
   * The previous patch as a prior. Each statistic's previous-patch sample always contributes but
   * counts for at most `cap` games (weight `min(1, cap / previous games)`), so it fades as games
   * of the current patch arrive, with no threshold. Simulated inside 16.22: the strength estimate
   * was off by 0.65–0.80 points with a cap of 1,200 games, 1.06–1.50 when the previous patch was
   * dropped at 150 games. Replaying 16.23 day by day (each day predicted from 16.22 + its earlier
   * days), a cap of 5,000 did better than 1,200 from the second day on (slightly worse on the
   * patch day itself); with the refit `picks.shrinkK`, days 5–8 log-loss 6869.6e-4 → 6866.1e-4.
   */
  previousPatchPrior: {
    /** A champion+role's own record. */
    strength: 5000,
    /**
     * A champion+role's own record when the champion changed on the current patch (its values in
     * the game files, any role): the previous patch says less about it. Replaying 16.23 day by
     * day, 1,000 on the changed champions' own strength was best on the patch day (games with a
     * changed champion: log-loss 6884.66e-4 → 6884.02e-4, calibration slope 0.84 → 0.87) and
     * neutral afterwards; a smaller cap on the pairs involving them was always slightly worse, so
     * pairs keep `pair`.
     */
    changedStrength: 1000,
    /** Each pair statistic: a matchup, a duo, another ally or enemy, a composition trait, a lane phase. */
    pair: 5000,
    /**
     * Builds: one factor per champion+role, from its previous-patch games (choices stay comparable).
     * Much larger than the strength cap: a build splits the champion's games between many choices
     * and contexts (a situational item needs 15 games vs one enemy trait or lane opponent). On the
     * first day of 16.23, Rell support (19,000 games on 16.22) kept 1 of her 4 situational items
     * with a cap of 10,000 and none with 3,000; only the few champions played more than this are
     * scaled down at all.
     */
    build: 20_000,
    /**
     * The side edge of the draft evaluation, on every platform. It moves between patches (blue
     * won 48.6 % of the 16.22 matches, 49.5 % of the 16.23 ones, ±0.17): summing both patches
     * unweighted left every blue probability of 16.23 ~0.85 points too low.
     */
    side: 20_000,
    /**
     * The side edge on the request's platform (EUW1 46.9 → 48.3 %, KR 49.0 → 49.8, NA1 48.8 →
     * 49.2, VN2 50.1 → 50.8 from 16.22 to 16.23): ~1.5e-4 better log-loss than every platform's.
     */
    sidePlatform: 5_000,
    /** `patchesUsed` lists the previous patch from this share of the effective games. */
    listedShare: 0.1,
    /** A `patch_fallback` reason says so from this share. */
    reasonShare: 0.5,
  },
  /** Champions with fewer games in the role (on the patch used) are not candidates. */
  minCandidateGames: 20,

  picks: {
    /**
     * Score = sum of weight × shrunk delta: an estimate of the candidate's win-rate difference.
     * With the `k` below calibrated on the data, every weight is 1: the held-out fit put the
     * champion's own strength and the lane matchup at ~1 and no other weighting did reliably
     * better. The champion's own strength is the largest real effect (±3.3 points between the
     * champions of a role), lane matchups come next (±1.4), then duo synergy (±1.1) and the other
     * pairs (≤ ±0.7). Reasons are still listed lane > duo > comp > base.
     */
    weights: {
      /** Enemy in the same role (the lane opponent). */
      matchup: 1,
      /** Bot lane: the other enemy of the 2v2 (support vs ADC, ADC vs support). */
      laneSecondary: 1,
      /** Duo partner (UTILITY↔BOTTOM, MIDDLE↔JUNGLE, TOP↔JUNGLE). */
      duo: 1,
      /** Enemy composition traits (shared across active traits). */
      vsComp: 1,
      /** Ally composition traits (shared across active traits). */
      withComp: 1,
      /** Each non-lane enemy (pairwise). */
      otherEnemy: 1,
      /** Each non-duo ally (pairwise). */
      otherAlly: 1,
      /** Champion's own win rate in the role vs the role average. */
      base: 1,
    },
    /**
     * Shrinkage prior strength per kind (games). Pair deltas (matchup, duo, other enemies and
     * allies) are measured against what the role usually does vs/with that champion (the other
     * champion's own strength is the same for every candidate), so these `k` fit that interaction
     * alone: it is small, hence the large values. They were first set where the held-out weight
     * of each kind was ~1 on a random split of 16.22 (lane 600, other bot laner 1,600, other
     * enemies 3,500, duo 4,000, other allies 10,000; summed score slope 0.98 ± 0.04). Replaying
     * 16.23 day by day, the held-out weights with those `k` were base 0.93–0.98, lane 0.85, other
     * bot laner 0.6–0.76, other enemies 1.2, duo 1.4–1.5, other allies 1.1–1.3 and the summed
     * score's slope 0.92; a log-loss refit (days 1–4, checked on days 5–8) gave the values below
     * (base and other enemies unchanged), with a slope of ~0.96 on the later days.
     */
    shrinkK: {
      base: 250,
      matchup: 900,
      laneSecondary: 2400,
      duo: 3000,
      otherEnemy: 3500,
      otherAlly: 7500,
      /** No measurable effect of enemy traits on 16.22, a small one for ally traits (k ≈ 2,800). */
      comp: 3000,
    },
    /** Number of candidates returned by default. */
    defaultLimit: 20,
    /**
     * Width of a pick tier, as a win-rate difference (0.025 = 2.5 points; `score` is a sum of
     * win-rate differences in the same unit). Across refits two candidates are ordered the same
     * way ≥ 90 % of the time only when about 2–2.5 points apart: within 2.5 points of the best
     * there are typically ~15 candidates, so the clients show tiers, not a strict rank.
     */
    tierWidth: PICK_TIER_WIDTH,
    /** A reason is listed only if its |shrunk delta| reaches this, unless it is a lane/duo reason. */
    minReasonDelta: 0.002,
  },

  /** Composition traits need at least this many known champions on that side. */
  minTraitChampions: 2,

  build: {
    /** A choice needs this many games to be recommended (else the most played one is used). */
    minChoiceGames: 10,
    /** Bonus per unit of play share when ranking choices (0.05 → a 100 % share is worth +5 points). */
    popularityWeight: 0.05,
    /**
     * Prior strength for choice deltas, per kind (measured on 16.22). Each choice is compared
     * with the other choices of its kind, i.e. the games where that kind exists (a 3-item path
     * only exists in games with 3 completed items), not with every game of the champion.
     */
    shrinkK: {
      keystone: 700,
      /** Secondary tree + its two runes, given the keystone. */
      runeSecondary: 1000,
      /**
       * Primary minor runes given the keystone. 9,000 over-shrank them (held-out slope 1.2–1.7
       * on 16.23); 1,000 gives 0.8–0.97 and a larger gain.
       */
      runeMinor: 1000,
      /** Stat shards per row (one `k` of 2,000 for the three rows until 2026-12-09). */
      runeShardOffense: 1000,
      runeShardFlex: 3000,
      runeShardDefense: 10000,
      spells: 1000,
      /** First completed item (among games with 3 completed items). */
      coreFirst: 1200,
      /** Second and third completed items, given the previous ones. */
      coreNext: 250,
      skill_first3: 450,
      skill_max: 300,
      /** Items vs players at the same point of their build (see `stageReference`). */
      item: 200,
      /** Support quest upgrades: no measurable difference, popularity decides. */
      quest_item: Number.POSITIVE_INFINITY,
      /** Anything else. */
      default: 400,
    },
    /** A matchup/trait-driven choice replaces the base one if its shrunk delta is higher by at least this. */
    switchMinGain: 0.01,
    /** Minimum games of a choice vs a lane opponent / trait before it can be considered. */
    minContextGames: 15,
    /**
     * Minimum (context-specific delta − overall delta) for a data-backed item answering a context
     * of this game (see `swapSellableItems` in build.ts).
     */
    swapMinGain: 0.01,
    /** Items answering this game, at most. */
    maxSituational: 4,
    /** Completed items in a usual build. */
    coreSize: 4,
    /**
     * Usual builds (the items a late-game swap may sell, see `swapSellableItems` in build.ts):
     * 3-item paths ranked like `bestChoice` (shrunk delta among the 3-item paths + popularity
     * bonus), each with a different item set from the ones before it (a different first item or
     * at least 2 different items). Without a qualifying path, the first three items are picked
     * one at a time.
     */
    altCores: {
      /** Usual builds at most, the most successful one included. */
      max: 3,
      /** Matches a path needs to count as a usual build. */
      minGames: 20,
      /** Shrunk win-rate delta vs every 3-item path a usual build needs at least. */
      minDelta: -0.01,
    },
    /**
     * Late items (a late-game swap may sell them too): the items most built after the usual
     * builds (usual slot from `coreSize` + 0.5 on, i.e. fifth completed item or later), counted
     * when at least this share of the players who get that far build them, at most
     * `maxLateItems`.
     */
    lateItemMinShare: 0.1,
    maxLateItems: 3,
    /**
     * The support quest upgrade is recommended when at least this share of the champion+role's
     * games ended with one (supports; keeps a stray off-role quest out of other roles' builds).
     */
    questItemMinShare: 0.5,
    /**
     * Item lists (starters, boots, legendary items): every option taken in at least `minShare`
     * of the champion + role's games (and `minChoiceGames` games), at most `max` (the most
     * built). Boots and legendary items come in the usual build order, never ranked by a score;
     * no context of the game enters any item's number (on 1.2M games the old context shifts all
     * lowered the held-out value of the item scores, and the legendary score was ~9× too large).
     */
    itemLists: {
      /**
       * Starters: `delta` vs the other starts shrunk with `k` alone (the audit found the base
       * delta on the right scale with 1,000, and the lane-opponent shift only hurt).
       */
      starters: { minShare: 0.003, max: 8, k: 1000 },
      boots: { minShare: 0.002, max: 8 },
      /**
       * Legendary items, slot by slot: an item is listed in a slot from `minStageShare` of that
       * slot's purchases and `minStagePurchases` purchases there (previous patch weighted), at
       * most `maxPerStage` (the most bought). Relative to the slot, so the fourth and fifth items
       * (few games get there) keep options. `minShare` and `max`: the list without the
       * purchases' table (each item once, by its share of games).
       */
      legendary: {
        minStageShare: 0.05,
        minStagePurchases: 20,
        maxPerStage: 6,
        minShare: 0.01,
        max: 24,
      },
      /**
       * Win probability added (see `item-wpa.ts`): per purchase, (buyer won) − the team's win
       * probability at purchase time, centred per stage and patch, then shrunk twice: toward 0
       * per item (`lambdaA`), then each stage toward its item (`lambdaB`). Validated on 1.2M
       * games; most items show no measurable difference, so only clear ones are flagged.
       */
      wpa: {
        item: { lambdaA: 500, lambdaB: 3000 },
        boots: { lambdaA: 3000, lambdaB: 3000 },
        /** sd of one residual, ≈ sqrt(p(1−p)) of a game's outcome given its state. */
        residualSd: 0.41,
        /** A flag needs this many (effective) purchases at the item's usual stage… */
        minPurchases: 300,
        /** …|T / sd| of at least this… */
        minZ: 4,
        /** …and |`flagScale` × T| of at least `minScaled` (114 × T ≥ 1: about 0.9 point). */
        flagScale: 114,
        minScaled: 1,
        /** "Underrated" also needs this share of its stage's purchases. */
        underratedMinStageShare: 0.1,
        /** Never "underrated": Mejai's Soulstealer (bought when snowballing: confounded). */
        neverUnderrated: [3041] as readonly number[],
      },
      /**
       * What players adapt (descriptive, never scored): an item bought more often in one context
       * of this game (an enemy team profile of `traits`, a lane opponent: both enemy bot laners
       * in the bot lane) than in the champion + role's other games. Shown when the item's overall
       * share is at least `minShare`, both sides have `minGames` games, the shares differ by
       * `minDiff` and by a factor `minRatio`, with a pooled two-proportion |z| of at least `minZ`.
       */
      adaptation: {
        traits: COMP_TRAITS as readonly CompTrait[],
        minShare: 0.01,
        minGames: 300,
        minDiff: 0.08,
        minRatio: 1.5,
        minZ: 4,
      },
    },
    /**
     * The same description for the choices made before the game: keystones, summoner spell pairs
     * and starting purchases, in the same contexts. A few options with large shares each, so no
     * ratio is asked (Barrier in 77 % of games against Caitlyn, 65 % otherwise, is worth saying)
     * and the shares must be `minDiff` apart instead. On 16.23 + 16.24, 18 % of the lane
     * opponents with enough games give a spell line; ADCs take Cleanse in 40 to 64 % of games
     * against a Leona support and 4 to 13 % otherwise.
     */
    choiceAdaptation: {
      minShare: 0,
      minGames: 300,
      minDiff: 0.1,
      minRatio: 1,
      minZ: 4,
    },
    /**
     * Rune page heatmap and summoner spell list (`RunePageOptions`, `SpellOption`): a keystone
     * or a spell pair is listed when taken in at least `minShare` of the pages (and
     * `minChoiceGames` games); the runes, trees and shards under it from `minChoiceGames` games.
     * Scored on every game, never by this game's contexts: on 16.23 (held out by time) adding the
     * lane opponent and enemy trait shifts made keystones, spells and shards predict worse than
     * their base delta alone, and no context effect replicated.
     */
    runeLists: {
      keystones: { minShare: 0.005 },
      spells: { minShare: 0.005, max: 8 },
    },
    /** Tag rules only count items this champion+role built at least this many times. */
    tagRuleMinItemGames: 5,
    /** Minimum games of a full skill sequence to use it instead of a synthesised one. */
    minSkillSequenceGames: 3,
    /** Build confidence: games / (games + k). */
    confidenceK: 300,
  },

  /**
   * Tier list (GET /tierlist). Score = (champion win rate − role average win rate) shrunk with
   * `picks.shrinkK.base`; matchups/duos/synergies use `tierList.shrinkK`. Champions under
   * `minCandidateGames` are left out.
   *
   * Tiers come from the score percentile within the role (midpoint rank `(i + 0.5) / n`, ties
   * share the best tier): top 10 % → S, next 20 % → A, next 35 % → B, next 20 % → C, rest → D.
   * A champion whose score is not positive (at or below the role average once shrunk) is capped
   * at B, so a weak role never gets fake S/A picks.
   */
  tierList: {
    /** Cumulative upper percentile bounds of S, A, B, C (D = the rest). */
    tierPercentiles: { S: 0.1, A: 0.3, B: 0.65, C: 0.85 },
    /** Best tier allowed for a champion with score <= 0. */
    nonPositiveBestTier: 'B',
    /**
     * A champion's matchups, duos and synergies (GET /tierlist/champion) are all listed from this
     * many games, sorted by shrunk delta (`shrinkK` below). The shrinkage is what keeps small
     * samples from topping the lists: a 5–0 record is worth at most +0.5 points with k = 550,
     * below a +6-point delta over 300 games (+2.1). The floor only drops 1–4 game rows.
     */
    minRelationGames: 5,
    /**
     * Prior strength of the listed relations. Unlike the picks score, these deltas keep the other
     * champion's own strength ("Leona vs Thresh" includes Thresh being strong), so their real
     * spread is larger and `k` smaller (measured on 16.22).
     */
    shrinkK: { matchup: 550, duo: 650, synergy: 900 },
    /**
     * Under a server or rank filter a champion's score is its unfiltered score moved toward its
     * filtered delta: `unfiltered + shrink(filtered delta − unfiltered, filtered games, k)`.
     * A filtered sample is small, and the champions' strength differs little between servers or
     * ranks: on 16.23 (champion deltas from the matches before 2026-11-22 20:52 UTC, scored on
     * the later ones), the filtered delta alone predicted the later filtered games worse than the
     * unfiltered one (Master+ 2.48 vs 2.50e-4, Grandmaster+ 19.9 vs 19.1e-4; KR 4.07 vs 3.73e-4,
     * NA1 4.67 vs 4.06e-4), and moving toward it was best around k = 2,000 for ranks and 4,000
     * for servers (Master+ 2.34e-4, Grandmaster+ 18.7e-4, KR 3.64–3.72e-4).
     */
    segmentShrinkK: 3000,
  },

  /**
   * Mastery term of the picks (only when the request carries the player's masteries): how
   * players with that many mastery points on the champion do compared with the champion's
   * average, from stats_champion_mastery, counted on the masteries fetched before the game only
   * (0035): the points fetched after it include the game (a lost first game on a champion stays
   * under 1k points), which made the curve about 2.8× too steep (−9.2 points under 5k … +1.3
   * from 500k). On 16.22 + 16.23 (548k pre-game participants): −2.8 under 5k, −2.2 for 5k–20k,
   * −1.0 for 20k–50k, −0.6 for 50k–100k, +0.2 for 100k–200k, +0.6 for 200k–500k, +0.9 from 500k.
   * Added to the score as is: on the latest 20 % of 16.23 by start time (275k pre-game
   * participants, statistics from the earlier matches) its weight is 1.17 ± 0.11 (1.08 ± 0.13
   * on the latest 10 %, 1.31 ± 0.12 on the latest 40 %), where the curve with the post-game
   * rows weighed 0.53–0.57 (`apps/api/scripts/calibrate-mastery.ts`).
   */
  mastery: {
    /**
     * Upper bounds (exclusive) of buckets 0–5 in mastery points; bucket 6 is the rest. Mirrors
     * the `width_bucket` of 0018_mastery_curve.sql / 0035_mastery_pre_game.sql: keep them in sync.
     */
    bucketEdges: [5_000, 20_000, 50_000, 100_000, 200_000, 500_000],
    weight: 1,
    /**
     * Prior strength (games of the champion in the bucket) of a champion's own curve around the
     * curve of all champions. Infinity: every champion gets the curve. On the pre-game rows, a
     * champion's own deviation weighs −0.05 ± 0.17 next to the curve at k = 1,000 (0.15 ± 0.20
     * and −0.16 ± 0.16 with 10 % and 40 % held out) and adds nothing at any k; at k = 1,000 it
     * dragged the term's weight down to 0.81 (log-loss gain 1.3e-4 instead of 2.0e-4). The
     * champions' differences seen on every mastery row (steep for Rengar or Master Yi, flat for
     * Milio or Bard) do not carry over to the masteries fetched before the game.
     */
    shrinkK: Number.POSITIVE_INFINITY,
    /**
     * From this many games of the champion in the bucket, the reason quotes the champion's own
     * sample (only with a finite `shrinkK`: otherwise the delta is the curve of all champions).
     */
    minChampionGames: 100,
  },

  /**
   * Experience term of the picks (only when the request carries the user's recent games): how
   * players with that many games on the champion in the previous `EXPERIENCE_WINDOW_DAYS` days
   * do compared with the champion's average, from stats_champion_experience (0040). Only players
   * whose match list the worker reads ("listed") are counted: their stored history is nearly
   * complete, while the other participants of a game only have a few random games stored, and
   * comparing the two groups measures who is listed (they also win more), not experience.
   * Curve (14 days, training matches, listed participants): −1.1 points with no game, −0.4 with
   * one, +0.1 for 2–3, +0.5 for 4–7, +0.9 for 8–15, +1.2 for 16–31, +0.9 from 32. On the latest
   * 20 % of the latest patch by start time (from 2026-11-26, 792k held-out listed participants, statistics
   * from the earlier matches) its weight alone is 1.66 ± 0.07 (log-loss gain 3.65e-4). Next to
   * the mastery term, on the 328k of them with a mastery fetched before the game, it adds:
   * mastery alone 0.91 ± 0.06 (3.83e-4), both 0.82 ± 0.06 for mastery and 0.81 ± 0.16 for
   * experience (4.19e-4). Windows compared: 21 days gives 0.83 ± 0.23 next to mastery (3.99e-4
   * against 3.79e-4 for mastery alone), 28 days 1.42 ± 0.30 (4.13e-4); 14 days has the best
   * log-loss gain and a tighter estimate. The desktop sends masteries by default, so the weight
   * is the joint fit's, rounded: 0.8. Re-measure with `apps/api/scripts/calibrate-experience.ts`.
   */
  experience: {
    weight: 0.8,
    /**
     * A reason quotes the champion's own sample from this many games (kept for symmetry with
     * mastery: the curve of all champions is used regardless).
     */
    minGames: 100,
    /**
     * Upper bounds (exclusive) of buckets 0–5 in games on the champion in the window; bucket 6
     * is the rest (0 = no game, 1 = one, 2 = 2–3, 3 = 4–7, 4 = 8–15, 5 = 16–31, 6 = 32+).
     * Mirrors the `width_bucket` of 0040_experience_curve.sql: keep them in sync.
     */
    bucketEdges: [1, 2, 4, 8, 16, 32],
  },

  /**
   * Lane phase (`lane_phase` reasons, tier list matchups): average gold / XP / CS differences vs
   * the lane opponent at 10 and 15 min (bot lane 2v2), from stats_champion_lane_phase. They
   * explain and never score. Each average is shrunk toward 0 like the deltas, `x * n / (n + k)`.
   * A matchup's lane gold difference at 10 min varies by ~±700 gold from match to match while
   * matchups differ by a few hundred on average, so far fewer matchups are needed than for a
   * win rate (k = 120): with k = 20, 20 matchups keep half of the average, 180 keep 90 %.
   */
  lanePhase: {
    shrinkK: 20,
    /** Shown only from this many matchups with frames at that minute. */
    minGames: 20,
  },

  /**
   * Early / late game profile (tier list champion details, draft evaluation): a champion's win
   * rate in games under 25 min and of 32 min or more vs its overall win rate, compared with the
   * role (stats_champion_game_length). Explains and never scores. Each delta is shrunk toward 0
   * on the effective sample of "the bucket vs the champion's other games",
   * 1 / (1 / n_bucket + 1 / n_other): on 16.22 the real spread between champions is 3.0 points
   * for short games and 2.75 for long ones (k ≈ 270 and ≈ 330 effective games).
   */
  gameLength: {
    shrinkK: 300,
    /** A delta is shown only from this many games of champion+role in the bucket. */
    minGames: 100,
  },

  /**
   * Power curves (tier list champion details, picks, draft evaluation): a champion+role's change
   * of team win probability per minute (and per level) vs the role, from the champion-blind
   * gold/XP model of stats_wp_model (stats_champion_power_sums). Explains and never scores: on
   * 16.23 the early / mid / late bands added nothing to the draft win chance (+0.22 ± 0.18e-4
   * log-loss), while during a game they predict the outcome better than the game-length buckets.
   * Measured on 16.23 by apps/api/scripts/fit-power-model.ts (1,009,919 matches, the earliest
   * 807,935 for the curves, the latest 20 % held out; 325 champion+roles with 1,000 games in each
   * half): split-half r of the minute bands E 0.971, M 0.894, L 0.939, L − E 0.973 (0.885 for the
   * game-length buckets); single minutes 0.63–0.83, hence shrunk points and bands.
   * The constants are method-of-moments ratios k = σ² / τ² (per-step variance over the spread of
   * the true deltas) on the champion+roles with a curve: `pointK` per axis for single points
   * (shrunk on their own steps), `bandK` for the minute bands, pooled over the three (E alone 175,
   * M 468, L 346), shrunk once on the champion's games.
   * Levels: their 11–18 band is unstable (split-half r 0.14, late − early 0.21, while single
   * points at levels 3 / 6 / 11 are 0.86 / 0.85 / 0.82), likely because the end-of-game jump to
   * the outcome lands on the high levels: stored, not served (`serveLevels`).
   * Held-out draft swing |(allies L − E) − (enemies L − E)| with bands as served: 50 % 0.077,
   * 75 % 0.132, 90 % 0.190.
   */
  power: {
    /** No curve under this many games of champion+role (minute 0). */
    minGames: 1000,
    /** A point is null under this many steps at its minute or level. */
    minSteps: 200,
    pointK: { minute: 1393, level: 1146 },
    bandK: 279,
    /** `byLevel` in responses. */
    serveLevels: false,
  },

  /**
   * Late-game swaps of the build (stats_item_swaps): the completed item a champion + role sells
   * once its build is full and the one it buys in its place. Explains and never scores (no win
   * rate: only players in long games they are winning can afford one). The current and previous
   * patches are summed.
   */
  lateSwaps: {
    /** A pair is shown from this many games (participants who made it). */
    minGames: 10,
    /** Pairs shown at most, most frequent first. */
    maxShown: 3,
  },

  /**
   * Draft evaluation (POST /recommendations/draft): the picks engine's deltas summed per team,
   * with weight 1. With the `k` above the summed score is close to calibrated as it is: slope
   * 0.98 ± 0.04 on a random split of 16.22 (~60k held-out matches), which leaks same-day and
   * same-player information; replaying 16.23 day by day, 0.92 with the earlier `k`, ~0.96 on the
   * later days with the current ones. No extra scaling.
   */
  draft: {
    baseWeight: 1,
    pairWeight: 1,
    /** The probability stays within these bounds (a draft never decides a match alone). */
    minProbability: 0.05,
    maxProbability: 0.95,
    /** Pair reasons under this |delta| are left out (each champion's strength is always listed). */
    minReasonDelta: 0.002,
    maxReasons: 14,
  },

  /** Picks confidence: weighted mean of n / (n + k) of each scored component. */
  confidenceK: {
    base: 200,
    matchup: 80,
    duo: 80,
    comp: 300,
    pair: 100,
  },
} as const;

/** Duo partners per role. */
export const DUO_ROLES: Record<Position, readonly Position[]> = {
  TOP: ['JUNGLE'],
  JUNGLE: ['MIDDLE', 'TOP'],
  MIDDLE: ['JUNGLE'],
  BOTTOM: ['UTILITY'],
  UTILITY: ['BOTTOM'],
};

/** Roles of the same lane on the enemy side (bot lane is a 2v2). */
export const LANE_ROLES: Record<Position, readonly Position[]> = {
  TOP: ['TOP'],
  JUNGLE: ['JUNGLE'],
  MIDDLE: ['MIDDLE'],
  BOTTOM: ['BOTTOM', 'UTILITY'],
  UTILITY: ['UTILITY', 'BOTTOM'],
};

export const ROLE_LABELS: Record<Position, string> = {
  TOP: 'top',
  JUNGLE: 'jungle',
  MIDDLE: 'mid',
  BOTTOM: 'ADC',
  UTILITY: 'support',
};

/** "compared with other supports" */
export const ROLE_PLURALS: Record<Position, string> = {
  TOP: 'top laners',
  JUNGLE: 'junglers',
  MIDDLE: 'mid laners',
  BOTTOM: 'ADCs',
  UTILITY: 'supports',
};

export const TRAIT_LABELS: Record<CompTrait, string> = {
  AD_HEAVY: 'AD-heavy',
  AP_HEAVY: 'AP-heavy',
  HIGH_CC: 'high-CC',
  HIGH_HEALING: 'heal-heavy',
  TANKY: 'tanky',
  POKE_RANGED: 'ranged/poke',
  MELEE_HEAVY: 'melee-heavy',
};

/**
 * Data Dragon has no "Grievous Wounds" tag: anti-heal items are listed by id (current and
 * recent ids). Used by the tag-rule fallback only.
 */
export const ANTI_HEAL_ITEM_IDS: readonly number[] = [
  3123, // Executioner's Calling
  3033, // Mortal Reminder
  6609, // Chempunk Chainsword
  3916, // Oblivion Orb
  3165, // Morellonomicon
  3011, // Chemtech Putrifier
  3076, // Bramble Vest
  3075, // Thornmail
];

/** Cleanse-type items (no Data Dragon tag either). */
export const QSS_ITEM_IDS: readonly number[] = [3140, 3139, 6035];

/** Item tag-rule fallback: which items answer which enemy trait. */
export interface TagRule {
  trait: CompTrait;
  /** Human explanation, e.g. "applies Grievous Wounds". */
  why: string;
  /** Data Dragon tags that qualify an item (any of). */
  tags?: readonly string[];
  /** Explicit item ids that qualify. */
  itemIds?: readonly number[];
  /** Only for champions dealing mostly this damage type. */
  damage?: 'physical' | 'magic';
}

export const TAG_RULES: readonly TagRule[] = [
  { trait: 'HIGH_HEALING', why: 'applies Grievous Wounds', itemIds: ANTI_HEAL_ITEM_IDS },
  { trait: 'AD_HEAVY', why: 'armor vs physical damage', tags: ['Armor'] },
  { trait: 'AP_HEAVY', why: 'magic resist vs magic damage', tags: ['SpellBlock'] },
  {
    trait: 'HIGH_CC',
    why: 'tenacity/cleanse vs crowd control',
    tags: ['Tenacity'],
    itemIds: QSS_ITEM_IDS,
  },
  {
    trait: 'TANKY',
    why: 'armor penetration vs tanks',
    tags: ['ArmorPenetration'],
    damage: 'physical',
  },
  {
    trait: 'TANKY',
    why: 'magic penetration vs tanks',
    tags: ['MagicPenetration'],
    damage: 'magic',
  },
];

export type EngineConfig = typeof ENGINE_CONFIG;
