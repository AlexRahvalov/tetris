import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';

import { TetrisEngine } from '../shared/tetris-core.js';
import { resolveRankTier } from '../shared/ranks.js';
import { calculateBotDuelEloUpdate, calculateEloUpdate, getAllowedMmrGap } from './elo.js';
import { verifyTelegramLoginWidget, verifyTelegramWebAppInitData } from './auth.js';
import {
  buildTelegramBotMessageResponse,
  buildVibeBotMessageResponse,
  createAppServer
} from './index.js';

const TEST_BOT_TOKEN = '123456789:TEST_SECRET_BOT_TOKEN_FOR_HMAC';
const TEST_BOT_USERNAME = 'test_tetris_bot';
const TEST_VIBE_TOKEN = '11111111-2222-3333-4444-555555555555:TEST_VIBE_SECRET_TOKEN';
const TEST_VIBE_USERNAME = 'test_vibe_tetris_bot';

function signWidgetPayload(fields, botToken) {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join('\n');
  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return { ...fields, hash };
}

function signWebAppInitData(userObj, botToken) {
  const params = new URLSearchParams();
  params.set('auth_date', String(Math.floor(Date.now() / 1000)));
  params.set('query_id', 'AAHdF6IQAAAAAN0XohDhrOrc');
  params.set('user', JSON.stringify(userObj));
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

async function startTestServer(overrides = {}) {
  const ctx = createAppServer({
    dbPath: ':memory:',
    botToken: TEST_BOT_TOKEN,
    botUsername: TEST_BOT_USERNAME,
    vibeBotToken: TEST_VIBE_TOKEN,
    vibeBotUsername: TEST_VIBE_USERNAME,
    vibeAppShortName: 'tetris',
    disableExternalVibeFetch: true,
    publicOrigin: 'https://tetris.rahvalov.by',
    countdownMs: 0,
    reconnectGraceMs: 250,
    ...overrides
  });

  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  async function close() {
    ctx.matchmaker.destroy();
    for (const client of ctx.wss.clients) {
      client.terminate();
    }
    await new Promise((resolve) => ctx.server.close(resolve));
  }

  return { ...ctx, port, baseUrl, wsUrl, close };
}

function connectWsClient(wsUrl, token) {
  const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
  const queue = [];
  const waiters = [];

  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    const idx = waiters.findIndex((w) => w.predicate(msg));
    if (idx !== -1) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    } else {
      queue.push(msg);
    }
  });

  function waitFor(typeOrPred, timeoutMs = 2000) {
    const predicate =
      typeof typeOrPred === 'function' ? typeOrPred : (m) => m.type === typeOrPred;
    const queuedIdx = queue.findIndex(predicate);
    if (queuedIdx !== -1) {
      const [found] = queue.splice(queuedIdx, 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.resolve === resolve);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(`Timed out waiting for WS message: ${typeOrPred}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  }

  function send(payload) {
    ws.send(JSON.stringify(payload));
  }

  return { ws, waitFor, send, queue };
}

test('TetrisEngine.serializeBoardCompact encodes 20x10 grid with active piece', () => {
  const engine = new TetrisEngine({ seed: 42 });
  const rows = engine.serializeBoardCompact();
  assert.equal(rows.length, 20);
  assert.ok(rows.every((r) => r.length === 10));
  const filledCells = rows.join('').replace(/\./g, '');
  assert.equal(filledCells.length, 4);
});

test('Telegram HMAC verifiers validate authentic Widget and Mini App payloads and reject tampering', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const signedWidget = signWidgetPayload(
    {
      id: '777001',
      first_name: 'Алексей',
      username: 'alex_tetris',
      auth_date: String(nowSec)
    },
    TEST_BOT_TOKEN
  );

  const verified = verifyTelegramLoginWidget(signedWidget, TEST_BOT_TOKEN);
  assert.equal(verified?.id, '777001');
  assert.equal(verified?.first_name, 'Алексей');
  assert.equal(verifyTelegramLoginWidget({ ...signedWidget, first_name: 'Подмена' }, TEST_BOT_TOKEN), null);

  const initData = signWebAppInitData({ id: 888002, first_name: 'Мария', username: 'maria' }, TEST_BOT_TOKEN);
  const webAppUser = verifyTelegramWebAppInitData(initData, TEST_BOT_TOKEN);
  assert.equal(webAppUser?.id, 888002);
  assert.equal(verifyTelegramWebAppInitData(initData + 'x', TEST_BOT_TOKEN), null);

  // Expired Mini App initData (> 24h old) must be rejected
  const staleParams = new URLSearchParams();
  staleParams.set('auth_date', String(nowSec - 100000));
  staleParams.set('user', JSON.stringify({ id: 888002, first_name: 'Мария' }));
  const staleCheck = Array.from(staleParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const staleSecret = crypto.createHmac('sha256', 'WebAppData').update(TEST_BOT_TOKEN).digest();
  staleParams.set('hash', crypto.createHmac('sha256', staleSecret).update(staleCheck).digest('hex'));
  assert.equal(verifyTelegramWebAppInitData(staleParams.toString(), TEST_BOT_TOKEN), null);
});

test('Telegram Mini App (/api/auth/telegram/webapp) & Bot commands (/start, /start room_XXXX, /top)', async () => {
  const srv = await startTestServer();
  try {
    const initData = signWebAppInitData(
      { id: 990011, first_name: 'Дмитрий', username: 'dmitry_tg' },
      TEST_BOT_TOKEN
    );
    const authRes = await fetch(`${srv.baseUrl}/api/auth/telegram/webapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData })
    });
    assert.equal(authRes.status, 200);
    const authData = await authRes.json();
    assert.ok(authData.token);
    assert.equal(authData.user.telegramId, '990011');
    assert.equal(authData.user.username, 'dmitry_tg');

    // Submit a solo score so /top shows records
    await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authData.token}`
      },
      body: JSON.stringify({ score: 4200, level: 3, lines: 32, durationMs: 60000 })
    });

    const welcomeReply = buildTelegramBotMessageResponse({
      text: '/start',
      from: { id: 990011, first_name: 'Дмитрий' },
      store: srv.store,
      publicOrigin: 'https://tetris.rahvalov.by'
    });
    assert.equal(
      welcomeReply?.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url,
      'https://tetris.rahvalov.by'
    );

    const roomReply = buildTelegramBotMessageResponse({
      text: '/start room_4821',
      from: { id: 990011, first_name: 'Дмитрий' },
      store: srv.store,
      publicOrigin: 'https://tetris.rahvalov.by'
    });
    assert.equal(
      roomReply?.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url,
      'https://tetris.rahvalov.by/?room=4821'
    );

    const topReply = buildTelegramBotMessageResponse({
      text: '/top',
      from: { id: 990011, first_name: 'Дмитрий' },
      store: srv.store,
      publicOrigin: 'https://tetris.rahvalov.by'
    });
    assert.match(topReply?.text || '', /Дмитрий — 4200/);
  } finally {
    await srv.close();
  }
});

// [VIBE AUTH TEMPORARILY COMMENTED OUT]
test.skip('Vibe Mini App (/api/auth/vibe/webapp), Vibe Bot Auth & Cross-Platform Leaderboard', async () => {
  const srv = await startTestServer();
  try {
    // 1. Vibe Mini App seamless initData login
    const vibeInitData = signWebAppInitData(
      { id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', first_name: 'Алина', username: 'alina_vibe' },
      TEST_VIBE_TOKEN
    );
    const authRes = await fetch(`${srv.baseUrl}/api/auth/vibe/webapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: vibeInitData })
    });
    assert.equal(authRes.status, 200);
    const authData = await authRes.json();
    assert.ok(authData.token);
    assert.equal(authData.user.provider, 'vibe');
    assert.equal(authData.user.vibeId, 'f47ac10b-58cc-4372-a567-0e02b2c3d479');
    assert.equal(authData.user.telegramId, null);
    assert.equal(authData.user.username, 'alina_vibe');

    // Wrong token signature must be rejected
    const forged = signWebAppInitData({ id: 'bad', first_name: 'Bad' }, TEST_BOT_TOKEN);
    const badRes = await fetch(`${srv.baseUrl}/api/auth/vibe/webapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: forged })
    });
    assert.equal(badRes.status, 401);

    // 2. External Vibe Bot login flow (/api/auth/vibe/start -> webhook -> /api/auth/vibe/poll)
    const startRes = await fetch(`${srv.baseUrl}/api/auth/vibe/start`, { method: 'POST' }).then((r) =>
      r.json()
    );
    assert.ok(startRes.code);
    assert.equal(startRes.command, `auth_${startRes.code}`);

    // Webhook rejects wrong secret
    const badWh = await fetch(`${srv.baseUrl}/api/webhook/vibe/wrong_secret`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(badWh.status, 403);

    // Webhook approves auth_<code > when user messages the Vibe bot
    const whRes = await fetch(`${srv.baseUrl}/api/webhook/vibe/${srv.vibeWebhookSecret}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          chat: { id: 'vibe-user-2' },
          from: { id: 'vibe-user-2', first_name: 'Максим', username: 'max_vibe' },
          text: `auth_${startRes.code}`
        }
      })
    });
    assert.equal(whRes.status, 200);

    const pollRes = await fetch(
      `${srv.baseUrl}/api/auth/vibe/poll?code=${encodeURIComponent(startRes.code)}`
    ).then((r) => r.json());
    assert.equal(pollRes.status, 'approved');
    assert.ok(pollRes.token);
    assert.equal(pollRes.user.provider, 'vibe');
    assert.equal(pollRes.user.displayName, 'Максим');

    // 3. Zero-paste Mini App login approval (/api/auth/vibe/approve-webapp)
    const startRes2 = await fetch(`${srv.baseUrl}/api/auth/vibe/start`, { method: 'POST' }).then((r) =>
      r.json()
    );
    const approveRes = await fetch(`${srv.baseUrl}/api/auth/vibe/approve-webapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: vibeInitData, code: startRes2.code })
    }).then((r) => r.json());
    assert.equal(approveRes.ok, true);
    assert.equal(approveRes.approved, true);

    const pollRes2 = await fetch(
      `${srv.baseUrl}/api/auth/vibe/poll?code=${encodeURIComponent(startRes2.code)}`
    ).then((r) => r.json());
    assert.equal(pollRes2.status, 'approved');
    assert.equal(pollRes2.user.username, 'alina_vibe');

    const replyPreview = buildVibeBotMessageResponse({
      text: '/start',
      from: { id: 'vibe-user-2', first_name: 'Максим' },
      store: srv.store,
      publicOrigin: 'https://tetris.rahvalov.by',
      vibeAppShortName: 'tetris'
    });
    assert.equal(
      replyPreview?.reply_markup?.inline_keyboard?.[0]?.[0]?.url,
      'https://invibe.world/apps/tetris'
    );
  } finally {
    await srv.close();
  }
});

test('Elo calculator, leagues, and expanding matchmaking window match roadmap rules', () => {
  assert.equal(getAllowedMmrGap(1000), 75);
  assert.equal(getAllowedMmrGap(7000), 175);
  assert.equal(getAllowedMmrGap(15000), 350);
  assert.equal(getAllowedMmrGap(22000), Infinity);

  // Equal 1000 MMR calibration win -> +16 / -16 (K=32)
  const equalCalib = calculateEloUpdate({ mmrA: 1000, gamesA: 0, mmrB: 1000, gamesB: 0, outcomeA: 1 });
  assert.equal(equalCalib.deltaA, 16);
  assert.equal(equalCalib.deltaB, -16);

  // Underdog beating heavy favorite gets bigger bonus than 16
  const upset = calculateEloUpdate({ mmrA: 1000, gamesA: 12, mmrB: 1300, gamesB: 12, outcomeA: 1 });
  assert.ok(upset.deltaA >= 19);

  // Rank divisions (Rookie -> Bronze -> Silver -> Gold -> Master)
  assert.equal(resolveRankTier(850).id, 'rookie');
  assert.equal(resolveRankTier(1000).id, 'bronze');
  assert.equal(resolveRankTier(1120).id, 'silver');
  assert.equal(resolveRankTier(1260).id, 'gold');
  assert.equal(resolveRankTier(1400).id, 'master');

  // Reduced-step Bot Elo: 'match' awards ~+9/-9 on calibration, while 'easy' and 'master' award 0
  const botWin = calculateBotDuelEloUpdate({
    playerMmr: 1000,
    playerGames: 0,
    botEffectiveMmr: 1000,
    difficulty: 'match',
    outcomePlayer: 1
  });
  assert.equal(botWin.delta, 9);
  assert.equal(
    calculateBotDuelEloUpdate({
      playerMmr: 1000,
      playerGames: 0,
      botEffectiveMmr: 800,
      difficulty: 'easy',
      outcomePlayer: 1
    }).delta,
    0
  );
});

test('Digital Asset Links (/.well-known/assetlinks.json) serves valid Android App Links JSON', async () => {
  const srv = await startTestServer();
  try {
    const resp = await fetch(`${srv.baseUrl}/.well-known/assetlinks.json`);
    assert.equal(resp.status, 200);
    assert.match(resp.headers.get('content-type') || '', /application\/json/);
    const body = await resp.json();
    assert.ok(Array.isArray(body) && body.length === 1);
    assert.equal(body[0].target.namespace, 'android_app');
    assert.equal(body[0].target.package_name, 'com.alexrahvalov.tetris');
    assert.ok(body[0].relation.includes('delegate_permission/common.handle_all_urls'));
    assert.ok(
      body[0].target.sha256_cert_fingerprints.includes(
        'DE:B7:FD:34:CA:C4:2A:95:08:9F:F4:DA:B0:02:38:9F:CF:26:C4:BF:2E:DE:C2:D2:9E:AA:4B:46:BD:B9:56:96'
      )
    );
  } finally {
    await srv.close();
  }
});

test('REST Auth (Bot code + Widget) & Global Records Leaderboard ("1 player = 1 max score")', async () => {
  const srv = await startTestServer();
  try {
    // 1. Bot auth flow (/start auth_<code>)
    const startRes = await fetch(`${srv.baseUrl}/api/auth/telegram/start`, { method: 'POST' }).then((r) =>
      r.json()
    );
    assert.ok(startRes.code);
    assert.match(startRes.tgLink, /^tg:\/\/resolve\?domain=test_tetris_bot&start=auth_/);

    const pendingPoll = await fetch(
      `${srv.baseUrl}/api/auth/telegram/poll?code=${startRes.code}`
    ).then((r) => r.json());
    assert.equal(pendingPoll.status, 'pending');

    assert.equal(
      srv.store.approveTelegramAuthCode(startRes.code, {
        id: 101,
        first_name: 'Иван',
        username: 'ivan101'
      }),
      true
    );

    const approvedPoll = await fetch(
      `${srv.baseUrl}/api/auth/telegram/poll?code=${startRes.code}`
    ).then((r) => r.json());
    assert.equal(approvedPoll.status, 'approved');
    assert.ok(approvedPoll.token);
    assert.equal(approvedPoll.user.displayName, 'Иван');

    // Second poll of consumed code must not leak token again
    const consumedPoll = await fetch(
      `${srv.baseUrl}/api/auth/telegram/poll?code=${startRes.code}`
    ).then((r) => r.json());
    assert.equal(consumedPoll.status, 'not_found');

    // 2. Widget login for second player
    const widgetPayload = signWidgetPayload(
      {
        id: '202',
        first_name: 'Ольга',
        auth_date: String(Math.floor(Date.now() / 1000))
      },
      TEST_BOT_TOKEN
    );
    const widgetRes = await fetch(`${srv.baseUrl}/api/auth/telegram/widget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(widgetPayload)
    }).then((r) => r.json());
    assert.ok(widgetRes.token);

    // 3. Submit records: 1 player = 1 row with maximum score
    await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approvedPoll.token}`
      },
      body: JSON.stringify({ score: 5400, level: 3, lines: 32, durationMs: 90000 })
    });

    // Lower score must NOT overwrite best score
    const lowerAttempt = await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approvedPoll.token}`
      },
      body: JSON.stringify({ score: 2100, level: 1, lines: 14, durationMs: 45000 })
    }).then((r) => r.json());
    assert.equal(lowerAttempt.updated, false);
    assert.equal(lowerAttempt.user.bestScore, 5400);

    // Higher score updates existing row
    const higherAttempt = await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approvedPoll.token}`
      },
      body: JSON.stringify({ score: 9800, level: 5, lines: 54, durationMs: 160000 })
    }).then((r) => r.json());
    assert.equal(higherAttempt.updated, true);
    assert.equal(higherAttempt.user.bestScore, 9800);

    // Second player submits 12400 -> takes #1, Ivan becomes #2
    await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${widgetRes.token}`
      },
      body: JSON.stringify({ score: 12400, level: 6, lines: 65, durationMs: 200000 })
    });

    // Anti-spoof: 50000 points with 0 lines must fail with 400
    const spoofResp = await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approvedPoll.token}`
      },
      body: JSON.stringify({ score: 50000, level: 0, lines: 0 })
    });
    assert.equal(spoofResp.status, 400);

    // Update Ivan's custom nickname
    await fetch(`${srv.baseUrl}/api/profile/nickname`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${approvedPoll.token}`
      },
      body: JSON.stringify({ nickname: 'IvanPro' })
    });

    const board = await fetch(`${srv.baseUrl}/api/leaderboard/records`, {
      headers: { Authorization: `Bearer ${approvedPoll.token}` }
    }).then((r) => r.json());

    assert.equal(board.top.length, 2);
    assert.equal(board.top[0].displayName, 'Ольга');
    assert.equal(board.top[0].score, 12400);
    assert.equal(board.top[1].displayName, 'IvanPro');
    assert.equal(board.top[1].score, 9800);
    assert.equal(board.me.rank, 2);
  } finally {
    await srv.close();
  }
});

