import { clamp } from '../../shared/utils.js';
import { DEFAULT_HEURISTIC_WEIGHTS, WEIGHT_KEYS } from '../features.js';
import { BOT_DIFFICULTIES, MMR_BUCKETS } from '../calibration.js';
import { computeWinrateSkillOffset } from '../learner.js';

export const DIFF_KEYS = Object.freeze([
  BOT_DIFFICULTIES.EASY,
  BOT_DIFFICULTIES.MATCH,
  BOT_DIFFICULTIES.MASTER
]);

export function getBucketMeta(bucketId) {
  return MMR_BUCKETS.find((b) => b.id === bucketId) || MMR_BUCKETS[1];
}

export function createEmptyTierDuelStats() {
  return {
    botWins: 0,
    humanWins: 0,
    draws: 0,
    totalBotScore: 0,
    totalHumanScore: 0,
    scoredGames: 0
  };
}

export function normalizeDuelStatsMap(raw, legacyMatchBotWins = 0, legacyMatchHumanWins = 0) {
  const out = {};
  for (const k of DIFF_KEYS) {
    const src = raw?.[k] || {};
    out[k] = {
      botWins: Math.max(0, Math.floor(Number(src.botWins) || 0)),
      humanWins: Math.max(0, Math.floor(Number(src.humanWins) || 0)),
      draws: Math.max(0, Math.floor(Number(src.draws) || 0)),
      totalBotScore: Math.max(0, Math.floor(Number(src.totalBotScore) || 0)),
      totalHumanScore: Math.max(0, Math.floor(Number(src.totalHumanScore) || 0)),
      scoredGames: Math.max(0, Math.floor(Number(src.scoredGames) || 0))
    };
  }
  if (
    out.match.botWins === 0 &&
    out.match.humanWins === 0 &&
    (legacyMatchBotWins > 0 || legacyMatchHumanWins > 0)
  ) {
    out.match.botWins = legacyMatchBotWins;
    out.match.humanWins = legacyMatchHumanWins;
  }
  return out;
}

export function summarizeTierDuelStats(tierObj) {
  const botWins = tierObj?.botWins || 0;
  const humanWins = tierObj?.humanWins || 0;
  const draws = tierObj?.draws || 0;
  const games = botWins + humanWins + draws;
  const decisive = botWins + humanWins;
  const scored = tierObj?.scoredGames || 0;
  return {
    games,
    botWins,
    humanWins,
    draws,
    humanWinRate: decisive > 0 ? Math.round((humanWins / decisive) * 100) : null,
    avgHumanScore: scored > 0 ? Math.round((tierObj.totalHumanScore || 0) / scored) : null,
    avgBotScore: scored > 0 ? Math.round((tierObj.totalBotScore || 0) / scored) : null
  };
}

/**
 * Smoothly blends device-specific behavior (keyboard vs touch) with the bucket's overall behavior
 * so a tiny 3-4 game sub-sample doesn't cause an abrupt quality cliff before reaching 10+ games.
 */
export function resolveBlendedInputBehavior(behaviorGroup, inputMethod = null) {
  const overall = behaviorGroup?.overall || null;
  if (inputMethod !== 'keyboard' && inputMethod !== 'touch') {
    return overall;
  }
  const sub = behaviorGroup?.[inputMethod] || null;
  if (!sub || (sub.games || 0) < 2) {
    return overall || sub;
  }
  if (!overall || (sub.games || 0) >= 10) {
    return sub;
  }
  const share = clamp(((sub.games || 0) - 1) / 9, 0, 1);
  const mix = (a, b) => a * (1 - share) + b * share;
  return {
    ...overall,
    games: sub.games,
    pieces: sub.pieces,
    thinkMs: Math.round(mix(overall.thinkMs ?? sub.thinkMs, sub.thinkMs ?? overall.thinkMs)),
    stepMs: Math.round(mix(overall.stepMs ?? sub.stepMs, sub.stepMs ?? overall.stepMs)),
    hardDropRate: Number(mix(overall.hardDropRate ?? 0.45, sub.hardDropRate ?? 0.45).toFixed(4)),
    softDropRate: Number(mix(overall.softDropRate ?? 0.35, sub.softDropRate ?? 0.35).toFixed(4)),
    holdRate: Number(mix(overall.holdRate ?? 0.15, sub.holdRate ?? 0.15).toFixed(4)),
    mistakeRate: Number(mix(overall.mistakeRate ?? 0.16, sub.mistakeRate ?? 0.16).toFixed(4)),
    tetrisRate: Number(mix(overall.tetrisRate ?? 0.15, sub.tetrisRate ?? 0.15).toFixed(4))
  };
}

/**
 * Computes a global warm prior across all populated buckets so neighboring cold buckets
 * inherit real mobile drop habits & tactical weights without a cliff at 1150 / 1350 MMR.
 */
