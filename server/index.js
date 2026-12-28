import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import {
  approveTelegramAuthCode,
  createGuestUser,
  createSession,
  createTelegramAuthCode,
  getLeaderboard,
  getUserByToken,
  pollTelegramAuthCode,
  publicUser,
  updateSoloBestScore,
  upsertTelegramUser
} from './db.js';
import { RoomManager } from './rooms.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3001);
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_BOT_USERNAME = (process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');

const app = express();
app.use(cors());
app.use(express.json());

function extractBearer(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return null;
}

function verifyTelegramWebAppInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (computed !== hash) return null;
  const userRaw = params.get('user');
  if (!userRaw) return null;
  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}

// --- HTTP API ---
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    telegramConfigured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_BOT_USERNAME),
    botUsername: TELEGRAM_BOT_USERNAME || null
  });
});

app.get('/api/me', (req, res) => {
  const user = getUserByToken(extractBearer(req));
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  res.json({ user: publicUser(user) });
});

app.post('/api/auth/guest', (req, res) => {
  const { user, token } = createGuestUser(req.body?.displayName);
  res.json({ user, token });
});

app.post('/api/auth/telegram/start', (_req, res) => {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_BOT_USERNAME) {
    return res.status(503).json({
      error: 'Telegram-бот ещё не настроен на сервере (укажите TELEGRAM_BOT_TOKEN и TELEGRAM_BOT_USERNAME).'
    });
  }
  const { code, expiresAt } = createTelegramAuthCode();
  const deepLink = `https://t.me/${TELEGRAM_BOT_USERNAME}?start=auth_${code}`;
  const tgLink = `tg://resolve?domain=${TELEGRAM_BOT_USERNAME}&start=auth_${code}`;
  res.json({ code, deepLink, tgLink, expiresAt });
});

app.get('/api/auth/telegram/poll', (req, res) => {
  const code = String(req.query.code || '');
  if (!code) return res.status(400).json({ error: 'Missing code' });
  res.json(pollTelegramAuthCode(code));
});

app.post('/api/auth/telegram/webapp', (req, res) => {
  if (!TELEGRAM_BOT_TOKEN) {
    return res.status(503).json({ error: 'Telegram bot token not configured' });
  }
  const tgUser = verifyTelegramWebAppInitData(req.body?.initData, TELEGRAM_BOT_TOKEN);
  if (!tgUser) {
    return res.status(401).json({ error: 'Invalid Telegram initData signature' });
  }
  const user = upsertTelegramUser(tgUser);
  const token = createSession(user.id);
  res.json({ user: publicUser(user), token });
});

app.post('/api/score/solo', (req, res) => {
  const user = getUserByToken(extractBearer(req));
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  const updated = updateSoloBestScore(user.id, req.body?.score);
  res.json({ user: updated });
});

app.get('/api/leaderboard', (_req, res) => {
  res.json({ leaderboard: getLeaderboard(20) });
});

// Serve built client static files if available
const clientDist = path.resolve(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// --- WebSocket Server ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const rooms = new RoomManager();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const token = url.searchParams.get('token');
  const dbUser = getUserByToken(token);

  if (!dbUser) {
    ws.send(JSON.stringify({ type: 'error', message: 'Нужна авторизация' }));
    ws.close(4001, 'Unauthorized');
    return;
  }

  const client = {
    ws,
    user: publicUser(dbUser),
    roomCode: null
  };

  ws.send(JSON.stringify({ type: 'connected', user: client.user }));

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    switch (msg.type) {
      case 'quick_match':
        rooms.enqueueQuickMatch(client, msg.mode);
        break;
      case 'cancel_queue':
        rooms.leaveQueues(client);
        ws.send(JSON.stringify({ type: 'queue_cancelled' }));
        break;
      case 'create_room':
        rooms.createPrivateRoom(client, msg.mode);
        break;
      case 'join_room':
        rooms.joinPrivateRoom(client, msg.code);
        break;
      case 'leave_room':
        rooms.leaveRoom(client, false);
        break;
      case 'state':
        rooms.handleState(client, msg);
        break;
      case 'attack':
        rooms.handleAttack(client, msg);
        break;
      case 'game_over':
        rooms.handleGameOver(client, msg);
        break;
      case 'rematch':
        rooms.handleRematch(client);
        break;
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong', t: msg.t }));
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    rooms.leaveRoom(client, false);
  });
});

// --- Optional Telegram Bot Long Polling for /start auth_<code> ---
async function startTelegramBotPolling() {
  if (!TELEGRAM_BOT_TOKEN) return;
  let offset = 0;
  console.log(`Telegram bot polling enabled for @${TELEGRAM_BOT_USERNAME || '(unknown)'}`);

  while (true) {
    try {
      const resp = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?timeout=25&offset=${offset}`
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

        const match = msg.text.match(/^\/start\s+auth_([a-f0-9]+)$/i);
        if (match) {
          const code = match[1];
          const ok = approveTelegramAuthCode(code, msg.from);
          const replyText = ok
            ? '✅ Вход в Tetris Online подтверждён! Возвращайтесь в приложение.'
            : '⚠️ Код входа устарел или уже использован. Запросите новый в приложении.';
          await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: msg.chat.id, text: replyText })
          });
        } else if (msg.text === '/start') {
          await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: msg.chat.id,
              text: 'Привет! Это бот авторизации для Tetris Online. Нажмите «Войти через Telegram» в приложении.'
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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Tetris Online server listening on http://localhost:${PORT}`);
  startTelegramBotPolling();
});