test('Private Room 4-digit PIN, "Race to Overtake", Rematch Series, and Zero MMR mutation', async () => {
  const srv = await startTestServer();
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '301', first_name: 'Синий' });
    const u2 = srv.store.upsertTelegramUser({ id: '302', first_name: 'Красный' });
    const t1 = srv.store.createSession(u1.id);
    const t2 = srv.store.createSession(u2.id);

    const c1 = connectWsClient(srv.wsUrl, t1);
    const c2 = connectWsClient(srv.wsUrl, t2);
    await Promise.all([c1.waitFor('connected'), c2.waitFor('connected')]);

    // Create 4-digit PIN room
    c1.send({ type: 'create_room' });
    const created = await c1.waitFor('room_created');
    assert.match(created.code, /^\d{4}$/);

    // Join by PIN -> synchronized match_start with identical seed
    c2.send({ type: 'join_room', code: created.code });
    const [start1, start2] = await Promise.all([
      c1.waitFor('match_start'),
      c2.waitFor('match_start')
    ]);
    assert.equal(start1.seed, start2.seed);
    assert.equal(start1.kind, 'room');

    // Game 1: Player 1 leads with 1500, Player 2 tops out with 900 -> immediate win for Player 1!
    c1.send({ type: 'state', score: 1500, lines: 12, level: 1, board: Array(20).fill('..........') });
    await c2.waitFor('opponent_state');
    c2.send({ type: 'game_over', score: 900, lines: 8, level: 0, board: Array(20).fill('..........') });

    const [end1, end2] = await Promise.all([c1.waitFor('match_end'), c2.waitFor('match_end')]);
    assert.equal(end1.reason, 'ahead_on_topout');
    assert.equal(end1.youWon, true);
    assert.equal(end2.youWon, false);
    assert.equal(end1.mmrDelta, 0);
    assert.equal(end2.mmrDelta, 0);
    assert.deepEqual(end1.series, { you: 1, opponent: 0 });

    // Rematch in the same room -> Game 2: "Race to Overtake" when topped-out player is AHEAD!
    c1.send({ type: 'rematch' });
    await c2.waitFor('rematch_requested');
    c2.send({ type: 'rematch' });

    await Promise.all([c1.waitFor('match_start'), c2.waitFor('match_start')]);

    // Player 1 tops out at 2000 while Player 2 currently has 1400 -> game continues for Player 2!
    c2.send({ type: 'state', score: 1400, lines: 10, level: 1, board: [] });
    c1.send({ type: 'game_over', score: 2000, lines: 16, level: 1, board: [] });

    const [waitMsg, targetMsg] = await Promise.all([
      c1.waitFor('waiting_for_opponent'),
      c2.waitFor('opponent_topped_out')
    ]);
    assert.equal(waitMsg.yourScore, 2000);
    assert.equal(targetMsg.targetScore, 2001);

    // Player 2 scores 2040 -> overtakes 2000 and immediately wins Game 2!
    c2.send({ type: 'state', score: 2040, lines: 15, level: 1, board: [] });
    const [g2End1, g2End2] = await Promise.all([c1.waitFor('match_end'), c2.waitFor('match_end')]);
    assert.equal(g2End2.reason, 'overtake');
    assert.equal(g2End2.youWon, true);
    assert.equal(g2End2.mmrDelta, 0);
    assert.deepEqual(g2End2.series, { you: 1, opponent: 1 });
    assert.equal(srv.store.getUserById(u1.id).mmr, 1000);
    assert.equal(srv.store.getUserById(u2.id).mmr, 1000);

    c1.ws.close();
    c2.ws.close();
  } finally {
    await srv.close();
  }
});

