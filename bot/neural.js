import { createRng } from '../shared/tetris-core.js';
import {
  decodeBoardBinaryRows,
  enumerateLegalPlacements,
  scorePlacementFeatures
} from './features.js';

export const NEURAL_INPUT_SIZE = 14;
export const NEURAL_HIDDEN_SIZE = 16;
export const NEURAL_OUTPUT_SCALE = 8.0;
const MAX_NEURAL_HISTORY = 80;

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

function clamp(v, minV, maxV) {
  return Math.max(minV, Math.min(maxV, v));
}

/**
 * Encodes board placement features + live duel context into a normalized 14-element vector in [0, 1].
 */
export function encodeNeuralInput(features, context = {}) {
  const vec = new Array(NEURAL_INPUT_SIZE);
  if (!features || features.toppedOut) {
    vec.fill(0);
    return vec;
  }
  const pendingGarbage = Math.max(0, Number(context?.pendingGarbage) || 0);
  const isAttack = context?.rules === 'attack' ? 1 : 0;

  vec[0] = features.single ? 1 : 0;
  vec[1] = features.double ? 1 : 0;
  vec[2] = features.triple ? 1 : 0;
  vec[3] = features.tetris ? 1 : 0;
  vec[4] = clamp((Number(features.highClearUrgency) || 0) / 4, 0, 1);
  vec[5] = clamp((Number(features.holes) || 0) / 10, 0, 1);
  vec[6] = clamp((Number(features.coveredWeight) || 0) / 20, 0, 1);
  vec[7] = clamp((Number(features.aggregateHeight) || 0) / 160, 0, 1);
  vec[8] = clamp((Number(features.maxHeight) || 0) / 20, 0, 1);
  vec[9] = clamp((Number(features.bumpiness) || 0) / 30, 0, 1);
  vec[10] = clamp((Number(features.wellBonus) || 0) / 5.2, 0, 1);
  vec[11] = clamp((Number(features.wellViolation) || 0) / 1.5, 0, 1);
  vec[12] = clamp(pendingGarbage / 8, 0, 1);
  vec[13] = isAttack;
  return vec;
}

/**
 * Creates a clean Residual Value MLP (14 -> 16 tanh -> bounded scalar DeltaV).
 * Output weights start near zero so cold-start DeltaV ~ 0 (zero disruption before real episodes arrive).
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
    w2[j] = Number(((rng() * 2 - 1) * 0.025).toFixed(5));
  }

  return {
    version: 1,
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
    return Number.isFinite(n) ? clamp(n, -3.0, 3.0) : 0;
  });
  const w2 = raw.w2.map((v, j) => {
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, -4.0, 4.0) : base.w2[j];
  });
  const b2Num = Number(raw.b2);
  const b2 = Number.isFinite(b2Num) ? clamp(b2Num, -3.0, 3.0) : 0;

  const lossNum = raw.valueLossEma === null || raw.valueLossEma === undefined ? NaN : Number(raw.valueLossEma);
  const initLossNum =
    raw.initialLossBaseline === null || raw.initialLossBaseline === undefined
      ? NaN
      : Number(raw.initialLossBaseline);
  const pppNum =
    raw.avgBotPppEma === null || raw.avgBotPppEma === undefined ? NaN : Number(raw.avgBotPppEma);
  const rewNum = Number(raw.duelRewardEma);

  return {
    version: 1,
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
 * Returns normalized prediction `predNorm` in (-1, +1), scaled `deltaV` in (-8, +8), and hidden activations.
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
 * Fast allocation-minimal evaluation used inside `scorePlacementFeatures` (< 0.002 ms per candidate).
 */
export function evaluateNeuralDelta(model, features, context = {}) {
  if (!model || !Array.isArray(model.w1) || !features || features.toppedOut) {
    return 0;
  }
  const xVec = encodeNeuralInput(features, context);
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
    outRaw += w2[j] * Math.tanh(sum);
  }
  return Math.tanh(outRaw) * NEURAL_OUTPUT_SCALE;
}

