import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { createDatabase } from './db.js';
import { verifyTelegramLoginWidget, verifyTelegramWebAppInitData } from './auth.js';
import { Matchmaker } from './matchmaker.js';
import {
  UPDATE_CHANNELS,
  fetchFreshGitHubReleases,
  selectBestRelease
} from '../shared/updater-core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createAppServer(options = {}) {
  const botToken = options.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  const botUsername = (options.botUsername ?? process.env.TELEGRAM_BOT_USERNAME ?? '').replace(
    /^@/,
    ''
  );
  const vibeBotToken = options.vibeBotToken ?? process.env.VIBE_BOT_TOKEN ?? '';
  const vibeBotUsername = (
    options.vibeBotUsername ??
    process.env.VIBE_BOT_USERNAME ??
    'my_supper_tetriss_bot'
  ).replace(/^@/, '');
  let vibeAppShortName = (
    options.vibeAppShortName ??
    process.env.VIBE_APP_SHORT_NAME ??
    'tetris'
  ).trim();
  let vibeAppListed = Boolean(options.vibeAppListed);
  const vibeWebhookSecret = vibeBotToken
    ? crypto.createHmac('sha256', 'vibe-webhook').update(vibeBotToken).digest('hex').slice(0, 24)
    : '';
  const publicOrigin = (
    options.publicOrigin ??
    process.env.PUBLIC_ORIGIN ??
    'https://tetris.rahvalov.by'
  ).replace(/\/+$/, '');
  const androidPackageName =
    options.androidPackageName ?? process.env.ANDROID_PACKAGE_NAME ?? 'com.alexrahvalov.tetris';
  const defaultCertSha256 =
    'DE:B7:FD:34:CA:C4:2A:95:08:9F:F4:DA:B0:02:38:9F:CF:26:C4:BF:2E:DE:C2:D2:9E:AA:4B:46:BD:B9:56:96';
  const certFingerprints = Array.from(
    new Set(
      (options.androidCertFingerprints ??
        process.env.ANDROID_CERT_SHA256 ??
        defaultCertSha256)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );

  const store =
    options.store ||
    createDatabase(options.dbPath, {
      adminTelegramIds: options.adminTelegramIds
    });
  const matchmaker = new Matchmaker({
    store,
    reconnectGraceMs: options.reconnectGraceMs ?? 15000,
    waitingRoomTtlMs: options.waitingRoomTtlMs ?? 5 * 60 * 1000,
    finishedRoomTtlMs: options.finishedRoomTtlMs ?? 2 * 60 * 1000,
    countdownMs: options.countdownMs ?? 3000,
    botSpeedScale: options.botSpeedScale ?? 1
  });

  const app = express();
  app.use(cors());
  app.use(express.json());

  function extractBearer(req) {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) return header.slice(7).trim();
    return null;
  }

  function requireUser(req, res) {
    const user = store.getUserByToken(extractBearer(req));
    if (!user) {
      res.status(401).json({ error: 'Требуется вход через Telegram' });
      return null;
    }
    if (user.is_banned) {
      res.status(403).json({ error: 'Аккаунт заблокирован администратором' });
      return null;
    }
    return user;
  }

  function requireAdmin(req, res) {
    const user = requireUser(req, res);
    if (!user) return null;
    const pub = store.publicUser(user);
    if (!pub?.isAdmin) {
      res.status(403).json({ error: 'Доступ разрешён только администратору' });
      return null;
    }
    return user;
  }

  // --- Android App Links Verification (/.well-known/assetlinks.json) ---
  app.get('/.well-known/assetlinks.json', (req, res) => {
    if (process.env.NODE_ENV === 'production') {
      console.log(
        `[assetlinks.json] ${req.ip} ua="${req.headers['user-agent'] || ''}"`
      );
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: androidPackageName,
          sha256_cert_fingerprints: certFingerprints
        }
      }
    ]);
  });

  const releaseFetcher = options.fetchReleases || (() => fetchFreshGitHubReleases());
  let cachedReleases = null;
  let cachedReleasesAt = 0;
  const RELEASE_CACHE_TTL_MS = 10_000;

  async function getLatestReleases(force = false) {
    const now = Date.now();
    if (!force && cachedReleases && now - cachedReleasesAt < RELEASE_CACHE_TTL_MS) {
      return cachedReleases;
    }
    const fresh = await releaseFetcher();
    cachedReleases = fresh;
    cachedReleasesAt = Date.now();
    return fresh;
  }

  // --- Health & Config ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      telegramConfigured: Boolean(botToken && botUsername),
      botUsername: botUsername || null,
      vibeConfigured: Boolean(vibeBotToken && vibeBotUsername),
      vibeBotUsername: vibeBotUsername || null,
      vibeAppShortName: vibeAppShortName || null,
      publicOrigin
    });
  });

  // --- App Update Resolver (Always resolves directly to the single newest SemVer release) ---
  app.get('/api/updates/check', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const currentVersion = String(req.query.current || '0.0.0').trim();
    const channel =
      req.query.channel === UPDATE_CHANNELS.PRERELEASE
        ? UPDATE_CHANNELS.PRERELEASE
        : UPDATE_CHANNELS.STABLE;
    const force = req.query.force === '1' || req.query.force === 'true';

    try {
      const releases = await getLatestReleases(force);
      const result = selectBestRelease(releases, currentVersion, channel);
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error: err?.message || 'Не удалось получить список релизов с GitHub'
      });
    }
  });

  // --- Auth & Profile ---
  app.get('/api/me', (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    res.json({ user: store.publicUser(user) });
  });

  app.post('/api/profile/nickname', (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const updated = store.updateNickname(user.id, req.body?.nickname);
    res.json({ user: updated });
  });

  app.post('/api/auth/telegram/start', (_req, res) => {
    if (!botToken || !botUsername) {
      return res.status(503).json({
        error: 'Telegram-бот не настроен на сервере'
      });
    }
    const { code, expiresAt } = store.createTelegramAuthCode();
    const deepLink = `https://t.me/${botUsername}?start=auth_${code}`;
    const tgLink = `tg://resolve?domain=${botUsername}&start=auth_${code}`;
    res.json({ code, deepLink, tgLink, botUsername, expiresAt });
  });

  app.get('/api/auth/telegram/poll', (req, res) => {
    const code = String(req.query.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Отсутствует код авторизации' });
    res.json(store.pollTelegramAuthCode(code));
  });

  app.post('/api/auth/telegram/widget', (req, res) => {
    if (!botToken) {
      return res.status(503).json({ error: 'Telegram-бот не настроен на сервере' });
    }
    const tgUser = verifyTelegramLoginWidget(req.body, botToken);
    if (!tgUser) {
      return res.status(401).json({ error: 'Неверная подпись Telegram Login Widget' });
    }
    const user = store.upsertTelegramUser(tgUser);
    const token = store.createSession(user.id);
    res.json({ user: store.publicUser(user), token });
  });

  app.post('/api/auth/telegram/webapp', (req, res) => {
    if (!botToken) {
      return res.status(503).json({ error: 'Telegram-бот не настроен на сервере' });
    }
    const tgUser = verifyTelegramWebAppInitData(req.body?.initData, botToken);
    if (!tgUser) {
      return res.status(401).json({ error: 'Неверная подпись Telegram Mini App' });
    }
    const user = store.upsertTelegramUser(tgUser);
    const token = store.createSession(user.id);
    res.json({ user: store.publicUser(user), token });
  });

  // --- [VIBE AUTH TEMPORARILY COMMENTED OUT] Vibe (invibe.world) Mini App & Bot Auth ---
  /*
  app.post('/api/auth/vibe/webapp', (req, res) => {
    if (!vibeBotToken) {
      return res.status(503).json({ error: 'Vibe-бот не настроен на сервере' });
    }
    const vibeUser = verifyTelegramWebAppInitData(req.body?.initData, vibeBotToken);
    if (!vibeUser) {
      return res.status(401).json({ error: 'Неверная подпись Vibe Mini App' });
    }
    const user = store.upsertVibeUser(vibeUser);
    const token = store.createSession(user.id);
    res.json({ user: store.publicUser(user), token });
  });

  app.post('/api/auth/vibe/start', (_req, res) => {
    if (!vibeBotToken || !vibeBotUsername) {
      return res.status(503).json({ error: 'Vibe-бот не настроен на сервере' });
    }
    const { code, expiresAt } = store.createVibeAuthCode();
    const command = `auth_${code}`;
    const slug = encodeURIComponent(vibeAppShortName || 'tetris');
    const profileUrl = `https://invibe.world/profile/${encodeURIComponent(vibeBotUsername)}`;
    const appUrl = `https://invibe.world/apps/${slug}`;
    const directLoginUrl = vibeAppListed
      ? `${appUrl}?startapp=login_${encodeURIComponent(code)}`
      : profileUrl;
    res.json({
      code,
      command,
      botUsername: vibeBotUsername,
      profileUrl,
      appUrl,
      vibeAppListed,
      directLoginUrl,
      expiresAt
    });
  });

  app.post('/api/auth/vibe/approve-webapp', (req, res) => {
    if (!vibeBotToken) {
      return res.status(503).json({ error: 'Vibe-бот не настроен на сервере' });
    }
    const vibeUser = verifyTelegramWebAppInitData(req.body?.initData, vibeBotToken);
    if (!vibeUser) {
      return res.status(401).json({ error: 'Неверная подпись Vibe Mini App' });
    }
    const code = String(req.body?.code || '').trim();
    const approved = code ? store.approveVibeAuthCode(code, vibeUser) : false;
    const user = store.upsertVibeUser(vibeUser);
    const token = store.createSession(user.id);
    res.json({ ok: true, approved, user: store.publicUser(user), token });
  });

  app.get('/api/auth/vibe/poll', (req, res) => {
    const code = String(req.query.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Отсутствует код авторизации Vibe' });
    res.json(store.pollVibeAuthCode(code));
  });

  app.post('/api/webhook/vibe/:secret', async (req, res) => {
    if (!vibeBotToken || !vibeWebhookSecret) {
      return res.status(503).json({ ok: false });
    }
    const provided = String(req.params.secret || '');
    if (
      provided.length !== vibeWebhookSecret.length ||
      !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(vibeWebhookSecret))
    ) {
      return res.status(403).json({ ok: false });
    }

    const update = req.body || {};
    const msg = update.message || update.edited_message || null;
    res.json({ ok: true });

    if (!msg || !msg.text || !msg.from) return;
    const chatId = msg.chat?.id ?? msg.from.id;
    if (!chatId) return;

    const reply = buildVibeBotMessageResponse({
      text: msg.text,
      from: msg.from,
      store,
      publicOrigin,
      vibeAppShortName: vibeAppShortName || 'tetris'
    });
    if (reply && options.disableExternalVibeFetch !== true) {
      try {
        await fetch(`https://invibe.world/api/bot/tg/bot${vibeBotToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: String(chatId),
            ...reply
          })
        });
      } catch (err) {
        console.warn('Vibe webhook sendMessage warning:', err.message);
      }
    }
  });
  */

  // --- Global Leaderboards ---
  app.post('/api/leaderboard/records', (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    try {
      const result = store.submitBestRecord(user.id, {
        score: req.body?.score,
        level: req.body?.level,
        lines: req.body?.lines,
        durationMs: req.body?.durationMs ?? null
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка сохранения рекорда' });
    }
  });

  app.get('/api/leaderboard/records', (req, res) => {
    const viewer = store.getUserByToken(extractBearer(req));
    const data = store.getRecordsLeaderboard(10, viewer?.id || null);
    res.json(data);
  });

  app.get('/api/leaderboard/ranked', (req, res) => {
    const viewer = store.getUserByToken(extractBearer(req));
    const data = store.getRankedLeaderboard(10, viewer?.id || null);
    res.json(data);
  });

  app.get('/api/users/:id/profile', (req, res) => {
    const targetId = Math.floor(Number(req.params.id) || 0);
    if (targetId <= 0) {
      return res.status(400).json({ error: 'Некорректный ID игрока' });
    }
    const profile = store.getUserPublicProfile(targetId);
    if (!profile) {
      return res.status(404).json({ error: 'Игрок не найден' });
    }
    res.json({ profile });
  });

  // --- Adaptive Bot Learning & Telemetry Endpoints ---
  app.get('/api/bot/status', (_req, res) => {
    res.json(store.bot.getLearningSummary());
  });

  app.post('/api/bot/telemetry', (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    try {
      const result = store.bot.ingestTelemetry({
        userMmr: user.mmr || 1000,
        userBestScore: user.best_score || 0,
        userBestLines: user.best_lines || 0,
        payload: req.body
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Некорректные данные телеметрии' });
    }
  });

  // --- Admin Panel Management & Bot Observatory API ---
  app.get('/api/admin/overview', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const dbOverview = store.getAdminOverviewData();
    res.json({
      ...dbOverview,
      live: matchmaker.getLiveSnapshot(),
      bot: store.bot.getDetailedEvolution()
    });
  });

  app.patch('/api/admin/users/:id', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      const updated = store.adminUpdateUser(targetId, req.body || {}, admin.id);
      if (req.body?.isBanned === true) {
        matchmaker.kickUser(targetId, 'Ваш аккаунт заблокирован администратором');
      }
      res.json({ user: updated });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка обновления игрока' });
    }
  });

  app.post('/api/admin/users/:id/reset-competitive', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      const result = store.adminResetUserCompetitive(targetId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка сброса рейтинга игрока' });
    }
  });

  app.post('/api/admin/users/:id/reset-record', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      const user = store.adminResetUserRecord(targetId);
      res.json({ user });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка обнуления рекорда' });
    }
  });

  app.delete('/api/admin/users/:id', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const targetId = Math.floor(Number(req.params.id) || 0);
      matchmaker.kickUser(targetId, 'Аккаунт удалён администратором');
      const result = store.adminDeleteUser(targetId, admin.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка удаления игрока' });
    }
  });

  app.post('/api/admin/reset-all-competitive', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const result = store.adminResetAllCompetitive();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка глобального сброса сезона' });
    }
  });

  app.post('/api/admin/bot/reset', (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    try {
      const result = store.bot.resetLearning(req.body?.bucket || null);
      res.json({
        ...result,
        bot: store.bot.getDetailedEvolution()
      });
    } catch (err) {
      res.status(400).json({ error: err.message || 'Ошибка сброса обучения бота' });
    }
  });

  // --- Serve Built Web Client ---
  const clientDist = path.resolve(__dirname, '../client/dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        return next();
      }
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  // --- WebSocket Real-Time Server ---
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token');
    const dbUser = store.getUserByToken(token);

    if (!dbUser) {
      ws.send(JSON.stringify({ type: 'error', message: 'Нужна авторизация через Telegram' }));
      ws.close(4001, 'Unauthorized');
      return;
    }
    if (dbUser.is_banned) {
      ws.send(JSON.stringify({ type: 'error', message: 'Аккаунт заблокирован администратором' }));
      ws.close(4003, 'Banned');
      return;
    }

    const client = {
      ws,
      user: store.publicUser(dbUser),
      roomCode: null
    };

    ws.send(JSON.stringify({ type: 'connected', user: client.user }));
    matchmaker.onClientConnected(client);

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }

      switch (msg.type) {
        case 'find_ranked':
          matchmaker.enqueueRanked(client, msg.rules);
          break;
        case 'start_bot_duel':
          matchmaker.startBotDuel(client, msg.rules, msg.difficulty, msg.inputMethod);
          break;
        case 'resume_bot_duel':
          matchmaker.resumeOrphanBotDuel(client, msg);
          break;
        case 'cancel_queue':
          matchmaker.leaveRankedQueue(client);
          ws.send(JSON.stringify({ type: 'queue_cancelled' }));
          break;
        case 'create_room':
          matchmaker.createPrivateRoom(client, msg.rules);
          break;
        case 'set_room_rules':
          matchmaker.setPrivateRoomRules(client, msg.rules);
          break;
        case 'join_room':
          matchmaker.joinPrivateRoom(client, msg.code);
          break;
        case 'leave_room':
          matchmaker.leaveRoom(client, false);
          break;
        case 'state':
          matchmaker.handleState(client, msg);
          break;
        case 'attack':
          matchmaker.handleAttack(client, msg);
          break;
        case 'game_over':
          matchmaker.handleGameOver(client, msg);
          break;
        case 'rematch':
          matchmaker.handleRematch(client, msg);
          break;
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
          break;
        default:
          break;
      }
    });

    ws.on('close', () => {
      matchmaker.onClientDisconnected(client);
    });
  });

  function setVibeAppShortName(nextSlug, listed = true) {
    if (nextSlug && typeof nextSlug === 'string') {
      vibeAppShortName = nextSlug.trim();
      vibeAppListed = Boolean(listed);
    }
  }

  return {
    app,
    server,
    wss,
    store,
    matchmaker,
    vibeWebhookSecret,
    setVibeAppShortName
  };
}

