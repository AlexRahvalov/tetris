import { DEFAULT_HEURISTIC_WEIGHTS, WEIGHT_BOUNDS } from '../features.js';
import { BOT_DIFFICULTIES, MMR_BUCKETS, buildPriorBotProfile } from '../calibration.js';
import { computeWinrateSkillOffset } from '../learner.js';
import { inspectNeuralInsights } from '../neural.js';
import {
  DIFF_KEYS,
  createEmptyTierDuelStats,
  getBucketMeta,
  summarizeTierDuelStats
} from './context-builder.js';

export function buildLearningSummary({ readBucketState, readNeuralModel }) {
  let totalGamesLearned = 0;
  let totalPiecesLearned = 0;
  let totalMoveSamples = 0;
  let totalBotDuels = 0;

  const buckets = MMR_BUCKETS.map((meta) => {
    const state = readBucketState(meta.id);
    totalGamesLearned += state.sampleGames;
    totalPiecesLearned += state.samplePieces;
    totalMoveSamples += state.sampleMoves;

    let bucketDuels = 0;
    for (const k of DIFF_KEYS) {
      const ds = state.duelStats[k];
      bucketDuels += (ds?.botWins || 0) + (ds?.humanWins || 0) + (ds?.draws || 0);
    }
    totalBotDuels += bucketDuels;

    const matchDecisive = state.botWins + state.humanWins;
    return {
      id: meta.id,
      label: meta.label,
      sampleGames: state.sampleGames,
      samplePieces: state.samplePieces,
      sampleMoves: state.sampleMoves,
      botDuels: bucketDuels,
      matchDuels: matchDecisive,
      humanWinRate:
        matchDecisive > 0 ? Math.round((state.humanWins / matchDecisive) * 100) : null,
      winrateOffsetMmr: computeWinrateSkillOffset(state.botWins, state.humanWins),
      behavior: state.behavior.overall
    };
  });

  const neural = readNeuralModel();
  return {
    totalGamesLearned,
    totalPiecesLearned,
    totalMoveSamples,
    totalBotDuels,
    neuralEpisodes: (neural.humanEpisodes || 0) + (neural.botDuelEpisodes || 0),
    neuralSteps: neural.gradientSteps || 0,
    buckets
  };
}