/**
 * Single gradient step updating `model` in-place so `predNorm` moves toward `targetNorm` in [-1, +1]
 * (or shifts relative policy preference along `dOutSignal`).
 * Uses Huber clipping + L2 regularization for rock-solid online stability.
 */
function applyBackpropStep(model, xVec, dLoss_dOutRaw, lr = 0.025, l2 = 0.0006) {
  const { hidden } = forwardNeuralVec(model, xVec);
  const clippedGrad = clamp(dLoss_dOutRaw, -0.85, 0.85);

  const oldW2 = model.w2.slice();
  model.b2 = clamp(model.b2 - lr * clippedGrad, -3.0, 3.0);

  for (let j = 0; j < NEURAL_HIDDEN_SIZE; j++) {
    const h = hidden[j];
    const gradW2 = clippedGrad * h + l2 * oldW2[j];
    model.w2[j] = clamp(oldW2[j] - lr * gradW2, -4.0, 4.0);

    const dHidden = clippedGrad * oldW2[j] * (1 - h * h);
    model.b1[j] = clamp(model.b1[j] - lr * dHidden, -3.0, 3.0);

    const rowOffset = j * NEURAL_INPUT_SIZE;
    for (let i = 0; i < NEURAL_INPUT_SIZE; i++) {
      const curW = model.w1[rowOffset + i];
      const gradW1 = dHidden * xVec[i] + l2 * curW;
      model.w1[rowOffset + i] = clamp(curW - lr * gradW1, -4.0, 4.0);
    }
  }
}

