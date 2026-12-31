import { createRng } from '../../shared/tetris-core.js';
import { clamp } from '../../shared/utils.js';

export const NEURAL_INPUT_SIZE = 14;
export const NEURAL_HIDDEN_SIZE = 16;
export const NEURAL_OUTPUT_SCALE = 8.0;
export const MAX_NEURAL_HISTORY = 80;

// Reusable scratch buffer for zero-allocation hot-path inference during 1-ply / 2-ply search
const SCRATCH_INPUT = new Float64Array(NEURAL_INPUT_SIZE);

export const NEURAL_FEATURE_NAMES = Object.freeze([
  'single',
  'double',
  'triple',
  'tetris',
  'highClearUrgency',
  'holes',
  'coveredWeight',
  'aggregateHeight',
  'maxHeight',
  'bumpiness',
  'wellBonus',
  'wellViolation',
  'pendingGarbage',
  'isAttackMode'
]);

function fillInputBuffer(out, features, context = {}) {
  if (!features || features.toppedOut) {
    out.fill(0);
    return out;
  }
  const rawPendingGarbage = Math.max(0, Number(context?.pendingGarbage) || 0);
  const cleared =
    Number(features.linesCleared) ||
    (features.tetris ? 4 : features.triple ? 3 : features.double ? 2 : features.single ? 1 : 0);
  const canceledGarbage = Math.min(rawPendingGarbage, cleared);
  const remainingGarbage = Math.max(0, rawPendingGarbage - cleared);
  const isAttack = context?.rules === 'attack' ? 1 : 0;

  out[0] = features.single ? 1 : 0;
  out[1] = features.double ? 1 : 0;
  out[2] = features.triple ? 1 : 0;
  out[3] = features.tetris ? 1 : 0;
  out[4] = clamp(((Number(features.highClearUrgency) || 0) + canceledGarbage * 1.25) / 4, 0, 1);
  out[5] = clamp((Number(features.holes) || 0) / 10, 0, 1);
  out[6] = clamp((Number(features.coveredWeight) || 0) / 20, 0, 1);
  out[7] = clamp((Number(features.aggregateHeight) || 0) / 160, 0, 1);
  out[8] = clamp((Number(features.maxHeight) || 0) / 20, 0, 1);
  out[9] = clamp((Number(features.bumpiness) || 0) / 30, 0, 1);
  out[10] = clamp((Number(features.wellBonus) || 0) / 5.2, 0, 1);
  out[11] = clamp((Number(features.wellViolation) || 0) / 1.5, 0, 1);
  out[12] = clamp(remainingGarbage / 8, 0, 1);
  out[13] = isAttack;
  return out;
}

/**
 * Encodes board placement features + live duel context into a normalized 14-element array in [0, 1].
 */
export function encodeNeuralInput(features, context = {}) {
  const vec = new Array(NEURAL_INPUT_SIZE);
  return fillInputBuffer(vec, features, context);
}

/**
 * Computes intrinsic post-move structural board health in [-0.96, +0.96].
 * Anchors the Value Network so right-censored games or legacy payloads without per-move `seq`
 * never assign positive value to buried-hole towers or un-canceled high-garbage danger states.
 */
export function computeStructuralBoardHealth(features, context = {}) {
  if (!features || features.toppedOut) return -1.0;
  const pendingGarbage = Math.max(0, Number(context?.pendingGarbage) || 0);
  const rules = context?.rules === 'attack' ? 'attack' : 'race';
  const cleared = Number(features.linesCleared) || 0;
  const remainingGarbage = Math.max(0, pendingGarbage - cleared);
  const canceledGarbage = pendingGarbage - remainingGarbage;
  const effectiveHeight = (Number(features.maxHeight) || 0) + remainingGarbage;
  const holes = Number(features.holes) || 0;
  const covered = Number(features.coveredWeight) || 0;
  const bump = Number(features.bumpiness) || 0;
  const well = Number(features.wellBonus) || 0;

  let score = 0.22;
  if (cleared >= 4) score += 0.68;
  else if (cleared === 3) score += rules === 'attack' ? 0.52 : 0.42;
  else if (cleared === 2) score += rules === 'attack' ? 0.38 : 0.22;
  else if (cleared === 1) score += pendingGarbage > 0 || effectiveHeight >= 13 ? 0.22 : 0.04;

  if (canceledGarbage > 0) {
    score += Math.min(0.54, canceledGarbage * (rules === 'attack' ? 0.18 : 0.11));
  }
  if (remainingGarbage === 0 && holes === 0 && effectiveHeight <= 9) {
    score += 0.18 + Math.min(0.28, well * 0.075);
  }

  score -= holes * 0.19;
  score -= covered * 0.042;
  score -= Math.max(0, bump - 6) * 0.022;
  const heightForStackPenalty =
    canceledGarbage > 0 ? Number(features.maxHeight) || 0 : effectiveHeight;
  if (heightForStackPenalty > 10) {
    score -= (heightForStackPenalty - 10) * 0.085;
  }
  if (effectiveHeight >= 15) {
    score -= (effectiveHeight - 14) * 0.14;
  }
  if (remainingGarbage >= 3 && cleared === 0 && effectiveHeight >= 12) {
    score -= 0.28;
  }
  if ((features.wellViolation || 0) > 0 && remainingGarbage === 0 && effectiveHeight <= 10) {
    score -= 0.18 * features.wellViolation;
  }

  return clamp(score, -0.96, 0.96);
}

