import { computeMaxPlausibleScore } from '../shared/tetris-core.js';
import {
  DEFAULT_HEURISTIC_WEIGHTS,
  WEIGHT_BOUNDS,
  WEIGHT_KEYS,
  sanitizeWeights
} from './features.js';
import {
  BOT_DIFFICULTIES,
  MMR_BUCKETS,
  buildPriorBotProfile,
  calibrateBotProfile,
  normalizeBotDifficulty,
  resolveMmrBucket
} from './calibration.js';
import {
  computeWinrateSkillOffset,
  fitWeightsFromMoveSamples,
  updateBehavioralStats
} from './learner.js';
import { MIN_TELEMETRY_PIECES } from './telemetry.js';
import {
  createInitialNeuralModel,
  inspectNeuralInsights,
  sanitizeNeuralModel,
  trainNeuralOnBotDuel,
  trainNeuralOnHumanGame
} from './neural.js';

const MAX_EVENTS_PER_BUCKET = 240;
const DIFF_KEYS = [BOT_DIFFICULTIES.EASY, BOT_DIFFICULTIES.MATCH, BOT_DIFFICULTIES.MASTER];

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getBucketMeta(bucketId) {
  return MMR_BUCKETS.find((b) => b.id === bucketId) || MMR_BUCKETS[1];
}

/**
 * Smoothly blends device-specific behavior (keyboard vs touch) with the bucket's overall behavior
 * so a tiny 3-4 game sub-sample doesn't cause an abrupt quality cliff before reaching 10+ games.
 */
function resolveBlendedInputBehavior(behaviorGroup, inputMethod = null) {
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
  const share = Math.max(0, Math.min(1, ((sub.games || 0) - 1) / 9));
  const mix = (a, b) => a * (1 - share) + b * share;
  return {
    ...overall,
    games: sub.games,
    pieces: sub.pieces,
    thinkMs: Math.round(mix(overall.thinkMs ?? sub.thinkMs, sub.thinkMs ?? overall.thinkMs)),
    stepMs: Math.round(mix(overall.stepMs ?? sub.stepMs, sub.stepMs ?? overall.stepMs)),
    hardDropRate: Number(
      mix(overall.hardDropRate ?? 0.45, sub.hardDropRate ?? 0.45).toFixed(4)
    ),
    softDropRate: Number(
      mix(overall.softDropRate ?? 0.35, sub.softDropRate ?? 0.35).toFixed(4)
    ),
    holdRate: Number(mix(overall.holdRate ?? 0.15, sub.holdRate ?? 0.15).toFixed(4)),
    mistakeRate: Number(
      mix(overall.mistakeRate ?? 0.16, sub.mistakeRate ?? 0.16).toFixed(4)
    ),
    tetrisRate: Number(
      mix(overall.tetrisRate ?? 0.15, sub.tetrisRate ?? 0.15).toFixed(4)
    )
  };
}

function createEmptyTierDuelStats() {
  return {
    botWins: 0,
    humanWins: 0,
    draws: 0,
    totalBotScore: 0,
    totalHumanScore: 0,
    scoredGames: 0
  };
}