function recordNeuralHistoryPoint(model, batchLoss, episodeReward, now = Date.now()) {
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

function roundModelWeights(model) {
  for (let i = 0; i < model.w1.length; i++) model.w1[i] = Number(model.w1[i].toFixed(5));
  for (let j = 0; j < model.b1.length; j++) model.b1[j] = Number(model.b1[j].toFixed(5));
  for (let j = 0; j < model.w2.length; j++) model.w2[j] = Number(model.w2[j].toFixed(5));
  model.b2 = Number(model.b2.toFixed(5));
}

/**
 * Computes empirical normalized return R_t in [-1, +1] from a human board state onward.
 * Rewards long future survival + high future line/score output; penalizes states just before top-out.
 */
export function computeHumanStepReturn(sample, matchMeta) {
  const totalPieces = Math.max(1, Number(matchMeta.piecesPlaced) || 1);
  const totalLines = Math.max(0, Number(matchMeta.lines) || 0);
  const totalScore = Math.max(0, Number(matchMeta.score) || 0);

  const hasStepTimeline =
    Number.isFinite(Number(sample?.seq)) && Number.isFinite(Number(sample?.ln));

  if (hasStepTimeline) {
    const seq = clamp(Number(sample.seq), 0, totalPieces);
    const linesAt = clamp(Number(sample.ln), 0, totalLines);
    const scoreAt = clamp(Number(sample.sc) || 0, 0, totalScore);

    const futurePieces = Math.max(0, totalPieces - seq);
    const futureLines = Math.max(0, totalLines - linesAt);
    const futureScore = Math.max(0, totalScore - scoreAt);

    // Collapse within <= 7 pieces after this state -> negative survival signal
    if (futurePieces <= 7 && totalLines < 100) {
      return clamp(-0.85 + futurePieces * 0.08 + futureLines * 0.08, -0.92, -0.15);
    }

    const survivalTerm = Math.tanh((futurePieces - 22) / 36); // >22 future pieces is positive
    const lineEfficiency = Math.tanh((futureLines - 7) / 18);
    const scoreBonus = Math.tanh(futureScore / 22_000) * 0.35;
    return clamp(0.45 * survivalTerm + 0.4 * lineEfficiency + scoreBonus, -0.92, 0.96);
  }

  // Fallback for older client payloads without per-sample `seq`: use overall match survival & efficiency
  if (totalLines < 4 || totalPieces < 22) {
    return -0.55;
  }
  const matchSurvival = Math.tanh((totalPieces - 55) / 60);
  const matchPpp = totalScore / totalPieces;
  const effTerm = Math.tanh((matchPpp - 85) / 140);
  return clamp(0.5 * matchSurvival + 0.5 * effTerm, -0.8, 0.9);
}

/**
 * Stream A: Self-learning from real human game outcomes (Value Return Prediction + Advantage-Weighted Policy).
 * Unlike pure imitation, moves that preceded rapid collapse get negative return targets, while high-survival
 * high-scoring continuations amplify both state value V(s) and action preference!
 */
export function trainNeuralOnHumanGame(rawModel, payload, options = {}) {
  const model = sanitizeNeuralModel(rawModel);
  const samples = Array.isArray(payload?.samples) ? payload.samples : [];
  const piecesPlaced = Math.max(0, Math.floor(Number(payload?.piecesPlaced) || 0));
  const lines = Math.max(0, Math.floor(Number(payload?.lines) || 0));
  const score = Math.max(0, Math.floor(Number(payload?.score) || 0));

  if (piecesPlaced < 12 || samples.length === 0) {
    return { model, trainedSteps: 0 };
  }

  const rules = payload?.rules === 'attack' ? 'attack' : 'race';
  const weights = options.weights || undefined;
  const lr = clamp(Number(options.learningRate) || 0.022, 0.004, 0.08);
  const capped = samples.slice(0, 28);

  let trainedSteps = 0;
  let lossSum = 0;
  let returnSum = 0;

  for (const sample of capped) {
    if (!sample || typeof sample !== 'object') continue;
    const board = decodeBoardBinaryRows(sample.b);
    const pieceType = String(sample.p || '');
    const chosenRot = pieceType === 'O' ? 0 : ((Math.floor(Number(sample.r) || 0) % 4) + 4) % 4;
    const chosenX = Math.floor(Number(sample.x));
    if (!board || !Number.isFinite(chosenX)) continue;

    const candidates = enumerateLegalPlacements(board, pieceType, 0);
    if (candidates.length < 2) continue;
    const chosen = candidates.find((c) => c.rot === chosenRot && c.x === chosenX);
    if (!chosen) continue;

    const pendingGarbage = Math.max(0, Number(sample.gb) || 0);
    const ctx = { rules, pendingGarbage };
    const chosenVec = encodeNeuralInput(chosen.features, ctx);
    const targetReturn = computeHumanStepReturn(sample, { piecesPlaced, lines, score });

    // 1. Critic Value update: predict empirical future survival/return from post-placement features
    const fwd = forwardNeuralVec(model, chosenVec);
    const err = fwd.predNorm - targetReturn;
    lossSum += err * err;
    returnSum += targetReturn;
    const dOutDeriv = 1 - fwd.predNorm * fwd.predNorm;
    applyBackpropStep(model, chosenVec, err * dOutDeriv, lr);
    trainedSteps++;

    // 2. Advantage-Weighted Policy contrast: ONLY imitate action preference when outcome was genuinely strong (R_t > 0.15),
    // and actively push away from fatal blunders that collapsed shortly after (R_t < -0.35)!
    if (Math.abs(targetReturn) > 0.18) {
      const candVecs = candidates.map((c) => encodeNeuralInput(c.features, ctx));
      const utilities = candidates.map((c, idx) => {
        const lin = scorePlacementFeatures(c.features, weights, rules, 1);
        const net = forwardNeuralVec(model, candVecs[idx]).deltaV * 0.5;
        return lin + net;
      });
      let maxU = -Infinity;
      for (const u of utilities) if (u > maxU) maxU = u;

      let sumExp = 0;
      const probs = utilities.map((u) => {
        const e = Math.exp(clamp((u - maxU) / 1.8, -25, 0));
        sumExp += e;
        return e;
      });

      if (sumExp > 0) {
        const meanAltVec = new Array(NEURAL_INPUT_SIZE).fill(0);
        for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
          const p = probs[cIdx] / sumExp;
          const v = candVecs[cIdx];
          for (let i = 0; i < NEURAL_INPUT_SIZE; i++) {
            meanAltVec[i] += p * v[i];
          }
        }

        // Contrast step: boost chosenVec vs meanAltVec proportional to empirical return sign & magnitude
        const advScale = clamp(targetReturn * 0.45, -0.4, 0.45);
        const chosenFwd = forwardNeuralVec(model, chosenVec);
        applyBackpropStep(
          model,
          chosenVec,
          -advScale * (1 - chosenFwd.predNorm * chosenFwd.predNorm),
          lr * 0.65
        );
        const altFwd = forwardNeuralVec(model, meanAltVec);
        applyBackpropStep(
          model,
          meanAltVec,
          advScale * (1 - altFwd.predNorm * altFwd.predNorm),
          lr * 0.65
        );
      }
    }
  }

  if (trainedSteps > 0) {
    model.humanEpisodes += 1;
    model.gradientSteps += trainedSteps;
    roundModelWeights(model);
    recordNeuralHistoryPoint(
      model,
      lossSum / trainedSteps,
      returnSum / trainedSteps,
      options.now || Date.now()
    );
  }

  return {
    model,
    trainedSteps,
    avgBatchLoss: trainedSteps > 0 ? Number((lossSum / trainedSteps).toFixed(4)) : null
  };
}

