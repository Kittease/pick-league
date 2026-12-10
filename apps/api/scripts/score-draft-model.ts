/**
 * Proof that the engine scores drafts with the draft pair model as the library does
 * (docs/architecture.md, Draft pair model): scores every game of a games file through the draft
 * evaluation (`scoreDraft` of apps/api/src/engine/draft.ts, the model injected, all roles known,
 * blue's side and the game's platform, no player term) and prints its log-loss next to the
 * library's own `gamesLogits` on the same model. Reads files only: no database, nothing written
 * unless `--save-model`.
 *
 *   bun run apps/api/scripts/score-draft-model.ts --games <test games file>
 *     (--model <params file> | --fit <training games file> [--seed 1] [--save-model <path>])
 *     [--engine-sample <n> [--train <training games file>]]
 *
 * `--fit` fits one seed with the library's recipe (`fit`, spec defaults: ~3 min and ~0.2 GB for
 * 1M games); `--model` reads parameters written by `serializeParams` (or `--save-model`).
 * `--engine-sample <n>` also scores n evenly spaced test games with the engine's statistics:
 * stats_champion_roles / _vs / _with and stats_side_wins rebuilt in memory from the training games
 * (the `--fit` file, or `--train` with `--model`; one patch, no previous patch, every game
 * counted), a stand-in for the statistics tables; prints both log-losses on that sample, the
 * engine's and the model's. Games file format:
 * apps/api/src/engine/pair-model/games.ts. Exit codes: 0 done, 1 error, 2 usage.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { type DraftRequest, PLATFORMS, POSITIONS, type Position } from '@pick-league/shared';
import { type DraftData, evaluateDraft, type SideRow, scoreDraft } from '../src/engine/draft.ts';
import type { DraftModel } from '../src/engine/model-scoring.ts';
import {
  bce,
  championsOf,
  type DraftGames,
  decompose,
  deserializeParams,
  fit,
  gamesLogits,
  logLoss,
  type PairModelParams,
  readGamesFile,
  serializeParams,
  toTrainingSet,
} from '../src/engine/pair-model/index.ts';
import type { NameLookup, RoleStatRow, VsRow, WithRow } from '../src/engine/types.ts';

const USAGE =
  'usage: score-draft-model.ts --games <file> (--model <file> | --fit <file> [--seed <n>] [--save-model <path>]) [--engine-sample <n> [--train <file>]]';

const opts: Record<string, string> = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  const value = args[i + 1];
  if (
    !key ||
    value === undefined ||
    ![
      '--games',
      '--model',
      '--fit',
      '--seed',
      '--save-model',
      '--engine-sample',
      '--train',
    ].includes(key)
  ) {
    console.error(USAGE);
    process.exit(2);
  }
  opts[key.slice(2)] = value;
}
if (
  !opts.games ||
  !opts.model === !opts.fit ||
  (opts['engine-sample'] && !opts.fit && !opts.train)
) {
  console.error(USAGE);
  process.exit(2);
}

const PATCH = 'file';
const log = (s: string) => console.log(s);
const names: NameLookup = {
  champion: (id) => `#${id}`,
  item: (id) => `#${id}`,
  rune: (id) => `#${id}`,
  summonerSpell: (id) => `#${id}`,
};

/** The game as a draft request: blue = allies, every role known, the game's platform. */
function requestOf(games: DraftGames, g: number): DraftRequest {
  const team = (from: number) =>
    POSITIONS.map((role, r) => ({
      championId: games.champions[g * 10 + from + r] as number,
      role,
    }));
  return {
    allies: team(0),
    enemies: team(5),
    side: 'blue',
    platform: PLATFORMS[games.platform[g] as number] ?? null,
  };
}

/** The statistics tables of one patch, rebuilt from games (both teams' points of view). */
function statisticsOf(games: DraftGames) {
  const roles = new Map<string, RoleStatRow>();
  const vs = new Map<string, VsRow>();
  const withRows = new Map<string, WithRow>();
  const sides = new Map<string, SideRow>();
  const bump = <T extends { games: number; wins: number }>(
    m: Map<string, T>,
    key: string,
    make: () => T,
    win: boolean,
  ) => {
    const row = m.get(key) ?? make();
    row.games++;
    if (win) row.wins++;
    m.set(key, row);
  };
  for (let g = 0; g < games.n; g++) {
    const blueWin = games.blueWin[g] === 1;
    const platform = PLATFORMS[games.platform[g] as number];
    for (const [side, won] of [
      ['blue', blueWin],
      ['red', !blueWin],
    ] as const) {
      if (platform)
        bump(
          sides,
          `${platform}|${side}`,
          () => ({ patch: PATCH, platform, side, games: 0, wins: 0 }),
          won,
        );
    }
    for (let s = 0; s < 10; s++) {
      const team = s < 5 ? 0 : 5;
      const other = 5 - team;
      const won = s < 5 ? blueWin : !blueWin;
      const championId = games.champions[g * 10 + s] as number;
      const position = POSITIONS[s - team] as Position;
      bump(
        roles,
        `${championId}|${position}`,
        () => ({ patch: PATCH, championId, position, games: 0, wins: 0 }),
        won,
      );
      for (let r = 0; r < 5; r++) {
        const enemyId = games.champions[g * 10 + other + r] as number;
        const enemyPosition = POSITIONS[r] as Position;
        bump(
          vs,
          `${championId}|${position}|${enemyId}|${enemyPosition}`,
          () => ({
            patch: PATCH,
            position,
            championId,
            enemyId,
            enemyPosition,
            games: 0,
            wins: 0,
          }),
          won,
        );
        if (r === s - team) continue;
        const allyId = games.champions[g * 10 + team + r] as number;
        bump(
          withRows,
          `${championId}|${position}|${allyId}|${enemyPosition}`,
          () => ({
            patch: PATCH,
            position,
            championId,
            allyId,
            allyPosition: enemyPosition,
            games: 0,
            wins: 0,
          }),
          won,
        );
      }
    }
  }
  // Rows by the other champion and role: a draft needs those of its ten champions only.
  const byOther = <T>(rows: Iterable<T>, key: (r: T) => string) => {
    const out = new Map<string, T[]>();
    for (const r of rows) {
      const k = key(r);
      const list = out.get(k);
      if (list) list.push(r);
      else out.set(k, [r]);
    }
    return out;
  };
  return {
    roleStats: [...roles.values()],
    vs: byOther(vs.values(), (r) => `${r.enemyId}|${r.enemyPosition}`),
    with: byOther(withRows.values(), (r) => `${r.allyId}|${r.allyPosition}`),
    sides: [...sides.values()],
  };
}