function normalizeDuelStatsMap(raw, legacyMatchBotWins = 0, legacyMatchHumanWins = 0) {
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
  // Preserve pre-existing match win/loss counts when upgrading from v0.3.1-dev.1..3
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

function summarizeTierDuelStats(tierObj) {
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
 * SQLite persistence, evolution timeline & continuous self-learning store for the standalone `bot/` module.
 */
export function createBotRepository(db) {
  let canWrite = true;

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_bucket_profiles (
        bucket TEXT PRIMARY KEY,
        sample_games INTEGER NOT NULL DEFAULT 0,
        sample_pieces INTEGER NOT NULL DEFAULT 0,
        sample_moves INTEGER NOT NULL DEFAULT 0,
        bot_wins INTEGER NOT NULL DEFAULT 0,
        human_wins INTEGER NOT NULL DEFAULT 0,
        behavior_json TEXT NOT NULL DEFAULT '{}',
        weights_json TEXT NOT NULL DEFAULT '{}',
        duel_stats_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS bot_learning_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bucket TEXT NOT NULL,
        event_type TEXT NOT NULL,
        input_method TEXT,
        sample_games INTEGER NOT NULL DEFAULT 0,
        sample_pieces INTEGER NOT NULL DEFAULT 0,
        sample_moves INTEGER NOT NULL DEFAULT 0,
        bot_wins INTEGER NOT NULL DEFAULT 0,
        human_wins INTEGER NOT NULL DEFAULT 0,
        winrate_offset_mmr INTEGER NOT NULL DEFAULT 0,
        learned_alpha REAL NOT NULL DEFAULT 0,
        think_ms INTEGER NOT NULL DEFAULT 0,
        step_ms INTEGER NOT NULL DEFAULT 0,
        hard_drop_rate REAL NOT NULL DEFAULT 0,
        mistake_rate REAL NOT NULL DEFAULT 0,
        weights_json TEXT NOT NULL DEFAULT '{}',
        note TEXT,
        created_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_bot_events_bucket ON bot_learning_events(bucket, id DESC);

      CREATE TABLE IF NOT EXISTS bot_neural_models (
        id TEXT PRIMARY KEY,
        model_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);

    const cols = db.prepare('PRAGMA table_info(bot_bucket_profiles)').all();
    if (!cols.some((c) => c.name === 'duel_stats_json')) {
      db.exec(
        "ALTER TABLE bot_bucket_profiles ADD COLUMN duel_stats_json TEXT NOT NULL DEFAULT '{}';"
      );
    }
  } catch {
    canWrite = false;
  }

  const upsertStmt = canWrite
    ? db.prepare(`
        INSERT INTO bot_bucket_profiles (
          bucket, sample_games, sample_pieces, sample_moves,
          bot_wins, human_wins, behavior_json, weights_json, duel_stats_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(bucket) DO UPDATE SET
          sample_games = excluded.sample_games,
          sample_pieces = excluded.sample_pieces,
          sample_moves = excluded.sample_moves,
          bot_wins = excluded.bot_wins,
          human_wins = excluded.human_wins,
          behavior_json = excluded.behavior_json,
          weights_json = excluded.weights_json,
          duel_stats_json = excluded.duel_stats_json,
          updated_at = excluded.updated_at
      `)
    : null;

  const insertEventStmt = canWrite
    ? db.prepare(`
        INSERT INTO bot_learning_events (
          bucket, event_type, input_method,
          sample_games, sample_pieces, sample_moves,
          bot_wins, human_wins, winrate_offset_mmr, learned_alpha,
          think_ms, step_ms, hard_drop_rate, mistake_rate,
          weights_json, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
    : null;

  const pruneBucketEventsStmt = canWrite
    ? db.prepare(`
        DELETE FROM bot_learning_events
        WHERE bucket = ?
          AND id NOT IN (
            SELECT id FROM bot_learning_events
            WHERE bucket = ?
            ORDER BY id DESC
            LIMIT ?
          )
      `)
    : null;

  const selectBucketStmt = db.prepare('SELECT * FROM bot_bucket_profiles WHERE bucket = ?');
  const selectAllStmt = db.prepare('SELECT * FROM bot_bucket_profiles');
  let selectNeuralStmt = null;
  try {
    selectNeuralStmt = db.prepare('SELECT * FROM bot_neural_models WHERE id = ?');
  } catch {
    selectNeuralStmt = null;
  }
  const upsertNeuralStmt = canWrite
    ? db.prepare(`
        INSERT INTO bot_neural_models (id, model_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          model_json = excluded.model_json,
          updated_at = excluded.updated_at
      `)
    : null;

  function readNeuralModel() {
    if (!selectNeuralStmt) return createInitialNeuralModel();
    try {
      const row = selectNeuralStmt.get('global');
      if (!row) return createInitialNeuralModel();
      return sanitizeNeuralModel(safeJsonParse(row.model_json, null));
    } catch {
      return createInitialNeuralModel();
    }
  }

  function writeNeuralModel(model, now = Date.now()) {
    if (!upsertNeuralStmt) return;
    upsertNeuralStmt.run('global', JSON.stringify(sanitizeNeuralModel(model)), now);
  }

  function readBucketState(bucketId) {
    const row = selectBucketStmt.get(bucketId);
    if (!row) {
      return {
        bucket: bucketId,
        sampleGames: 0,
        samplePieces: 0,
        sampleMoves: 0,
        botWins: 0,
        humanWins: 0,
        behavior: { overall: null, touch: null, keyboard: null },
        weights: { ...DEFAULT_HEURISTIC_WEIGHTS },
        duelStats: normalizeDuelStatsMap(null, 0, 0),
        updatedAt: 0
      };
    }

    const parsedBeh = safeJsonParse(row.behavior_json, {});
    const parsedWeights = sanitizeWeights(
      safeJsonParse(row.weights_json, DEFAULT_HEURISTIC_WEIGHTS)
    );
    const botWins = Number(row.bot_wins) || 0;
    const humanWins = Number(row.human_wins) || 0;
    const parsedDuels = normalizeDuelStatsMap(
      safeJsonParse(row.duel_stats_json, {}),
      botWins,
      humanWins
    );

    return {
      bucket: row.bucket,
      sampleGames: Number(row.sample_games) || 0,
      samplePieces: Number(row.sample_pieces) || 0,
      sampleMoves: Number(row.sample_moves) || 0,
      botWins,
      humanWins,
      behavior: {
        overall: parsedBeh?.overall || null,
        touch: parsedBeh?.touch || null,
        keyboard: parsedBeh?.keyboard || null
      },
      weights: parsedWeights,
      duelStats: parsedDuels,
      updatedAt: Number(row.updated_at) || 0
    };
  }

  function writeBucketState(state, now = Date.now()) {
    if (!upsertStmt) return;
    state.updatedAt = now;
    upsertStmt.run(
      state.bucket,
      state.sampleGames,
      state.samplePieces,
      state.sampleMoves,
      state.botWins,
      state.humanWins,
      JSON.stringify(state.behavior),
      JSON.stringify(state.weights),
      JSON.stringify(state.duelStats || normalizeDuelStatsMap(null, state.botWins, state.humanWins)),
      now
    );
  }

  /**
   * Computes a global warm prior across all populated buckets so neighboring cold buckets
   * inherit real mobile drop habits & tactical weights without a cliff at 1150 / 1350 MMR.
   */
  function buildGlobalWarmPrior(inputMethod = null) {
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
      warmAlpha: Math.max(0, Math.min(0.42, totalGames / (totalGames + 40))),
      warmWeightAlpha: Math.max(0, Math.min(0.48, totalMoves / (totalMoves + 240))),
      behavior: warmBehavior,
      weights: warmWeights
    };
  }

  function buildContextForState(state, tier, inputMethod = null) {
    const meta = getBucketMeta(state.bucket);
    const localBeh = resolveBlendedInputBehavior(state.behavior, inputMethod);
    const neuralModel = readNeuralModel();

    const winrateOffsetMmr =
      tier === BOT_DIFFICULTIES.MATCH
        ? computeWinrateSkillOffset(state.botWins, state.humanWins)
        : 0;

    // If local bucket is cold (< 10 games), borrow warm prior from neighboring/global human games
    if (state.sampleGames < 10) {
      const globalWarm = buildGlobalWarmPrior(inputMethod);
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
                  globalWarm.behavior.holdRate * (1 - localShare) + localBeh.holdRate * localShare,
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

  function buildCalibratedForState(state, inputMethod = null) {
    const meta = getBucketMeta(state.bucket);
    const ctx = buildContextForState(state, BOT_DIFFICULTIES.MATCH, inputMethod);
    return calibrateBotProfile(meta.centerMmr, BOT_DIFFICULTIES.MATCH, ctx);
  }

  function appendEvolutionEvent(
    state,
    { eventType, inputMethod = null, note = '', createdAt = Date.now() }
  ) {
    if (!insertEventStmt || !pruneBucketEventsStmt) return;
    const calibrated = buildCalibratedForState(state, inputMethod);
    insertEventStmt.run(
      state.bucket,
      eventType,
      inputMethod,
      state.sampleGames,
      state.samplePieces,
      state.sampleMoves,
      state.botWins,
      state.humanWins,
      calibrated.winrateOffsetMmr,
      calibrated.learnedAlpha,
      calibrated.thinkMs,
      calibrated.stepMs,
      calibrated.hardDropRate,
      calibrated.mistakeRate,
      JSON.stringify(calibrated.weights),
      note || null,
      createdAt
    );
    pruneBucketEventsStmt.run(state.bucket, state.bucket, MAX_EVENTS_PER_BUCKET);
  }

  // Seed baseline & current snapshot for any pre-existing bucket rows upgraded from earlier schema
  if (canWrite) {
    for (const row of selectAllStmt.all()) {
      const cnt = db
        .prepare('SELECT COUNT(*) AS cnt FROM bot_learning_events WHERE bucket = ?')
        .get(row.bucket);
      if (
        (cnt?.cnt || 0) === 0 &&
        ((row.sample_games || 0) > 0 || (row.bot_wins || 0) + (row.human_wins || 0) > 0)
      ) {
        const meta = getBucketMeta(row.bucket);
        const prior = buildPriorBotProfile(meta.centerMmr, BOT_DIFFICULTIES.MATCH, meta.centerMmr);
        const baseTs = Math.max(1, (Number(row.updated_at) || Date.now()) - 3600_000);
        insertEventStmt.run(
          row.bucket,
          'baseline',
          null,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          prior.thinkMs,
          prior.stepMs,
          prior.hardDropRate,
          prior.mistakeRate,
          JSON.stringify(DEFAULT_HEURISTIC_WEIGHTS),
          'Стартовая базовая калибровка',
          baseTs
        );
        const curState = readBucketState(row.bucket);
        appendEvolutionEvent(curState, {
          eventType: 'snapshot',
          note: `Накоплено ${curState.sampleGames} парт. (${curState.samplePieces} фиг.)`,
          createdAt: curState.updatedAt || Date.now()
        });
      }
    }
  }

  /**
   * Validates and learns from an anonymized human game telemetry report (Solo or 1v1 Duel).
   */
  function ingestTelemetry({ userMmr = 1000, userBestScore = 0, userBestLines = 0, payload }) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Отсутствуют данные телеметрии');
    }
    const piecesPlaced = Math.floor(Number(payload.piecesPlaced) || 0);
    if (piecesPlaced < MIN_TELEMETRY_PIECES || piecesPlaced > 10_000) {
      return { ok: false, skipped: true, reason: 'too_few_pieces' };
    }

    const score = Math.max(0, Math.floor(Number(payload.score) || 0));
    const lines = Math.max(0, Math.floor(Number(payload.lines) || 0));
    if (score > computeMaxPlausibleScore(lines)) {
      throw new Error('Некорректные показатели очков и линий в телеметрии');
    }

    // Filter out instant 0-line restarts and Hard-Drop suicide throws so they never pollute behavioral or weight profiles
    const obsHd = Number(payload.hardDropRate) || 0;
    const obsPieceMs = Number(payload.avgPieceMs) || 2000;
    if (
      lines === 0 &&
      (piecesPlaced < 15 || (piecesPlaced < 36 && obsHd >= 0.85 && obsPieceMs < 1600))
    ) {
      return { ok: false, skipped: true, reason: 'throwaway_zero_line' };
    }

    // Prevent experienced players who temporarily dropped below 950 MMR from skewing the <950 Novice bucket
    let effectiveTelemetryMmr = Number(userMmr) || 1000;
    if (
      effectiveTelemetryMmr < 950 &&
      (Number(userBestScore) >= 20_000 ||
        Number(userBestLines) >= 45 ||
        score >= 15_000 ||
        lines >= 30)
    ) {
      effectiveTelemetryMmr = 960;
    }

    const bucketId = resolveMmrBucket(effectiveTelemetryMmr);
    const state = readBucketState(bucketId);
    const isFirstEver = state.sampleGames === 0 && state.botWins === 0 && state.humanWins === 0;
    const inputKey = payload.inputMethod === 'keyboard' ? 'keyboard' : 'touch';
    const now = Date.now();

    if (isFirstEver && insertEventStmt) {
      const meta = getBucketMeta(bucketId);
      const prior = buildPriorBotProfile(meta.centerMmr, BOT_DIFFICULTIES.MATCH, meta.centerMmr);
      insertEventStmt.run(
        bucketId,
        'baseline',
        null,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        prior.thinkMs,
        prior.stepMs,
        prior.hardDropRate,
        prior.mistakeRate,
        JSON.stringify(DEFAULT_HEURISTIC_WEIGHTS),
        'Стартовая базовая калибровка',
        now - 1000
      );
    }

    state.behavior.overall = updateBehavioralStats(state.behavior.overall, payload);
    state.behavior[inputKey] = updateBehavioralStats(state.behavior[inputKey], payload);

    const fitRes =
      lines >= 3 && piecesPlaced >= 12
        ? fitWeightsFromMoveSamples(state.weights, payload.samples, {
            rules: payload.rules,
            lines
          })
        : { weights: sanitizeWeights(state.weights), acceptedSamples: 0 };
    state.weights = fitRes.weights;
    state.sampleGames += 1;
    state.samplePieces += piecesPlaced;
    state.sampleMoves += fitRes.acceptedSamples;

    writeBucketState(state, now);

    // Performance-aware tactical routing: high-skill runs (55+ / 80+ lines) also share tactical board weights with upper tiers!
    if (fitRes.acceptedSamples > 0 && Array.isArray(payload.samples) && payload.samples.length > 0) {
      const targetUpperBuckets = [];
      if ((lines >= 55 || score >= 45_000) && bucketId !== 'advanced' && bucketId !== 'master') {
        targetUpperBuckets.push('advanced');
      }
      if ((lines >= 80 || score >= 75_000) && bucketId !== 'master') {
        targetUpperBuckets.push('master');
      }
      for (const upperId of targetUpperBuckets) {
        const upperState = readBucketState(upperId);
        const upperFit = fitWeightsFromMoveSamples(upperState.weights, payload.samples, {
          rules: payload.rules,
          lines,
          learningRate: 0.035
        });
        upperState.weights = upperFit.weights;
        upperState.sampleMoves += upperFit.acceptedSamples;
        writeBucketState(upperState, now);
      }
    }

    // Layer 4: Outcome-driven Value Neural Network training on real human trajectories
    let neuralTrainedSteps = 0;
    if (lines >= 2 && piecesPlaced >= 12 && Array.isArray(payload.samples) && payload.samples.length > 0) {
      const curNeural = readNeuralModel();
      const nRes = trainNeuralOnHumanGame(curNeural, payload, {
        weights: state.weights,
        now
      });
      if (nRes.trainedSteps > 0) {
        neuralTrainedSteps = nRes.trainedSteps;
        writeNeuralModel(nRes.model, now);
      }
    }

    const modeLabel =
      payload.mode === 'ranked'
        ? 'Рейтинг 1×1'
        : payload.mode === 'bot'
          ? 'Бой с ботом'
          : payload.mode === 'room'
            ? 'Комната'
            : 'Одиночная';
    appendEvolutionEvent(state, {
      eventType: 'telemetry',
      inputMethod: inputKey,
      note: `${modeLabel} · ${piecesPlaced} фиг. · ${lines} лин. · ${score} очк.`,
      createdAt: now
    });

    return {
      ok: true,
      bucket: bucketId,
      sampleGames: state.sampleGames,
      samplePieces: state.samplePieces,
      acceptedMoves: fitRes.acceptedSamples,
      neuralTrainedSteps
    };
  }

  /**
   * Records a finished Bot vs Human match outcome across all difficulties,
   * auto-calibrates 'match' («Мой уровень») toward 50% winrate, and runs RL self-learning on the bot's own duel trajectory!
   */
  function recordBotMatchOutcome({
    playerMmr = 1000,
    difficulty = 'match',
    botWon = false,
    draw = false,
    botScore = null,
    botLines = null,
    humanScore = null,
    rules = 'race',
    botTrajectory = null
  }) {
    const tier = normalizeBotDifficulty(difficulty);
    const targetMmr =
      tier === BOT_DIFFICULTIES.EASY
        ? 800
        : tier === BOT_DIFFICULTIES.MASTER
          ? 1450
          : Number(playerMmr) || 1000;

    const bucketId = resolveMmrBucket(targetMmr);
    const state = readBucketState(bucketId);
    if (!state.duelStats) {
      state.duelStats = normalizeDuelStatsMap(null, state.botWins, state.humanWins);
    }

    const tierStats = state.duelStats[tier] || createEmptyTierDuelStats();
    if (draw) tierStats.draws += 1;
    else if (botWon) tierStats.botWins += 1;
    else tierStats.humanWins += 1;

    if (Number.isFinite(Number(botScore)) && Number.isFinite(Number(humanScore))) {
      tierStats.totalBotScore += Math.max(0, Math.floor(Number(botScore)));
      tierStats.totalHumanScore += Math.max(0, Math.floor(Number(humanScore)));
      tierStats.scoredGames += 1;
    }
    state.duelStats[tier] = tierStats;

    // Only 'match' («Мой уровень») shifts winrateOffsetMmr
    if (tier === BOT_DIFFICULTIES.MATCH && !draw) {
      if (botWon) state.botWins += 1;
      else state.humanWins += 1;
    }

    const now = Date.now();
    writeBucketState(state, now);

    // Layer 4B: True Reinforcement Learning on the bot's own real duel trajectory!
    let rlTrainedSteps = 0;
    let rlEpisodeReward = null;
    if (botTrajectory && Array.isArray(botTrajectory.steps) && botTrajectory.steps.length >= 3) {
      const curNeural = readNeuralModel();
      const rlRes = trainNeuralOnBotDuel(
        curNeural,
        {
          trajectory: botTrajectory,
          botScore,
          botLines,
          humanScore,
          botWon,
          draw,
          rules,
          difficulty: tier
        },
        { now }
      );
      if (rlRes.trainedSteps > 0) {
        rlTrainedSteps = rlRes.trainedSteps;
        rlEpisodeReward = rlRes.episodeReward;
        writeNeuralModel(rlRes.model, now);
      }
    }

    const offset = computeWinrateSkillOffset(state.botWins, state.humanWins);
    const tierLabel =
      tier === BOT_DIFFICULTIES.EASY
        ? 'Лёгкий'
        : tier === BOT_DIFFICULTIES.MASTER
          ? 'Мастер'
          : 'Мой уровень';
    const scoreNote =
      Number.isFinite(Number(humanScore)) && Number.isFinite(Number(botScore))
        ? ` (${Math.floor(Number(humanScore))} : ${Math.floor(Number(botScore))})`
        : '';
    const rlNote =
      rlTrainedSteps > 0 && rlEpisodeReward !== null
        ? ` · RL ${rlEpisodeReward >= 0 ? '+' : ''}${rlEpisodeReward.toFixed(2)}`
        : '';
    const outcomeLabel = draw ? 'Ничья' : botWon ? 'Победа бота' : 'Победа игрока';

    appendEvolutionEvent(state, {
      eventType: draw ? 'duel_draw' : botWon ? 'bot_win' : 'human_win',
      note: `[${tierLabel}] ${outcomeLabel}${scoreNote} · баланс ${state.humanWins}:${state.botWins} (${offset >= 0 ? '+' : ''}${offset} MMR)${rlNote}`,
      createdAt: now
    });

    return {
      bucket: bucketId,
      difficulty: tier,
      botWins: state.botWins,
      humanWins: state.humanWins,
      duelStats: summarizeTierDuelStats(tierStats),
      winrateOffsetMmr: offset,
      rlTrainedSteps,
      rlEpisodeReward
    };
  }

  /**
   * Resolves learned behavioral + heuristic context for calibrating a new TetrisBotPlayer.
   */
  function getLearnedContext({ playerMmr = 1000, difficulty = 'match', inputMethod = null } = {}) {
    const tier = normalizeBotDifficulty(difficulty);
    const targetMmr =
      tier === BOT_DIFFICULTIES.EASY
        ? 800
        : tier === BOT_DIFFICULTIES.MASTER
          ? 1450
          : Number(playerMmr) || 1000;

    const bucketId = resolveMmrBucket(targetMmr);
    const state = readBucketState(bucketId);
    return buildContextForState(state, tier, inputMethod);
  }

  function getCalibratedProfile({
    playerMmr = 1000,
    difficulty = 'match',
    inputMethod = null
  } = {}) {
    const ctx = getLearnedContext({ playerMmr, difficulty, inputMethod });
    return calibrateBotProfile(playerMmr, difficulty, ctx);
  }

  function getLearningSummary() {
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

  /**
   * Returns full evolution observatory analytics for the Web Admin Panel (baseline vs learned + timeline charts + per-difficulty duels).
   */
  function getDetailedEvolution() {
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
      const weightAlpha = Number(
        Math.max(localWeightAlpha, ctx.warmWeightAlpha || 0).toFixed(3)
      );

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

  /**
   * Resets learned bot profile(s) back to clean baseline priors.
   */
  function resetLearning(bucketId = null) {
    if (!canWrite) throw new Error('База открыта только для чтения');
    if (bucketId === 'neural') {
      db.prepare('DELETE FROM bot_neural_models').run();
      return { resetBucket: 'neural' };
    }
    if (bucketId && bucketId !== 'all' && MMR_BUCKETS.some((b) => b.id === bucketId)) {
      db.prepare('DELETE FROM bot_bucket_profiles WHERE bucket = ?').run(bucketId);
      db.prepare('DELETE FROM bot_learning_events WHERE bucket = ?').run(bucketId);
      return { resetBucket: bucketId };
    }
    db.prepare('DELETE FROM bot_bucket_profiles').run();
    db.prepare('DELETE FROM bot_learning_events').run();
    db.prepare('DELETE FROM bot_neural_models').run();
    return { resetBucket: 'all' };
  }

  return {
    ingestTelemetry,
    recordBotMatchOutcome,
    getLearnedContext,
    getCalibratedProfile,
    getLearningSummary,
    getDetailedEvolution,
    resetLearning
  };
}
