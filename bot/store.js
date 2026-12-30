import { computeMaxPlausibleScore } from '../shared/tetris-core.js';
import { DEFAULT_HEURISTIC_WEIGHTS, sanitizeWeights } from './features.js';
import {
  BOT_DIFFICULTIES,
  MMR_BUCKETS,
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

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * SQLite persistence & continuous self-learning store for the standalone `bot/` module.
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
    const parsedWeights = sanitizeWeights(safeJsonParse(row.weights_json, DEFAULT_HEURISTIC_WEIGHTS));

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

  function writeBucketState(state) {
    upsertStmt.run(
      state.bucket,
      state.sampleGames,
      state.samplePieces,
      state.sampleMoves,
      state.botWins,
      state.humanWins,
      JSON.stringify(state.behavior),
      JSON.stringify(state.weights),
      Date.now()
    );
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
    const inputKey = payload.inputMethod === 'keyboard' ? 'keyboard' : 'touch';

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

    writeBucketState(state);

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
  function recordBotMatchOutcome({ playerMmr = 1000, difficulty = 'match', botWon = false, draw = false }) {
    const tier = normalizeBotDifficulty(difficulty);
    if (tier !== BOT_DIFFICULTIES.MATCH || draw) return null;

    const bucketId = resolveMmrBucket(playerMmr);
    const state = readBucketState(bucketId);
    if (botWon) state.botWins += 1;
    else state.humanWins += 1;

    writeBucketState(state);
    return {
      bucket: bucketId,
      botWins: state.botWins,
      humanWins: state.humanWins,
      winrateOffsetMmr: computeWinrateSkillOffset(state.botWins, state.humanWins)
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

  function getCalibratedProfile({ playerMmr = 1000, difficulty = 'match', inputMethod = null } = {}) {
    const ctx = getLearnedContext({ playerMmr, difficulty, inputMethod });
    return calibrateBotProfile(playerMmr, difficulty, ctx);
  }

  function getLearningSummary() {
    const rows = selectAllStmt.all();
    const map = new Map(rows.map((r) => [r.bucket, r]));

    let totalGamesLearned = 0;
    let totalPiecesLearned = 0;
    let totalMoveSamples = 0;
    let totalBotDuels = 0;

    const buckets = MMR_BUCKETS.map((meta) => {
      const state = map.has(meta.id) ? readBucketState(meta.id) : readBucketState(meta.id);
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

  return {
    ingestTelemetry,
    recordBotMatchOutcome,
    getLearnedContext,
    getCalibratedProfile,
    getLearningSummary
  };
}
