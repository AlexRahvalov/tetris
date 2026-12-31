import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INITIAL_MMR, calculateBotDuelEloUpdate, calculateEloUpdate } from './elo.js';
import { computeMaxPlausibleScore } from '../shared/tetris-core.js';
import { resolveRankTier } from '../shared/ranks.js';
import { normalizeDuelRules } from '../shared/utils.js';
import { createBotRepository } from '../bot/index.js';
import { initCoreSchema } from './db/schema.js';
import { createAdminQueries } from './db/admin-queries.js';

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

  initCoreSchema(db, dbPath, adminTelegramIds);

  function computeSummaryMmr(raceMmr, raceGames, attackMmr, attackGames) {
    if (raceGames > 0 && attackGames > 0) return Math.max(raceMmr, attackMmr);
    if (raceGames > 0) return raceMmr;
    if (attackGames > 0) return attackMmr;
    if (raceMmr !== INITIAL_MMR && attackMmr === INITIAL_MMR) return raceMmr;
    if (attackMmr !== INITIAL_MMR && raceMmr === INITIAL_MMR) return attackMmr;
    return Math.max(raceMmr, attackMmr);
  }

  function publicUser(row) {
    if (!row) return null;
    const rawExtId = String(row.telegram_id || '');
    const provider =
      row.auth_provider === 'vibe' || rawExtId.startsWith('vibe:') ? 'vibe' : 'telegram';
    const cleanExtId = provider === 'vibe' ? rawExtId.replace(/^vibe:/, '') : rawExtId;
    const displayName = (row.nickname && row.nickname.trim()) || row.tg_name;
    const raceMmr = row.race_mmr ?? row.mmr ?? INITIAL_MMR;
    const raceGames = row.race_games ?? 0;
    const raceWins = row.race_wins ?? 0;
    const raceLosses = row.race_losses ?? 0;
    const attackMmr = row.attack_mmr ?? INITIAL_MMR;
    const attackGames = row.attack_games ?? 0;
    const attackWins = row.attack_wins ?? 0;
    const attackLosses = row.attack_losses ?? 0;
    const summaryMmr = row.mmr ?? computeSummaryMmr(raceMmr, raceGames, attackMmr, attackGames);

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
      mmr: summaryMmr,
      rank: resolveRankTier(summaryMmr),
      rankedGames: row.ranked_games,
      rankedWins: row.ranked_wins,
      rankedLosses: row.ranked_losses,
      raceMmr,
      raceGames,
      raceWins,
      raceLosses,
      raceRank: resolveRankTier(raceMmr),
      attackMmr,
      attackGames,
      attackWins,
      attackLosses,
      attackRank: resolveRankTier(attackMmr),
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
    const expiresAt = now + 90 * 24 * 60 * 60 * 1000;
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

  function submitBestRecord(userId, { score, level = 0, lines = 0, durationMs = null }) {
    const s = Math.max(0, Math.floor(Number(score) || 0));
    const lv = Math.max(0, Math.floor(Number(level) || 0));
    const ln = Math.max(0, Math.floor(Number(lines) || 0));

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
    if (
      s > existing.best_score ||
      (s === existing.best_score && s > 0 && ln > existing.best_lines)
    ) {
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

  function getRankedLeaderboard(limit = 10, viewerUserId = null, rawRules = 'race') {
    const cleanRules = normalizeDuelRules(rawRules);
    const isAttack = cleanRules === 'attack';
    const mmrCol = isAttack ? 'attack_mmr' : 'race_mmr';
    const winsCol = isAttack ? 'attack_wins' : 'race_wins';
    const lossesCol = isAttack ? 'attack_losses' : 'race_losses';
    const gamesCol = isAttack ? 'attack_games' : 'race_games';

    const cap = Math.min(50, Math.max(1, Number(limit) || 10));
    const rows = db
      .prepare(
        `SELECT * FROM users
         WHERE is_banned = 0
         ORDER BY ${mmrCol} DESC, ${winsCol} DESC, best_score DESC
         LIMIT ?`
      )
      .all(cap);

    const top = rows.map((row, idx) => {
      const modeMmr = row[mmrCol] ?? INITIAL_MMR;
      return {
        rank: idx + 1,
        id: row.id,
        displayName: (row.nickname && row.nickname.trim()) || row.tg_name,
        rules: cleanRules,
        mmr: modeMmr,
        rankTier: resolveRankTier(modeMmr),
        wins: row[winsCol] ?? 0,
        losses: row[lossesCol] ?? 0,
        games: row[gamesCol] ?? 0
      };
    });

    let me = null;
    if (viewerUserId) {
      const user = getUserById(viewerUserId);
      if (user && !user.is_banned) {
        const myMmr = user[mmrCol] ?? INITIAL_MMR;
        const myWins = user[winsCol] ?? 0;
        const ahead = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM users
             WHERE is_banned = 0 AND (
               ${mmrCol} > ?
               OR (${mmrCol} = ? AND ${winsCol} > ?)
               OR (${mmrCol} = ? AND ${winsCol} = ? AND id < ?)
             )`
          )
          .get(myMmr, myMmr, myWins, myMmr, myWins, user.id);
        me = {
          rank: (ahead?.cnt || 0) + 1,
          id: user.id,
          displayName: (user.nickname && user.nickname.trim()) || user.tg_name,
          rules: cleanRules,
          mmr: myMmr,
          rankTier: resolveRankTier(myMmr),
          wins: myWins,
          losses: user[lossesCol] ?? 0,
          games: user[gamesCol] ?? 0
        };
      }
    }

    return { rules: cleanRules, top, me };
  }

  function applyUserModeEloResult(userRow, cleanRules, nextModeMmr, won, lost) {
    const isAttack = cleanRules === 'attack';
    const nextRaceMmr = isAttack ? userRow.race_mmr : nextModeMmr;
    const nextRaceGames = isAttack ? userRow.race_games : userRow.race_games + 1;
    const nextRaceWins = isAttack ? userRow.race_wins : userRow.race_wins + (won ? 1 : 0);
    const nextRaceLosses = isAttack ? userRow.race_losses : userRow.race_losses + (lost ? 1 : 0);

    const nextAttackMmr = isAttack ? nextModeMmr : userRow.attack_mmr;
    const nextAttackGames = isAttack ? userRow.attack_games + 1 : userRow.attack_games;
    const nextAttackWins = isAttack ? userRow.attack_wins + (won ? 1 : 0) : userRow.attack_wins;
    const nextAttackLosses = isAttack
      ? userRow.attack_losses + (lost ? 1 : 0)
      : userRow.attack_losses;

    const nextSummaryMmr = computeSummaryMmr(
      nextRaceMmr,
      nextRaceGames,
      nextAttackMmr,
      nextAttackGames
    );
    const nextRankedGames = nextRaceGames + nextAttackGames;
    const nextRankedWins = nextRaceWins + nextAttackWins;
    const nextRankedLosses = nextRaceLosses + nextAttackLosses;

    db.prepare(
      `UPDATE users
       SET mmr = ?, ranked_games = ?, ranked_wins = ?, ranked_losses = ?,
           race_mmr = ?, race_games = ?, race_wins = ?, race_losses = ?,
           attack_mmr = ?, attack_games = ?, attack_wins = ?, attack_losses = ?
       WHERE id = ?`
    ).run(
      nextSummaryMmr,
      nextRankedGames,
      nextRankedWins,
      nextRankedLosses,
      nextRaceMmr,
      nextRaceGames,
      nextRaceWins,
      nextRaceLosses,
      nextAttackMmr,
      nextAttackGames,
      nextAttackWins,
      nextAttackLosses,
      userRow.id
    );
  }

  function recordDuelMatch({
    kind,
    rules = 'race',
    roomCode = null,
    p1,
    p2,
    winnerUserId = null,
    reason = 'normal'
  }) {
    const cleanRules = normalizeDuelRules(rules);
    const isAttack = cleanRules === 'attack';
    const u1 = getUserById(p1.userId);
    const u2 = getUserById(p2.userId);
    if (!u1 || !u2) return { delta1: 0, delta2: 0, u1: null, u2: null };

    if (p1.score > u1.best_score) {
      try {
        submitBestRecord(u1.id, { score: p1.score, level: p1.level || 0, lines: p1.lines || 0 });
      } catch {
        // ignore implausible duel score
      }
    }
    if (p2.score > u2.best_score) {
      try {
        submitBestRecord(u2.id, { score: p2.score, level: p2.level || 0, lines: p2.lines || 0 });
      } catch {
        // ignore implausible duel score
      }
    }

    let delta1 = 0;
    let delta2 = 0;

    if (kind === 'ranked') {
      const outcomeA = winnerUserId === null ? 0.5 : winnerUserId === u1.id ? 1 : 0;
      const u1ModeMmr = isAttack ? u1.attack_mmr : u1.race_mmr;
      const u1ModeGames = isAttack ? u1.attack_games : u1.race_games;
      const u2ModeMmr = isAttack ? u2.attack_mmr : u2.race_mmr;
      const u2ModeGames = isAttack ? u2.attack_games : u2.race_games;

      const elo = calculateEloUpdate({
        mmrA: u1ModeMmr,
        gamesA: u1ModeGames,
        mmrB: u2ModeMmr,
        gamesB: u2ModeGames,
        outcomeA
      });
      delta1 = elo.deltaA;
      delta2 = elo.deltaB;

      applyUserModeEloResult(
        u1,
        cleanRules,
        elo.nextA,
        winnerUserId === u1.id,
        winnerUserId === u2.id
      );
      applyUserModeEloResult(
        u2,
        cleanRules,
        elo.nextB,
        winnerUserId === u2.id,
        winnerUserId === u1.id
      );
    }

    db.prepare(
      `INSERT INTO matches (
        kind, rules, room_code, p1_id, p2_id, winner_id,
        p1_score, p2_score, p1_lines, p2_lines,
        p1_mmr_delta, p2_mmr_delta, reason, bot_name, bot_won, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`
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

  function recordBotDuelMatch({
    userId,
    rules = 'race',
    difficulty = 'match',
    botEffectiveMmr = INITIAL_MMR,
    botDisplayName = 'Бот',
    humanScore = 0,
    humanLines = 0,
    humanLevel = 0,
    botScore = 0,
    botLines = 0,
    humanWon = false,
    draw = false,
    reason = 'normal',
    persistHistory = true
  }) {
    const cleanRules = normalizeDuelRules(rules);
    const isAttack = cleanRules === 'attack';
    let userRow = getUserById(userId);
    if (!userRow) return { delta: 0, user: null };

    if (humanScore > userRow.best_score) {
      try {
        submitBestRecord(userRow.id, {
          score: humanScore,
          level: humanLevel || 0,
          lines: humanLines || 0
        });
        userRow = getUserById(userId);
      } catch {
        // ignore
      }
    }

    const modeMmr = isAttack ? userRow.attack_mmr : userRow.race_mmr;
    const modeGames = isAttack ? userRow.attack_games : userRow.race_games;
    const outcomePlayer = draw ? 0.5 : humanWon ? 1 : 0;

    let delta = 0;
    if (difficulty === 'match') {
      const elo = calculateBotDuelEloUpdate({
        playerMmr: modeMmr,
        playerGames: modeGames,
        botEffectiveMmr,
        difficulty,
        outcomePlayer
      });
      delta = elo.delta;
      applyUserModeEloResult(userRow, cleanRules, elo.nextMmr, !draw && humanWon, !draw && !humanWon);
    }

    if (persistHistory) {
      db.prepare(
        `INSERT INTO matches (
          kind, rules, room_code, p1_id, p2_id, winner_id,
          p1_score, p2_score, p1_lines, p2_lines,
          p1_mmr_delta, p2_mmr_delta, reason, bot_name, bot_won, created_at
        ) VALUES ('bot', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(
        cleanRules,
        userRow.id,
        userRow.id,
        !draw && humanWon ? userRow.id : null,
        humanScore || 0,
        botScore || 0,
        humanLines || 0,
        botLines || 0,
        delta,
        reason,
        botDisplayName || 'Бот',
        !draw && !humanWon ? 1 : 0,
        Date.now()
      );
    }

    return {
      delta,
      user: publicUser(getUserById(userRow.id))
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
      recordsRank = (recAhead?.cnt || 0) + 1;
    }

    const raceAhead = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users
         WHERE is_banned = 0 AND (
           race_mmr > ?
           OR (race_mmr = ? AND race_wins > ?)
           OR (race_mmr = ? AND race_wins = ? AND id < ?)
         )`
      )
      .get(user.race_mmr, user.race_mmr, user.race_wins, user.race_mmr, user.race_wins, user.id);
    const raceRankPos = (raceAhead?.cnt || 0) + 1;

    const attackAhead = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM users
         WHERE is_banned = 0 AND (
           attack_mmr > ?
           OR (attack_mmr = ? AND attack_wins > ?)
           OR (attack_mmr = ? AND attack_wins = ? AND id < ?)
         )`
      )
      .get(
        user.attack_mmr,
        user.attack_mmr,
        user.attack_wins,
        user.attack_mmr,
        user.attack_wins,
        user.id
      );
    const attackRankPos = (attackAhead?.cnt || 0) + 1;
    const rankedRank =
      user.attack_games > 0 && user.race_games === 0
        ? attackRankPos
        : Math.min(raceRankPos, user.attack_games > 0 ? attackRankPos : raceRankPos);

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
      const isBotMatch = Boolean(m.bot_name);
      if (isBotMatch) {
        const outcome = m.bot_won ? 'loss' : m.winner_id === user.id ? 'win' : 'draw';
        return {
          id: m.id,
          kind: m.kind,
          rules: normalizeDuelRules(m.rules),
          outcome,
          yourScore: m.p1_score,
          yourLines: m.p1_lines,
          opponentScore: m.p2_score,
          opponentLines: m.p2_lines,
          mmrDelta: m.p1_mmr_delta,
          opponent: {
            id: -1,
            isBot: true,
            displayName: m.bot_name
          },
          reason: m.reason || 'normal',
          createdAt: m.created_at
        };
      }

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
        rules: normalizeDuelRules(m.rules),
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
      rank: pub.rank,
      rankedRank,
      rankedGames: pub.rankedGames,
      rankedWins: pub.rankedWins,
      rankedLosses: pub.rankedLosses,
      winRate,
      raceMmr: pub.raceMmr,
      raceGames: pub.raceGames,
      raceWins: pub.raceWins,
      raceLosses: pub.raceLosses,
      raceRank: pub.raceRank,
      raceRankPos,
      attackMmr: pub.attackMmr,
      attackGames: pub.attackGames,
      attackWins: pub.attackWins,
      attackLosses: pub.attackLosses,
      attackRank: pub.attackRank,
      attackRankPos,
      recentMatches
    };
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
  const adminQueries = createAdminQueries({ db, publicUser, getUserById, adminTelegramIds });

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
    recordBotDuelMatch,
    getUserPublicProfile,
    ...adminQueries,
    pruneExpired
  };
}
