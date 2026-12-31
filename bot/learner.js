import { clamp, normalizeDuelRules } from '../shared/utils.js';
import {
  DEFAULT_HEURISTIC_WEIGHTS,
  WEIGHT_BOUNDS,
  WEIGHT_KEYS,
  decodeBoardBinaryRows,
  enumerateLegalPlacements,
  sanitizeWeights,
  scorePlacementFeatures
} from './features.js';

/**
 * Layer 1: Online behavioral profiler (EMA smoothing of human tempo, drop style, Hold usage, and hole frequency).
 */
export function updateBehavioralStats(prevStats, telemetry) {
  const pieces = Math.floor(Number(telemetry?.piecesPlaced) || 0);
  if (pieces < 6) return prevStats || null;

  const avgPieceMs = clamp(Number(telemetry.avgPieceMs) || 1800, 280, 9000);
  const obsThinkMs = clamp(Number(telemetry.avgThinkMs) || avgPieceMs * 0.35, 120, 1100);
  const avgActions = clamp(Number(telemetry.avgActionsPerPiece) || 3.2, 1, 14);
  const obsStepMs = clamp((avgPieceMs - obsThinkMs) / Math.max(1.5, avgActions), 65, 420);

  const obsHardDropRate = clamp(Number(telemetry.hardDropRate) || 0, 0, 1);
  const obsSoftDropRate = clamp(Number(telemetry.softDropRate) || 0, 0, 1);
  const obsHoldRate = clamp(Number(telemetry.holdRate) || 0, 0, 1);
  const obsHolesRate = clamp(Number(telemetry.holesCreatedRate) || 0, 0, 1.5);
  const obsTetrisRate = clamp(Number(telemetry.tetrisRate) || 0, 0, 1);
  const obsScore = clamp(Math.round(Number(telemetry.score) || 0), 0, 5_000_000);
  const obsLines = clamp(Math.round(Number(telemetry.lines) || 0), 0, 10_000);
  // Map human hole-creation rate (0..0.45 holes/piece) to equivalent bot mistakeRate
  const obsMistakeRate = clamp(obsHolesRate * 0.85, 0.015, 0.44);

  const prevGames = Math.max(0, Math.floor(Number(prevStats?.games) || 0));
  const nextGames = prevGames + 1;
  const nextPieces = Math.max(0, Math.floor(Number(prevStats?.pieces) || 0)) + pieces;

  if (prevGames === 0 || !prevStats) {
    return {
      games: 1,
      pieces,
      avgPieceMs: Math.round(avgPieceMs),
      thinkMs: Math.round(obsThinkMs),
      stepMs: Math.round(obsStepMs),
      hardDropRate: Number(obsHardDropRate.toFixed(4)),
      softDropRate: Number(obsSoftDropRate.toFixed(4)),
      holdRate: Number(obsHoldRate.toFixed(4)),
      holesCreatedRate: Number(obsHolesRate.toFixed(4)),
      tetrisRate: Number(obsTetrisRate.toFixed(4)),
      mistakeRate: Number(obsMistakeRate.toFixed(4)),
      avgScore: obsScore,
      avgLines: obsLines
    };
  }

  // Piece-weighted adaptive EMA: short 10-piece restarts barely nudge stats, 0-line wipeouts are heavily damped
  const zeroLineDamp = obsLines === 0 ? 0.15 : obsLines < 3 ? 0.45 : 1.0;
  const pieceWeight = clamp((pieces / 75) * zeroLineDamp, 0.04, 1.25);
  const baseEta = clamp(1.6 / (nextGames + 2), 0.05, 0.42);
  const eta = clamp(baseEta * pieceWeight, 0.008, 0.48);
  const ema = (oldVal, newVal) => oldVal + eta * (newVal - oldVal);

  return {
    games: nextGames,
    pieces: nextPieces,
    avgPieceMs: Math.round(ema(prevStats.avgPieceMs ?? avgPieceMs, avgPieceMs)),
    thinkMs: Math.round(ema(prevStats.thinkMs ?? obsThinkMs, obsThinkMs)),
    stepMs: Math.round(ema(prevStats.stepMs ?? obsStepMs, obsStepMs)),
    hardDropRate: Number(ema(prevStats.hardDropRate ?? obsHardDropRate, obsHardDropRate).toFixed(4)),
    softDropRate: Number(ema(prevStats.softDropRate ?? obsSoftDropRate, obsSoftDropRate).toFixed(4)),
    holdRate: Number(ema(prevStats.holdRate ?? obsHoldRate, obsHoldRate).toFixed(4)),
    holesCreatedRate: Number(
      ema(prevStats.holesCreatedRate ?? obsHolesRate, obsHolesRate).toFixed(4)
    ),
    tetrisRate: Number(ema(prevStats.tetrisRate ?? obsTetrisRate, obsTetrisRate).toFixed(4)),
    mistakeRate: Number(ema(prevStats.mistakeRate ?? obsMistakeRate, obsMistakeRate).toFixed(4)),
    avgScore: Math.round(ema(prevStats.avgScore ?? obsScore, obsScore)),
    avgLines: Number(ema(prevStats.avgLines ?? obsLines, obsLines).toFixed(1))
  };
}

