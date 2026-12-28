import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'tetris.db');

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT UNIQUE,
    username TEXT,
    display_name TEXT NOT NULL,
    avatar_url TEXT,
    is_guest INTEGER NOT NULL DEFAULT 0,
    rating INTEGER NOT NULL DEFAULT 1000,
    wins INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    best_score INTEGER NOT NULL DEFAULT 0,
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
    mode TEXT NOT NULL,
    player1_id INTEGER NOT NULL REFERENCES users(id),
    player2_id INTEGER NOT NULL REFERENCES users(id),
    winner_id INTEGER REFERENCES users(id),
    p1_score INTEGER NOT NULL DEFAULT 0,
    p2_score INTEGER NOT NULL DEFAULT 0,
    p1_lines INTEGER NOT NULL DEFAULT 0,
    p2_lines INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
`);

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username || null,
    displayName: row.display_name,
    isGuest: Boolean(row.is_guest),
    isTelegram: Boolean(row.telegram_id),
    rating: row.rating,
    wins: row.wins,
    losses: row.losses,
    bestScore: row.best_score
  };
}

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + 30 * 24 * 60 * 60 * 1000; // 30 days
  db.prepare(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  ).run(token, userId, now, expiresAt);
  return token;
}

export function getUserByToken(token) {
  if (!token) return null;
  const now = Date.now();
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(token, now);
  return row || null;
}

export function createGuestUser(rawName) {
  const clean = String(rawName || '')
    .trim()
    .slice(0, 20);
  const displayName = clean || `Игрок #${Math.floor(1000 + Math.random() * 9000)}`;
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO users (display_name, is_guest, created_at)
       VALUES (?, 1, ?)`
    )
    .run(displayName, now);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
  const token = createSession(user.id);
  return { user: publicUser(user), token };
}

export function upsertTelegramUser({ id, username, first_name, last_name, photo_url }) {
  const telegramId = String(id);
  const displayName =
    [first_name, last_name].filter(Boolean).join(' ').trim() ||
    username ||
    `TG #${telegramId.slice(-4)}`;
  const existing = db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(telegramId);

  if (existing) {
    db.prepare(
      `UPDATE users SET username = ?, display_name = ?, avatar_url = ?, is_guest = 0 WHERE id = ?`
    ).run(username || null, displayName, photo_url || null, existing.id);
    return db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
  }

  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO users (telegram_id, username, display_name, avatar_url, is_guest, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`
    )
    .run(telegramId, username || null, displayName, photo_url || null, now);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
}

export function createTelegramAuthCode() {
  const code = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const expiresAt = now + 10 * 60 * 1000; // 10 min
  db.prepare(
    `INSERT INTO telegram_auth_codes (code, status, created_at, expires_at)
     VALUES (?, 'pending', ?, ?)`
  ).run(code, now, expiresAt);
  return { code, expiresAt };
}

export function approveTelegramAuthCode(code, tgUser) {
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

export function pollTelegramAuthCode(code) {
  const now = Date.now();
  const row = db.prepare('SELECT * FROM telegram_auth_codes WHERE code = ?').get(code);
  if (!row) return { status: 'not_found' };
  if (row.expires_at <= now) return { status: 'expired' };
  if (row.status === 'pending') return { status: 'pending' };

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  // Consume the code once read
  db.prepare('DELETE FROM telegram_auth_codes WHERE code = ?').run(code);
  return {
    status: 'approved',
    token: row.session_token,
    user: publicUser(user)
  };
}

export function recordMatchResult({ mode, p1, p2, winnerUserId }) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO matches (mode, player1_id, player2_id, winner_id, p1_score, p2_score, p1_lines, p2_lines, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    mode,
    p1.userId,
    p2.userId,
    winnerUserId || null,
    p1.score || 0,
    p2.score || 0,
    p1.lines || 0,
    p2.lines || 0,
    now
  );

  // Update stats & simple Elo-like delta
  const updateScore = db.prepare('UPDATE users SET best_score = MAX(best_score, ?) WHERE id = ?');
  updateScore.run(p1.score || 0, p1.userId);
  updateScore.run(p2.score || 0, p2.userId);

  if (winnerUserId) {
    const loserId = winnerUserId === p1.userId ? p2.userId : p1.userId;
    db.prepare('UPDATE users SET wins = wins + 1, rating = rating + 20 WHERE id = ?').run(
      winnerUserId
    );
    db.prepare('UPDATE users SET losses = losses + 1, rating = MAX(100, rating - 15) WHERE id = ?').run(
      loserId
    );
  }
}

export function updateSoloBestScore(userId, score) {
  const s = Math.max(0, Math.floor(Number(score) || 0));
  db.prepare('UPDATE users SET best_score = MAX(best_score, ?) WHERE id = ?').run(s, userId);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  return publicUser(user);
}

export function getLeaderboard(limit = 20) {
  const rows = db
    .prepare(
      `SELECT id, username, display_name, telegram_id, is_guest, rating, wins, losses, best_score
       FROM users
       ORDER BY rating DESC, best_score DESC
       LIMIT ?`
    )
    .all(Math.min(50, Math.max(1, limit)));
  return rows.map(publicUser);
}
