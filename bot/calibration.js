import { clamp, lerp } from '../shared/utils.js';
import { DEFAULT_HEURISTIC_WEIGHTS, WEIGHT_KEYS, sanitizeWeights } from './features.js';
import { computeNeuralScale, sanitizeNeuralModel } from './neural.js';

export const BOT_DIFFICULTIES = Object.freeze({
  EASY: 'easy',
  MATCH: 'match',
  MASTER: 'master'
});

export function normalizeBotDifficulty(raw) {
  if (raw === BOT_DIFFICULTIES.EASY) return BOT_DIFFICULTIES.EASY;
  if (raw === BOT_DIFFICULTIES.MASTER) return BOT_DIFFICULTIES.MASTER;
  return BOT_DIFFICULTIES.MATCH;
}

export const MMR_BUCKETS = Object.freeze([
  { id: 'novice', label: 'Новички (<950)', minMmr: 0, maxMmr: 949, centerMmr: 820 },
  { id: 'intermediate', label: 'Средний (950–1149)', minMmr: 950, maxMmr: 1149, centerMmr: 1020 },
  { id: 'advanced', label: 'Продвинутый (1150–1349)', minMmr: 1150, maxMmr: 1349, centerMmr: 1240 },
  { id: 'master', label: 'Мастер (1350+)', minMmr: 1350, maxMmr: 9999, centerMmr: 1450 }
]);

export function resolveMmrBucketMeta(mmr = 1000) {
  const clean = Math.max(0, Math.round(Number(mmr) || 1000));
  for (const b of MMR_BUCKETS) {
    if (clean >= b.minMmr && clean <= b.maxMmr) {
      return b;
    }
  }
  return MMR_BUCKETS[1];
}

export function resolveMmrBucket(mmr = 1000) {
  return resolveMmrBucketMeta(mmr).id;
}

/**
 * Builds realistic human-paced baseline profile for a target MMR before blending real telemetry.
 * Fixes the runaway Hard-Drop inflation by separating once-per-piece hardDropRate from step cadence.
 */
export function buildPriorBotProfile(targetMmr, tier, shownMmr = targetMmr) {
  const clamped = clamp(Math.round(targetMmr), 650, 1800);
  // Normalized skill factor: 0.0 (650 MMR) -> 0.15 (800 MMR) -> 0.35 (1000 MMR) -> 0.80 (1450 MMR) -> 1.0 (1650+)
  const skill = clamp((clamped - 650) / 1000, 0, 1);

  // Realistic human mobile/web decision pause & per-step input speed
  const thinkMs = Math.round(790 - skill * 645); // ~693ms @ 800, ~564ms @ 1000, ~274ms @ 1450 -> clamped
  const tunedThinkMs = clamp(
    skill >= 0.75 ? Math.round(thinkMs * 0.72) : thinkMs,
    135,
    860
  );
  const stepMs = clamp(Math.round(325 - skill * 245), 78, 340); // ~288ms @ 800, ~239ms @ 1000, ~129ms @ 1450

  // Once-per-piece drop style probabilities (eliminates ceiling Hard Drop farming at 800-1100 MMR)
  const hardDropRate = Number(clamp(0.05 + Math.pow(skill, 1.35) * 0.88, 0.06, 0.94).toFixed(3));
  const softDropRate = Number(clamp(0.28 + skill * 0.58, 0.2, 0.9).toFixed(3));
  const holdRate = skill < 0.22 ? 0.08 : Number(clamp(0.12 + skill * 0.78, 0.05, 0.95).toFixed(3));

  // Human mistake model: probability of picking a suboptimal Top-2..5 placement via softmax
  const mistakeRate = Number(clamp(0.42 * Math.pow(1 - skill, 1.65), 0.015, 0.42).toFixed(3));
  const temperature = Number(clamp(3.8 - skill * 3.1, 0.65, 4.0).toFixed(2));
  const noiseRange = Number(clamp(1.6 - skill * 1.35, 0.15, 1.8).toFixed(2));
  const wellAwareness = Number(clamp(0.1 + skill * 1.0, 0.1, 1.1).toFixed(2));

  const displayMmr = clamp(Math.round(shownMmr), 650, 1800);
  const displayName =
    tier === BOT_DIFFICULTIES.EASY
      ? `Бот · Лёгкий (${displayMmr})`
      : tier === BOT_DIFFICULTIES.MASTER
        ? `Бот · Мастер (${displayMmr})`
        : `Бот · ${displayMmr} MMR`;

  return {
    botMmr: displayMmr,
    effectiveMmr: clamped,
    bucket: resolveMmrBucket(clamped),
    difficulty: tier,
    displayName,
    skill: Number(skill.toFixed(3)),
    thinkMs: tunedThinkMs,
    stepMs,
    hardDropRate,
    // Keep legacy alias `hardDropChance` for backwards compatibility with any caller inspecting profile
    hardDropChance: hardDropRate,
    softDropRate,
    holdRate,
    mistakeRate,
    temperature,
    noiseRange,
    wellAwareness,
    lookaheadBranches: clamped >= 1320 ? 7 : clamped >= 1120 ? 5 : clamped >= 1010 ? 3 : 0,
    allowTucks: tier === BOT_DIFFICULTIES.MASTER || clamped >= 1150,
    learnedAlpha: 0,
    sampleGames: 0,
    winrateOffsetMmr: 0,
    neuralScale: 0,
    neuralModel: null,
    weights: { ...DEFAULT_HEURISTIC_WEIGHTS }
  };
}