const t0 = performance.now();
const seconds = () => ((performance.now() - t0) / 1000).toFixed(1);
try {
  let params: PairModelParams;
  let train: DraftGames | null = null;
  if (opts.fit) {
    train = await readGamesFile(opts.fit);
    const seed = Number(opts.seed ?? 1);
    log(`fitting seed ${seed} on ${train.n} games of ${opts.fit}`);
    params = fit(toTrainingSet(train, championsOf(train)), {
      seed,
      onEpoch: (e, steps) => log(`  epoch ${e + 1}: ${steps} steps (${seconds()} s)`),
    });
    if (opts['save-model']) {
      await writeFile(opts['save-model'], serializeParams(params));
      log(`model written to ${opts['save-model']}`);
    }
  } else {
    if (opts.train) train = await readGamesFile(opts.train);
    params = deserializeParams(new Uint8Array(await readFile(opts.model as string)));
  }
  const decomposition = decompose(params);
  const model: DraftModel = {
    model: decomposition,
    patch: PATCH,
    kind: 'scratch',
    games: train?.n ?? 0,
    fittedAt: new Date(),
    previousPatch: false,
  };
  const test = await readGamesFile(opts.games);
  log(`scoring ${test.n} games of ${opts.games} (${seconds()} s)`);

  const library = gamesLogits(decomposition, test);
  const data: DraftData = {
    currentPatch: PATCH,
    previousPatch: null,
    roleStats: [],
    vs: [],
    with: [],
    championTraits: [],
    sides: [],
    names,
    model,
  };
  const engine = new Float64Array(test.n);
  let maxDiff = 0;
  let served = 0;
  for (let g = 0; g < test.n; g++) {
    const { response, logit } = scoreDraft(requestOf(test, g), data);
    if (logit === null) throw new Error('the draft evaluation did not use the model');
    engine[g] = logit;
    maxDiff = Math.max(maxDiff, Math.abs(logit - (library[g] as number)));
    const p = response.winProbability;
    served -= test.blueWin[g] ? Math.log(p) : Math.log(1 - p);
  }
  const mine = logLoss(engine, test.blueWin);
  const lib = logLoss(library, test.blueWin);
  log(`draft evaluation (model): log-loss ${mine.toFixed(6)}`);
  log(`library gamesLogits:      log-loss ${lib.toFixed(6)}`);
  log(
    `|difference| ${Math.abs(mine - lib).toExponential(2)}, max |logit difference| ${maxDiff.toExponential(2)}`,
  );
  log(
    `served winProbability (rounded to 4 digits, clamped 5–95 %): log-loss ${(served / test.n).toFixed(6)}`,
  );

  const sample = Number(opts['engine-sample'] ?? 0);
  if (train && sample > 0) {
    log(`statistics from the ${train.n} training games (${seconds()} s)`);
    const stats = statisticsOf(train);
    const step = Math.max(1, Math.floor(test.n / sample));
    let n = 0;
    let lossEngine = 0;
    let lossModel = 0;
    for (let g = 0; g < test.n && n < sample; g += step, n++) {
      const req = requestOf(test, g);
      const drafted = [...req.allies, ...req.enemies];
      const rows = <T>(m: Map<string, T[]>) =>
        drafted.flatMap((d) => m.get(`${d.championId}|${d.role}`) ?? []);
      const response = evaluateDraft(req, {
        currentPatch: PATCH,
        previousPatch: null,
        roleStats: stats.roleStats,
        vs: rows(stats.vs),
        with: rows(stats.with),
        championTraits: [],
        sides: stats.sides,
        names,
      });
      const p = response.winProbability;
      lossEngine -= test.blueWin[g] ? Math.log(p) : Math.log(1 - p);
      lossModel += bce(engine[g] as number, test.blueWin[g] as number);
    }
    log(
      `engine statistics on ${n} test games (every ${step}th): log-loss ${(lossEngine / n).toFixed(6)}; the model on the same games ${(lossModel / n).toFixed(6)} (${seconds()} s)`,
    );
  }
  log(`done (${seconds()} s)`);
} catch (err) {
  console.error(`score-draft-model failed: ${(err as Error).message}`);
  process.exit(1);
}
