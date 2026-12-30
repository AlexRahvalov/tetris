import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INITIAL_MMR, calculateEloUpdate } from './elo.js';
import { computeMaxPlausibleScore } from '../shared/tetris-core.js';
import { createBotRepository } from '../bot/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = process.env.DB_PATH || path.join(__dirname, 'tetris.db');

export function createDatabase(dbPath = DEFAULT_DB_PATH, options = {}) {
  const db = new DatabaseSync(dbPath);
  const adminTelegramIds = new Set(
    String(options.adminTelegramIds ?? process.env.ADMIN_TELEGRAM_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );

  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id TEXT UNIQUE NOT NULL,
      username TEXT,
      tg_name TEXT NOT NULL,
      nickname TEXT,
      avatar_url TEXT,
      best_score INTEGER NOT NULL DEFAULT 0,
      best_level INTEGER NOT NULL DEFAULT 0,
      best_lines INTEGER NOT NULL DEFAULT 0,
      best_updated_at INTEGER NOT NULL DEFAULT 0,
      mmr INTEGER NOT NULL DEFAULT ${INITIAL_MMR},
      ranked_games INTEGER NOT NULL DEFAULT 0,
      ranked_wins INTEGER NOT NULL DEFAULT 0,
      ranked_losses INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS telegram_auth_codes (
      code TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      session_token TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      room_code TEXT,
      p1_id INTEGER NOT NULL REFERENCES users(id),
      p2_id INTEGER NOT NULL REFERENCES users(id),
      winner_id INTEGER REFERENCES users(id),
      p1_score INTEGER NOT NULL DEFAULT 0,
      p2_score INTEGER NOT NULL DEFAULT 0,
      p1_lines INTEGER NOT NULL DEFAULT 0,
      p2_lines INTEGER NOT NULL DEFAULT 0,
      p1_mmr_delta INTEGER NOT NULL DEFAULT 0,
      p2_mmr_delta INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_users_best_score ON users(best_score DESC, best_lines DESC);
    CREATE INDEX IF NOT EXISTS idx_users_mmr ON users(mmr DESC, ranked_wins DESC);
  `);

  const userCols = db.prepare('PRAGMA table_info(users)').all();
  if (!userCols.some((c) => c.name === 'auth_provider')) {
    db.exec("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'telegram';");
  }
  if (!userCols.some((c) => c.name === 'is_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;');
  }
  if (!userCols.some((c) => c.name === 'is_banned')) {
    db.exec('ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0;');
  }

  for (const adminTgId of adminTelegramIds) {
    db.prepare('UPDATE users SET is_admin = 1 WHERE telegram_id = ?').run(adminTgId);
  }

  const matchCols = db.prepare('PRAGMA table_info(matches)').all();
  if (!matchCols.some((c) => c.name === 'rules')) {
    db.exec("ALTER TABLE matches ADD COLUMN rules TEXT NOT NULL DEFAULT 'race';");
  }

  function publicUser(row) {
    if (!row) return null;
    const rawExtId = String(row.telegram_id || '');
    const provider =
      row.auth_provider === 'vibe' || rawExtId.startsWith('vibe:') ? 'vibe' : 'telegram';
    const cleanExtId = provider === 'vibe' ? rawExtId.replace(/^vibe:/, '') : rawExtId;
    const displayName = (row.nickname && row.nickname.trim()) || row.tg_name;
    return {
      id: row.id,
      provider,
      telegramId: provider === 'telegram' ? cleanExtId : null,
      vibeId: provider === 'vibe' ? cleanExtId : null,
      username: row.username || null,
      tgName: row.tg_name,
      nickname: row.nickname || null,
      displayName,
      avatarUrl: row.avatar_url || null,
      bestScore: row.best_score,
      bestLevel: row.best_level,
      bestLines: row.best_lines,
      bestUpdatedAt: row.best_updated_at,
      mmr: row.mmr,
      rankedGames: row.ranked_games,
      rankedWins: row.ranked_wins,
      rankedLosses: row.ranked_losses,
      isAdmin: Boolean(row.is_admin) || adminTelegramIds.has(rawExtId),
      isBanned: Boolean(row.is_banned)
    };
  }

  function getUserById(id) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
  }

  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + 90 * 24 * 60 * 60 * 1000; // 90 days
    db.prepare(
      'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
    ).run(token, userId, now, expiresAt);
    return token;
  }

  function getUserByToken(token) {
    if (!token) return null;
    const now = Date.now();
    return (
      db
        .prepare(
          `SELECT u.* FROM sessions s
           JOIN users u ON u.id = s.user_id
           WHERE s.token = ? AND s.expires_at > ?`
        )
        .get(token, now) || null
    );
  }

  function upsertTelegramUser({ id, username, first_name, last_name, photo_url }) {
    const telegramId = String(id);
    const autoAdmin = adminTelegramIds.has(telegramId) ? 1 : 0;
    const tgName =
      [first_name, last_name].filter(Boolean).join(' ').trim() ||
      (username ? `@${username}` : `Игрок #${telegramId.slice(-4)}`);
    const existing = db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(telegramId);

    if (existing) {
      const nextAdmin = existing.is_admin || autoAdmin ? 1 : 0;
      db.prepare(
        `UPDATE users SET username = ?, tg_name = ?, avatar_url = ?, is_admin = ? WHERE id = ?`
      ).run(username || null, tgName, photo_url || existing.avatar_url || null, nextAdmin, existing.id);
      return getUserById(existing.id);
    }

    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO users (telegram_id, auth_provider, username, tg_name, avatar_url, is_admin, created_at)
         VALUES (?, 'telegram', ?, ?, ?, ?, ?)`
      )
      .run(telegramId, username || null, tgName, photo_url || null, autoAdmin, now);
    return getUserById(res.lastInsertRowid);
  }

  function upsertVibeUser({ id, username, first_name, last_name, photo_url }) {
    const cleanId = String(id);
    const storageKey = `vibe:${cleanId}`;
    const profileName =
      [first_name, last_name].filter(Boolean).join(' ').trim() ||
      (username ? `@${username}` : `Vibe #${cleanId.slice(0, 4)}`);
    const existing = db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(storageKey);

    if (existing) {
      db.prepare(
        `UPDATE users SET auth_provider = 'vibe', username = ?, tg_name = ?, avatar_url = ? WHERE id = ?`
      ).run(username || null, profileName, photo_url || existing.avatar_url || null, existing.id);
      return getUserById(existing.id);
    }

    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO users (telegram_id, auth_provider, username, tg_name, avatar_url, created_at)
         VALUES (?, 'vibe', ?, ?, ?, ?)`
      )
      .run(storageKey, username || null, profileName, photo_url || null, now);
    return getUserById(res.lastInsertRowid);
  }

  function updateNickname(userId, rawNickname) {
    const clean = String(rawNickname || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20);
    const val = clean.length >= 2 ? clean : null;
    db.prepare('UPDATE users SET nickname = ? WHERE id = ?').run(val, userId);
    return publicUser(getUserById(userId));
  }

  function createTelegramAuthCode() {
    const code = crypto.randomBytes(10).toString('hex');
    const now = Date.now();
    const expiresAt = now + 10 * 60 * 1000;
    db.prepare(
      `INSERT INTO telegram_auth_codes (code, status, created_at, expires_at)
       VALUES (?, 'pending', ?, ?)`
    ).run(code, now, expiresAt);
    return { code, expiresAt };
  }

  function approveTelegramAuthCode(code, tgUser) {
    const now = Date.now();
    const row = db
      .prepare('SELECT * FROM telegram_auth_codes WHERE code = ? AND expires_at > ?')
      .get(code, now);
    if (!row || row.status !== 'pending') return false;

    const user = upsertTelegramUser(tgUser);
    const sessionToken = createSession(user.id);
    db.prepare(
      `UPDATE telegram_auth_codes
       SET status = 'approved', user_id = ?, session_token = ?
       WHERE code = ?`
    ).run(user.id, sessionToken, code);
    return true;
  }

  function pollTelegramAuthCode(code) {
    const now = Date.now();
    const row = db.prepare('SELECT * FROM telegram_auth_codes WHERE code = ?').get(code);
    if (!row) return { status: 'not_found' };
    if (row.expires_at <= now) return { status: 'expired' };
    if (row.status === 'pending') return { status: 'pending' };

    const user = getUserById(row.user_id);
    db.prepare('DELETE FROM telegram_auth_codes WHERE code = ?').run(code);
    return {
      status: 'approved',
      token: row.session_token,
      user: publicUser(user)
    };
  }

  function createVibeAuthCode() {
    const code = crypto.randomBytes(4).toString('hex');
    const dbKey = `vibe_${code}`;
    const now = Date.now();
    const expiresAt = now + 10 * 60 * 1000;
    db.prepare(
      `INSERT INTO telegram_auth_codes (code, status, created_at, expires_at)
       VALUES (?, 'pending', ?, ?)`
    ).run(dbKey, now, expiresAt);
    return { code, expiresAt };
  }

  function approveVibeAuthCode(rawCode, vibeUser) {
    const clean = String(rawCode || '').trim().toLowerCase();
    if (!clean) return false;
    const dbKey = `vibe_${clean}`;
    const now = Date.now();
    const row = db
      .prepare('SELECT * FROM telegram_auth_codes WHERE code = ? AND expires_at > ?')
      .get(dbKey, now);
    if (!row || row.status !== 'pending') return false;

    const user = upsertVibeUser(vibeUser);
    const sessionToken = createSession(user.id);
    db.prepare(
      `UPDATE telegram_auth_codes
       SET status = 'approved', user_id = ?, session_token = ?
       WHERE code = ?`
    ).run(user.id, sessionToken, dbKey);
    return true;
  }

  function pollVibeAuthCode(rawCode) {
    const clean = String(rawCode || '').trim().toLowerCase();
    if (!clean) return { status: 'not_found' };
    return pollTelegramAuthCode(`vibe_${clean}`);
  }
  /**
   * 1 player = 1 highest score in global records leaderboard, with basic plausibility guard.
   */
  function submitBestRecord(userId, { score, level = 0, lines = 0, durationMs = null }) {
    const s = Math.max(0, Math.floor(Number(score) || 0));
    const lv = Math.max(0, Math.floor(Number(level) || 0));
    const ln = Math.max(0, Math.floor(Number(lines) || 0));

    // Basic plausibility checks against trivial curl/WS spoofing
    if (s > 9_999_999 || ln > 20_000 || lv > 2_000) {
      throw new Error('Недопустимое значение счёта');
    }
    if (s > computeMaxPlausibleScore(ln)) {
      throw new Error('Некорректное соотношение очков и линий');
    }
    if (durationMs !== null && Number(durationMs) > 0 && s > 5000 && Number(durationMs) < 5000) {
      throw new Error('Слишком короткая партия для такого счёта');
    }

    const existing = getUserById(userId);
    if (!existing) throw new Error('Пользователь не найден');

    let updated = false;
    if (s > existing.best_score || (s === existing.best_score && s > 0 && ln > existing.best_lines)) {
      db.prepare(
        `UPDATE users
         SET best_score = ?, best_level = ?, best_lines = ?, best_updated_at = ?
         WHERE id = ?`
      ).run(s, lv, ln, Date.now(), userId);
      updated = true;
    }

    return {
      updated,
      user: publicUser(getUserById(userId))
    };
  }

  function getRecordsLeaderboard(limit = 10, viewerUserId = null) {
    const cap = Math.min(50, Math.max(1, Number(limit) || 10));
    const rows = db
      .prepare(
        `SELECT * FROM users
         WHERE best_score > 0 AND is_banned = 0
         ORDER BY best_score DESC, best_lines DESC, best_updated_at ASC
         LIMIT ?`
      )
      .all(cap);

    const top = rows.map((row, idx) => ({
      rank: idx + 1,
      id: row.id,
      displayName: (row.nickname && row.nickname.trim()) || row.tg_name,
      score: row.best_score,
      level: row.best_level,
      lines: row.best_lines,
      date: row.best_updated_at || row.created_at
    }));

    let me = null;
    if (viewerUserId) {
      const user = getUserById(viewerUserId);
      if (user && user.best_score > 0 && !user.is_banned) {
        const ahead = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM users
             WHERE is_banned = 0 AND (
               best_score > ?
               OR (best_score = ? AND best_lines > ?)
               OR (best_score = ? AND best_lines = ? AND best_updated_at < ?)
             )`
          )
          .get(
            user.best_score,
            user.best_score,
            user.best_lines,
            user.best_score,
            user.best_lines,
            user.best_updated_at
          );
        me = {
          rank: (ahead?.cnt || 0) + 1,
          id: user.id,
          displayName: (user.nickname && user.nickname.trim()) || user.tg_name,
          score: user.best_score,
          level: user.best_level,
          lines: user.best_lines,
          date: user.best_updated_at
        };
      }
    }

    return { top, me };
  }

  function getRankedLeaderboard(limit = 10, viewerUserId = null) {
    const cap = Math.min(50, Math.max(1, Number(limit) || 10));
    const rows = db
      .prepare(
        `SELECT * FROM users
         WHERE is_banned = 0
         ORDER BY mmr DESC, ranked_wins DESC, best_score DESC
         LIMIT ?`
      )
      .all(cap);

    const top = rows.map((row, idx) => ({
      rank: idx + 1,
      id: row.id,
      displayName: (row.nickname && row.nickname.trim()) || row.tg_name,
      mmr: row.mmr,
      wins: row.ranked_wins,
      losses: row.ranked_losses,
      games: row.ranked_games
    }));

    let me = null;
    if (viewerUserId) {
      const user = getUserById(viewerUserId);
      if (user && !user.is_banned) {
        const ahead = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM users
             WHERE is_banned = 0 AND (
               mmr > ?
               OR (mmr = ? AND ranked_wins > ?)
               OR (mmr = ? AND ranked_wins = ? AND id < ?)
             )`
          )
          .get(user.mmr, user.mmr, user.ranked_wins, user.mmr, user.ranked_wins, user.id);
        me = {
          rank: (ahead?.cnt || 0) + 1,
          id: user.id,
          displayName: (user.nickname && user.nickname.trim()) || user.tg_name,
          mmr: user.mmr,
          wins: user.ranked_wins,
          losses: user.ranked_losses,
          games: user.ranked_games
        };
      }
    }

    return { top, me };
  }

  /**
   * Records a finished 1v1 duel. Updates Elo MMR ONLY when kind === 'ranked'.
   * Also updates personal best_score if a player achieved a new high score during the duel!
   */
  function recordDuelMatch({
    kind,
    rules = 'race',
    roomCode = null,
    p1,
    p2,
    winnerUserId = null,
    reason = 'normal'
  }) {
    const u1 = getUserById(p1.userId);
    const u2 = getUserById(p2.userId);
    if (!u1 || !u2) return { delta1: 0, delta2: 0, u1: null, u2: null };

    // Update best_score if beaten during a duel
    if (p1.score > u1.best_score) {
      try {
        submitBestRecord(u1.id, { score: p1.score, level: p1.level || 0, lines: p1.lines || 0 });
      } catch {
        // Ignore implausible duel score for global records
      }
    }
    if (p2.score > u2.best_score) {
      try {
        submitBestRecord(u2.id, { score: p2.score, level: p2.level || 0, lines: p2.lines || 0 });
      } catch {
        // Ignore implausible duel score for global records
      }
    }

    let delta1 = 0;
    let delta2 = 0;

    if (kind === 'ranked') {
      const outcomeA =
        winnerUserId === null ? 0.5 : winnerUserId === u1.id ? 1 : 0;
      const elo = calculateEloUpdate({
        mmrA: u1.mmr,
        gamesA: u1.ranked_games,
        mmrB: u2.mmr,
        gamesB: u2.ranked_games,
        outcomeA
      });
      delta1 = elo.deltaA;
      delta2 = elo.deltaB;

      db.prepare(
        `UPDATE users
         SET mmr = ?, ranked_games = ranked_games + 1,
             ranked_wins = ranked_wins + ?, ranked_losses = ranked_losses + ?
         WHERE id = ?`
      ).run(
        elo.nextA,
        winnerUserId === u1.id ? 1 : 0,
        winnerUserId === u2.id ? 1 : 0,
        u1.id
      );

      db.prepare(
        `UPDATE users
         SET mmr = ?, ranked_games = ranked_games + 1,
             ranked_wins = ranked_wins + ?, ranked_losses = ranked_losses + ?
         WHERE id = ?`
      ).run(
        elo.nextB,
        winnerUserId === u2.id ? 1 : 0,
        winnerUserId === u1.id ? 1 : 0,
        u2.id
      );
    }

    const cleanRules = rules === 'attack' ? 'attack' : 'race';
    db.prepare(
      `INSERT INTO matches (
        kind, rules, room_code, p1_id, p2_id, winner_id,
        p1_score, p2_score, p1_lines, p2_lines,
        p1_mmr_delta, p2_mmr_delta, reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      kind,
      cleanRules,
      roomCode,
      u1.id,
      u2.id,
      winnerUserId,
      p1.score || 0,
      p2.score || 0,
      p1.lines || 0,
      p2.lines || 0,
      delta1,
      delta2,
      reason,
      Date.now()
    );

    return {
      delta1,
      delta2,
      u1: publicUser(getUserById(u1.id)),
      u2: publicUser(getUserById(u2.id))
    };
  }

  function getUserPublicProfile(targetUserId) {
    const id = Math.floor(Number(targetUserId) || 0);
    if (id <= 0) return null;
    const user = getUserById(id);
    if (!user) return null;

    const pub = publicUser(user);

    let recordsRank = null;
    if (user.best_score > 0) {
      const recAhead = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM users
           WHERE best_score > ?
              OR (best_score = ? AND best_lines > ?)
              OR (best_score = ? AND best_lines = ? AND best_updated_at < ?)`
        )
        .get(
          user.best_score,
          user.best_score,
          user.best_lines,
          user.best_score,
          user.best_lines,
          user.best_updated_at
        );
      recordsRank = (recAhead?.cnt || 0) + 1;
    }

    const rankAhead = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users
         WHERE mmr > ?
            OR (mmr = ? AND ranked_wins > ?)
            OR (mmr = ? AND ranked_wins = ? AND id < ?)`
      )
      .get(user.mmr, user.mmr, user.ranked_wins, user.mmr, user.ranked_wins, user.id);
    const rankedRank = (rankAhead?.cnt || 0) + 1;

    const matchRows = db
      .prepare(
        `SELECT m.*,
                u1.nickname AS p1_nickname, u1.tg_name AS p1_tg_name,
                u2.nickname AS p2_nickname, u2.tg_name AS p2_tg_name
         FROM matches m
         JOIN users u1 ON u1.id = m.p1_id
         JOIN users u2 ON u2.id = m.p2_id
         WHERE m.p1_id = ? OR m.p2_id = ?
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 5`
      )
      .all(user.id, user.id);

    const recentMatches = matchRows.map((m) => {
      const isP1 = m.p1_id === user.id;
      const oppId = isP1 ? m.p2_id : m.p1_id;
      const oppNick = isP1 ? m.p2_nickname : m.p1_nickname;
      const oppTg = isP1 ? m.p2_tg_name : m.p1_tg_name;
      const oppName = (oppNick && oppNick.trim()) || oppTg || 'Соперник';
      const outcome =
        m.winner_id === null ? 'draw' : m.winner_id === user.id ? 'win' : 'loss';
      return {
        id: m.id,
        kind: m.kind,
        rules: m.rules === 'attack' ? 'attack' : 'race',
        outcome,
        yourScore: isP1 ? m.p1_score : m.p2_score,
        yourLines: isP1 ? m.p1_lines : m.p2_lines,
        opponentScore: isP1 ? m.p2_score : m.p1_score,
        opponentLines: isP1 ? m.p2_lines : m.p1_lines,
        mmrDelta: isP1 ? m.p1_mmr_delta : m.p2_mmr_delta,
        opponent: {
          id: oppId,
          displayName: oppName
        },
        reason: m.reason || 'normal',
        createdAt: m.created_at
      };
    });

    const winRate =
      user.ranked_games > 0 ? Math.round((user.ranked_wins / user.ranked_games) * 100) : 0;

    return {
      id: pub.id,
      displayName: pub.displayName,
      bestScore: pub.bestScore,
      bestLevel: pub.bestLevel,
      bestLines: pub.bestLines,
      bestUpdatedAt: pub.bestUpdatedAt,
      recordsRank,
      mmr: pub.mmr,
      rankedRank,
      rankedGames: pub.rankedGames,
      rankedWins: pub.rankedWins,
      rankedLosses: pub.rankedLosses,
      winRate,
      recentMatches
    };
  }

  function formatAdminUser(row, activeSessionsCount = 0) {
    if (!row) return null;
    const pub = publicUser(row);
    const isOwner = adminTelegramIds.has(String(row.telegram_id || ''));
    return {
      ...pub,
      isOwner,
      activeSessions: activeSessionsCount,
      createdAt: row.created_at
    };
  }

  function getAdminOverviewData() {
    const now = Date.now();
    const sessionCounts = new Map(
      db
        .prepare(
          'SELECT user_id, COUNT(*) AS cnt FROM sessions WHERE expires_at > ? GROUP BY user_id'
        )
        .all(now)
        .map((r) => [r.user_id, Number(r.cnt) || 0])
    );

    const users = db
      .prepare('SELECT * FROM users ORDER BY id ASC')
      .all()
      .map((row) => formatAdminUser(row, sessionCounts.get(row.id) || 0));

    const matchStats = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN kind = 'ranked' THEN 1 ELSE 0 END) AS ranked,
           SUM(CASE WHEN kind = 'room' THEN 1 ELSE 0 END) AS room
         FROM matches`
      )
      .get();

    const recentMatches = db
      .prepare(
        `SELECT m.*,
                u1.nickname AS p1_nickname, u1.tg_name AS p1_tg_name,
                u2.nickname AS p2_nickname, u2.tg_name AS p2_tg_name
         FROM matches m
         JOIN users u1 ON u1.id = m.p1_id
         JOIN users u2 ON u2.id = m.p2_id
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT 15`
      )
      .all()
      .map((m) => ({
        id: m.id,
        kind: m.kind,
        rules: m.rules === 'attack' ? 'attack' : 'race',
        p1: {
          id: m.p1_id,
          displayName: (m.p1_nickname && m.p1_nickname.trim()) || m.p1_tg_name,
          score: m.p1_score,
          lines: m.p1_lines,
          mmrDelta: m.p1_mmr_delta
        },
        p2: {
          id: m.p2_id,
          displayName: (m.p2_nickname && m.p2_nickname.trim()) || m.p2_tg_name,
          score: m.p2_score,
          lines: m.p2_lines,
          mmrDelta: m.p2_mmr_delta
        },
        winnerId: m.winner_id,
        reason: m.reason || 'normal',
        createdAt: m.created_at
      }));

    let activeSessions = 0;
    for (const c of sessionCounts.values()) activeSessions += c;

    return {
      stats: {
        totalUsers: users.length,
        bannedUsers: users.filter((u) => u.isBanned).length,
        adminUsers: users.filter((u) => u.isAdmin).length,
        activeSessions,
        totalMatches: Number(matchStats?.total) || 0,
        rankedMatches: Number(matchStats?.ranked) || 0,
        roomMatches: Number(matchStats?.room) || 0
      },
      users,
      recentMatches
    };
  }

  function adminUpdateUser(targetUserId, patch = {}, actorUserId = null) {
    const id = Math.floor(Number(targetUserId) || 0);
    const existing = getUserById(id);
    if (!existing) throw new Error('Игрок не найден');

    const isOwner = adminTelegramIds.has(String(existing.telegram_id || ''));
    const isSelf = actorUserId !== null && Number(actorUserId) === id;

    let nextNickname = existing.nickname;
    if (Object.prototype.hasOwnProperty.call(patch, 'nickname')) {
      const clean = String(patch.nickname || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 20);
      nextNickname = clean.length >= 2 ? clean : null;
    }

    let nextMmr = existing.mmr;
    if (Object.prototype.hasOwnProperty.call(patch, 'mmr') && patch.mmr !== null && patch.mmr !== '') {
      const parsedMmr = Math.round(Number(patch.mmr));
      if (!Number.isFinite(parsedMmr) || parsedMmr < 100 || parsedMmr > 5000) {
        throw new Error('MMR должен быть в диапазоне от 100 до 5000');
      }
      nextMmr = parsedMmr;
    }

    let nextBanned = existing.is_banned ? 1 : 0;
    if (Object.prototype.hasOwnProperty.call(patch, 'isBanned')) {
      if (patch.isBanned && (isSelf || isOwner)) {
        throw new Error('Нельзя заблокировать владельца или собственный аккаунт');
      }
      nextBanned = patch.isBanned ? 1 : 0;
    }

    let nextAdmin = existing.is_admin ? 1 : 0;
    if (Object.prototype.hasOwnProperty.call(patch, 'isAdmin')) {
      if (!patch.isAdmin && (isSelf || isOwner)) {
        throw new Error('Нельзя снять права администратора у владельца или у себя');
      }
      nextAdmin = patch.isAdmin || isOwner ? 1 : 0;
    }

    db.prepare(
      `UPDATE users
       SET nickname = ?, mmr = ?, is_banned = ?, is_admin = ?
       WHERE id = ?`
    ).run(nextNickname, nextMmr, nextBanned, nextAdmin, id);

    if (nextBanned === 1) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    }

    const activeCnt =
      db
        .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ? AND expires_at > ?')
        .get(id, Date.now())?.cnt || 0;
    return formatAdminUser(getUserById(id), activeCnt);
  }

  function adminResetUserCompetitive(targetUserId) {
    const id = Math.floor(Number(targetUserId) || 0);
    const existing = getUserById(id);
    if (!existing) throw new Error('Игрок не найден');

    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare(
        `UPDATE users
         SET mmr = ?, ranked_games = 0, ranked_wins = 0, ranked_losses = 0
         WHERE id = ?`
      ).run(INITIAL_MMR, id);
      const del = db.prepare('DELETE FROM matches WHERE p1_id = ? OR p2_id = ?').run(id, id);
      db.exec('COMMIT;');
      return {
        user: formatAdminUser(getUserById(id), 0),
        deletedMatches: Number(del.changes) || 0
      };
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  function adminResetUserRecord(targetUserId) {
    const id = Math.floor(Number(targetUserId) || 0);
    const existing = getUserById(id);
    if (!existing) throw new Error('Игрок не найден');

    db.prepare(
      `UPDATE users
       SET best_score = 0, best_level = 0, best_lines = 0, best_updated_at = 0
       WHERE id = ?`
    ).run(id);
    return formatAdminUser(getUserById(id), 0);
  }

  function adminDeleteUser(targetUserId, actorUserId = null) {
    const id = Math.floor(Number(targetUserId) || 0);
    const existing = getUserById(id);
    if (!existing) throw new Error('Игрок не найден');

    const isOwner = adminTelegramIds.has(String(existing.telegram_id || ''));
    const isSelf = actorUserId !== null && Number(actorUserId) === id;
    if (isSelf || isOwner) {
      throw new Error('Нельзя удалить владельца или собственный аккаунт');
    }

    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare('DELETE FROM matches WHERE p1_id = ? OR p2_id = ?').run(id, id);
      db.prepare('DELETE FROM telegram_auth_codes WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      db.exec('COMMIT;');
      return { deletedId: id };
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  function adminResetAllCompetitive() {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const uRes = db
        .prepare(
          `UPDATE users
           SET mmr = ?, ranked_games = 0, ranked_wins = 0, ranked_losses = 0`
        )
        .run(INITIAL_MMR);
      const mRes = db.prepare('DELETE FROM matches').run();
      db.prepare("DELETE FROM sqlite_sequence WHERE name = 'matches'").run();
      db.exec('COMMIT;');
      return {
        resetUsers: Number(uRes.changes) || 0,
        deletedMatches: Number(mRes.changes) || 0
      };
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }

  function pruneExpired(now = Date.now()) {
    const authRes = db
      .prepare('DELETE FROM telegram_auth_codes WHERE expires_at <= ?')
      .run(now);
    const sessRes = db
      .prepare('DELETE FROM sessions WHERE expires_at <= ?')
      .run(now);
    return {
      prunedAuthCodes: Number(authRes.changes || 0),
      prunedSessions: Number(sessRes.changes || 0)
    };
  }

  pruneExpired();
  const bot = createBotRepository(db);

  return {
    db,
    bot,
    publicUser,
    getUserById,
    createSession,
    getUserByToken,
    upsertTelegramUser,
    upsertVibeUser,
    updateNickname,
    createTelegramAuthCode,
    approveTelegramAuthCode,
    pollTelegramAuthCode,
    createVibeAuthCode,
    approveVibeAuthCode,
    pollVibeAuthCode,
    submitBestRecord,
    getRecordsLeaderboard,
    getRankedLeaderboard,
    recordDuelMatch,
    getUserPublicProfile,
    getAdminOverviewData,
    adminUpdateUser,
    adminResetUserCompetitive,
    adminResetUserRecord,
    adminDeleteUser,
    adminResetAllCompetitive,
    pruneExpired
  };
}
