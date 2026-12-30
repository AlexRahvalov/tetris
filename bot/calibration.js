import { DEFAULT_HEURISTIC_WEIGHTS, WEIGHT_KEYS, sanitizeWeights } from './features.js';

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

export function resolveMmrBucket(mmr = 1000) {
  const clean = Math.max(0, Math.round(Number(mmr) || 1000));
  for (const b of MMR_BUCKETS) {
    if (clean >= b.minMmr && clean <= b.maxMmr) {
      return b.id;
    }
  }
  return 'intermediate';
}

function clamp(v, minV, maxV) {
  return Math.max(minV, Math.min(maxV, v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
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
    learnedAlpha: 0,
    sampleGames: 0,
    winrateOffsetMmr: 0,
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
      ? clamp(Math.round(Number(learnedContext.winrateOffsetMmr)), -160, 160)
      : 0;

  const effectiveMmr = clamp(shownMmr + winrateOffsetMmr, 650, 1800);
  const prior = buildPriorBotProfile(effectiveMmr, tier, shownMmr);

  if (!learnedContext || !(learnedContext.sampleGames > 0)) {
    return {
      ...prior,
      winrateOffsetMmr
    };
  }

  const sampleGames = Math.max(0, Math.floor(Number(learnedContext.sampleGames) || 0));
  // Smooth Bayesian confidence: 0 games -> 0%, 18 games -> 50%, 90+ games -> 83-85% real player behavior
  const alpha = clamp(sampleGames / (sampleGames + 18), 0, 0.85);
  const beh = learnedContext.behavior || null;

  let thinkMs = prior.thinkMs;
  let stepMs = prior.stepMs;
  let hardDropRate = prior.hardDropRate;
  let softDropRate = prior.softDropRate;
  let holdRate = prior.holdRate;
  let mistakeRate = prior.mistakeRate;

  if (beh) {
    if (Number.isFinite(beh.thinkMs)) {
      thinkMs = Math.round(clamp(lerp(prior.thinkMs, beh.thinkMs, alpha), 125, 950));
    }
    if (Number.isFinite(beh.stepMs)) {
      stepMs = Math.round(clamp(lerp(prior.stepMs, beh.stepMs, alpha), 70, 380));
    }
    if (Number.isFinite(beh.hardDropRate)) {
      hardDropRate = Number(
        clamp(lerp(prior.hardDropRate, beh.hardDropRate, alpha), 0.04, 0.96).toFixed(3)
      );
    }
    if (Number.isFinite(beh.softDropRate)) {
      softDropRate = Number(
        clamp(lerp(prior.softDropRate, beh.softDropRate, alpha), 0.1, 0.95).toFixed(3)
      );
    }
    if (Number.isFinite(beh.holdRate)) {
      holdRate = Number(clamp(lerp(prior.holdRate, beh.holdRate, alpha), 0.02, 0.96).toFixed(3));
    }
    if (Number.isFinite(beh.mistakeRate)) {
      mistakeRate = Number(
        clamp(lerp(prior.mistakeRate, beh.mistakeRate, alpha * 0.8), 0.01, 0.45).toFixed(3)
      );
    }
  }

  // Blend heuristic weights with imitation-learned weights
  const blendedWeights = { ...DEFAULT_HEURISTIC_WEIGHTS };
  if (learnedContext.weights) {
    const cleanLearned = sanitizeWeights(learnedContext.weights);
    const weightAlpha = clamp((learnedContext.sampleMoves || 0) / ((learnedContext.sampleMoves || 0) + 120), 0, 0.85);
    for (const key of WEIGHT_KEYS) {
      blendedWeights[key] = Number(
        lerp(DEFAULT_HEURISTIC_WEIGHTS[key], cleanLearned[key], weightAlpha).toFixed(4)
      );
    }
  }

  return {
    ...prior,
    thinkMs,
    stepMs,
    hardDropRate,
    hardDropChance: hardDropRate,
    softDropRate,
    holdRate,
    mistakeRate,
    learnedAlpha: Number(alpha.toFixed(3)),
    sampleGames,
    winrateOffsetMmr,
    weights: blendedWeights
  };
}