export function buildVibeBotMessageResponse({
  text,
  from,
  store,
  publicOrigin,
  vibeAppShortName = 'tetris'
}) {
  const cleanText = String(text || '').trim();
  const vibeAppUrl = `https://invibe.world/apps/${encodeURIComponent(vibeAppShortName)}`;

  // 1. External app / browser login approval: "/start auth_<code>" or bare "auth_<code>"
  const authMatch = cleanText.match(/^(?:\/start\s+)?auth_([a-f0-9]{6,32})$/i);
  if (authMatch) {
    const code = authMatch[1];
    const ok = store.approveVibeAuthCode(code, from);
    const replyText = ok
      ? '✅ Вход в «Тетрис» через Vibe подтверждён! Вернитесь в игру — профиль уже активен.'
      : '⚠️ Этот код входа устарел или уже был использован. Нажмите «Войти через Vibe» в игре ещё раз.';
    return {
      text: replyText,
      reply_markup: {
        inline_keyboard: [[{ text: '🎮 Мини-приложение в Vibe', url: vibeAppUrl }]]
      }
    };
  }

  // 2. Room invite code
  const roomMatch = cleanText.match(/^(?:\/start\s+)?(?:room_)?(\d{4})$/i);
  if (roomMatch) {
    const roomCode = roomMatch[1];
    return {
      text: `⚔️ Приглашение в дуэль 1×1 «Тетрис»!\nКод комнаты: ${roomCode}`,
      reply_markup: {
        inline_keyboard: [
          [{ text: `⚔️ Открыть комнату #${roomCode} в Vibe`, url: `${vibeAppUrl}?startapp=room_${roomCode}` }],
          [{ text: '🌐 Открыть в браузере / Android', url: `${publicOrigin}/?room=${roomCode}` }]
        ]
      }
    };
  }

  // 3. /top — Live Top-5 Records & Ranked MMR summary
  if (/^\/top(?:@\S+)?$/i.test(cleanText)) {
    const records = store.getRecordsLeaderboard(5)?.top || [];
    const ranked = store.getRankedLeaderboard(5)?.top || [];

    const recLines = records.length
      ? records.map((r) => `${r.rank}. ${r.displayName} — ${r.score} очк. (${r.lines} лин.)`).join('\n')
      : 'Пока нет сыгранных партий';
    const rankLines = ranked.length
      ? ranked.map((r) => `${r.rank}. ${r.displayName} — ${r.mmr} MMR (${r.wins}В/${r.losses}П)`).join('\n')
      : 'Пока нет рейтинговых матчей';

    return {
      text: `🏆 Рекорды (одиночная):\n${recLines}\n\n⚔️ Рейтинг 1×1:\n${rankLines}`,
      reply_markup: {
        inline_keyboard: [[{ text: '🎮 Играть в Vibe', url: vibeAppUrl }]]
      }
    };
  }

  // 4. Default /start or greeting
  if (/^\/start(?:@\S+)?(?:\s+.*)?$/i.test(cleanText)) {
    return {
      text:
        'Привет! Это бот игры «Тетрис» в Vibe — классика 10×20, общий рейтинг и онлайн-дуэли 1×1.\n' +
        'Для подтверждения входа из браузера или Android просто отправьте сюда код вида auth_XXXXXXXX.',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Открыть Тетрис в Vibe', url: vibeAppUrl }],
          [{ text: '🌐 Веб-версия / Android', url: publicOrigin }]
        ]
      }
    };
  }

  return null;
}

