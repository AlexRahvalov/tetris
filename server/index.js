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
import { registerAdminRoutes } from './routes/admin-routes.js';
import {
  buildTelegramBotMessageResponse,
  startTelegramBotPolling
} from './bots/telegram-bot.js';
import {
  buildVibeBotMessageResponse,
  configureVibeBot
} from './bots/vibe-bot.js';

export { buildTelegramBotMessageResponse, buildVibeBotMessageResponse };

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
      console.log(`[assetlinks.json] ${req.ip} ua="${req.headers['user-agent'] || ''}"`);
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

  // --- App Update Resolver ---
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
  // Handlers reside in `server/bots/vibe-bot.js` until re-enabled.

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
    const rules = req.query.rules === 'attack' ? 'attack' : 'race';
    const data = store.getRankedLeaderboard(10, viewer?.id || null, rules);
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
      const modeMmr =
        req.body?.rules === 'attack'
          ? user.attack_mmr || user.mmr || 1000
          : user.race_mmr || user.mmr || 1000;
      const result = store.bot.ingestTelemetry({
        userMmr: modeMmr,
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
  registerAdminRoutes(app, { store, matchmaker, requireAdmin });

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
    vibeAppListed,
    setVibeAppShortName
  };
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
    void configureVibeBot;
    void vibeWebhookSecret;
    void setVibeAppShortName;
  });
}
