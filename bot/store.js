import { computeMaxPlausibleScore } from '../shared/tetris-core.js';
import {
  DEFAULT_HEURISTIC_WEIGHTS,
  WEIGHT_BOUNDS,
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

const MAX_EVENTS_PER_BUCKET = 240;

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
 * SQLite persistence, evolution timeline & continuous self-learning store for the standalone `bot/` module.
 */
export function createBotRepository(db) {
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
  `);

  const upsertStmt = db.prepare(`
    INSERT INTO bot_bucket_profiles (
      bucket, sample_games, sample_pieces, sample_moves,
      bot_wins, human_wins, behavior_json, weights_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bucket) DO UPDATE SET
      sample_games = excluded.sample_games,
      sample_pieces = excluded.sample_pieces,
      sample_moves = excluded.sample_moves,
      bot_wins = excluded.bot_wins,
      human_wins = excluded.human_wins,
      behavior_json = excluded.behavior_json,
      weights_json = excluded.weights_json,
      updated_at = excluded.updated_at
  `);

  const insertEventStmt = db.prepare(`
    INSERT INTO bot_learning_events (
      bucket, event_type, input_method,
      sample_games, sample_pieces, sample_moves,
      bot_wins, human_wins, winrate_offset_mmr, learned_alpha,
      think_ms, step_ms, hard_drop_rate, mistake_rate,
      weights_json, note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const pruneBucketEventsStmt = db.prepare(`
    DELETE FROM bot_learning_events
    WHERE bucket = ?
      AND id NOT IN (
        SELECT id FROM bot_learning_events
        WHERE bucket = ?
        ORDER BY id DESC
        LIMIT ?
      )
  `);

  const selectBucketStmt = db.prepare('SELECT * FROM bot_bucket_profiles WHERE bucket = ?');
  const selectAllStmt = db.prepare('SELECT * FROM bot_bucket_profiles');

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
        updatedAt: 0
      };
    }

    const parsedBeh = safeJsonParse(row.behavior_json, {});
    const parsedWeights = sanitizeWeights(
      safeJsonParse(row.weights_json, DEFAULT_HEURISTIC_WEIGHTS)
    );

    return {
      bucket: row.bucket,
      sampleGames: Number(row.sample_games) || 0,
      samplePieces: Number(row.sample_pieces) || 0,
      sampleMoves: Number(row.sample_moves) || 0,
      botWins: Number(row.bot_wins) || 0,
      humanWins: Number(row.human_wins) || 0,
      behavior: {
        overall: parsedBeh?.overall || null,
        touch: parsedBeh?.touch || null,
        keyboard: parsedBeh?.keyboard || null
      },
      weights: parsedWeights,
      updatedAt: Number(row.updated_at) || 0
    };
  }

  function writeBucketState(state, now = Date.now()) {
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
      now
    );
  }

  function buildCalibratedForState(state, inputMethod = null) {
    const meta = getBucketMeta(state.bucket);
    const preferredBeh =
      (inputMethod === 'keyboard' || inputMethod === 'touch') &&
      state.behavior[inputMethod]?.games >= 3
        ? state.behavior[inputMethod]
        : state.behavior.overall;
    const winrateOffsetMmr = computeWinrateSkillOffset(state.botWins, state.humanWins);
    return calibrateBotProfile(meta.centerMmr, BOT_DIFFICULTIES.MATCH, {
      bucket: state.bucket,
      sampleGames: state.sampleGames,
      samplePieces: state.samplePieces,
      sampleMoves: state.sampleMoves,
      botWins: state.botWins,
      humanWins: state.humanWins,
      winrateOffsetMmr,
      behavior: preferredBeh,
      weights: state.weights
    });
  }

  function appendEvolutionEvent(state, { eventType, inputMethod = null, note = '', createdAt = Date.now() }) {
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
  for (const row of selectAllStmt.all()) {
    const cnt = db
      .prepare('SELECT COUNT(*) AS cnt FROM bot_learning_events WHERE bucket = ?')
      .get(row.bucket);
    if ((cnt?.cnt || 0) === 0 && ((row.sample_games || 0) > 0 || (row.bot_wins || 0) + (row.human_wins || 0) > 0)) {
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

  /**
   * Validates and learns from an anonymized human game telemetry report (Solo or 1v1 Duel).
   */
  function ingestTelemetry({ userMmr = 1000, payload }) {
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

    const bucketId = resolveMmrBucket(userMmr);
    const state = readBucketState(bucketId);
    const isFirstEver = state.sampleGames === 0 && state.botWins === 0 && state.humanWins === 0;
    const inputKey = payload.inputMethod === 'keyboard' ? 'keyboard' : 'touch';
    const now = Date.now();

    if (isFirstEver) {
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

    const fitRes = fitWeightsFromMoveSamples(state.weights, payload.samples, {
      rules: payload.rules,
      lines
    });
    state.weights = fitRes.weights;
    state.sampleGames += 1;
    state.samplePieces += piecesPlaced;
    state.sampleMoves += fitRes.acceptedSamples;

    writeBucketState(state, now);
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
      acceptedMoves: fitRes.acceptedSamples
    };
  }

  /**
   * Records a finished Bot vs Human match outcome so 'match' («Мой уровень») auto-calibrates toward 50% winrate.
   */
  function recordBotMatchOutcome({
    playerMmr = 1000,
    difficulty = 'match',
    botWon = false,
    draw = false
  }) {
    const tier = normalizeBotDifficulty(difficulty);
    if (tier !== BOT_DIFFICULTIES.MATCH || draw) return null;

    const bucketId = resolveMmrBucket(playerMmr);
    const state = readBucketState(bucketId);
    if (botWon) state.botWins += 1;
    else state.humanWins += 1;

    const now = Date.now();
    writeBucketState(state, now);
    const offset = computeWinrateSkillOffset(state.botWins, state.humanWins);
    appendEvolutionEvent(state, {
      eventType: botWon ? 'bot_win' : 'human_win',
      note: `${botWon ? 'Победа бота' : 'Победа игрока'} · счёт ${state.humanWins}:${state.botWins} (поправка ${offset >= 0 ? '+' : ''}${offset} MMR)`,
      createdAt: now
    });

    return {
      bucket: bucketId,
      botWins: state.botWins,
      humanWins: state.humanWins,
      winrateOffsetMmr: offset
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

    const preferredBeh =
      (inputMethod === 'keyboard' || inputMethod === 'touch') &&
      state.behavior[inputMethod]?.games >= 3
        ? state.behavior[inputMethod]
        : state.behavior.overall;

    const winrateOffsetMmr =
      tier === BOT_DIFFICULTIES.MATCH
        ? computeWinrateSkillOffset(state.botWins, state.humanWins)
        : 0;

    return {
      bucket: bucketId,
      sampleGames: state.sampleGames,
      samplePieces: state.samplePieces,
      sampleMoves: state.sampleMoves,
      botWins: state.botWins,
      humanWins: state.humanWins,
      winrateOffsetMmr,
      behavior: preferredBeh,
      weights: state.weights
    };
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
      totalBotDuels += state.botWins + state.humanWins;

      const duels = state.botWins + state.humanWins;
      return {
        id: meta.id,
        label: meta.label,
        sampleGames: state.sampleGames,
        samplePieces: state.samplePieces,
        sampleMoves: state.sampleMoves,
        botDuels: duels,
        humanWinRate: duels > 0 ? Math.round((state.humanWins / duels) * 100) : null,
        winrateOffsetMmr: computeWinrateSkillOffset(state.botWins, state.humanWins),
        behavior: state.behavior.overall
      };
    });

    return {
      totalGamesLearned,
      totalPiecesLearned,
      totalMoveSamples,
      totalBotDuels,
      buckets
    };
  }

  /**
   * Returns full evolution observatory analytics for the Web Admin Panel (baseline vs learned + timeline charts).
   */
  function getDetailedEvolution() {
    let totalGamesLearned = 0;
    let totalPiecesLearned = 0;
    let totalMoveSamples = 0;
    let totalBotWins = 0;
    let totalHumanWins = 0;

    const buckets = MMR_BUCKETS.map((meta) => {
      const state = readBucketState(meta.id);
      totalGamesLearned += state.sampleGames;
      totalPiecesLearned += state.samplePieces;
      totalMoveSamples += state.sampleMoves;
      totalBotWins += state.botWins;
      totalHumanWins += state.humanWins;

      const priorProfile = buildPriorBotProfile(
        meta.centerMmr,
        BOT_DIFFICULTIES.MATCH,
        meta.centerMmr
      );
      const calibratedProfile = buildCalibratedForState(state, null);
      const duels = state.botWins + state.humanWins;
      const weightAlpha = Number(
        Math.max(0, Math.min(0.85, state.sampleMoves / (state.sampleMoves + 120))).toFixed(3)
      );

      const historyRows = db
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
        botDuels: duels,
        humanWinRate: duels > 0 ? Math.round((state.humanWins / duels) * 100) : null,
        winrateOffsetMmr: calibratedProfile.winrateOffsetMmr,
        learnedAlpha: calibratedProfile.learnedAlpha,
        weightAlpha,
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

    const recentEvents = db
      .prepare(
        `SELECT id, bucket, event_type, input_method, sample_games, sample_pieces,
                bot_wins, human_wins, winrate_offset_mmr, learned_alpha,
                think_ms, hard_drop_rate, note, created_at
         FROM bot_learning_events
         ORDER BY id DESC
         LIMIT 25`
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

    const totalBotDuels = totalBotWins + totalHumanWins;
    return {
      totalGamesLearned,
      totalPiecesLearned,
      totalMoveSamples,
      totalBotDuels,
      totalBotWins,
      totalHumanWins,
      overallHumanWinRate:
        totalBotDuels > 0 ? Math.round((totalHumanWins / totalBotDuels) * 100) : null,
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
    if (bucketId && bucketId !== 'all' && MMR_BUCKETS.some((b) => b.id === bucketId)) {
      db.prepare('DELETE FROM bot_bucket_profiles WHERE bucket = ?').run(bucketId);
      db.prepare('DELETE FROM bot_learning_events WHERE bucket = ?').run(bucketId);
      return { resetBucket: bucketId };
    }
    db.prepare('DELETE FROM bot_bucket_profiles').run();
    db.prepare('DELETE FROM bot_learning_events').run();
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