// Feature normalizers so gradient steps have balanced magnitudes across heterogeneous units
const FEATURE_GRAD_SCALES = Object.freeze({
  single: 1.0,
  double: 1.0,
  triple: 1.0,
  tetris: 1.0,
  highClearUrgency: 0.5,
  holes: 0.25,
  coveredWeight: 0.15,
  aggregateHeight: 0.015,
  bumpiness: 0.03,
  wellBonus: 0.35,
  dangerPenalty: 0.25
});

function extractDirectionalMultipliers(features, rules = 'race') {
  return {
    single: features.single * (rules === 'attack' ? 0.6 : 1),
    double: features.double * (rules === 'attack' ? 1.25 : 1),
    triple: features.triple * (rules === 'attack' ? 1.08 : 1),
    tetris: features.tetris,
    highClearUrgency: features.highClearUrgency,
    holes: features.holes,
    coveredWeight: features.coveredWeight,
    aggregateHeight: features.aggregateHeight,
    bumpiness: features.bumpiness,
    wellBonus: features.wellBonus,
    dangerPenalty: features.dangerPenalty
  };
}

/**
 * Layer 2: Imitation Learning via regularized Softmax Maximum-Likelihood over all ~34 legal placements.
 * Adjusts heuristic weights toward the placements real players actually choose in their MMR tier.
 */