test('Waiting private room survives host switching to Telegram (background WS drop) and expires after TTL', async () => {
  const srv = await startTestServer({ waitingRoomTtlMs: 350 });
  try {
    const uHost = srv.store.upsertTelegramUser({ id: '501', first_name: 'Хост' });
    const uGuest = srv.store.upsertTelegramUser({ id: '502', first_name: 'Друг' });
    const tHost = srv.store.createSession(uHost.id);
    const tGuest = srv.store.createSession(uGuest.id);

    let cHost = connectWsClient(srv.wsUrl, tHost);
    await cHost.waitFor('connected');
    cHost.send({ type: 'create_room' });
    const created = await cHost.waitFor('room_created');
    assert.match(created.code, /^\d{4}$/);
    assert.ok(created.expiresAt > Date.now());

    // Host switches to Telegram -> WebView WebSocket closes
    cHost.ws.close();
    await once(cHost.ws, 'close');

    // Guest enters the 4-digit PIN while Host is still in Telegram!
    const cGuest = connectWsClient(srv.wsUrl, tGuest);
    await cGuest.waitFor('connected');
    cGuest.send({ type: 'join_room', code: created.code });
    const waitingMsg = await cGuest.waitFor('room_waiting_peer');
    assert.equal(waitingMsg.code, created.code);
    assert.equal(waitingMsg.peerName, 'Хост');

    // Host returns to Tetris app -> match starts immediately for both!
    cHost = connectWsClient(srv.wsUrl, tHost);
    await cHost.waitFor('connected');
    const [sHost, sGuest] = await Promise.all([
      cHost.waitFor('match_start'),
      cGuest.waitFor('match_start')
    ]);
    assert.equal(sHost.seed, sGuest.seed);

    cHost.send({ type: 'leave_room' });
    cGuest.send({ type: 'leave_room' });

    // Create a second room and verify it expires cleanly after waitingRoomTtlMs
    cHost.send({ type: 'create_room' });
    const room2 = await cHost.waitFor('room_created');
    const expired = await cHost.waitFor('room_expired', 1500);
    assert.equal(expired.code, room2.code);

    cHost.ws.close();
    cGuest.ws.close();
  } finally {
    await srv.close();
  }
});