/**
 * Reconstructs structural board health directly from an encoded 14-element neural input vector `xVec`.
 */
export function estimateHealthFromEncodedVec(xVec) {
  const linesCleared = xVec[3] ? 4 : xVec[2] ? 3 : xVec[1] ? 2 : xVec[0] ? 1 : 0;
  const remainingGarbage = xVec[12] * 8;
  const isAttack = xVec[13] >= 0.5;
  const estCanceled = isAttack && linesCleared > 0 && xVec[4] > 0.25 ? linesCleared : 0;
  const features = {
    linesCleared,
    single: xVec[0],
    double: xVec[1],
    triple: xVec[2],
    tetris: xVec[3],
    highClearUrgency: Math.max(0, xVec[4] * 4 - estCanceled * 1.25),
    holes: xVec[5] * 10,
    coveredWeight: xVec[6] * 20,
    aggregateHeight: xVec[7] * 160,
    maxHeight: xVec[8] * 20,
    bumpiness: xVec[9] * 30,
    wellBonus: xVec[10] * 5.2,
    wellViolation: xVec[11] * 1.5
  };
  return computeStructuralBoardHealth(features, {
    pendingGarbage: remainingGarbage + estCanceled,
    rules: isAttack ? 'attack' : 'race'
  });
}

/**
 * Creates a clean zero-centered Residual Value MLP (14 -> 16 tanh -> bounded scalar DeltaV).
 */
export function createInitialNeuralModel(seed = 20261231) {
  const rng = createRng(seed >>> 0);
  const fanScale = Math.sqrt(2 / (NEURAL_INPUT_SIZE + NEURAL_HIDDEN_SIZE));
  const w1 = new Array(NEURAL_HIDDEN_SIZE * NEURAL_INPUT_SIZE);
  for (let i = 0; i < w1.length; i++) {
    w1[i] = Number(((rng() * 2 - 1) * fanScale).toFixed(5));
  }
  const b1 = new Array(NEURAL_HIDDEN_SIZE).fill(0);
  const w2 = new Array(NEURAL_HIDDEN_SIZE);
  for (let j = 0; j < NEURAL_HIDDEN_SIZE; j++) {
    w2[j] = Number(((rng() * 2 - 1) * 0.02).toFixed(5));
  }

  return {
    version: 2,
    inputSize: NEURAL_INPUT_SIZE,
    hiddenSize: NEURAL_HIDDEN_SIZE,
    w1,
    b1,
    w2,
    b2: 0,
    humanEpisodes: 0,
    botDuelEpisodes: 0,
    gradientSteps: 0,
    valueLossEma: null,
    initialLossBaseline: null,
    duelRewardEma: 0,
    avgBotPppEma: null,
    history: []
  };
}