export function buildDetailedEvolutionReport({
  db,
  readBucketState,
  readNeuralModel,
  buildContextForState,
  buildCalibratedForState
}) {
  let totalGamesLearned = 0;
  let totalPiecesLearned = 0;
  let totalMoveSamples = 0;
  let totalMatchBotWins = 0;
  let totalMatchHumanWins = 0;

  const globalTiers = {
    easy: createEmptyTierDuelStats(),
    match: createEmptyTierDuelStats(),
    master: createEmptyTierDuelStats()
  };

  const buckets = MMR_BUCKETS.map((meta) => {
    const state = readBucketState(meta.id);
    totalGamesLearned += state.sampleGames;
    totalPiecesLearned += state.samplePieces;
    totalMoveSamples += state.sampleMoves;
    totalMatchBotWins += state.botWins;
    totalMatchHumanWins += state.humanWins;

    const bucketDuelsByDiff = {};
    let bucketTotalDuels = 0;
    for (const k of DIFF_KEYS) {
      const src = state.duelStats[k] || createEmptyTierDuelStats();
      globalTiers[k].botWins += src.botWins;
      globalTiers[k].humanWins += src.humanWins;
      globalTiers[k].draws += src.draws;
      globalTiers[k].totalBotScore += src.totalBotScore;
      globalTiers[k].totalHumanScore += src.totalHumanScore;
      globalTiers[k].scoredGames += src.scoredGames;

      const sum = summarizeTierDuelStats(src);
      bucketDuelsByDiff[k] = sum;
      bucketTotalDuels += sum.games;
    }

    const priorProfile = buildPriorBotProfile(
      meta.centerMmr,
      BOT_DIFFICULTIES.MATCH,
      meta.centerMmr
    );
    const calibratedProfile = buildCalibratedForState(state, null);
    const matchDecisive = state.botWins + state.humanWins;
    const localWeightAlpha = Math.max(
      0,
      Math.min(0.85, state.sampleMoves / (state.sampleMoves + 120))
    );
    const ctx = buildContextForState(state, BOT_DIFFICULTIES.MATCH, null);
    const weightAlpha = Number(Math.max(localWeightAlpha, ctx.warmWeightAlpha || 0).toFixed(3));

    let historyRows = [];
    try {
      historyRows = db
        .prepare(
          `SELECT id, event_type, input_method, sample_games, sample_pieces, sample_moves,
                  bot_wins, human_wins, winrate_offset_mmr, learned_alpha,
                  think_ms, step_ms, hard_drop_rate, mistake_rate, note, created_at
           FROM bot_learning_events
           WHERE bucket = ?
           ORDER BY id DESC
           LIMIT 80`
        )
        .all(meta.id)
        .reverse();
    } catch {
      historyRows = [];
    }

    const history = historyRows.map((ev) => {
      const evDuels = (ev.bot_wins || 0) + (ev.human_wins || 0);
      return {
        id: ev.id,
        eventType: ev.event_type,
        inputMethod: ev.input_method || null,
        sampleGames: ev.sample_games,
        samplePieces: ev.sample_pieces,
        sampleMoves: ev.sample_moves,
        botWins: ev.bot_wins,
        humanWins: ev.human_wins,
        humanWinRate: evDuels > 0 ? Math.round((ev.human_wins / evDuels) * 100) : 50,
        winrateOffsetMmr: ev.winrate_offset_mmr,
        learnedAlpha: ev.learned_alpha,
        thinkMs: ev.think_ms,
        stepMs: ev.step_ms,
        hardDropRate: ev.hard_drop_rate,
        mistakeRate: ev.mistake_rate,
        note: ev.note || '',
        createdAt: ev.created_at
      };
    });

    return {
      id: meta.id,
      label: meta.label,
      centerMmr: meta.centerMmr,
      sampleGames: state.sampleGames,
      samplePieces: state.samplePieces,
      sampleMoves: state.sampleMoves,
      botWins: state.botWins,
      humanWins: state.humanWins,
      botDuels: bucketTotalDuels,
      matchDuels: matchDecisive,
      duelsByDifficulty: bucketDuelsByDiff,
      humanWinRate:
        matchDecisive > 0 ? Math.round((state.humanWins / matchDecisive) * 100) : null,
      winrateOffsetMmr: calibratedProfile.winrateOffsetMmr,
      learnedAlpha: calibratedProfile.learnedAlpha,
      warmBorrowed: Boolean(calibratedProfile.warmBorrowed),
      weightAlpha,
      lookaheadBranches: calibratedProfile.lookaheadBranches || 0,
      allowTucks: Boolean(calibratedProfile.allowTucks),
      updatedAt: state.updatedAt,
      prior: {
        thinkMs: priorProfile.thinkMs,
        stepMs: priorProfile.stepMs,
        hardDropRate: priorProfile.hardDropRate,
        softDropRate: priorProfile.softDropRate,
        holdRate: priorProfile.holdRate,
        mistakeRate: priorProfile.mistakeRate
      },
      calibrated: {
        effectiveMmr: calibratedProfile.effectiveMmr,
        thinkMs: calibratedProfile.thinkMs,
        stepMs: calibratedProfile.stepMs,
        hardDropRate: calibratedProfile.hardDropRate,
        softDropRate: calibratedProfile.softDropRate,
        holdRate: calibratedProfile.holdRate,
        mistakeRate: calibratedProfile.mistakeRate
      },
      rawBehavior: state.behavior,
      rawWeights: state.weights,
      blendedWeights: calibratedProfile.weights,
      history
    };
  });

  let recentEvents = [];
  try {
    recentEvents = db
      .prepare(
        `SELECT id, bucket, event_type, input_method, sample_games, sample_pieces,
                bot_wins, human_wins, winrate_offset_mmr, learned_alpha,
                think_ms, hard_drop_rate, note, created_at
         FROM bot_learning_events
         ORDER BY id DESC
         LIMIT 30`
      )
      .all()
      .map((ev) => ({
        id: ev.id,
        bucket: ev.bucket,
        bucketLabel: getBucketMeta(ev.bucket).label,
        eventType: ev.event_type,
        inputMethod: ev.input_method || null,
        sampleGames: ev.sample_games,
        samplePieces: ev.sample_pieces,
        botWins: ev.bot_wins,
        humanWins: ev.human_wins,
        winrateOffsetMmr: ev.winrate_offset_mmr,
        learnedAlpha: ev.learned_alpha,
        thinkMs: ev.think_ms,
        hardDropRate: ev.hard_drop_rate,
        note: ev.note || '',
        createdAt: ev.created_at
      }));
  } catch {
    recentEvents = [];
  }

  const duelsByDifficulty = {
    easy: summarizeTierDuelStats(globalTiers.easy),
    match: summarizeTierDuelStats(globalTiers.match),
    master: summarizeTierDuelStats(globalTiers.master)
  };
  const totalBotDuels =
    duelsByDifficulty.easy.games +
    duelsByDifficulty.match.games +
    duelsByDifficulty.master.games;
  const matchDecisiveTotal = totalMatchBotWins + totalMatchHumanWins;

  return {
    totalGamesLearned,
    totalPiecesLearned,
    totalMoveSamples,
    totalBotDuels,
    totalBotWins: totalMatchBotWins,
    totalHumanWins: totalMatchHumanWins,
    overallHumanWinRate:
      matchDecisiveTotal > 0
        ? Math.round((totalMatchHumanWins / matchDecisiveTotal) * 100)
        : null,
    duelsByDifficulty,
    neural: inspectNeuralInsights(readNeuralModel()),
    defaultWeights: { ...DEFAULT_HEURISTIC_WEIGHTS },
    weightBounds: { ...WEIGHT_BOUNDS },
    buckets,
    recentEvents
  };
}