test('Ranked Matchmaking updates Elo MMR and supports 15s reconnect grace window', async () => {
  const srv = await startTestServer({ reconnectGraceMs: 400 });
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '401', first_name: 'Рейтинг1' });
    const u2 = srv.store.upsertTelegramUser({ id: '402', first_name: 'Рейтинг2' });
    const t1 = srv.store.createSession(u1.id);
    const t2 = srv.store.createSession(u2.id);

    let c1 = connectWsClient(srv.wsUrl, t1);
    const c2 = connectWsClient(srv.wsUrl, t2);
    await Promise.all([c1.waitFor('connected'), c2.waitFor('connected')]);

    c1.send({ type: 'find_ranked' });
    await c1.waitFor('queued');
    c2.send({ type: 'find_ranked' });

    const [m1, m2] = await Promise.all([c1.waitFor('match_start'), c2.waitFor('match_start')]);
    assert.equal(m1.kind, 'ranked');
    assert.equal(m1.seed, m2.seed);

    c1.send({ type: 'state', score: 800, lines: 6, level: 0, board: [] });
    await c2.waitFor('opponent_state');

    // Simulate mobile network drop on Player 1 and reconnect within grace window
    c1.ws.close();
    await once(c1.ws, 'close');
    await c2.waitFor('opponent_reconnecting');

    c1 = connectWsClient(srv.wsUrl, t1);
    await c1.waitFor('connected');
    const [resumed] = await Promise.all([
      c1.waitFor('match_resume'),
      c2.waitFor('opponent_reconnected')
    ]);
    assert.equal(resumed.you.score, 800);
    assert.equal(resumed.seed, m1.seed);

    // Finish ranked duel -> verify Elo MMR updates (+16 / -16)
    c2.send({ type: 'game_over', score: 300, lines: 3, level: 0, board: [] });
    const [end1, end2] = await Promise.all([c1.waitFor('match_end'), c2.waitFor('match_end')]);
    assert.equal(end1.youWon, true);
    assert.equal(end1.mmrDelta, 16);
    assert.equal(end2.mmrDelta, -16);
    assert.equal(end1.user.mmr, 1016);
    assert.equal(end2.user.mmr, 984);

    const rankedBoard = await fetch(`${srv.baseUrl}/api/leaderboard/ranked`, {
      headers: { Authorization: `Bearer ${t1}` }
    }).then((r) => r.json());
    assert.equal(rankedBoard.top[0].mmr, 1016);
    assert.equal(rankedBoard.me.rank, 1);

    c1.ws.close();
    c2.ws.close();
  } finally {
    await srv.close();
  }
});