async function configureVibeBot({
  vibeBotToken,
  vibeBotUsername,
  vibeWebhookSecret,
  publicOrigin,
  setVibeAppShortName
}) {
  if (!vibeBotToken || !vibeWebhookSecret || !publicOrigin) return;
  const webhookUrl = `${publicOrigin}/api/webhook/vibe/${vibeWebhookSecret}`;
  try {
    const resp = await fetch(`https://invibe.world/api/bot/tg/bot${vibeBotToken}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: webhookUrl })
    });
    const data = await resp.json().catch(() => ({}));
    console.log(
      `Vibe bot webhook registered for @${vibeBotUsername || 'bot'}: ok=${Boolean(data?.ok)}`
    );
  } catch (err) {
    console.warn('Vibe setWebhook warning:', err.message);
  }

  // Auto-discover registered Mini App shortName on invibe.world if listed
  try {
    const botId = vibeBotToken.split(':')[0];
    const appsResp = await fetch('https://invibe.world/api/apps');
    const appsData = await appsResp.json().catch(() => null);
    if (Array.isArray(appsData?.apps)) {
      const match = appsData.apps.find(
        (a) =>
          a?.bot?.id === botId ||
          a?.bot?.username === vibeBotUsername ||
          String(a?.url || '').includes('tetris.rahvalov.by')
      );
      if (match?.shortName) {
        setVibeAppShortName(match.shortName, true);
        console.log(`Discovered Vibe Mini App shortName: /apps/${match.shortName}`);
      }
    }
  } catch {
    // ignore optional discovery
  }
}

// --- Telegram Bot Commands, Menu Button & Long Polling ---
export function buildTelegramBotMessageResponse({ text, from, store, publicOrigin }) {
  const cleanText = String(text || '').trim();

  // 1. External app / browser login approval: /start auth_<code>
  const authMatch = cleanText.match(/^\/start\s+auth_([a-f0-9]+)$/i);
  if (authMatch) {
    const code = authMatch[1];
    const ok = store.approveTelegramAuthCode(code, from);
    const replyText = ok
      ? '✅ Вход в «Тетрис» подтверждён! Вернитесь в приложение — профиль уже активен.'
      : '⚠️ Этот код входа устарел или уже был использован. Нажмите «Войти через Telegram» в игре ещё раз.';
    return {
      text: replyText,
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Играть прямо в Telegram', web_app: { url: publicOrigin } }]
        ]
      }
    };
  }

  // 2. Direct 1v1 room invite via bot deep link: /start room_<4digits>
  const roomMatch = cleanText.match(/^\/start\s+(?:room_)?(\d{4})$/i);
  if (roomMatch) {
    const roomCode = roomMatch[1];
    const roomUrl = `${publicOrigin}/?room=${encodeURIComponent(roomCode)}`;
    return {
      text: `⚔️ Приглашение в дуэль 1×1 «Тетрис»!\nКод комнаты: ${roomCode}\n\nНажмите кнопку ниже, чтобы сразу войти в комнату:`,
      reply_markup: {
        inline_keyboard: [
          [{ text: `⚔️ Войти в комнату #${roomCode}`, web_app: { url: roomUrl } }],
          [{ text: '🌐 Открыть в браузере / Android', url: roomUrl }]
        ]
      }
    };
  }

  // 3. /top — Live Top-5 Records & Ranked MMR summary right in chat
  if (/^\/top(?:@\S+)?$/i.test(cleanText)) {
    const records = store.getRecordsLeaderboard(5)?.top || [];
    const ranked = store.getRankedLeaderboard(5)?.top || [];

    const recLines = records.length
      ? records.map((r) => `${r.rank}. ${r.displayName} — ${r.score} очк. (${r.lines} лин.)`).join('\n')
      : 'Пока нет сыгранных партий';
    const rankLines = ranked.length
      ? ranked.map((r) => `${r.rank}. ${r.displayName} — ${r.mmr} MMR (${r.wins}В/${r.losses}П)`).join('\n')
      : 'Пока нет рейтинговых матчей';

    return {
      text: `🏆 Рекорды (одиночная):\n${recLines}\n\n⚔️ Рейтинг 1×1:\n${rankLines}`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Играть в Тетрис', web_app: { url: publicOrigin } }]
        ]
      }
    };
  }

  // 4. Default /start welcome with Mini App launcher
  if (/^\/start(?:@\S+)?(?:\s+.*)?$/i.test(cleanText)) {
    return {
      text:
        'Привет! Это «Тетрис» — классика 10×20, общий рейтинг и онлайн-дуэли 1×1.\n\n' +
        'Нажмите «Играть в Тетрис», чтобы запустить мини-приложение прямо в Telegram:',
      reply_markup: {
        inline_keyboard: [
          [{ text: '🎮 Играть в Тетрис', web_app: { url: publicOrigin } }],
          [{ text: '🌐 Веб-версия / Android', url: publicOrigin }]
        ]
      }
    };
  }

  return null;
}