/**
 * Stream B: True Reinforcement Learning from the Bot's OWN live duels against humans!
 * Evaluates discounted step-by-step returns G_t from the bot's recorded trajectory and updates
 * both state-value prediction and policy advantage (REINFORCE with baseline).
 */
export function trainNeuralOnBotDuel(rawModel, duelReport, options = {}) {
  const model = sanitizeNeuralModel(rawModel);
  const steps = Array.isArray(duelReport?.trajectory?.steps) ? duelReport.trajectory.steps : [];
  const totalPieces = Math.max(
    0,
    Math.floor(Number(duelReport?.trajectory?.piecesPlaced ?? duelReport?.piecesPlaced) || 0)
  );
  if (steps.length < 3 || totalPieces < 8) {
    return { model, trainedSteps: 0, episodeReward: 0 };
  }

  const finalScore = Math.max(0, Number(duelReport.botScore ?? duelReport.trajectory?.finalScore) || 0);
  const finalLines = Math.max(0, Number(duelReport.botLines ?? duelReport.trajectory?.finalLines) || 0);
  const toppedOut = Boolean(duelReport.trajectory?.toppedOut);
  const botWon = Boolean(duelReport.botWon);
  const draw = Boolean(duelReport.draw);
  const rules = duelReport.rules === 'attack' ? 'attack' : 'race';

  const botPpp = finalScore / Math.max(1, totalPieces);
  const prevPpp = model.avgBotPppEma ?? 110;
  const nextPpp = prevPpp * 0.85 + botPpp * 0.15;
  model.avgBotPppEma = Number(nextPpp.toFixed(2));

  // Match-level outcome bonus relative to moving performance baseline
  const pppAdvantage = Math.tanh((botPpp - prevPpp) / 95) * 0.3;
  const winBonus = draw ? 0 : botWon ? 0.24 : -0.22;
  const matchBonus = clamp(pppAdvantage + winBonus, -0.48, 0.52);

  const lr = clamp(Number(options.learningRate) || 0.026, 0.005, 0.08);
  let lossSum = 0;
  let rewardSum = 0;
  let trainedSteps = 0;

  for (const st of steps) {
    if (!Array.isArray(st?.xVec) || st.xVec.length !== NEURAL_INPUT_SIZE) continue;
    const seq = clamp(Number(st.seq) || 0, 0, totalPieces);
    const futurePieces = Math.max(0, totalPieces - seq);
    const futureLines = Math.max(0, finalLines - (Number(st.linesBefore) || 0));
    const futureScore = Math.max(0, finalScore - (Number(st.scoreBefore) || 0));
    const immediateGarbage = Math.max(0, Number(st.garbageSent) || 0);

    let stepReturn;
    if (toppedOut && futurePieces <= 6) {
      // Bot topped out right after this board state -> strong negative reinforcement!
      stepReturn = clamp(-0.9 + futurePieces * 0.09 + immediateGarbage * 0.12, -0.95, -0.2);
    } else {
      const survTerm = Math.tanh((futurePieces - 20) / 34) * 0.38;
      const lineTerm = Math.tanh((futureLines - 6) / 16) * 0.32;
      const attackOrScoreTerm =
        rules === 'attack'
          ? Math.tanh(immediateGarbage / 3) * 0.28 + Math.tanh(futureScore / 20_000) * 0.12
          : Math.tanh(futureScore / 22_000) * 0.3;
      stepReturn = clamp(survTerm + lineTerm + attackOrScoreTerm + matchBonus * 0.55, -0.95, 0.98);
    }

    rewardSum += stepReturn;

    // 1. Critic TD/Monte-Carlo value update on chosen state
    const fwd = forwardNeuralVec(model, st.xVec);
    const err = fwd.predNorm - stepReturn;
    lossSum += err * err;
    applyBackpropStep(model, st.xVec, err * (1 - fwd.predNorm * fwd.predNorm), lr);
    trainedSteps++;

    // 2. REINFORCE Policy-Gradient contrast against alternative placements considered at that turn
    const advantage = stepReturn - (model.duelRewardEma || 0) * 0.5;
    if (
      Array.isArray(st.altMeanVec) &&
      st.altMeanVec.length === NEURAL_INPUT_SIZE &&
      Math.abs(advantage) > 0.12
    ) {
      const pgScale = clamp(advantage * 0.42, -0.42, 0.45);
      const cFwd = forwardNeuralVec(model, st.xVec);
      applyBackpropStep(
        model,
        st.xVec,
        -pgScale * (1 - cFwd.predNorm * cFwd.predNorm),
        lr * 0.7
      );
      const aFwd = forwardNeuralVec(model, st.altMeanVec);
      applyBackpropStep(
        model,
        st.altMeanVec,
        pgScale * (1 - aFwd.predNorm * aFwd.predNorm),
        lr * 0.7
      );
    }
  }

  let episodeReward = 0;
  if (trainedSteps > 0) {
    episodeReward = rewardSum / trainedSteps;
    model.botDuelEpisodes += 1;
    model.gradientSteps += trainedSteps;
    model.duelRewardEma = Number(
      (model.duelRewardEma * 0.85 + episodeReward * 0.15).toFixed(4)
    );
    roundModelWeights(model);
    recordNeuralHistoryPoint(
      model,
      lossSum / trainedSteps,
      episodeReward,
      options.now || Date.now()
    );
  }

  return {
    model,
    trainedSteps,
    episodeReward: Number(episodeReward.toFixed(4)),
    avgBatchLoss: trainedSteps > 0 ? Number((lossSum / trainedSteps).toFixed(4)) : null
  };
}

