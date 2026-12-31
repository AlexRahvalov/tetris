import { normalizeDuelRules } from '../../shared/utils.js';
import { INITIAL_MMR } from '../elo.js';

export function createAdminQueries({ db, publicUser, getUserById, adminTelegramIds }) {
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
        rules: normalizeDuelRules(m.rules),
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
    if (
      Object.prototype.hasOwnProperty.call(patch, 'mmr') &&
      patch.mmr !== null &&
      patch.mmr !== ''
    ) {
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

  return {
    getAdminOverviewData,
    adminUpdateUser,
    adminResetUserCompetitive,
    adminResetUserRecord,
    adminDeleteUser,
    adminResetAllCompetitive
  };
}
