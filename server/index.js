import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import { createDatabase } from './db.js';
import { verifyTelegramLoginWidget, verifyTelegramWebAppInitData } from './auth.js';
import { Matchmaker } from './matchmaker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createAppServer(options = {}) {
  const botToken = options.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '';
  const botUsername = (options.botUsername ?? process.env.TELEGRAM_BOT_USERNAME ?? '').replace(
    /^@/,
    ''
  );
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

  const store = options.store || createDatabase(options.dbPath);
  const matchmaker = new Matchmaker({
    store,
    reconnectGraceMs: options.reconnectGraceMs ?? 15000,
    waitingRoomTtlMs: options.waitingRoomTtlMs ?? 5 * 60 * 1000,
    countdownMs: options.countdownMs ?? 3000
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

  // --- Health & Config ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      telegramConfigured: Boolean(botToken && botUsername),
      botUsername: botUsername || null,
      publicOrigin
    });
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
          matchmaker.enqueueRanked(client);
          break;
        case 'cancel_queue':
          matchmaker.leaveRankedQueue(client);
          ws.send(JSON.stringify({ type: 'queue_cancelled' }));
          break;
        case 'create_room':
          matchmaker.createPrivateRoom(client);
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
        case 'game_over':
          matchmaker.handleGameOver(client, msg);
          break;
        case 'rematch':
          matchmaker.handleRematch(client);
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

  return { app, server, wss, store, matchmaker };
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
  const publicOrigin = (process.env.PUBLIC_ORIGIN || 'https://tetris.rahvalov.by').replace(
    /\/+$/,
    ''
  );

  const { server, store } = createAppServer({ botToken, botUsername, publicOrigin });
  server.listen(port, host, () => {
    console.log(`Tetris server listening on http://${host}:${port} (${publicOrigin})`);
    startTelegramBotPolling({ botToken, botUsername, publicOrigin, store });
  });
}