export function sanitizeNeuralModel(raw) {
  const base = createInitialNeuralModel();
  if (!raw || typeof raw !== 'object') return base;

  const expectedW1 = NEURAL_HIDDEN_SIZE * NEURAL_INPUT_SIZE;
  if (
    !Array.isArray(raw.w1) ||
    raw.w1.length !== expectedW1 ||
    !Array.isArray(raw.b1) ||
    raw.b1.length !== NEURAL_HIDDEN_SIZE ||
    !Array.isArray(raw.w2) ||
    raw.w2.length !== NEURAL_HIDDEN_SIZE
  ) {
    return base;
  }

  const w1 = raw.w1.map((v, i) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, -4.0, 4.0) : base.w1[i];
  });
  const b1 = raw.b1.map((v) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, -2.5, 2.5) : 0;
  });
  const w2 = raw.w2.map((v, j) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, -4.0, 4.0) : base.w2[j];
  });
  const b2Num = Number(raw.b2);
  const b2 = Number.isFinite(b2Num) ? clamp(b2Num, -0.45, 0.45) : 0;

  const lossNum =
    raw.valueLossEma === null || raw.valueLossEma === undefined ? NaN : Number(raw.valueLossEma);
  const initLossNum =
    raw.initialLossBaseline === null || raw.initialLossBaseline === undefined
      ? NaN
      : Number(raw.initialLossBaseline);
  const pppNum =
    raw.avgBotPppEma === null || raw.avgBotPppEma === undefined ? NaN : Number(raw.avgBotPppEma);
  const rewNum = Number(raw.duelRewardEma);

  return {
    version: 2,
    inputSize: NEURAL_INPUT_SIZE,
    hiddenSize: NEURAL_HIDDEN_SIZE,
    w1,
    b1,
    w2,
    b2,
    humanEpisodes: Math.max(0, Math.floor(Number(raw.humanEpisodes) || 0)),
    botDuelEpisodes: Math.max(0, Math.floor(Number(raw.botDuelEpisodes) || 0)),
    gradientSteps: Math.max(0, Math.floor(Number(raw.gradientSteps) || 0)),
    valueLossEma: Number.isFinite(lossNum) ? clamp(lossNum, 0, 4) : null,
    initialLossBaseline: Number.isFinite(initLossNum) ? clamp(initLossNum, 0, 4) : null,
    duelRewardEma: Number.isFinite(rewNum) ? clamp(rewNum, -1, 1) : 0,
    avgBotPppEma: Number.isFinite(pppNum) ? clamp(pppNum, 0, 5000) : null,
    history: Array.isArray(raw.history) ? raw.history.slice(-MAX_NEURAL_HISTORY) : []
  };
}

/**
 * Forward pass through the 14 -> 16 -> 1 Residual Value MLP.
 */
export function forwardNeuralVec(model, xVec) {
  const hidden = new Array(NEURAL_HIDDEN_SIZE);
  const w1 = model.w1;
  const b1 = model.b1;
  const w2 = model.w2;

  let outRaw = model.b2 || 0;
  for (let j = 0; j < NEURAL_HIDDEN_SIZE; j++) {
    let sum = b1[j];
    const rowOffset = j * NEURAL_INPUT_SIZE;
    for (let i = 0; i < NEURAL_INPUT_SIZE; i++) {
      sum += w1[rowOffset + i] * xVec[i];
    }
    const h = Math.tanh(sum);
    hidden[j] = h;
    outRaw += w2[j] * h;
  }

  const predNorm = Math.tanh(outRaw);
  return {
    predNorm,
    deltaV: predNorm * NEURAL_OUTPUT_SCALE,
    hidden
  };
}

/**
 * Zero-allocation hot-path evaluation used inside `TetrisBotPlayer` (< 0.0015 ms per candidate).
 */
export function evaluateNeuralDelta(model, features, context = {}) {
  if (!model || !Array.isArray(model.w1) || !features || features.toppedOut) {
    return 0;
  }
  fillInputBuffer(SCRATCH_INPUT, features, context);
  const w1 = model.w1;
  const b1 = model.b1;
  const w2 = model.w2;

  let outRaw = model.b2 || 0;
  for (let j = 0; j < NEURAL_HIDDEN_SIZE; j++) {
    let sum = b1[j];
    const rowOffset = j * NEURAL_INPUT_SIZE;
    for (let i = 0; i < NEURAL_INPUT_SIZE; i++) {
      sum += w1[rowOffset + i] * SCRATCH_INPUT[i];
    }
    outRaw += w2[j] * Math.tanh(sum);
  }
  return Math.tanh(outRaw) * NEURAL_OUTPUT_SCALE;
}

/**
 * Single gradient step with Huber clipping, L2 weight decay, and output-bias centering.
 */