test('Duel anti-cheat blocks spoofed WS scores, finished rooms auto-clean after TTL, and expired DB rows prune', async () => {
  const srv = await startTestServer({ finishedRoomTtlMs: 120 });
  try {
    const uHonest = srv.store.upsertTelegramUser({ id: '601', first_name: 'Честный' });
    const uCheater = srv.store.upsertTelegramUser({ id: '602', first_name: 'Читер' });
    const tHonest = srv.store.createSession(uHonest.id);
    const tCheater = srv.store.createSession(uCheater.id);

    const cHonest = connectWsClient(srv.wsUrl, tHonest);
    const cCheater = connectWsClient(srv.wsUrl, tCheater);
    await Promise.all([cHonest.waitFor('connected'), cCheater.waitFor('connected')]);

    cHonest.send({ type: 'find_ranked' });
    await cHonest.waitFor('queued');
    cCheater.send({ type: 'find_ranked' });

    const [startHonest] = await Promise.all([
      cHonest.waitFor('match_start'),
      cCheater.waitFor('match_start')
    ]);
    const roomCode = startHonest.code;
    assert.equal(srv.matchmaker.rooms.has(roomCode), true);

    // Honest player scores a legitimate 600 pts with 4 lines
    cHonest.send({ type: 'state', score: 600, lines: 4, level: 0, board: [] });
    await cCheater.waitFor('opponent_state');

    // Cheater sends impossible score-to-lines WS packets & huge line jump -> must be rejected!
    cCheater.send({ type: 'state', score: 500000, lines: 2, level: 99, board: [] });
    cCheater.send({ type: 'state', score: 999999, lines: 500, level: 50, board: [] });

    // Cheater then sends spoofed game_over -> server rejects fake score (keeps 0) and awards win to Honest!
    cCheater.send({ type: 'game_over', score: 500000, lines: 2, level: 99, board: [] });

    const [endHonest, endCheater] = await Promise.all([
      cHonest.waitFor('match_end'),
      cCheater.waitFor('match_end')
    ]);
    assert.equal(endHonest.youWon, true);
    assert.equal(endCheater.youWon, false);
    assert.equal(endHonest.opponentScore, 0);
    assert.equal(endHonest.mmrDelta, 16);
    assert.equal(endCheater.mmrDelta, -16);

    // Finished room must remain briefly for rematch, then auto-clean after finishedRoomTtlMs
    assert.equal(srv.matchmaker.rooms.has(roomCode), true);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(srv.matchmaker.rooms.has(roomCode), false);
    assert.equal(srv.matchmaker.userRoom.has(uHonest.id), false);

    // Verify expired auth codes & sessions pruning
    const now = Date.now();
    srv.store.db
      .prepare(
        "INSERT INTO telegram_auth_codes (code, status, created_at, expires_at) VALUES ('exp_code', 'pending', ?, ?)"
      )
      .run(now - 20000, now - 1000);
    srv.store.db
      .prepare(
        "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES ('exp_sess', ?, ?, ?)"
      )
      .run(uHonest.id, now - 20000, now - 1000);

    const pruned = srv.store.pruneExpired(now);
    assert.equal(pruned.prunedAuthCodes, 1);
    assert.equal(pruned.prunedSessions, 1);

    cHonest.ws.close();
    cCheater.ws.close();
  } finally {
    await srv.close();
  }
});

test('GET /api/users/:id/profile returns ranks, winrate, and last 5 1v1 matches in reverse chronological order', async () => {
  const srv = await startTestServer();
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '701', first_name: 'Анна' });
    const u2 = srv.store.upsertTelegramUser({ id: '702', first_name: 'Борис' });
    srv.store.updateNickname(u1.id, 'AnnaTop');

    srv.store.submitBestRecord(u1.id, { score: 8400, level: 4, lines: 44 });
    srv.store.submitBestRecord(u2.id, { score: 6200, level: 3, lines: 31 });

    // Record 6 matches (5 ranked + 1 private room) -> profile must return the latest 5
    for (let i = 1; i <= 5; i++) {
      srv.store.recordDuelMatch({
        kind: 'ranked',
        p1: { userId: u1.id, score: 1000 + i * 100, lines: 8 + i, level: 1 },
        p2: { userId: u2.id, score: 900, lines: 7, level: 0 },
        winnerUserId: i === 2 ? u2.id : u1.id,
        reason: 'both_topped_out'
      });
    }
    srv.store.recordDuelMatch({
      kind: 'room',
      roomCode: '4321',
      p1: { userId: u2.id, score: 1800, lines: 12, level: 1 },
      p2: { userId: u1.id, score: 1800, lines: 12, level: 1 },
      winnerUserId: null,
      reason: 'both_topped_out'
    });

    const missingResp = await fetch(`${srv.baseUrl}/api/users/99999/profile`);
    assert.equal(missingResp.status, 404);

    const badResp = await fetch(`${srv.baseUrl}/api/users/abc/profile`);
    assert.equal(badResp.status, 400);

    const resp = await fetch(`${srv.baseUrl}/api/users/${u1.id}/profile`);
    assert.equal(resp.status, 200);
    const { profile } = await resp.json();

    assert.equal(profile.displayName, 'AnnaTop');
    assert.equal(profile.bestScore, 8400);
    assert.equal(profile.recordsRank, 1);
    assert.equal(profile.rankedRank, 1);
    assert.equal(profile.rankedGames, 5);
    assert.equal(profile.rankedWins, 4);
    assert.equal(profile.rankedLosses, 1);
    assert.equal(profile.winRate, 80);
    assert.equal(profile.recentMatches.length, 5);
    assert.equal(profile.recentMatches[0].kind, 'room');
    assert.equal(profile.recentMatches[0].outcome, 'draw');
    assert.equal(profile.recentMatches[0].opponent.displayName, 'Борис');
    assert.equal(profile.recentMatches[1].kind, 'ranked');
    assert.equal(profile.recentMatches[1].outcome, 'win');
    assert.ok(profile.recentMatches[1].mmrDelta > 0);
  } finally {
    await srv.close();
  }
});

test('Attack mode WS duel: validates garbage attacks against cleared lines and awards knockout victory', async () => {
  const srv = await startTestServer();
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '801', first_name: 'Атака1' });
    const u2 = srv.store.upsertTelegramUser({ id: '802', first_name: 'Атака2' });
    const t1 = srv.store.createSession(u1.id);
    const t2 = srv.store.createSession(u2.id);

    const c1 = connectWsClient(srv.wsUrl, t1);
    const c2 = connectWsClient(srv.wsUrl, t2);
    await Promise.all([c1.waitFor('connected'), c2.waitFor('connected')]);

    c1.send({ type: 'create_room', rules: 'attack' });
    const created = await c1.waitFor('room_created');
    assert.equal(created.rules, 'attack');

    c2.send({ type: 'join_room', code: created.code });
    const [s1, s2] = await Promise.all([c1.waitFor('match_start'), c2.waitFor('match_start')]);
    assert.equal(s1.rules, 'attack');
    assert.equal(s2.rules, 'attack');

    // Spoofed attack without clearing lines must be blocked by server anti-cheat!
    c1.send({ type: 'attack', lines: 4 });

    // Legitimate 4-line clear -> sends 4 garbage rows to opponent with valid hole 0..9
    c1.send({ type: 'state', score: 1230, lines: 4, level: 0, board: [] });
    await c2.waitFor('opponent_state');
    c1.send({ type: 'attack', lines: 4 });
    const garbageMsg = await c2.waitFor('garbage');
    assert.equal(garbageMsg.lines, 4);
    assert.ok(garbageMsg.hole >= 0 && garbageMsg.hole < 10);

    // Even if Player 2 had slightly higher score (1300 > 1230), topping out in Attack mode is an immediate Knockout win for Player 1!
    c2.send({ type: 'game_over', score: 1300, lines: 6, level: 0, board: [] });
    const [end1, end2] = await Promise.all([c1.waitFor('match_end'), c2.waitFor('match_end')]);
    assert.equal(end1.reason, 'knockout');
    assert.equal(end1.youWon, true);
    assert.equal(end2.youWon, false);

    c1.ws.close();
    c2.ws.close();
  } finally {
    await srv.close();
  }
});

