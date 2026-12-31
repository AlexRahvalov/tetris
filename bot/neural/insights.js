import { clamp } from '../../shared/utils.js';
import {
  NEURAL_HIDDEN_SIZE,
  NEURAL_INPUT_SIZE,
  NEURAL_OUTPUT_SCALE,
  evaluateNeuralDelta,
  sanitizeNeuralModel
} from './model.js';

const CANONICAL_PROBES = Object.freeze([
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
]);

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

  const probeResults = CANONICAL_PROBES.map((sc) => {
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
