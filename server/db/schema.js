import { INITIAL_MMR } from '../elo.js';

export function initCoreSchema(db, dbPath, adminTelegramIds) {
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
      race_mmr INTEGER NOT NULL DEFAULT ${INITIAL_MMR},
      race_games INTEGER NOT NULL DEFAULT 0,
      race_wins INTEGER NOT NULL DEFAULT 0,
      race_losses INTEGER NOT NULL DEFAULT 0,
      attack_mmr INTEGER NOT NULL DEFAULT ${INITIAL_MMR},
      attack_games INTEGER NOT NULL DEFAULT 0,
      attack_wins INTEGER NOT NULL DEFAULT 0,
      attack_losses INTEGER NOT NULL DEFAULT 0,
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
  const hasCol = (name) => userCols.some((c) => c.name === name);

  if (!hasCol('auth_provider')) {
    db.exec("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'telegram';");
  }
  if (!hasCol('is_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;');
  }
  if (!hasCol('is_banned')) {
    db.exec('ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0;');
  }

  let addedPerModeColumns = false;
  if (!hasCol('race_mmr')) {
    db.exec(`ALTER TABLE users ADD COLUMN race_mmr INTEGER NOT NULL DEFAULT ${INITIAL_MMR};`);
    addedPerModeColumns = true;
  }
  if (!hasCol('race_games')) {
    db.exec('ALTER TABLE users ADD COLUMN race_games INTEGER NOT NULL DEFAULT 0;');
  }
  if (!hasCol('race_wins')) {
    db.exec('ALTER TABLE users ADD COLUMN race_wins INTEGER NOT NULL DEFAULT 0;');
  }
  if (!hasCol('race_losses')) {
    db.exec('ALTER TABLE users ADD COLUMN race_losses INTEGER NOT NULL DEFAULT 0;');
  }
  if (!hasCol('attack_mmr')) {
    db.exec(`ALTER TABLE users ADD COLUMN attack_mmr INTEGER NOT NULL DEFAULT ${INITIAL_MMR};`);
  }
  if (!hasCol('attack_games')) {
    db.exec('ALTER TABLE users ADD COLUMN attack_games INTEGER NOT NULL DEFAULT 0;');
  }
  if (!hasCol('attack_wins')) {
    db.exec('ALTER TABLE users ADD COLUMN attack_wins INTEGER NOT NULL DEFAULT 0;');
  }
  if (!hasCol('attack_losses')) {
    db.exec('ALTER TABLE users ADD COLUMN attack_losses INTEGER NOT NULL DEFAULT 0;');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_race_mmr ON users(race_mmr DESC, race_wins DESC);
    CREATE INDEX IF NOT EXISTS idx_users_attack_mmr ON users(attack_mmr DESC, attack_wins DESC);
  `);

  const matchCols = db.prepare('PRAGMA table_info(matches)').all();
  if (!matchCols.some((c) => c.name === 'rules')) {
    db.exec("ALTER TABLE matches ADD COLUMN rules TEXT NOT NULL DEFAULT 'race';");
  }
  if (!matchCols.some((c) => c.name === 'bot_name')) {
    db.exec('ALTER TABLE matches ADD COLUMN bot_name TEXT DEFAULT NULL;');
  }
  if (!matchCols.some((c) => c.name === 'bot_won')) {
    db.exec('ALTER TABLE matches ADD COLUMN bot_won INTEGER NOT NULL DEFAULT 0;');
  }

  if (addedPerModeColumns) {
    // Migrate existing competitive rating into Race mode (all prior ranked games were Race)
    // while leaving Attack mode at clean 1000 MMR so players start Attack fairly
    db.prepare(
      `UPDATE users
       SET race_mmr = mmr,
           race_games = ranked_games,
           race_wins = ranked_wins,
           race_losses = ranked_losses
       WHERE ranked_games > 0 OR mmr != ?`
    ).run(INITIAL_MMR);
  }

  for (const adminTgId of adminTelegramIds) {
    db.prepare('UPDATE users SET is_admin = 1 WHERE telegram_id = ?').run(adminTgId);
  }
}