test('Adaptive Bot Duel (start_bot_duel) streams live bot moves, updates mode MMR on Match tier, blocks Easy farming, and supports instant rematch', async () => {
  const srv = await startTestServer({ botSpeedScale: 0.04 });
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '901', first_name: 'Игрок' });
    const t1 = srv.store.createSession(u1.id);

    const c1 = connectWsClient(srv.wsUrl, t1);
    await c1.waitFor('connected');

    c1.send({ type: 'start_bot_duel', rules: 'attack', difficulty: 'match' });
    const startMsg = await c1.waitFor('match_start');
    assert.equal(startMsg.kind, 'bot');
    assert.equal(startMsg.rules, 'attack');
    assert.equal(startMsg.opponent.isBot, true);
    assert.match(startMsg.opponent.displayName, /Бот · 1000 MMR/);

    // Wait for live bot move updates over WebSocket
    const botState = await c1.waitFor((m) => m.type === 'opponent_state' && m.score > 0, 2500);
    assert.ok(botState.score > 0);
    assert.equal(botState.board.length, 20);

    // Human achieves a personal best (1400 pts, 8 lines) and tops out in Attack -> reduced Elo deduction in Attack ONLY, Race stays 1000!
    c1.send({ type: 'game_over', score: 1400, lines: 8, level: 0, board: [] });
    const endMsg = await c1.waitFor('match_end');
    assert.equal(endMsg.kind, 'bot');
    assert.ok(endMsg.mmrDelta < 0 && endMsg.mmrDelta >= -12, `Expected reduced negative Elo delta, got ${endMsg.mmrDelta}`);
    assert.equal(endMsg.user.attackMmr, 1000 + endMsg.mmrDelta);
    assert.equal(endMsg.user.raceMmr, 1000, 'Race MMR must remain untouched by Attack duel');
    assert.equal(endMsg.user.bestScore, 1400);

    // Instant rematch with bot
    c1.send({ type: 'rematch' });
    const rematchStart = await c1.waitFor('match_start');
    assert.equal(rematchStart.kind, 'bot');
    assert.equal(rematchStart.series.opponent, 1);
    c1.send({ type: 'leave_room' });
    await c1.waitFor('match_end');

    // Easy difficulty bot ('easy') must NEVER grant or deduct MMR (anti-farming protection)
    const attackBeforeEasy = srv.store.publicUser(srv.store.getUserById(u1.id)).attackMmr;
    c1.send({ type: 'start_bot_duel', rules: 'attack', difficulty: 'easy' });
    await c1.waitFor('match_start');
    c1.send({ type: 'game_over', score: 500, lines: 4, level: 0, board: [] });
    const easyEnd = await c1.waitFor('match_end');
    assert.equal(easyEnd.mmrDelta, 0);
    assert.equal(easyEnd.user.attackMmr, attackBeforeEasy);

    c1.ws.close();
  } finally {
    await srv.close();
  }
});

test('GET /api/updates/check resolves directly to the highest SemVer release with no-store headers, skipping intermediate patches', async () => {
  const mockReleases = [
    {
      tag_name: 'v0.2.1',
      prerelease: false,
      draft: false,
      html_url: 'https://example.com/021',
      assets: [{ name: 'tetris-v0.2.1.apk', state: 'uploaded', browser_download_url: 'https://example.com/021.apk' }]
    },
    {
      tag_name: 'v0.2.3',
      prerelease: false,
      draft: false,
      html_url: 'https://example.com/023',
      assets: [{ name: 'tetris-v0.2.3.apk', state: 'uploaded', browser_download_url: 'https://example.com/023.apk' }]
    },
    {
      tag_name: 'v0.3.0-dev.1',
      prerelease: true,
      draft: false,
      html_url: 'https://example.com/030dev1',
      assets: [{ name: 'tetris-v0.3.0-dev.1.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev1.apk' }]
    },
    {
      tag_name: 'v0.3.0-dev.5',
      prerelease: true,
      draft: false,
      html_url: 'https://example.com/030dev5',
      assets: [{ name: 'tetris-v0.3.0-dev.5.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev5.apk' }]
    },
    {
      tag_name: 'v0.3.0-dev.3',
      prerelease: true,
      draft: false,
      html_url: 'https://example.com/030dev3',
      assets: [{ name: 'tetris-v0.3.0-dev.3.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev3.apk' }]
    }
  ];

  const srv = await startTestServer({
    fetchReleases: async () => mockReleases
  });
  try {
    const preResp = await fetch(
      `${srv.baseUrl}/api/updates/check?current=0.2.3&channel=prerelease&force=1`
    );
    assert.equal(preResp.status, 200);
    assert.match(preResp.headers.get('cache-control') || '', /no-store/);
    const preData = await preResp.json();
    assert.equal(preData.hasUpdate, true);
    assert.equal(preData.version, '0.3.0-dev.5');
    assert.equal(preData.skippedCount, 2);

    const stableResp = await fetch(
      `${srv.baseUrl}/api/updates/check?current=0.1.0&channel=stable`
    );
    const stableData = await stableResp.json();
    assert.equal(stableData.hasUpdate, true);
    assert.equal(stableData.version, '0.2.3');
    assert.equal(stableData.skippedCount, 1);
  } finally {
    await srv.close();
  }
});

test('Bot difficulty tiers (easy / master) and match rules (attack / race) persist in player profile history', async () => {
  const srv = await startTestServer({ botSpeedScale: 0.05 });
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '951', first_name: 'Илья' });
    const u2 = srv.store.upsertTelegramUser({ id: '952', first_name: 'Павел' });
    const t1 = srv.store.createSession(u1.id);

    const c1 = connectWsClient(srv.wsUrl, t1);
    await c1.waitFor('connected');

    // Launch Master difficulty bot (1450 MMR)
    c1.send({ type: 'start_bot_duel', rules: 'race', difficulty: 'master' });
    const masterStart = await c1.waitFor('match_start');
    assert.equal(masterStart.kind, 'bot');
    assert.match(masterStart.opponent.displayName, /Мастер \(1450\)/);
    c1.send({ type: 'leave_room' });

    // Launch Easy difficulty bot (800 MMR)
    c1.send({ type: 'start_bot_duel', rules: 'attack', difficulty: 'easy' });
    const easyStart = await c1.waitFor('match_start');
    assert.match(easyStart.opponent.displayName, /Лёгкий \(800\)/);
    c1.send({ type: 'leave_room' });

    // Record one attack duel and one race duel -> verify profile returns exact rules tags
    srv.store.recordDuelMatch({
      kind: 'ranked',
      rules: 'attack',
      p1: { userId: u1.id, score: 1200, lines: 8, level: 0 },
      p2: { userId: u2.id, score: 1500, lines: 9, level: 0 },
      winnerUserId: u1.id,
      reason: 'knockout'
    });
    srv.store.recordDuelMatch({
      kind: 'room',
      rules: 'race',
      roomCode: '7788',
      p1: { userId: u1.id, score: 2200, lines: 14, level: 1 },
      p2: { userId: u2.id, score: 1800, lines: 12, level: 1 },
      winnerUserId: u1.id,
      reason: 'ahead_on_topout'
    });

    const profResp = await fetch(`${srv.baseUrl}/api/users/${u1.id}/profile`);
    const { profile } = await profResp.json();
    assert.equal(profile.recentMatches.length, 2);
    assert.equal(profile.recentMatches[0].rules, 'race');
    assert.equal(profile.recentMatches[1].rules, 'attack');

    c1.ws.close();
  } finally {
    await srv.close();
  }
});

