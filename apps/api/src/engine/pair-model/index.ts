/**
 * The draft pair model (docs/architecture.md, Engine, Draft pair model): a low-rank pair model of
 * P(blue wins) from the draft, fitted in TypeScript (`train.ts`), stored as float32
 * (`serialize.ts`, table `draft_models`), read through its additive decomposition
 * (`decompose.ts`), which scores picks and drafts (`engine/model-scoring.ts`).
 */
export {
  averageDecompositions,
  type CandidateScore,
  candidateScore,
  decompose,
  draftLogit,
  draftTerms,
  gamesLogits,
  type PairDraft,
  type PairModelDecomposition,
  type PairTerm,
} from './decompose.ts';
export {
  championsOf,
  type DraftGames,
  decodeGames,
  emptyGames,
  encodeGames,
  readGamesFile,
  reserveGames,
  sliceGames,
  toTrainingSet,
  writeGamesFile,
} from './games.ts';
export { epochOrder, mulberry32 } from './order.ts';
export {
  ALLY_PAIRS,
  cloneParams,
  DEFAULT_RANK,
  emptyParams,
  FEATURES,
  featureKind,
  fmix32,
  initParams,
  initValue,
  type PairKind,
  type PairModelParams,
  PLATFORMS,
  ROLES,
  remapParams,
} from './params.ts';
export { deserializeParams, serializeParams } from './serialize.ts';
export {
  bce,
  DEFAULT_LAMBDA_W,
  type FineTuneOptions,
  type FitOptions,
  fineTune,
  fit,
  keyCounts,
  learningRate,
  logLoss,
  predictLogits,
  sigmoid,
  type TrainingSet,
} from './train.ts';