export function fitWeightsFromMoveSamples(currentWeights, moveSamples, options = {}) {
  const weights = sanitizeWeights(currentWeights);
  if (!Array.isArray(moveSamples) || moveSamples.length === 0) {
    return { weights, acceptedSamples: 0 };
  }

  const rules = normalizeDuelRules(options.rules);
  const hasExplicitLines = options.lines !== undefined && options.lines !== null;
  const lines = Math.max(0, Number(options.lines) || 0);
  // Skip tactical board-weight training on failed 0-2 line starts unless explicitly forced
  if (hasExplicitLines && lines < 3 && !options.allowLowLineSamples) {
    return { weights, acceptedSamples: 0 };
  }
  // Weight higher-quality games stronger than short top-outs
  const qualityFactor = clamp(0.55 + Math.min(1, lines / 25) * 0.65, 0.5, 1.2);
  const rawLr = Number(options.learningRate);
  const baseLr = clamp(Number.isFinite(rawLr) ? rawLr : 0.05, 0.005, 0.2) * qualityFactor;
  const rawReg = Number(options.l2Reg);
  const l2Reg = clamp(Number.isFinite(rawReg) ? rawReg : 0.0035, 0, 0.1);
  const cappedSamples = moveSamples.slice(0, 32);

  let acceptedSamples = 0;

  for (const sample of cappedSamples) {
    if (!sample || typeof sample !== 'object') continue;
    // Ignore pre-topout ceiling scramble states (stack already >= 17 rows high in rows 0..3)
    if (
      Array.isArray(sample.b) &&
      ((Number(sample.b[0]) || 0) !== 0 ||
        (Number(sample.b[1]) || 0) !== 0 ||
        (Number(sample.b[2]) || 0) !== 0 ||
        (Number(sample.b[3]) || 0) !== 0)
    ) {
      continue;
    }
    const board = decodeBoardBinaryRows(sample.b);
    const pieceType = String(sample.p || '');
    const chosenRot = pieceType === 'O' ? 0 : ((Math.floor(Number(sample.r) || 0) % 4) + 4) % 4;
    const chosenX = Math.floor(Number(sample.x));
    if (!board || !Number.isFinite(chosenX)) continue;

    const candidates = enumerateLegalPlacements(board, pieceType, 0);
    if (candidates.length < 2) continue;

    const chosen = candidates.find((c) => c.rot === chosenRot && c.x === chosenX);
    if (!chosen) continue;

    // Filter out blatant misdrops (2+ avoidable new holes with 0 cleared lines) and damp 1-hole slips
    let minCandidateHoles = Infinity;
    for (const c of candidates) {
      if (c.features.holes < minCandidateHoles) {
        minCandidateHoles = c.features.holes;
      }
    }
    const avoidableHoles = Math.max(0, chosen.features.holes - minCandidateHoles);
    if (avoidableHoles >= 2 && (chosen.features.linesCleared || 0) === 0) {
      continue;
    }
    const moveQualityScale =
      avoidableHoles === 1 && (chosen.features.linesCleared || 0) === 0 ? 0.25 : 1.0;

    // Compute numerically stable softmax probabilities across all legal placements
    const utilities = candidates.map((c) => scorePlacementFeatures(c.features, weights, rules, 1));
    let maxU = -Infinity;
    for (const u of utilities) {
      if (u > maxU) maxU = u;
    }

    const probs = new Array(candidates.length);
    let sumExp = 0;
    for (let i = 0; i < candidates.length; i++) {
      const e = Math.exp(clamp((utilities[i] - maxU) / 1.5, -30, 0));
      probs[i] = e;
      sumExp += e;
    }
    if (sumExp <= 0) continue;
    for (let i = 0; i < probs.length; i++) {
      probs[i] /= sumExp;
    }

    const chosenVec = extractDirectionalMultipliers(chosen.features, rules);
    const expectedVec = {};
    for (const key of WEIGHT_KEYS) expectedVec[key] = 0;

    for (let i = 0; i < candidates.length; i++) {
      const cVec = extractDirectionalMultipliers(candidates[i].features, rules);
      const p = probs[i];
      for (const key of WEIGHT_KEYS) {
        expectedVec[key] += p * cVec[key];
      }
    }

    const stepLr = baseLr * moveQualityScale;
    for (const key of WEIGHT_KEYS) {
      const scale = FEATURE_GRAD_SCALES[key] || 0.1;
      const grad = (chosenVec[key] - expectedVec[key]) * scale;
      // Scale L2 pull strictly by feature presence on this board so rare events (e.g. 4-line Tetris clears)
      // suffer zero decay on the ~90% of turns where no such candidate existed on the board
      const featurePresence = clamp(
        (Math.abs(chosenVec[key]) + Math.abs(expectedVec[key])) * scale,
        0,
        1.0
      );
      const regPull =
        l2Reg *
        moveQualityScale *
        featurePresence *
        (weights[key] - DEFAULT_HEURISTIC_WEIGHTS[key]);
      const [minV, maxV] = WEIGHT_BOUNDS[key];
      weights[key] = clamp(weights[key] + stepLr * grad - regPull, minV, maxV);
    }

    acceptedSamples++;
  }

  for (const key of WEIGHT_KEYS) {
    weights[key] = Number(weights[key].toFixed(5));
  }

  return { weights, acceptedSamples };
}

/**
 * Layer 3: Winrate Auto-Calibration for 'match' («Мой уровень») difficulty.
 * Nudges effective MMR offset (-160 .. +160) so bot vs human winrate converges to ~50%.
 */
export function computeWinrateSkillOffset(botWins = 0, humanWins = 0) {
  const bWins = Math.max(0, Math.floor(Number(botWins) || 0));
  const hWins = Math.max(0, Math.floor(Number(humanWins) || 0));
  const total = bWins + hWins;
  if (total === 0) return 0;

  // Laplace-smoothed Bayesian winrate with prior 3:3 (50%)
  const smoothedBotWinRate = (bWins + 3) / (total + 6);
  const rawOffset = Math.round((0.5 - smoothedBotWinRate) * 520);
  return clamp(rawOffset, -190, 190);
}