test('POST /api/bot/telemetry and GET /api/bot/status ingest real human move telemetry, block spoofed scores, and track bot duel winrate', async () => {
  const srv = await startTestServer({ botSpeedScale: 0.05 });
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '991', first_name: 'ТренерБота' });
    const t1 = srv.store.createSession(u1.id);

    // Unauthenticated telemetry submission must return 401
    const unauth = await fetch(`${srv.baseUrl}/api/bot/telemetry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ piecesPlaced: 12, score: 400, lines: 3 })
    });
    assert.equal(unauth.status, 401);

    // Spoofed score vs lines must return 400
    const spoofed = await fetch(`${srv.baseUrl}/api/bot/telemetry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${t1}`
      },
      body: JSON.stringify({ piecesPlaced: 15, score: 999999, lines: 1 })
    });
    assert.equal(spoofed.status, 400);

    // Valid gameplay telemetry with sampled 20-row placements succeeds and updates learned bucket
    const emptyRows = Array(20).fill(0);
    const validResp = await fetch(`${srv.baseUrl}/api/bot/telemetry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${t1}`
      },
      body: JSON.stringify({
        mode: 'solo',
        rules: 'race',
        inputMethod: 'touch',
        piecesPlaced: 18,
        score: 860,
        lines: 6,
        avgPieceMs: 1950,
        avgThinkMs: 610,
        avgActionsPerPiece: 3.8,
        hardDropRate: 0.22,
        softDropRate: 0.44,
        holdRate: 0.16,
        holesCreatedRate: 0.15,
        tetrisRate: 0.2,
        samples: [
          { b: emptyRows, p: 'T', r: 0, x: 3 },
          { b: emptyRows, p: 'I', r: 0, x: 3 }
        ]
      })
    });
    assert.equal(validResp.status, 200);
    const ingested = await validResp.json();
    assert.equal(ingested.ok, true);
    assert.equal(ingested.bucket, 'intermediate');
    assert.equal(ingested.acceptedMoves, 2);

    // Play a 'match' bot duel to completion -> verifies bot duel counter increments in GET /api/bot/status
    const c1 = connectWsClient(srv.wsUrl, t1);
    await c1.waitFor('connected');
    c1.send({ type: 'start_bot_duel', rules: 'attack', difficulty: 'match', inputMethod: 'touch' });
    await c1.waitFor('match_start');
    c1.send({ type: 'game_over', score: 300, lines: 2, level: 0, board: [] });
    await c1.waitFor('match_end');
    c1.ws.close();

    const statusResp = await fetch(`${srv.baseUrl}/api/bot/status`);
    assert.equal(statusResp.status, 200);
    const summary = await statusResp.json();
    assert.equal(summary.totalGamesLearned, 1);
    assert.equal(summary.totalPiecesLearned, 18);
    assert.equal(summary.totalMoveSamples, 2);
    assert.equal(summary.totalBotDuels, 1);
  } finally {
    await srv.close();
  }
});

test('Web Admin Panel API (/api/admin/*) enforces admin auth, manages players/bans/resets, kicks live WS, and exposes bot evolution', async () => {
  const srv = await startTestServer({ adminTelegramIds: '777001' });
  try {
    const adminUser = srv.store.upsertTelegramUser({
      id: '777001',
      username: 'owner_admin',
      first_name: 'Админ'
    });
    const player2 = srv.store.upsertTelegramUser({
      id: '777002',
      username: 'regular_p2',
      first_name: 'Обычный'
    });
    const player3 = srv.store.upsertTelegramUser({
      id: '777003',
      first_name: 'Удаляемый'
    });

    assert.equal(srv.store.publicUser(adminUser).isAdmin, true);
    assert.equal(srv.store.publicUser(player2).isAdmin, false);

    const adminToken = srv.store.createSession(adminUser.id);
    const p2Token = srv.store.createSession(player2.id);

    srv.store.submitBestRecord(player2.id, { score: 4200, level: 2, lines: 22 });
    srv.store.recordDuelMatch({
      kind: 'ranked',
      p1: { userId: adminUser.id, score: 1500, lines: 10, level: 1 },
      p2: { userId: player2.id, score: 1100, lines: 8, level: 0 },
      winnerUserId: adminUser.id
    });

    // Regular player must receive 403 Forbidden on admin endpoints
    const forbiddenResp = await fetch(`${srv.baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${p2Token}` }
    });
    assert.equal(forbiddenResp.status, 403);

    // Connect player2 on live WebSocket -> admin overview must report onlineCount = 1
    const c2 = connectWsClient(srv.wsUrl, p2Token);
    await c2.waitFor('connected');

    const overviewResp = await fetch(`${srv.baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(overviewResp.status, 200);
    const overview = await overviewResp.json();
    assert.equal(overview.stats.totalUsers, 3);
    assert.equal(overview.live.onlineCount, 1);
    assert.deepEqual(overview.live.onlineUserIds, [player2.id]);
    assert.equal(Array.isArray(overview.bot.buckets), true);

    // Admin updates player2 nickname and MMR
    const patchResp = await fetch(`${srv.baseUrl}/api/admin/users/${player2.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ nickname: 'ProGamer', mmr: 1320 })
    });
    assert.equal(patchResp.status, 200);
    const patched = await patchResp.json();
    assert.equal(patched.user.displayName, 'ProGamer');
    assert.equal(patched.user.mmr, 1320);

    // Owner/self protection: admin cannot ban themselves
    const selfBan = await fetch(`${srv.baseUrl}/api/admin/users/${adminUser.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ isBanned: true })
    });
    assert.equal(selfBan.status, 400);

    // Admin bans player2 -> WS kicked immediately, sessions revoked, hidden from leaderboards
    const closePromise = once(c2.ws, 'close');
    const banResp = await fetch(`${srv.baseUrl}/api/admin/users/${player2.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ isBanned: true })
    });
    assert.equal(banResp.status, 200);
    await closePromise;

    const recBoard = srv.store.getRecordsLeaderboard(10);
    assert.equal(recBoard.top.some((r) => r.id === player2.id), false);

    // Reset player2 record, unban, reset all competitive season, delete player3, and reset bot learning
    const resetRecResp = await fetch(`${srv.baseUrl}/api/admin/users/${player2.id}/reset-record`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(resetRecResp.status, 200);
    assert.equal((await resetRecResp.json()).user.bestScore, 0);

    const resetAllResp = await fetch(`${srv.baseUrl}/api/admin/reset-all-competitive`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(resetAllResp.status, 200);
    assert.equal(srv.store.getUserById(adminUser.id).mmr, 1000);

    const delResp = await fetch(`${srv.baseUrl}/api/admin/users/${player3.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(delResp.status, 200);
    assert.equal(srv.store.getUserById(player3.id), null);

    const botResetResp = await fetch(`${srv.baseUrl}/api/admin/bot/reset`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ bucket: 'all' })
    });
    assert.equal(botResetResp.status, 200);
    assert.equal((await botResetResp.json()).bot.totalGamesLearned, 0);
  } finally {
    await srv.close();
  }
});

