export {
  DEFAULT_HEURISTIC_WEIGHTS,
  WEIGHT_BOUNDS,
  WEIGHT_KEYS,
  collidesOnGrid,
  countBoardHoles,
  decodeBoardBinaryRows,
  encodeBoardBinaryRows,
  enumerateLegalPlacements,
  enumerateLegalPlacementsFromMasks,
  extractPlacementFeatures,
  sanitizeWeights,
  scorePlacementFeatures
} from './features.js';

export {
  BOT_DIFFICULTIES,
  MMR_BUCKETS,
  buildPriorBotProfile,
  calibrateBotProfile,
  normalizeBotDifficulty,
  resolveMmrBucket,
  resolveMmrBucketMeta
} from './calibration.js';

export {
  computeWinrateSkillOffset,
  fitWeightsFromMoveSamples,
  updateBehavioralStats
} from './learner.js';

export { TetrisBotPlayer } from './player.js';

export {
  MAX_TELEMETRY_SAMPLES,
  MIN_TELEMETRY_PIECES,
  PlayerTelemetryTracker
} from './telemetry.js';

export {
  NEURAL_FEATURE_NAMES,
  NEURAL_HIDDEN_SIZE,
  NEURAL_INPUT_SIZE,
  NEURAL_OUTPUT_SCALE,
  computeHumanStepReturn,
  computeNeuralScale,
  computeStructuralBoardHealth,
  createInitialNeuralModel,
  encodeNeuralInput,
  evaluateNeuralDelta,
  forwardNeuralVec,
  inspectNeuralInsights,
  sanitizeNeuralModel,
  trainNeuralOnBotDuel,
  trainNeuralOnHumanGame
} from './neural.js';

export { createBotRepository } from './store.js';