export function applyBackpropStep(model, xVec, dLoss_dOutRaw, lr = 0.024, l2 = 0.0008) {
  const { hidden } = forwardNeuralVec(model, xVec);
  const clippedGrad = clamp(dLoss_dOutRaw, -0.8, 0.8);

  const oldW2 = model.w2.slice();
  model.b2 = clamp(model.b2 * (1 - lr * 0.35) - lr * 0.35 * clippedGrad, -0.45, 0.45);

  for (let j = 0; j < NEURAL_HIDDEN_SIZE; j++) {
    const h = hidden[j];
    const gradW2 = clippedGrad * h + l2 * oldW2[j];
    model.w2[j] = clamp(oldW2[j] - lr * gradW2, -4.0, 4.0);

    const dHidden = clippedGrad * oldW2[j] * (1 - h * h);
    model.b1[j] = clamp(model.b1[j] * (1 - lr * l2) - lr * dHidden, -2.5, 2.5);

    const rowOffset = j * NEURAL_INPUT_SIZE;
    for (let i = 0; i < NEURAL_INPUT_SIZE; i++) {
      const curW = model.w1[rowOffset + i];
      const gradW1 = dHidden * xVec[i] + l2 * curW;
      model.w1[rowOffset + i] = clamp(curW - lr * gradW1, -4.0, 4.0);
    }
  }
}

export function applyContinualDangerAnchors(model, lr, trainedSteps) {
  const dangerLr = lr * 0.35 * Math.min(1, trainedSteps / 20);
  const dangerAnchorA = [0, 0, 0, 0, 0, 0.55, 0.75, 0.8, 0.82, 0.55, 0, 0.7, 0, 0];
  const dFwdA = forwardNeuralVec(model, dangerAnchorA);
  applyBackpropStep(
    model,
    dangerAnchorA,
    (dFwdA.predNorm - -0.92) * (1 - dFwdA.predNorm * dFwdA.predNorm),
    dangerLr
  );

  // Zero-mean contrastive Attack pair (`isAttack = 1`): passive high-stack garbage (-0.84) vs
  // active counter-clear canceling garbage (+0.84), adding zero net bias to Race (`isAttack = 0`) probes
  const attackPairLr = lr * clamp(trainedSteps * 0.055, 0.11, 0.92);
  const dangerAnchorB = [0, 0, 0, 0, 0, 0.25, 0.3, 0.72, 0.72, 0.4, 0.1, 0, 0.65, 1];
  const counterAttackAnchor = [0, 1, 0, 0, 1.0, 0.1, 0.05, 0.5125, 0.55, 0.2333, 0, 0, 0.25, 1];

  for (let pass = 0; pass < 2; pass++) {
    const dFwdB = forwardNeuralVec(model, dangerAnchorB);
    applyBackpropStep(
      model,
      dangerAnchorB,
      (dFwdB.predNorm - -0.88) * (1 - dFwdB.predNorm * dFwdB.predNorm),
      attackPairLr * 0.92
    );

    const cFwd = forwardNeuralVec(model, counterAttackAnchor);
    applyBackpropStep(
      model,
      counterAttackAnchor,
      (cFwd.predNorm - 0.84) * (1 - cFwd.predNorm * cFwd.predNorm),
      attackPairLr * 0.88
    );
  }
}

export function recordNeuralHistoryPoint(model, batchLoss, episodeReward, now = Date.now()) {
  if (Number.isFinite(batchLoss)) {
    if (model.valueLossEma === null) {
      model.valueLossEma = Number(batchLoss.toFixed(4));
      model.initialLossBaseline = model.valueLossEma;
    } else {
      model.valueLossEma = Number((model.valueLossEma * 0.88 + batchLoss * 0.12).toFixed(4));
    }
  }

  const totalEp = model.humanEpisodes + model.botDuelEpisodes;
  model.history.push({
    episodes: totalEp,
    steps: model.gradientSteps,
    loss: model.valueLossEma,
    reward: Number((episodeReward ?? model.duelRewardEma ?? 0).toFixed(3)),
    ts: now
  });
  if (model.history.length > MAX_NEURAL_HISTORY) {
    model.history = model.history.slice(-MAX_NEURAL_HISTORY);
  }
}

export function roundModelWeights(model) {
  for (let i = 0; i < model.w1.length; i++) model.w1[i] = Number(model.w1[i].toFixed(5));
  for (let j = 0; j < model.b1.length; j++) model.b1[j] = Number(model.b1[j].toFixed(5));
  for (let j = 0; j < model.w2.length; j++) model.w2[j] = Number(model.w2[j].toFixed(5));
  model.b2 = Number(model.b2.toFixed(5));
}