test('Bot Duel resilience: recovers orphan bot after server restart, never drops game_over without room, and fast-forwards race chase', async () => {
  const srv = await startTestServer({ botSpeedScale: 0.25 });
  try {
    const u1 = srv.store.upsertTelegramUser({ id: '995', first_name: 'Артём' });
    const t1 = srv.store.createSession(u1.id);

    const c1 = connectWsClient(srv.wsUrl, t1);
    await c1.waitFor('connected');

    // 1. Orphan game_over (room vanished on server restart): must ALWAYS reply with match_end and save personal best!
    c1.send({
      type: 'game_over',
      kind: 'bot',
      rules: 'race',
      score: 3575,
      lines: 15,
      level: 1,
      opponentScore: 640,
      opponentLines: 4,
      opponentLevel: 0
    });
    const orphanEnd = await c1.waitFor('match_end');
    assert.equal(orphanEnd.youWon, true);
    assert.equal(orphanEnd.yourScore, 3575);
    assert.equal(orphanEnd.opponentScore, 640);
    assert.equal(orphanEnd.user.bestScore, 3575);

    // 2. Orphan rematch (room vanished): starts fresh bot duel seamlessly
    c1.send({ type: 'rematch', kind: 'bot', rules: 'race', difficulty: 'match' });
    const freshStart = await c1.waitFor('match_start');
    assert.equal(freshStart.kind, 'bot');
    c1.send({ type: 'leave_room' });
    await c1.waitFor('match_end');

    // 3. Mid-match server restart recovery: resume_bot_duel reconstructs live bot from 640 pts and keeps ticking!
    c1.send({
      type: 'resume_bot_duel',
      seed: 123456,
      rules: 'race',
      difficulty: 'match',
      yourScore: 1800,
      yourLines: 10,
      botScore: 640,
      botLines: 4,
      botBoard: Array(20).fill('..........'),
      series: { you: 1, opponent: 0 }
    });
    const resumed = await c1.waitFor('match_resume');
    assert.equal(resumed.kind, 'bot');
    assert.equal(resumed.opponent.score, 640);

    const progressed = await c1.waitFor((m) => m.type === 'opponent_state' && m.score > 640, 2500);
    assert.ok(progressed.score > 640);

    // 4. Human tops out ahead in Score Race (3575 vs ~650): 18x bot fast-forward resolves match_end rapidly!
    c1.send({ type: 'game_over', kind: 'bot', rules: 'race', score: 3575, lines: 15, level: 1 });
    const raceEnd = await c1.waitFor('match_end', 4000);
    assert.equal(raceEnd.kind, 'bot');
    assert.equal(raceEnd.yourScore, 3575);

    c1.ws.close();
  } finally {
    await srv.close();
  }
});

test('Separate Race vs Attack ratings, mode-scoped leaderboards, and mode-specific Bot calibration', async () => {
  const srv = await startTestServer({ botSpeedScale: 0.25, adminTelegramIds: '777999' });
  try {
    const admin = srv.store.upsertTelegramUser({ id: '777999', first_name: 'Админ' });
    const p1 = srv.store.upsertTelegramUser({ id: '888111', first_name: 'Гонщик' });
    const p2 = srv.store.upsertTelegramUser({ id: '888222', first_name: 'Атакер' });
    const adminToken = srv.store.createSession(admin.id);
    const t1 = srv.store.createSession(p1.id);

    // Admin sets Гонщик to 1360 MMR (Мастер) in Race, but 920 MMR (Бронза) in Attack
    const patchRes = await fetch(`${srv.baseUrl}/api/admin/users/${p1.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ raceMmr: 1360, attackMmr: 920 })
    });
    assert.equal(patchRes.status, 200);
    const patchedUser = (await patchRes.json()).user;
    assert.equal(patchedUser.raceMmr, 1360);
    assert.equal(patchedUser.raceRank.id, 'master');
    assert.equal(patchedUser.attackMmr, 920);
    assert.equal(patchedUser.attackRank.id, 'bronze');

    // Атакер wins an Attack match against Гонщик -> Атакер leads Attack leaderboard, Гонщик still leads Race leaderboard!
    srv.store.recordDuelMatch({
      kind: 'ranked',
      rules: 'attack',
      p1: { userId: p2.id, score: 1500, lines: 10, level: 1 },
      p2: { userId: p1.id, score: 800, lines: 5, level: 0 },
      winnerUserId: p2.id,
      reason: 'knockout'
    });

    const raceBoard = await fetch(`${srv.baseUrl}/api/leaderboard/ranked?rules=race`, {
      headers: { Authorization: `Bearer ${t1}` }
    }).then((r) => r.json());
    const attackBoard = await fetch(`${srv.baseUrl}/api/leaderboard/ranked?rules=attack`, {
      headers: { Authorization: `Bearer ${t1}` }
    }).then((r) => r.json());

    assert.equal(raceBoard.rules, 'race');
    assert.equal(raceBoard.top[0].id, p1.id);
    assert.equal(raceBoard.top[0].mmr, 1360);
    assert.equal(raceBoard.top[0].rankTier.id, 'master');

    assert.equal(attackBoard.rules, 'attack');
    assert.equal(attackBoard.top[0].id, p2.id);
    assert.ok(attackBoard.top[0].mmr > 1000);

    // When Гонщик starts a 'match' Bot duel in Race vs Attack, the Bot matches his mode-specific MMR (1360 vs ~907)!
    const c1 = connectWsClient(srv.wsUrl, t1);
    await c1.waitFor('connected');

    c1.send({ type: 'start_bot_duel', rules: 'race', difficulty: 'match' });
    const raceBotStart = await c1.waitFor('match_start');
    assert.equal(raceBotStart.opponent.mmr, 1360);
    c1.send({ type: 'leave_room' });
    await c1.waitFor('match_end');

    c1.send({ type: 'start_bot_duel', rules: 'attack', difficulty: 'match' });
    const attackBotStart = await c1.waitFor('match_start');
    assert.ok(
      attackBotStart.opponent.mmr < 950,
      `Expected Attack bot MMR to match player's low Attack rating (<950), got ${attackBotStart.opponent.mmr}`
    );
    c1.send({ type: 'leave_room' });
    await c1.waitFor('match_end');

    c1.ws.close();
  } finally {
    await srv.close();
  }
});