/**
 * Computes effective neural network influence [0 .. 1.25] based on accumulated real episodes & tier.
 */
export function computeNeuralScale(model, tier = 'match', effectiveMmr = 1000) {
  if (!model) return 0;
  const totalEpisodes = (model.humanEpisodes || 0) + (model.botDuelEpisodes || 0) * 1.5;
  if (totalEpisodes <= 0) return 0;

  const maturity = clamp(totalEpisodes / (totalEpisodes + 18), 0, 1);
  if (tier === 'easy') {
    return Number((maturity * 0.15).toFixed(3));
  }
  if (tier === 'master') {
    return Number((maturity * 1.25).toFixed(3));
  }
  const skillFactor = clamp(0.45 + ((effectiveMmr - 850) / 600) * 0.65, 0.35, 1.15);
  return Number((maturity * skillFactor).toFixed(3));
}

/**
 * Probes 5 canonical Tetris combat scenarios on the live trained network to explain its non-linear insights in Admin UI.
 */
export function inspectNeuralInsights(rawModel) {
  const model = sanitizeNeuralModel(rawModel);
  const totalEpisodes = model.humanEpisodes + model.botDuelEpisodes;
  const maturityPct = Math.round(
    clamp((model.humanEpisodes + model.botDuelEpisodes * 1.5) / ((model.humanEpisodes + model.botDuelEpisodes * 1.5) + 18), 0, 1) * 100
  );

  const scenarios = [
    {
      id: 'clean_tetris_race',
      label: 'Чистый «Тетрис» (4 линии) из колодца',
      features: {
        single: 0,
        double: 0,
        triple: 0,
        tetris: 1,
        highClearUrgency: 0,
        holes: 0,
        coveredWeight: 0,
        aggregateHeight: 34,
        maxHeight: 5,
        bumpiness: 4,
        wellBonus: 1.5,
        wellViolation: 0
      },
      ctx: { rules: 'race', pendingGarbage: 0 }
    },
    {
      id: 'flat_well_setup',
      label: 'Ровная база 9-0 с открытым колодцем',
      features: {
        single: 0,
        double: 0,
        triple: 0,
        tetris: 0,
        highClearUrgency: 0,
        holes: 0,
        coveredWeight: 0,
        aggregateHeight: 48,
        maxHeight: 6,
        bumpiness: 3,
        wellBonus: 4.2,
        wellViolation: 0
      },
      ctx: { rules: 'race', pendingGarbage: 0 }
    },
    {
      id: 'attack_counter_pressure',
      label: 'Встречный Double под атакой мусора (+4)',
      features: {
        single: 0,
        double: 1,
        triple: 0,
        tetris: 0,
        highClearUrgency: 2,
        holes: 1,
        coveredWeight: 1,
        aggregateHeight: 82,
        maxHeight: 11,
        bumpiness: 7,
        wellBonus: 0,
        wellViolation: 0
      },
      ctx: { rules: 'attack', pendingGarbage: 4 }
    },
    {
      id: 'tall_well_under_garbage',
      label: 'Высокий стакан без гашения под мусором (+5)',
      features: {
        single: 0,
        double: 0,
        triple: 0,
        tetris: 0,
        highClearUrgency: 0,
        holes: 2,
        coveredWeight: 5,
        aggregateHeight: 115,
        maxHeight: 14,
        bumpiness: 11,
        wellBonus: 2.2,
        wellViolation: 0
      },
      ctx: { rules: 'attack', pendingGarbage: 5 }
    },
    {
      id: 'buried_holes_tower',
      label: 'Запечатанные дыры под высокой «крышей»',
      features: {
        single: 0,
        double: 0,
        triple: 0,
        tetris: 0,
        highClearUrgency: 0,
        holes: 5,
        coveredWeight: 14,
        aggregateHeight: 126,
        maxHeight: 16,
        bumpiness: 16,
        wellBonus: 0,
        wellViolation: 1.0
      },
      ctx: { rules: 'race', pendingGarbage: 0 }
    }
  ];

  const probeResults = scenarios.map((sc) => {
    const deltaV = evaluateNeuralDelta(model, sc.features, sc.ctx);
    return {
      id: sc.id,
      label: sc.label,
      deltaV: Number(deltaV.toFixed(2)),
      predSurvival: Number((deltaV / NEURAL_OUTPUT_SCALE).toFixed(3))
    };
  });

  const lossImprovementPct =
    model.initialLossBaseline && model.valueLossEma !== null && model.initialLossBaseline > 0.001
      ? Math.round(
          ((model.initialLossBaseline - model.valueLossEma) / model.initialLossBaseline) * 100
        )
      : null;

  return {
    architecture: `${NEURAL_INPUT_SIZE} → ${NEURAL_HIDDEN_SIZE} (tanh) → ΔV`,
    totalEpisodes,
    humanEpisodes: model.humanEpisodes,
    botDuelEpisodes: model.botDuelEpisodes,
    gradientSteps: model.gradientSteps,
    maturityPct,
    valueLossEma: model.valueLossEma,
    initialLossBaseline: model.initialLossBaseline,
    lossImprovementPct,
    duelRewardEma: model.duelRewardEma,
    avgBotPppEma: model.avgBotPppEma,
    probes: probeResults,
    history: model.history
  };
}
