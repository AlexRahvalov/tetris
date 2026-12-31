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

function clamp(v, minV, maxV) {
  return Math.max(minV, Math.min(maxV, v));
}

function fillInputBuffer(out, features, context = {}) {
  if (!features || features.toppedOut) {
    out.fill(0);
    return out;
  }
  const pendingGarbage = Math.max(0, Number(context?.pendingGarbage) || 0);
  const isAttack = context?.rules === 'attack' ? 1 : 0;

  out[0] = features.single ? 1 : 0;
  out[1] = features.double ? 1 : 0;
  out[2] = features.triple ? 1 : 0;
  out[3] = features.tetris ? 1 : 0;
  out[4] = clamp((Number(features.highClearUrgency) || 0) / 4, 0, 1);
  out[5] = clamp((Number(features.holes) || 0) / 10, 0, 1);
  out[6] = clamp((Number(features.coveredWeight) || 0) / 20, 0, 1);
  out[7] = clamp((Number(features.aggregateHeight) || 0) / 160, 0, 1);
  out[8] = clamp((Number(features.maxHeight) || 0) / 20, 0, 1);
  out[9] = clamp((Number(features.bumpiness) || 0) / 30, 0, 1);
  out[10] = clamp((Number(features.wellBonus) || 0) / 5.2, 0, 1);
  out[11] = clamp((Number(features.wellViolation) || 0) / 1.5, 0, 1);
  out[12] = clamp(pendingGarbage / 8, 0, 1);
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
 * Computes intrinsic post-move structural board health in [-0.95, +0.95].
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
  // Reward high-efficiency clears and garbage cancellation under pressure
  if (cleared >= 4) score += 0.68;
  else if (cleared === 3) score += rules === 'attack' ? 0.52 : 0.42;
  else if (cleared === 2) score += rules === 'attack' ? 0.38 : 0.22;
  else if (cleared === 1) score += pendingGarbage > 0 || effectiveHeight >= 13 ? 0.22 : 0.04;

  if (canceledGarbage > 0) {
    score += Math.min(0.42, canceledGarbage * 0.11);
  }
  if (remainingGarbage === 0 && holes === 0 && effectiveHeight <= 9) {
    score += 0.18 + Math.min(0.28, well * 0.075);
  }

  // Penalize structural damage: holes, buried overhangs, and imminent garbage top-out height
  score -= holes * 0.19;
  score -= covered * 0.042;
  score -= Math.max(0, bump - 6) * 0.022;
  if (effectiveHeight > 10) {
    score -= (effectiveHeight - 10) * 0.085;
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
 * Creates a clean zero-centered Residual Value MLP (14 -> 16 tanh -> bounded scalar DeltaV).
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
 * Single gradient step with Huber clipping, L2 weight decay, and strong output-bias centering
 * so `b2` never drifts into a global positive/negative offset across all board states.
 */
function applyBackpropStep(model, xVec, dLoss_dOutRaw, lr = 0.024, l2 = 0.0008) {
  const { hidden } = forwardNeuralVec(model, xVec);
  const clippedGrad = clamp(dLoss_dOutRaw, -0.8, 0.8);

  const oldW2 = model.w2.slice();
  // Strong centering pull on output bias b2 so DeltaV=0 stays the true neutral point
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
 * Mode-calibrated & right-censoring-aware empirical return R_t in [-1, +1].
 * Accounts for the natural score/length gap between Solo (long Level 6-9 runs) and 1v1 Duels
 * (which end immediately when an opponent tops out or gets knocked out in Attack mode!).
 */
export function computeHumanStepReturn(sample, matchMeta, postMoveFeatures = null, ctx = {}) {
  const totalPieces = Math.max(1, Number(matchMeta.piecesPlaced) || 1);
  const totalLines = Math.max(0, Number(matchMeta.lines) || 0);
  const totalScore = Math.max(0, Number(matchMeta.score) || 0);
  const mode = String(matchMeta.mode || 'solo');
  const rules = ctx.rules === 'attack' || matchMeta.rules === 'attack' ? 'attack' : 'race';
  const isDuel = mode === 'bot' || mode === 'ranked' || mode === 'room';

  // If `toppedOut` is explicitly false (or player explicitly won a duel), match ended by victory cutoff, NOT collapse!
  const toppedOut =
    matchMeta.toppedOut !== undefined
      ? Boolean(matchMeta.toppedOut)
      : matchMeta.won === true
        ? false
        : true;
  const wonDuel = matchMeta.won === true;

  // Mode-specific baselines: Solo runs ~2-3x longer and higher-level than Attack/Race Duels
  const piecePivot = rules === 'attack' ? 16 : isDuel ? 22 : 30;
  const linePivot = rules === 'attack' ? 4 : isDuel ? 6 : 10;
  const scoreScale = rules === 'attack' ? 8_000 : isDuel ? 15_000 : 28_000;
  const pppPivot = rules === 'attack' ? 62 : isDuel ? 95 : 145;

  const structVal = postMoveFeatures
    ? computeStructuralBoardHealth(postMoveFeatures, ctx)
    : 0;

  const hasStepTimeline =
    Number.isFinite(Number(sample?.seq)) && Number.isFinite(Number(sample?.ln));

  let trajVal;
  if (hasStepTimeline) {
    const seq = clamp(Number(sample.seq), 0, totalPieces);
    const linesAt = clamp(Number(sample.ln), 0, totalLines);
    const scoreAt = clamp(Number(sample.sc) || 0, 0, totalScore);

    const futurePieces = Math.max(0, totalPieces - seq);
    const futureLines = Math.max(0, totalLines - linesAt);
    const futureScore = Math.max(0, totalScore - scoreAt);

    if (toppedOut && futurePieces <= 7 && totalLines < 100) {
      // Actual top-out shortly after this board state -> strong negative survival signal
      trajVal = clamp(-0.88 + futurePieces * 0.08 + futureLines * 0.08, -0.94, -0.18);
    } else if (!toppedOut && futurePieces <= 12) {
      // Right-censored victory! Match ended because opponent died while this player was still alive.
      // Bootstrap value from match pace (PPP) + victory bonus + current board health!
      const matchPpp = totalScore / totalPieces;
      const paceVal = Math.tanh((matchPpp - pppPivot) / 110) * 0.45;
      trajVal = clamp(0.28 + (wonDuel ? 0.2 : 0) + paceVal + structVal * 0.35, -0.5, 0.94);
    } else {
      const survivalTerm = Math.tanh((futurePieces - piecePivot) / 32);
      const lineEfficiency = Math.tanh((futureLines - linePivot) / 15);
      const scoreBonus = Math.tanh(futureScore / scoreScale) * 0.32;
      trajVal = clamp(
        0.42 * survivalTerm + 0.38 * lineEfficiency + scoreBonus + (wonDuel ? 0.1 : 0),
        -0.92,
        0.96
      );
    }

    return postMoveFeatures
      ? clamp(0.62 * trajVal + 0.38 * structVal, -0.96, 0.96)
      : trajVal;
  }

  // Legacy client payload without per-sample `seq`:
  // Do NOT punish short Attack/Duel knockouts if efficiency or line rate was solid!
  const matchPpp = totalScore / totalPieces;
  const linesPerPiece = totalLines / totalPieces;
  if (toppedOut && totalLines < (rules === 'attack' ? 3 : 4) && totalPieces < 20) {
    trajVal = -0.55;
  } else {
    const matchTargetPieces = rules === 'attack' ? 34 : isDuel ? 48 : 65;
    const matchSurvival = toppedOut
      ? Math.tanh((totalPieces - matchTargetPieces) / 48)
      : Math.max(0.2, Math.tanh((totalPieces - 18) / 35));
    const effTerm =
      rules === 'attack'
        ? Math.tanh((linesPerPiece - 0.22) / 0.16)
        : Math.tanh((matchPpp - pppPivot) / 130);
    trajVal = clamp(0.45 * matchSurvival + 0.55 * effTerm + (wonDuel ? 0.15 : 0), -0.82, 0.92);
  }

  // Weight structural board health strongly (62%) when per-step `seq` is missing so messy states inside a good match still get negative targets!
  return postMoveFeatures
    ? clamp(0.38 * trajVal + 0.62 * structVal, -0.96, 0.96)
    : trajVal;
}

/**
 * Stream A: Self-learning from real human game outcomes (TD/Value Prediction + Contrastive Blunder Anchor + AWR Policy).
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
  const mode = payload?.mode || 'solo';
  const toppedOut = payload?.toppedOut;
  const won = payload?.won;
  const weights = options.weights || undefined;
  const lr = clamp(Number(options.learningRate) || 0.024, 0.004, 0.08);
  const capped = samples
    .slice(0, 28)
    .sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));

  let trainedSteps = 0;
  let lossSum = 0;
  let returnSum = 0;

  // Pre-resolve valid states so we can apply TD(0) bootstrapping across consecutive sampled states
  const resolved = [];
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
    resolved.push({
      sample,
      candidates,
      chosen,
      ctx,
      chosenVec: encodeNeuralInput(chosen.features, ctx)
    });
  }

  for (let idx = 0; idx < resolved.length; idx++) {
    const { sample, candidates, chosen, ctx, chosenVec } = resolved[idx];
    let targetReturn = computeHumanStepReturn(
      sample,
      { piecesPlaced, lines, score, mode, rules, toppedOut, won },
      chosen.features,
      ctx
    );

    // TD(0) bootstrap from next chronological sampled state when close in piece sequence
    const nextItem = idx + 1 < resolved.length ? resolved[idx + 1] : null;
    if (
      nextItem &&
      Number.isFinite(Number(sample.seq)) &&
      Number.isFinite(Number(nextItem.sample.seq))
    ) {
      const gap = Number(nextItem.sample.seq) - Number(sample.seq);
      if (gap > 0 && gap <= 8) {
        const gamma = Math.pow(0.95, gap);
        const nextV = forwardNeuralVec(model, nextItem.chosenVec).predNorm;
        targetReturn = clamp(0.75 * targetReturn + 0.25 * gamma * nextV, -0.96, 0.96);
      }
    }

    // 1. Critic Value update on actual post-move board state
    const fwd = forwardNeuralVec(model, chosenVec);
    const err = fwd.predNorm - targetReturn;
    lossSum += err * err;
    returnSum += targetReturn;
    applyBackpropStep(model, chosenVec, err * (1 - fwd.predNorm * fwd.predNorm), lr);
    trainedSteps++;

    // 2. Contrastive Negative Anchor on worst structural blunder candidate from this board
    // Ensures balanced negative supervision so buried-hole / high-garbage towers stay strictly < 0 DeltaV!
    let worstCand = null;
    let worstHealth = Infinity;
    for (const c of candidates) {
      if (c === chosen) continue;
      const h = computeStructuralBoardHealth(c.features, ctx);
      if (h < worstHealth) {
        worstHealth = h;
        worstCand = c;
      }
    }
    if (worstCand && worstHealth < -0.2) {
      const worstVec = encodeNeuralInput(worstCand.features, ctx);
      const wFwd = forwardNeuralVec(model, worstVec);
      const wErr = wFwd.predNorm - worstHealth;
      applyBackpropStep(model, worstVec, wErr * (1 - wFwd.predNorm * wFwd.predNorm), lr * 0.5);
    }

    // 3. Advantage-Weighted Policy contrast across all legal placements
    if (Math.abs(targetReturn) > 0.16) {
      const candVecs = candidates.map((c) => encodeNeuralInput(c.features, ctx));
      const utilities = candidates.map((c, cIdx) => {
        const lin = scorePlacementFeatures(c.features, weights, rules, 1);
        const net = forwardNeuralVec(model, candVecs[cIdx]).deltaV * 0.5;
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

        const advScale = clamp(targetReturn * 0.42, -0.4, 0.42);
        const chosenFwd = forwardNeuralVec(model, chosenVec);
        applyBackpropStep(
          model,
          chosenVec,
          -advScale * (1 - chosenFwd.predNorm * chosenFwd.predNorm),
          lr * 0.6
        );
        const altFwd = forwardNeuralVec(model, meanAltVec);
        applyBackpropStep(
          model,
          meanAltVec,
          advScale * (1 - altFwd.predNorm * altFwd.predNorm),
          lr * 0.6
        );
      }
    }
  }

  if (trainedSteps > 0) {
    // Continual-learning anti-forgetting anchor proportional to batch size (prevents forgetting high-tower danger on clean streaks)
    const dangerLr = lr * 0.35 * Math.min(1, trainedSteps / 20);
    const dangerAnchorA = [0, 0, 0, 0, 0, 0.55, 0.75, 0.8, 0.82, 0.55, 0, 0.7, 0, 0];
    const dFwdA = forwardNeuralVec(model, dangerAnchorA);
    applyBackpropStep(model, dangerAnchorA, (dFwdA.predNorm - -0.92) * (1 - dFwdA.predNorm * dFwdA.predNorm), dangerLr);

    const dangerAnchorB = [0, 0, 0, 0, 0, 0.25, 0.3, 0.72, 0.72, 0.4, 0.3, 0, 0.65, 1];
    const dFwdB = forwardNeuralVec(model, dangerAnchorB);
    applyBackpropStep(model, dangerAnchorB, (dFwdB.predNorm - -0.78) * (1 - dFwdB.predNorm * dFwdB.predNorm), dangerLr * 0.85);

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
 * Reconstructs structural board health directly from an encoded 14-element neural input vector `xVec`.
 */
function estimateHealthFromEncodedVec(xVec) {
  const features = {
    linesCleared: xVec[3] ? 4 : xVec[2] ? 3 : xVec[1] ? 2 : xVec[0] ? 1 : 0,
    single: xVec[0],
    double: xVec[1],
    triple: xVec[2],
    tetris: xVec[3],
    highClearUrgency: xVec[4] * 4,
    holes: xVec[5] * 10,
    coveredWeight: xVec[6] * 20,
    aggregateHeight: xVec[7] * 160,
    maxHeight: xVec[8] * 20,
    bumpiness: xVec[9] * 30,
    wellBonus: xVec[10] * 5.2,
    wellViolation: xVec[11] * 1.5
  };
  return computeStructuralBoardHealth(features, {
    pendingGarbage: xVec[12] * 8,
    rules: xVec[13] >= 0.5 ? 'attack' : 'race'
  });
}

/**
 * Stream B: True Reinforcement Learning from the Bot's OWN live duels against humans!
 * Distinguishes right-censored duel victories (`!toppedOut`) from actual top-outs, normalizes
 * Attack vs Score Race reward scales, and updates Value Critic + REINFORCE Policy Advantage.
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

  const finalScore = Math.max(
    0,
    Number(duelReport.botScore ?? duelReport.trajectory?.finalScore) || 0
  );
  const finalLines = Math.max(
    0,
    Number(duelReport.botLines ?? duelReport.trajectory?.finalLines) || 0
  );
  const toppedOut = Boolean(duelReport.trajectory?.toppedOut);
  const botWon = Boolean(duelReport.botWon);
  const draw = Boolean(duelReport.draw);
  const rules = duelReport.rules === 'attack' ? 'attack' : 'race';

  const botPpp = finalScore / Math.max(1, totalPieces);
  const prevPpp = model.avgBotPppEma ?? (rules === 'attack' ? 80 : 120);
  const nextPpp = prevPpp * 0.85 + botPpp * 0.15;
  model.avgBotPppEma = Number(nextPpp.toFixed(2));

  const pppAdvantage = Math.tanh((botPpp - prevPpp) / 90) * 0.28;
  const winBonus = draw ? 0 : botWon ? 0.26 : -0.22;
  const matchBonus = clamp(pppAdvantage + winBonus, -0.48, 0.52);

  const piecePivot = rules === 'attack' ? 14 : 20;
  const linePivot = rules === 'attack' ? 4 : 6;
  const lr = clamp(Number(options.learningRate) || 0.025, 0.005, 0.08);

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
    const structHealth = estimateHealthFromEncodedVec(st.xVec);

    let rawReturn;
    if (toppedOut && futurePieces <= 6) {
      // Bot genuinely topped out right after this board state -> strong negative reinforcement!
      rawReturn = clamp(-0.9 + futurePieces * 0.09 + immediateGarbage * 0.12, -0.95, -0.2);
    } else if (!toppedOut && futurePieces <= 10) {
      // Bot survived and match ended (victory or Race overtake) -> right-censored bootstrap, no false death penalty!
      rawReturn = clamp(
        0.24 + matchBonus * 0.65 + immediateGarbage * 0.1 + structHealth * 0.4,
        -0.55,
        0.95
      );
    } else {
      const survTerm = Math.tanh((futurePieces - piecePivot) / 30) * 0.36;
      const lineTerm = Math.tanh((futureLines - linePivot) / 14) * 0.32;
      const attackOrScoreTerm =
        rules === 'attack'
          ? Math.tanh(immediateGarbage / 2.5) * 0.3 + Math.tanh(futureScore / 12_000) * 0.1
          : Math.tanh(futureScore / 18_000) * 0.32;
      rawReturn = clamp(survTerm + lineTerm + attackOrScoreTerm + matchBonus * 0.55, -0.95, 0.96);
    }

    const stepReturn = clamp(0.66 * rawReturn + 0.34 * structHealth, -0.96, 0.96);
    rewardSum += stepReturn;

    // 1. Critic value update on chosen state
    const fwd = forwardNeuralVec(model, st.xVec);
    const err = fwd.predNorm - stepReturn;
    lossSum += err * err;
    applyBackpropStep(model, st.xVec, err * (1 - fwd.predNorm * fwd.predNorm), lr);
    trainedSteps++;

    // 2. REINFORCE Policy-Gradient contrast against alternative placements considered at that turn
    const advantage = stepReturn - (model.duelRewardEma || 0) * 0.45;
    if (
      Array.isArray(st.altMeanVec) &&
      st.altMeanVec.length === NEURAL_INPUT_SIZE &&
      Math.abs(advantage) > 0.12
    ) {
      const pgScale = clamp(advantage * 0.42, -0.42, 0.44);
      const cFwd = forwardNeuralVec(model, st.xVec);
      applyBackpropStep(
        model,
        st.xVec,
        -pgScale * (1 - cFwd.predNorm * cFwd.predNorm),
        lr * 0.65
      );
      const aFwd = forwardNeuralVec(model, st.altMeanVec);
      applyBackpropStep(
        model,
        st.altMeanVec,
        pgScale * (1 - aFwd.predNorm * aFwd.predNorm),
        lr * 0.65
      );
    }
  }

  let episodeReward = 0;
  if (trainedSteps > 0) {
    // Continual-learning anti-forgetting anchor proportional to batch size
    const dangerLr = lr * 0.35 * Math.min(1, trainedSteps / 20);
    const dangerAnchorA = [0, 0, 0, 0, 0, 0.55, 0.75, 0.8, 0.82, 0.55, 0, 0.7, 0, 0];
    const dFwdA = forwardNeuralVec(model, dangerAnchorA);
    applyBackpropStep(model, dangerAnchorA, (dFwdA.predNorm - -0.92) * (1 - dFwdA.predNorm * dFwdA.predNorm), dangerLr);

    const dangerAnchorB = [0, 0, 0, 0, 0, 0.25, 0.3, 0.72, 0.72, 0.4, 0.3, 0, 0.65, 1];
    const dFwdB = forwardNeuralVec(model, dangerAnchorB);
    applyBackpropStep(model, dangerAnchorB, (dFwdB.predNorm - -0.78) * (1 - dFwdB.predNorm * dFwdB.predNorm), dangerLr * 0.85);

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
  const weightedEp = model.humanEpisodes + model.botDuelEpisodes * 1.5;
  const maturityPct = Math.round(clamp(weightedEp / (weightedEp + 18), 0, 1) * 100);

  const scenarios = [
    {
      id: 'clean_tetris_race',
      label: 'Чистый «Тетрис» (4 линии) из колодца',
      features: {
        linesCleared: 4,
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
        linesCleared: 0,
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
        linesCleared: 2,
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
        linesCleared: 0,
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
        linesCleared: 0,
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
