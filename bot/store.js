import { computeMaxPlausibleScore } from '../shared/tetris-core.js';
import { formatBotDifficultyLabel, normalizeDuelRules, safeJsonParse } from '../shared/utils.js';
import { DEFAULT_HEURISTIC_WEIGHTS, sanitizeWeights } from './features.js';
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
  sanitizeNeuralModel,
  trainNeuralOnBotDuel,
  trainNeuralOnHumanGame
} from './neural.js';
import {
  composeBucketLearnedContext,
  createEmptyTierDuelStats,
  getBucketMeta,
  normalizeDuelStatsMap,
  parseScopedBucketKey,
  summarizeTierDuelStats,
  toScopedBucketKey
} from './store/context-builder.js';
import {
  buildDetailedEvolutionReport,
  buildLearningSummary
} from './store/evolution-report.js';

const MAX_EVENTS_PER_BUCKET = 240;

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

  function buildContextForState(state, tier, inputMethod = null) {
    const { rules } = parseScopedBucketKey(state.bucket);
    return composeBucketLearnedContext({
      state,
      tier,
      rules,
      inputMethod,
      readBucketState,
      neuralModel: readNeuralModel()
    });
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

    const obsHd = Number(payload.hardDropRate) || 0;
    const obsPieceMs = Number(payload.avgPieceMs) || 2000;
    if (
      lines === 0 &&
      (piecesPlaced < 15 || (piecesPlaced < 36 && obsHd >= 0.85 && obsPieceMs < 1600))
    ) {
      return { ok: false, skipped: true, reason: 'throwaway_zero_line' };
    }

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

    const cleanRules = normalizeDuelRules(payload.rules);
    const baseBucketId = resolveMmrBucket(effectiveTelemetryMmr);
    const scopedBucketKey = toScopedBucketKey(baseBucketId, cleanRules);
    const state = readBucketState(scopedBucketKey);
    const isFirstEver = state.sampleGames === 0 && state.botWins === 0 && state.humanWins === 0;
    const inputKey = payload.inputMethod === 'keyboard' ? 'keyboard' : 'touch';
    const now = Date.now();

    if (isFirstEver && insertEventStmt) {
      const meta = getBucketMeta(baseBucketId);
      const prior = buildPriorBotProfile(meta.centerMmr, BOT_DIFFICULTIES.MATCH, meta.centerMmr);
      insertEventStmt.run(
        scopedBucketKey,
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
        `Стартовая базовая калибровка (${cleanRules === 'attack' ? 'Атака' : 'Гонка'})`,
        now - 1000
      );
    }

    state.behavior.overall = updateBehavioralStats(state.behavior.overall, payload);
    state.behavior[inputKey] = updateBehavioralStats(state.behavior[inputKey], payload);

    const fitRes =
      lines >= 3 && piecesPlaced >= 12
        ? fitWeightsFromMoveSamples(state.weights, payload.samples, {
            rules: cleanRules,
            lines
          })
        : { weights: sanitizeWeights(state.weights), acceptedSamples: 0 };
    state.weights = fitRes.weights;
    state.sampleGames += 1;
    state.samplePieces += piecesPlaced;
    state.sampleMoves += fitRes.acceptedSamples;

    writeBucketState(state, now);

    if (fitRes.acceptedSamples > 0 && Array.isArray(payload.samples) && payload.samples.length > 0) {
      const targetUpperBuckets = [];
      if (
        (lines >= 55 || score >= 45_000) &&
        baseBucketId !== 'advanced' &&
        baseBucketId !== 'master'
      ) {
        targetUpperBuckets.push('advanced');
      }
      if ((lines >= 80 || score >= 75_000) && baseBucketId !== 'master') {
        targetUpperBuckets.push('master');
      }
      for (const upperId of targetUpperBuckets) {
        const upperState = readBucketState(toScopedBucketKey(upperId, cleanRules));
        const upperFit = fitWeightsFromMoveSamples(upperState.weights, payload.samples, {
          rules: cleanRules,
          lines,
          learningRate: 0.035
        });
        upperState.weights = upperFit.weights;
        upperState.sampleMoves += upperFit.acceptedSamples;
        writeBucketState(upperState, now);
      }
    }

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
    const rulesTag = cleanRules === 'attack' ? 'Атака' : 'Гонка';
    appendEvolutionEvent(state, {
      eventType: 'telemetry',
      inputMethod: inputKey,
      note: `[${rulesTag}] ${modeLabel} · ${piecesPlaced} фиг. · ${lines} лин. · ${score} очк.`,
      createdAt: now
    });

    return {
      ok: true,
      bucket: baseBucketId,
      scopedBucket: scopedBucketKey,
      rules: cleanRules,
      sampleGames: state.sampleGames,
      samplePieces: state.samplePieces,
      acceptedMoves: fitRes.acceptedSamples,
      neuralTrainedSteps
    };
  }

  /**
   * Records a finished Bot vs Human match outcome across all difficulties and runs RL self-learning.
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
    const cleanRules = normalizeDuelRules(rules);
    const targetMmr =
      tier === BOT_DIFFICULTIES.EASY
        ? 800
        : tier === BOT_DIFFICULTIES.MASTER
          ? 1450
          : Number(playerMmr) || 1000;

    const baseBucketId = resolveMmrBucket(targetMmr);
    const scopedBucketKey = toScopedBucketKey(baseBucketId, cleanRules);
    const state = readBucketState(scopedBucketKey);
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

    if (tier === BOT_DIFFICULTIES.MATCH && !draw) {
      if (botWon) state.botWins += 1;
      else state.humanWins += 1;
    }

    const now = Date.now();
    writeBucketState(state, now);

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
    const tierLabel = formatBotDifficultyLabel(tier);
    const scoreNote =
      Number.isFinite(Number(humanScore)) && Number.isFinite(Number(botScore))
        ? ` (${Math.floor(Number(humanScore))} : ${Math.floor(Number(botScore))})`
        : '';
    const rlNote =
      rlTrainedSteps > 0 && rlEpisodeReward !== null
        ? ` · RL ${rlEpisodeReward >= 0 ? '+' : ''}${rlEpisodeReward.toFixed(2)}`
        : '';
    const outcomeLabel = draw ? 'Ничья' : botWon ? 'Победа бота' : 'Победа игрока';

    const rulesTag = cleanRules === 'attack' ? 'Атака' : 'Гонка';
    appendEvolutionEvent(state, {
      eventType: draw ? 'duel_draw' : botWon ? 'bot_win' : 'human_win',
      note: `[${rulesTag} · ${tierLabel}] ${outcomeLabel}${scoreNote} · баланс ${state.humanWins}:${state.botWins} (${offset >= 0 ? '+' : ''}${offset} MMR)${rlNote}`,
      createdAt: now
    });

    return {
      bucket: baseBucketId,
      scopedBucket: scopedBucketKey,
      rules: cleanRules,
      difficulty: tier,
      botWins: state.botWins,
      humanWins: state.humanWins,
      duelStats: summarizeTierDuelStats(tierStats),
      winrateOffsetMmr: offset,
      rlTrainedSteps,
      rlEpisodeReward
    };
  }

  function getLearnedContext({
    playerMmr = 1000,
    difficulty = 'match',
    rules = 'race',
    inputMethod = null
  } = {}) {
    const tier = normalizeBotDifficulty(difficulty);
    const cleanRules = normalizeDuelRules(rules);
    const targetMmr =
      tier === BOT_DIFFICULTIES.EASY
        ? 800
        : tier === BOT_DIFFICULTIES.MASTER
          ? 1450
          : Number(playerMmr) || 1000;

    const baseBucketId = resolveMmrBucket(targetMmr);
    const state = readBucketState(toScopedBucketKey(baseBucketId, cleanRules));
    return buildContextForState(state, tier, inputMethod);
  }

  function getCalibratedProfile({
    playerMmr = 1000,
    difficulty = 'match',
    rules = 'race',
    inputMethod = null
  } = {}) {
    const ctx = getLearnedContext({ playerMmr, difficulty, rules, inputMethod });
    return calibrateBotProfile(playerMmr, difficulty, ctx);
  }

  function getLearningSummary() {
    return buildLearningSummary({ readBucketState, readNeuralModel });
  }

  function getDetailedEvolution() {
    return buildDetailedEvolutionReport({
      db,
      readBucketState,
      readNeuralModel,
      buildContextForState,
      buildCalibratedForState
    });
  }

  function resetLearning(bucketId = null) {
    if (!canWrite) throw new Error('База открыта только для чтения');
    if (bucketId === 'neural') {
      db.prepare('DELETE FROM bot_neural_models').run();
      return { resetBucket: 'neural' };
    }
    const parsed = parseScopedBucketKey(bucketId);
    if (bucketId && bucketId !== 'all' && MMR_BUCKETS.some((b) => b.id === parsed.bucketId)) {
      if (String(bucketId).startsWith('attack:') || String(bucketId).startsWith('race:')) {
        const exactKey = toScopedBucketKey(parsed.bucketId, parsed.rules);
        db.prepare('DELETE FROM bot_bucket_profiles WHERE bucket = ?').run(exactKey);
        db.prepare('DELETE FROM bot_learning_events WHERE bucket = ?').run(exactKey);
        return { resetBucket: exactKey };
      }
      for (const r of ['race', 'attack']) {
        const key = toScopedBucketKey(parsed.bucketId, r);
        db.prepare('DELETE FROM bot_bucket_profiles WHERE bucket = ?').run(key);
        db.prepare('DELETE FROM bot_learning_events WHERE bucket = ?').run(key);
      }
      return { resetBucket: parsed.bucketId };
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