/**
 * Calibrates bot profile to match a player's Elo MMR or explicit tier, smoothly blending
 * real human gameplay telemetry, imitation-learned board weights, and winrate auto-calibration.
 */
export function calibrateBotProfile(
  playerMmr = 1000,
  difficulty = BOT_DIFFICULTIES.MATCH,
  learnedContext = null
) {
  const tier = normalizeBotDifficulty(difficulty);
  let shownMmr = Number(playerMmr) || 1000;
  if (tier === BOT_DIFFICULTIES.EASY) {
    shownMmr = 800;
  } else if (tier === BOT_DIFFICULTIES.MASTER) {
    shownMmr = 1450;
  }
  shownMmr = clamp(Math.round(shownMmr), 650, 1800);

  // Layer 3: Winrate auto-tuning applies ONLY in 'match' («Мой уровень») mode
  const winrateOffsetMmr =
    tier === BOT_DIFFICULTIES.MATCH && Number.isFinite(Number(learnedContext?.winrateOffsetMmr))
      ? clamp(Math.round(Number(learnedContext.winrateOffsetMmr)), -190, 190)
      : 0;

  const effectiveMmr = clamp(shownMmr + winrateOffsetMmr, 650, 1800);
  const targetPrior = buildPriorBotProfile(effectiveMmr, tier, shownMmr);

  const rawNeural = learnedContext?.neuralModel || null;
  const hasNeuralData = Boolean(
    rawNeural && ((rawNeural.humanEpisodes || 0) + (rawNeural.botDuelEpisodes || 0)) > 0
  );
  const neuralModel = hasNeuralData ? sanitizeNeuralModel(rawNeural) : null;
  const neuralScale = neuralModel ? computeNeuralScale(neuralModel, tier, effectiveMmr) : 0;

  const hasLocalOrWarmData =
    learnedContext &&
    ((learnedContext.sampleGames || 0) > 0 || (learnedContext.warmAlpha || 0) > 0);

  if (!hasLocalOrWarmData) {
    return {
      ...targetPrior,
      winrateOffsetMmr,
      warmBorrowed: false,
      neuralScale,
      neuralModel
    };
  }

  const sampleGames = Math.max(0, Math.floor(Number(learnedContext.sampleGames) || 0));
  const localAlpha = clamp(sampleGames / (sampleGames + 18), 0, 0.85);
  const warmAlpha = clamp(Number(learnedContext.warmAlpha) || 0, 0, 0.45);
  const rawAlpha = Math.max(localAlpha, warmAlpha);
  // Keep 'easy' («Лёгкий · 800 MMR») gently anchored to forgiving beginner pacing
  const alpha = tier === BOT_DIFFICULTIES.EASY ? Math.min(rawAlpha, 0.22) : rawAlpha;
  const warmBorrowed = localAlpha < warmAlpha;
  const beh = learnedContext.behavior || null;

  // Anchor telemetry at the bucket's center MMR, THEN project skill ratios to effectiveMmr
  // so player MMR differences and winrateOffsetMmr NEVER get muted by high learnedAlpha!
  const anchorMmr = clamp(
    Math.round(Number(learnedContext.anchorMmr) || resolveMmrBucketMeta(shownMmr).centerMmr),
    650,
    1800
  );
  const anchorPrior = buildPriorBotProfile(anchorMmr, tier, anchorMmr);

  let thinkMs = targetPrior.thinkMs;
  let stepMs = targetPrior.stepMs;
  let hardDropRate = targetPrior.hardDropRate;
  let softDropRate = targetPrior.softDropRate;
  let holdRate = targetPrior.holdRate;
  let mistakeRate = targetPrior.mistakeRate;
  let wellAwareness = targetPrior.wellAwareness;

  if (beh) {
    if (Number.isFinite(beh.tetrisRate)) {
      // Blend prior wellAwareness with real players' demonstrated Tetris frequency (e.g. 0.32 -> ~0.80 awareness)
      const obsAwareness = clamp(beh.tetrisRate * 2.4, 0.1, 1.15);
      wellAwareness = Number(
        clamp(lerp(targetPrior.wellAwareness, obsAwareness, alpha * 0.75), 0.1, 1.2).toFixed(2)
      );
    }
    if (Number.isFinite(beh.thinkMs)) {
      const anchorThink = lerp(anchorPrior.thinkMs, beh.thinkMs, alpha);
      const thinkRatio = targetPrior.thinkMs / Math.max(1, anchorPrior.thinkMs);
      thinkMs = Math.round(clamp(anchorThink * thinkRatio, 120, 950));
    }
    if (Number.isFinite(beh.stepMs)) {
      const anchorStep = lerp(anchorPrior.stepMs, beh.stepMs, alpha);
      const stepRatio = targetPrior.stepMs / Math.max(1, anchorPrior.stepMs);
      stepMs = Math.round(clamp(anchorStep * stepRatio, 68, 380));
    }
    if (Number.isFinite(beh.hardDropRate)) {
      const anchorHd = lerp(anchorPrior.hardDropRate, beh.hardDropRate, alpha);
      const hdDelta = (targetPrior.hardDropRate - anchorPrior.hardDropRate) * 0.7;
      hardDropRate = Number(clamp(anchorHd + hdDelta, 0.04, 0.97).toFixed(3));
    }
    if (Number.isFinite(beh.softDropRate)) {
      const anchorSoft = lerp(anchorPrior.softDropRate, beh.softDropRate, alpha);
      const softDelta = (targetPrior.softDropRate - anchorPrior.softDropRate) * 0.6;
      softDropRate = Number(clamp(anchorSoft + softDelta, 0.04, 0.95).toFixed(3));
    }
    if (Number.isFinite(beh.holdRate)) {
      const anchorHold = lerp(anchorPrior.holdRate, beh.holdRate, alpha);
      const holdDelta = (targetPrior.holdRate - anchorPrior.holdRate) * 0.65;
      holdRate = Number(clamp(anchorHold + holdDelta, 0.03, 0.96).toFixed(3));
    }
    if (Number.isFinite(beh.mistakeRate)) {
      const anchorErr = lerp(anchorPrior.mistakeRate, beh.mistakeRate, alpha * 0.85);
      const errRatio = targetPrior.mistakeRate / Math.max(0.015, anchorPrior.mistakeRate);
      mistakeRate = Number(clamp(anchorErr * errRatio, 0.01, 0.45).toFixed(3));
    }
  }

  // Blend heuristic weights with imitation-learned weights (local or warm-transferred)
  const blendedWeights = { ...DEFAULT_HEURISTIC_WEIGHTS };
  if (learnedContext.weights) {
    const cleanLearned = sanitizeWeights(learnedContext.weights);
    const localWeightAlpha = clamp(
      (learnedContext.sampleMoves || 0) / ((learnedContext.sampleMoves || 0) + 120),
      0,
      0.85
    );
    const weightAlpha = Math.max(
      localWeightAlpha,
      clamp(Number(learnedContext.warmWeightAlpha) || 0, 0, 0.5)
    );
    for (const key of WEIGHT_KEYS) {
      blendedWeights[key] = Number(
        lerp(DEFAULT_HEURISTIC_WEIGHTS[key], cleanLearned[key], weightAlpha).toFixed(4)
      );
    }
  }

  // Beginner comfort guardrails for explicit 'easy' («Лёгкий · 800 MMR») difficulty
  if (tier === BOT_DIFFICULTIES.EASY) {
    thinkMs = Math.max(640, thinkMs);
    stepMs = Math.max(255, stepMs);
    hardDropRate = Number(clamp(hardDropRate, 0.05, 0.26).toFixed(3));
    mistakeRate = Number(clamp(Math.max(0.24, mistakeRate), 0.24, 0.45).toFixed(3));
  } else if (tier === BOT_DIFFICULTIES.MATCH && effectiveMmr < 940) {
    // Protect true beginners (< 940 effective MMR) from inheriting 90%+ Hard-Drop spam via warm transfer
    const noviceSpan = clamp((effectiveMmr - 680) / (940 - 680), 0, 1);
    const maxNoviceHd = lerp(0.14, 0.52, noviceSpan);
    hardDropRate = Number(Math.min(hardDropRate, maxNoviceHd).toFixed(3));
    const minNoviceThink = Math.round(lerp(760, 560, noviceSpan));
    thinkMs = Math.max(thinkMs, minNoviceThink);
  }

  // Lookahead depth: 2-piece (Current + Next) lookahead unlocks progressively above 1010 effective MMR
  const lookaheadBranches =
    tier === BOT_DIFFICULTIES.EASY
      ? 0
      : effectiveMmr >= 1320
        ? 7
        : effectiveMmr >= 1120
          ? 5
          : effectiveMmr >= 1010
            ? 3
            : 0;
  const allowTucks =
    tier === BOT_DIFFICULTIES.MASTER ||
    (tier === BOT_DIFFICULTIES.MATCH && effectiveMmr >= 1150);

  return {
    ...targetPrior,
    thinkMs,
    stepMs,
    hardDropRate,
    hardDropChance: hardDropRate,
    softDropRate,
    holdRate,
    mistakeRate,
    wellAwareness,
    lookaheadBranches,
    allowTucks,
    learnedAlpha: Number(alpha.toFixed(3)),
    warmBorrowed,
    sampleGames,
    winrateOffsetMmr,
    neuralScale,
    neuralModel,
    weights: blendedWeights
  };
}
