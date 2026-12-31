import { DEFAULT_HEURISTIC_WEIGHTS, WEIGHT_BOUNDS } from '../features.js';
import { BOT_DIFFICULTIES, MMR_BUCKETS, buildPriorBotProfile } from '../calibration.js';
import { computeWinrateSkillOffset } from '../learner.js';
import { inspectNeuralInsights } from '../neural.js';
import {
  DIFF_KEYS,
  createEmptyTierDuelStats,
  getBucketMeta,
  parseScopedBucketKey,
  summarizeTierDuelStats,
  toScopedBucketKey
} from './context-builder.js';

export function buildLearningSummary({ readBucketState, readNeuralModel }) {
  let totalGamesLearned = 0;
  let totalPiecesLearned = 0;
  let totalMoveSamples = 0;
  let totalBotDuels = 0;

  for (const rules of ['race', 'attack']) {
    for (const meta of MMR_BUCKETS) {
      const st = readBucketState(toScopedBucketKey(meta.id, rules));
      totalGamesLearned += st.sampleGames;
      totalPiecesLearned += st.samplePieces;
      totalMoveSamples += st.sampleMoves;
      for (const k of DIFF_KEYS) {
        const ds = st.duelStats[k];
        totalBotDuels += (ds?.botWins || 0) + (ds?.humanWins || 0) + (ds?.draws || 0);
      }
    }
  }

  const buildBucketsForMode = (rules) =>
    MMR_BUCKETS.map((meta) => {
      const state = readBucketState(toScopedBucketKey(meta.id, rules));
      let bucketDuels = 0;
      for (const k of DIFF_KEYS) {
        const ds = state.duelStats[k];
        bucketDuels += (ds?.botWins || 0) + (ds?.humanWins || 0) + (ds?.draws || 0);
      }
      const matchDecisive = state.botWins + state.humanWins;
      return {
        id: meta.id,
        scopedKey: toScopedBucketKey(meta.id, rules),
        rules,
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

  const raceBuckets = buildBucketsForMode('race');
  const attackBuckets = buildBucketsForMode('attack');

  const neural = readNeuralModel();
  return {
    totalGamesLearned,
    totalPiecesLearned,
    totalMoveSamples,
    totalBotDuels,
    neuralEpisodes: (neural.humanEpisodes || 0) + (neural.botDuelEpisodes || 0),
    neuralSteps: neural.gradientSteps || 0,
    buckets: raceBuckets,
    bucketsByRules: {
      race: raceBuckets,
      attack: attackBuckets
    }
  };
}

export function buildDetailedEvolutionReport({
  db,
  readBucketState,
  readNeuralModel,
  buildContextForState,
  buildCalibratedForState
}) {
  function buildModeSlice(rules) {
    let modeGames = 0;
    let modePieces = 0;
    let modeMoves = 0;
    let modeMatchBotWins = 0;
    let modeMatchHumanWins = 0;

    const modeTiers = {
      easy: createEmptyTierDuelStats(),
      match: createEmptyTierDuelStats(),
      master: createEmptyTierDuelStats()
    };

    const buckets = MMR_BUCKETS.map((meta) => {
      const scopedKey = toScopedBucketKey(meta.id, rules);
      const state = readBucketState(scopedKey);
      modeGames += state.sampleGames;
      modePieces += state.samplePieces;
      modeMoves += state.sampleMoves;
      modeMatchBotWins += state.botWins;
      modeMatchHumanWins += state.humanWins;

      const bucketDuelsByDiff = {};
      let bucketTotalDuels = 0;
      for (const k of DIFF_KEYS) {
        const src = state.duelStats[k] || createEmptyTierDuelStats();
        modeTiers[k].botWins += src.botWins;
        modeTiers[k].humanWins += src.humanWins;
        modeTiers[k].draws += src.draws;
        modeTiers[k].totalBotScore += src.totalBotScore;
        modeTiers[k].totalHumanScore += src.totalHumanScore;
        modeTiers[k].scoredGames += src.scoredGames;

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
          .all(scopedKey)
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
        scopedKey,
        rules,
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

    const duelsByDifficulty = {
      easy: summarizeTierDuelStats(modeTiers.easy),
      match: summarizeTierDuelStats(modeTiers.match),
      master: summarizeTierDuelStats(modeTiers.master)
    };
    const totalBotDuels =
      duelsByDifficulty.easy.games +
      duelsByDifficulty.match.games +
      duelsByDifficulty.master.games;
    const matchDecisive = modeMatchBotWins + modeMatchHumanWins;

    return {
      rules,
      totalGamesLearned: modeGames,
      totalPiecesLearned: modePieces,
      totalMoveSamples: modeMoves,
      totalBotDuels,
      totalBotWins: modeMatchBotWins,
      totalHumanWins: modeMatchHumanWins,
      overallHumanWinRate:
        matchDecisive > 0 ? Math.round((modeMatchHumanWins / matchDecisive) * 100) : null,
      duelsByDifficulty,
      rawTiers: modeTiers,
      buckets
    };
  }

  const raceSlice = buildModeSlice('race');
  const attackSlice = buildModeSlice('attack');

  const combinedTiers = {
    easy: createEmptyTierDuelStats(),
    match: createEmptyTierDuelStats(),
    master: createEmptyTierDuelStats()
  };
  for (const k of DIFF_KEYS) {
    for (const s of [raceSlice, attackSlice]) {
      combinedTiers[k].botWins += s.rawTiers[k].botWins;
      combinedTiers[k].humanWins += s.rawTiers[k].humanWins;
      combinedTiers[k].draws += s.rawTiers[k].draws;
      combinedTiers[k].totalBotScore += s.rawTiers[k].totalBotScore;
      combinedTiers[k].totalHumanScore += s.rawTiers[k].totalHumanScore;
      combinedTiers[k].scoredGames += s.rawTiers[k].scoredGames;
    }
  }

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
      .map((ev) => {
        const parsed = parseScopedBucketKey(ev.bucket);
        const modePrefix = parsed.rules === 'attack' ? 'Атака · ' : 'Гонка · ';
        return {
          id: ev.id,
          bucket: ev.bucket,
          rules: parsed.rules,
          bucketLabel: `${modePrefix}${getBucketMeta(parsed.bucketId).label}`,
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
        };
      });
  } catch {
    recentEvents = [];
  }

  const totalGamesLearned = raceSlice.totalGamesLearned + attackSlice.totalGamesLearned;
  const totalPiecesLearned = raceSlice.totalPiecesLearned + attackSlice.totalPiecesLearned;
  const totalMoveSamples = raceSlice.totalMoveSamples + attackSlice.totalMoveSamples;
  const totalBotDuels = raceSlice.totalBotDuels + attackSlice.totalBotDuels;
  const totalBotWins = raceSlice.totalBotWins + attackSlice.totalBotWins;
  const totalHumanWins = raceSlice.totalHumanWins + attackSlice.totalHumanWins;
  const matchDecisiveTotal = totalBotWins + totalHumanWins;

  return {
    totalGamesLearned,
    totalPiecesLearned,
    totalMoveSamples,
    totalBotDuels,
    totalBotWins,
    totalHumanWins,
    overallHumanWinRate:
      matchDecisiveTotal > 0 ? Math.round((totalHumanWins / matchDecisiveTotal) * 100) : null,
    duelsByDifficulty: {
      easy: summarizeTierDuelStats(combinedTiers.easy),
      match: summarizeTierDuelStats(combinedTiers.match),
      master: summarizeTierDuelStats(combinedTiers.master)
    },
    neural: inspectNeuralInsights(readNeuralModel()),
    defaultWeights: { ...DEFAULT_HEURISTIC_WEIGHTS },
    weightBounds: { ...WEIGHT_BOUNDS },
    buckets: raceSlice.buckets,
    modes: {
      race: {
        totalGamesLearned: raceSlice.totalGamesLearned,
        totalPiecesLearned: raceSlice.totalPiecesLearned,
        totalMoveSamples: raceSlice.totalMoveSamples,
        totalBotDuels: raceSlice.totalBotDuels,
        totalBotWins: raceSlice.totalBotWins,
        totalHumanWins: raceSlice.totalHumanWins,
        overallHumanWinRate: raceSlice.overallHumanWinRate,
        duelsByDifficulty: raceSlice.duelsByDifficulty,
        buckets: raceSlice.buckets
      },
      attack: {
        totalGamesLearned: attackSlice.totalGamesLearned,
        totalPiecesLearned: attackSlice.totalPiecesLearned,
        totalMoveSamples: attackSlice.totalMoveSamples,
        totalBotDuels: attackSlice.totalBotDuels,
        totalBotWins: attackSlice.totalBotWins,
        totalHumanWins: attackSlice.totalHumanWins,
        overallHumanWinRate: attackSlice.overallHumanWinRate,
        duelsByDifficulty: attackSlice.duelsByDifficulty,
        buckets: attackSlice.buckets
      }
    },
    recentEvents
  };
}