export function computeGlobalWarmPrior(readBucketState, inputMethod = null) {
  let totalGames = 0;
  let totalPieces = 0;
  let totalMoves = 0;
  let weightedAnchorMmr = 0;

  const behAccum = {
    thinkMs: 0,
    stepMs: 0,
    hardDropRate: 0,
    softDropRate: 0,
    holdRate: 0,
    mistakeRate: 0,
    tetrisRate: 0
  };
  let behWeightSum = 0;

  const weightAccum = {};
  for (const k of WEIGHT_KEYS) weightAccum[k] = 0;
  let moveWeightSum = 0;

  for (const meta of MMR_BUCKETS) {
    const st = readBucketState(meta.id);
    if (st.sampleGames <= 0 && st.sampleMoves <= 0) continue;

    totalGames += st.sampleGames;
    totalPieces += st.samplePieces;
    totalMoves += st.sampleMoves;

    const beh = resolveBlendedInputBehavior(st.behavior, inputMethod);
    if (beh && st.samplePieces > 0) {
      const w = st.samplePieces;
      behWeightSum += w;
      weightedAnchorMmr += w * meta.centerMmr;
      behAccum.thinkMs += w * (beh.thinkMs || 600);
      behAccum.stepMs += w * (beh.stepMs || 235);
      behAccum.hardDropRate += w * (beh.hardDropRate ?? 0.45);
      behAccum.softDropRate += w * (beh.softDropRate ?? 0.35);
      behAccum.holdRate += w * (beh.holdRate ?? 0.15);
      behAccum.mistakeRate += w * (beh.mistakeRate ?? 0.16);
      behAccum.tetrisRate += w * (beh.tetrisRate ?? 0.15);
    }

    if (st.sampleMoves > 0) {
      const mw = st.sampleMoves;
      moveWeightSum += mw;
      for (const k of WEIGHT_KEYS) {
        weightAccum[k] += mw * st.weights[k];
      }
    }
  }

  if (behWeightSum <= 0 && moveWeightSum <= 0) {
    return null;
  }

  const warmBehavior =
    behWeightSum > 0
      ? {
          thinkMs: Math.round(behAccum.thinkMs / behWeightSum),
          stepMs: Math.round(behAccum.stepMs / behWeightSum),
          hardDropRate: Number((behAccum.hardDropRate / behWeightSum).toFixed(4)),
          softDropRate: Number((behAccum.softDropRate / behWeightSum).toFixed(4)),
          holdRate: Number((behAccum.holdRate / behWeightSum).toFixed(4)),
          mistakeRate: Number((behAccum.mistakeRate / behWeightSum).toFixed(4)),
          tetrisRate: Number((behAccum.tetrisRate / behWeightSum).toFixed(4))
        }
      : null;

  const warmWeights = { ...DEFAULT_HEURISTIC_WEIGHTS };
  if (moveWeightSum > 0) {
    for (const k of WEIGHT_KEYS) {
      warmWeights[k] = Number((weightAccum[k] / moveWeightSum).toFixed(5));
    }
  }

  return {
    totalGames,
    totalPieces,
    totalMoves,
    anchorMmr: behWeightSum > 0 ? Math.round(weightedAnchorMmr / behWeightSum) : 1020,
    warmAlpha: clamp(totalGames / (totalGames + 40), 0, 0.42),
    warmWeightAlpha: clamp(totalMoves / (totalMoves + 240), 0, 0.48),
    behavior: warmBehavior,
    weights: warmWeights
  };
}

/**
 * Builds the full calibration context for a bucket state (blending warm prior when cold + attaching live Value Net).
 */
export function composeBucketLearnedContext({
  state,
  tier,
  inputMethod = null,
  readBucketState,
  neuralModel = null
}) {
  const meta = getBucketMeta(state.bucket);
  const localBeh = resolveBlendedInputBehavior(state.behavior, inputMethod);
  const winrateOffsetMmr =
    tier === BOT_DIFFICULTIES.MATCH
      ? computeWinrateSkillOffset(state.botWins, state.humanWins)
      : 0;

  if (state.sampleGames < 10) {
    const globalWarm = computeGlobalWarmPrior(readBucketState, inputMethod);
    if (globalWarm && globalWarm.totalGames > state.sampleGames) {
      const localShare = state.sampleGames / 10;
      const blendedBeh =
        localBeh && globalWarm.behavior
          ? {
              thinkMs: Math.round(
                globalWarm.behavior.thinkMs * (1 - localShare) + localBeh.thinkMs * localShare
              ),
              stepMs: Math.round(
                globalWarm.behavior.stepMs * (1 - localShare) + localBeh.stepMs * localShare
              ),
              hardDropRate:
                globalWarm.behavior.hardDropRate * (1 - localShare) +
                localBeh.hardDropRate * localShare,
              softDropRate:
                globalWarm.behavior.softDropRate * (1 - localShare) +
                localBeh.softDropRate * localShare,
              holdRate:
                globalWarm.behavior.holdRate * (1 - localShare) +
                localBeh.holdRate * localShare,
              mistakeRate:
                globalWarm.behavior.mistakeRate * (1 - localShare) +
                localBeh.mistakeRate * localShare,
              tetrisRate:
                (globalWarm.behavior.tetrisRate ?? 0.15) * (1 - localShare) +
                (localBeh.tetrisRate ?? 0.15) * localShare
            }
          : localBeh || globalWarm.behavior;

      const blendedAnchor = Math.round(
        globalWarm.anchorMmr * (1 - localShare) + meta.centerMmr * localShare
      );
      const useWeights = state.sampleMoves >= 40 ? state.weights : globalWarm.weights;

      return {
        bucket: state.bucket,
        anchorMmr: blendedAnchor,
        sampleGames: state.sampleGames,
        samplePieces: state.samplePieces,
        sampleMoves: state.sampleMoves,
        warmAlpha: globalWarm.warmAlpha,
        warmWeightAlpha: globalWarm.warmWeightAlpha,
        botWins: state.botWins,
        humanWins: state.humanWins,
        winrateOffsetMmr,
        behavior: blendedBeh,
        weights: useWeights,
        neuralModel
      };
    }
  }

  return {
    bucket: state.bucket,
    anchorMmr: meta.centerMmr,
    sampleGames: state.sampleGames,
    samplePieces: state.samplePieces,
    sampleMoves: state.sampleMoves,
    warmAlpha: 0,
    warmWeightAlpha: 0,
    botWins: state.botWins,
    humanWins: state.humanWins,
    winrateOffsetMmr,
    behavior: localBeh,
    weights: state.weights,
    neuralModel
  };
}