async function configureTelegramMiniAppBot({ botToken, publicOrigin }) {
  if (!botToken || !publicOrigin) return;
  const apiBase = `https://api.telegram.org/bot${botToken}`;
  try {
    await fetch(`${apiBase}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commands: [
          { command: 'start', description: 'Запустить Тетрис (одиночная и 1×1)' },
          { command: 'top', description: 'Топ-5 рекордов и рейтинга 1×1' }
        ]
      })
    });
    await fetch(`${apiBase}/setChatMenuButton`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        menu_button: {
          type: 'web_app',
          text: 'Играть',
          web_app: { url: publicOrigin }
        }
      })
    });
  } catch (err) {
    console.warn('Telegram Mini App menu configuration warning:', err.message);
  }
}

async function startTelegramBotPolling({ botToken, botUsername, publicOrigin, store }) {
  if (!botToken) return;
  let offset = 0;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/deleteWebhook`);
  } catch {
    // ignore transient network issue on startup
  }
  await configureTelegramMiniAppBot({ botToken, publicOrigin });
  console.log(`Telegram bot & Mini App active for @${botUsername || 'bot'} (${publicOrigin})`);

  while (true) {
    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${botToken}/getUpdates?timeout=25&offset=${offset}`
      );
      const data = await resp.json();
      if (!data.ok || !Array.isArray(data.result)) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }

      for (const update of data.result) {
        offset = Math.max(offset, update.update_id + 1);
        const msg = update.message;
        if (!msg || !msg.text || !msg.from) continue;

        const reply = buildTelegramBotMessageResponse({
          text: msg.text,
          from: msg.from,
          store,
          publicOrigin
        });
        if (reply) {
          await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: msg.chat.id,
              ...reply
            })
          });
        }
      }
    } catch (err) {
      console.error('Telegram polling error:', err.message);
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

// Run directly when executed as entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 25120);
  const botToken = process.env.TELEGRAM_BOT_TOKEN || '';
  const botUsername = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');
  const vibeBotToken = process.env.VIBE_BOT_TOKEN || '';
  const vibeBotUsername = (process.env.VIBE_BOT_USERNAME || 'my_supper_tetriss_bot').replace(
    /^@/,
    ''
  );
  const vibeAppShortName = (process.env.VIBE_APP_SHORT_NAME || 'tetris').trim();
  const publicOrigin = (process.env.PUBLIC_ORIGIN || 'https://tetris.rahvalov.by').replace(
    /\/+$/,
    ''
  );

  const { server, store, vibeWebhookSecret, setVibeAppShortName } = createAppServer({
    botToken,
    botUsername,
    vibeBotToken,
    vibeBotUsername,
    vibeAppShortName,
    publicOrigin
  });
  server.listen(port, host, () => {
    console.log(`Tetris server listening on http://${host}:${port} (${publicOrigin})`);
    setInterval(() => store.pruneExpired(), 60 * 60 * 1000).unref?.();
    startTelegramBotPolling({ botToken, botUsername, publicOrigin, store });
    /* [VIBE AUTH TEMPORARILY COMMENTED OUT]
    configureVibeBot({
      vibeBotToken,
      vibeBotUsername,
      vibeWebhookSecret,
      publicOrigin,
      setVibeAppShortName
    });
    */
  });
}
