import './styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { AppLauncher } from '@capacitor/app-launcher';

const AppUpdater = registerPlugin('AppUpdater');
import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  PIECE_COLORS,
  SHAPES,
  TetrisEngine
} from '@shared/tetris-core.js';
import { sfx } from './audio.js';
import { NetworkClient } from './network.js';
import { checkForAppUpdate } from './updater.js';

const net = new NetworkClient();

const state = {
  user: null,
  offline: false,
  selectedMode: 'classic',
  isMultiplayer: false,
  roomCode: null,
  opponent: null,
  opponentBoard: null,
  opponentScore: 0,
  paused: false,
  running: false,
  softDropActive: false,
  updateInfo: null,
  rafId: 0,
  lastTick: 0,
  dropAcc: 0,
  lastSyncAt: 0,
  tgPollTimer: null,
  toastTimer: null
};

const engine = new TetrisEngine({ mode: 'classic' });

// --- DOM refs ---
const screens = {
  auth: document.getElementById('screen-auth'),
  lobby: document.getElementById('screen-lobby'),
  game: document.getElementById('screen-game')
};

const boardCanvas = document.getElementById('canvas-board');
const boardCtx = boardCanvas.getContext('2d');
const holdCanvas = document.getElementById('canvas-hold');
const holdCtx = holdCanvas.getContext('2d');
const nextCanvas = document.getElementById('canvas-next');
const nextCtx = nextCanvas.getContext('2d');
const oppCanvas = document.getElementById('canvas-opponent');
const oppCtx = oppCanvas.getContext('2d');

const $ = (id) => document.getElementById(id);

function fitBoardCanvas() {
  const wrap = boardCanvas.parentElement;
  if (!wrap) return;
  const availW = Math.max(120, wrap.clientWidth - (engine.mode === 'battle' ? 14 : 4));
  const availH = Math.max(240, wrap.clientHeight - 4);
  const cell = Math.max(12, Math.floor(Math.min(availW / BOARD_WIDTH, availH / BOARD_HEIGHT)));
  const cssW = cell * BOARD_WIDTH;
  const cssH = cell * BOARD_HEIGHT;
  boardCanvas.style.width = `${cssW}px`;
  boardCanvas.style.height = `${cssH}px`;
  const bar = $('garbage-bar');
  if (bar) bar.style.height = `${cssH}px`;
}

function showScreen(name) {
  for (const [key, el] of Object.entries(screens)) {
    el.classList.toggle('active', key === name);
  }
  if (name === 'game') {
    requestAnimationFrame(fitBoardCanvas);
  }
}

window.addEventListener('resize', () => {
  if (screens.game.classList.contains('active')) fitBoardCanvas();
});

function deriveTgDeepLink(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 't.me' || parsed.hostname === 'telegram.me') {
      const domain = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      const start = parsed.searchParams.get('start');
      if (domain) {
        return start
          ? `tg://resolve?domain=${encodeURIComponent(domain)}&start=${encodeURIComponent(start)}`
          : `tg://resolve?domain=${encodeURIComponent(domain)}`;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function openExternalUrl(url, preferNativeScheme = null) {
  const tgUrl = preferNativeScheme || deriveTgDeepLink(url);
  if (Capacitor.isNativePlatform()) {
    if (tgUrl) {
      try {
        await AppLauncher.openUrl({ url: tgUrl });
        return 'tg://';
      } catch {
        // Telegram scheme not available, fall through to https
      }
    }
    try {
      await AppLauncher.openUrl({ url });
      return 'intent-https';
    } catch {
      // fall through to Browser plugin
    }
    try {
      await Browser.open({ url });
      return 'browser';
    } catch {
      // ignore
    }
  }
  if (tgUrl) {
    window.location.href = tgUrl;
    setTimeout(() => window.open(url, '_blank', 'noopener,noreferrer'), 600);
    return 'web-tg';
  }
  window.open(url, '_blank', 'noopener,noreferrer');
  return 'web';
}

async function runUpdateCheck(manual = false) {
  if (typeof __APP_VERSION__ === 'undefined') return;
  try {
    if (manual) {
      $('btn-check-update').textContent = 'Проверяем...';
    }
    const info = await checkForAppUpdate(__APP_VERSION__);
    if (info.hasUpdate) {
      state.updateInfo = info;
      $('update-title').textContent = `Доступна версия v${info.version}`;
      $('update-sub').textContent = `У вас v${__APP_VERSION__} · скачать APK с GitHub`;
      $('update-banner').classList.remove('hidden');
    } else if (manual) {
      $('btn-check-update').textContent = 'У вас последняя версия';
      setTimeout(() => {
        $('btn-check-update').textContent = 'Проверить обновления';
      }, 2500);
      return;
    }
  } catch {
    if (manual) {
      $('btn-check-update').textContent = 'Ошибка проверки';
      setTimeout(() => {
        $('btn-check-update').textContent = 'Проверить обновления';
      }, 2500);
      return;
    }
  }
  if (manual) {
    $('btn-check-update').textContent = 'Проверить обновления';
  }
}

function setStatus(id, text, isError = false) {
  const el = $(id);
  if (!text) {
    el.classList.add('hidden');
    el.textContent = '';
    el.classList.remove('error');
    return;
  }
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
}

function showToast(text, duration = 1200) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

function vibrate(ms = 12) {
  if (navigator.vibrate) {
    try {
      navigator.vibrate(ms);
    } catch {
      // ignore
    }
  }
}

function updateProfileUI() {
  const u = state.user;
  if (!u) return;
  $('profile-name').textContent = u.displayName;
  $('profile-avatar').textContent = (u.displayName || '?').slice(0, 1).toUpperCase();
  $('profile-meta').textContent = state.offline
    ? 'Офлайн режим'
    : `Рейтинг: ${u.rating} · ${u.isTelegram ? 'Telegram' : 'Гость'}`;
  $('stat-best').textContent = String(u.bestScore || 0);
  $('stat-wins').textContent = String(u.wins || 0);
  $('stat-losses').textContent = String(u.losses || 0);
}

function updateHud() {
  $('hud-score').textContent = String(engine.score);
  $('hud-lines').textContent = String(engine.lines);
  $('hud-level').textContent = String(engine.level);

  const bar = $('garbage-bar');
  if (engine.mode === 'battle') {
    bar.classList.remove('hidden');
    const pct = Math.min(100, (engine.pendingGarbage / 12) * 100);
    $('garbage-fill').style.height = `${pct}%`;
  } else {
    bar.classList.add('hidden');
  }
}

// --- Rendering ---
function drawCell(ctx, x, y, size, color, alpha = 1) {
  const px = x * size;
  const py = y * size;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.fillRect(px + 1, py + 1, size - 2, size - 2);
  ctx.fillStyle = 'rgba(255,255,255,0.22)';
  ctx.fillRect(px + 2, py + 2, size - 4, Math.max(2, Math.floor(size * 0.16)));
  ctx.strokeStyle = 'rgba(0,0,0,0.35)';
  ctx.lineWidth = 1;
  ctx.strokeRect(px + 0.5, py + 0.5, size - 1, size - 1);
  ctx.restore();
}

function renderMiniPiece(ctx, type, offsetY, boxW, cellSize) {
  if (!type) return;
  const shape = SHAPES[type];
  const color = PIECE_COLORS[type];
  let minX = shape[0].length;
  let maxX = -1;
  let minY = shape.length;
  let maxY = -1;
  for (let y = 0; y < shape.length; y++) {
    for (let x = 0; x < shape[y].length; x++) {
      if (shape[y][x]) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
  }
  const w = (maxX - minX + 1) * cellSize;
  const startX = (boxW - w) / 2 - minX * cellSize;
  const startY = offsetY - minY * cellSize;

  for (let y = 0; y < shape.length; y++) {
    for (let x = 0; x < shape[y].length; x++) {
      if (!shape[y][x]) continue;
      ctx.fillStyle = color;
      ctx.fillRect(
        startX + x * cellSize + 1,
        startY + y * cellSize + 1,
        cellSize - 2,
        cellSize - 2
      );
    }
  }
}

function renderBoard() {
  const cell = boardCanvas.width / BOARD_WIDTH;
  boardCtx.clearRect(0, 0, boardCanvas.width, boardCanvas.height);

  // Grid background
  boardCtx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  boardCtx.lineWidth = 1;
  for (let x = 1; x < BOARD_WIDTH; x++) {
    boardCtx.beginPath();
    boardCtx.moveTo(x * cell, 0);
    boardCtx.lineTo(x * cell, boardCanvas.height);
    boardCtx.stroke();
  }
  for (let y = 1; y < BOARD_HEIGHT; y++) {
    boardCtx.beginPath();
    boardCtx.moveTo(0, y * cell);
    boardCtx.lineTo(boardCanvas.width, y * cell);
    boardCtx.stroke();
  }

  // Locked blocks
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    for (let x = 0; x < BOARD_WIDTH; x++) {
      const code = engine.board[y][x];
      if (code) drawCell(boardCtx, x, y, cell, PIECE_COLORS[code] || '#64748b');
    }
  }

  // Ghost + active piece
  if (engine.current && !engine.gameOver) {
    const ghostY = engine.getGhostY();
    const { matrix, x: px, y: py, type } = engine.current;
    const color = PIECE_COLORS[type];

    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        if (ghostY + y >= 0) {
          drawCell(boardCtx, px + x, ghostY + y, cell, color, 0.22);
        }
      }
    }

    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        if (py + y >= 0) {
          drawCell(boardCtx, px + x, py + y, cell, color, 1);
        }
      }
    }
  }

  // Hold & Next
  holdCtx.clearRect(0, 0, holdCanvas.width, holdCanvas.height);
  renderMiniPiece(holdCtx, engine.holdType, 16, holdCanvas.width, 14);

  nextCtx.clearRect(0, 0, nextCanvas.width, nextCanvas.height);
  engine.queue.slice(0, 4).forEach((type, idx) => {
    renderMiniPiece(nextCtx, type, 12 + idx * 45, nextCanvas.width, 13);
  });

  // Opponent mini board
  if (state.isMultiplayer) {
    const oc = oppCanvas.width / BOARD_WIDTH;
    oppCtx.clearRect(0, 0, oppCanvas.width, oppCanvas.height);
    if (Array.isArray(state.opponentBoard)) {
      for (let y = 0; y < Math.min(BOARD_HEIGHT, state.opponentBoard.length); y++) {
        const row = state.opponentBoard[y];
        for (let x = 0; x < BOARD_WIDTH; x++) {
          const ch = row[x];
          if (ch && ch !== '.') {
            oppCtx.fillStyle = PIECE_COLORS[ch] || '#64748b';
            oppCtx.fillRect(x * oc + 0.5, y * oc + 0.5, oc - 1, oc - 1);
          }
        }
      }
    }
  }
}

// --- Game Loop & Logic ---
function handleLockOutcome(res) {
  if (!res) return;
  if (res.linesCleared > 0) {
    sfx.clear(res.linesCleared);
    vibrate(res.linesCleared >= 4 ? 35 : 18);
    if (res.linesCleared === 4) showToast('TETRIS!');
    else if (res.linesCleared >= 2) showToast(`${res.linesCleared} линии!`);
  }
  if (res.garbageReceived > 0) {
    sfx.garbage();
    vibrate(28);
    showToast(`+${res.garbageReceived} мусор`);
  }
  if (res.attackSent > 0 && state.isMultiplayer && engine.mode === 'battle') {
    net.send({ type: 'attack', lines: res.attackSent });
    showToast(`Отправлено ${res.attackSent}!`);
  }
  if (res.gameOver) {
    onLocalGameOver();
  }
}

function syncStateToServer(force = false) {
  if (!state.isMultiplayer) return;
  const now = performance.now();
  if (!force && now - state.lastSyncAt < 100) return;
  state.lastSyncAt = now;
  net.send({
    type: 'state',
    board: engine.serializeBoardCompact(),
    score: engine.score,
    lines: engine.lines,
    level: engine.level
  });
}

function startGame({ mode, seed, multiplayer = false, roomCode = null, opponent = null }) {
  engine.reset(mode, seed ?? Date.now());
  state.isMultiplayer = multiplayer;
  state.roomCode = roomCode;
  state.opponent = opponent;
  state.opponentBoard = null;
  state.opponentScore = 0;
  state.paused = false;
  state.running = true;
  state.dropAcc = 0;
  state.lastTick = performance.now();

  $('game-mode-label').textContent = mode === 'battle' ? 'БАТТЛ 1×1' : 'КЛАССИКА';
  const roomTag = $('game-room-label');
  if (roomCode) {
    roomTag.textContent = `#${roomCode}`;
    roomTag.classList.remove('hidden');
  } else {
    roomTag.classList.add('hidden');
  }

  const oppPanel = $('opponent-panel');
  if (multiplayer && opponent) {
    $('opponent-name').textContent = opponent.displayName;
    $('opponent-score').textContent = '0';
    oppPanel.classList.remove('hidden');
  } else {
    oppPanel.classList.add('hidden');
  }

  $('btn-pause').classList.toggle('hidden', multiplayer);
  $('modal-result').classList.add('hidden');
  setStatus('lobby-status', '');

  updateHud();
  renderBoard();
  showScreen('game');
  syncStateToServer(true);

  cancelAnimationFrame(state.rafId);
  state.rafId = requestAnimationFrame(gameLoop);
}

function stopGameLoop() {
  state.running = false;
  cancelAnimationFrame(state.rafId);
}

function gameLoop(now) {
  if (!state.running) return;
  const dt = Math.min(100, now - state.lastTick);
  state.lastTick = now;

  if (!state.paused && !engine.gameOver) {
    state.dropAcc += dt;
    const baseInterval = engine.getDropInterval();
    const interval = state.softDropActive ? Math.min(75, baseInterval / 5) : baseInterval;
    if (state.dropAcc >= interval) {
      state.dropAcc -= interval;
      const res = engine.stepDown();
      if (res.locked) {
        state.softDropActive = false;
        handleLockOutcome(res);
      } else if (state.softDropActive) {
        engine.score += 1;
      }
      updateHud();
      syncStateToServer(res.locked);
    }
  }

  renderBoard();
  state.rafId = requestAnimationFrame(gameLoop);
}

async function onLocalGameOver() {
  sfx.gameOver();
  stopGameLoop();

  if (state.isMultiplayer) {
    net.send({
      type: 'game_over',
      score: engine.score,
      lines: engine.lines
    });
    if (engine.mode === 'classic') {
      showResultModal({
        title: 'Вы завершили',
        subtitle: 'Ждём окончания игры соперника...',
        yourScore: engine.score,
        oppScore: state.opponentScore,
        showOpp: true,
        rematchText: 'В меню'
      });
    }
    return;
  }

  // Solo game over
  if (!state.offline && state.user) {
    const updated = await net.submitSoloScore(engine.score);
    if (updated) {
      state.user = updated;
      updateProfileUI();
    }
  } else if (state.user) {
    state.user.bestScore = Math.max(state.user.bestScore || 0, engine.score);
    updateProfileUI();
  }

  showResultModal({
    title: 'Игра окончена',
    subtitle: `Линий очищено: ${engine.lines} · Уровень: ${engine.level}`,
    yourScore: engine.score,
    showOpp: false,
    rematchText: 'Заново'
  });
}

function showResultModal({ title, subtitle, yourScore, oppScore = 0, showOpp = false, rematchText = 'Сыграть ещё' }) {
  $('result-title').textContent = title;
  $('result-subtitle').textContent = subtitle || '';
  $('result-your-score').textContent = String(yourScore);
  $('result-opp-score').textContent = String(oppScore);
  $('result-opp-wrap').classList.toggle('hidden', !showOpp);
  $('btn-result-again').textContent = rematchText;
  $('modal-result').classList.remove('hidden');
}

function performAction(action) {
  if (!state.running || state.paused || engine.gameOver) return;
  let changed = false;

  if (action === 'left') {
    changed = engine.move(-1, 0);
    if (changed) sfx.move();
  } else if (action === 'right') {
    changed = engine.move(1, 0);
    if (changed) sfx.move();
  } else if (action === 'down') {
    const res = engine.stepDown();
    changed = true;
    if (res.locked) handleLockOutcome(res);
    else engine.score += 1;
    state.dropAcc = 0;
  } else if (action === 'rotate') {
    changed = engine.rotate(1);
    if (changed) sfx.rotate();
  } else if (action === 'rotate_ccw') {
    changed = engine.rotate(-1);
    if (changed) sfx.rotate();
  } else if (action === 'hold') {
    changed = engine.hold();
    if (changed) sfx.move();
  } else if (action === 'drop') {
    const res = engine.hardDrop();
    sfx.drop();
    vibrate(14);
    handleLockOutcome(res);
    state.dropAcc = 0;
    changed = true;
  }

  if (changed) {
    updateHud();
    renderBoard();
    syncStateToServer(action === 'drop');
  }
}

// --- WebSocket Message Handling ---
net.on('ws_open', () => {
  setStatus('lobby-status', '');
});

net.on('ws_close', () => {
  if (!state.offline && screens.lobby.classList.contains('active')) {
    setStatus('lobby-status', 'Нет связи с сервером. Переподключение...', true);
    setTimeout(() => {
      if (state.user && !state.offline) net.connectWs();
    }, 2500);
  }
});

net.on('ws_message', (msg) => {
  switch (msg.type) {
    case 'queued':
      setStatus(
        'lobby-status',
        `Поиск соперника (${msg.mode === 'battle' ? 'Баттл' : 'Классика'})...`
      );
      break;
    case 'room_created':
      setStatus(
        'lobby-status',
        `Комната создана! Код: ${msg.code} — отправьте другу для входа.`
      );
      break;
    case 'match_start':
      startGame({
        mode: msg.mode,
        seed: msg.seed,
        multiplayer: true,
        roomCode: msg.code,
        opponent: msg.opponent
      });
      break;
    case 'opponent_state':
      state.opponentBoard = msg.board;
      state.opponentScore = msg.score || 0;
      $('opponent-score').textContent = String(state.opponentScore);
      break;
    case 'garbage':
      if (engine.mode === 'battle' && !engine.gameOver) {
        engine.queueGarbage(msg.lines);
        updateHud();
        showToast(`Входящий мусор: +${msg.lines}`);
      }
      break;
    case 'opponent_finished':
      showToast('Соперник завершил! Добейте свой счёт.');
      break;
    case 'match_end':
      stopGameLoop();
      {
        const title = msg.draw ? 'Ничья!' : msg.youWon ? 'Победа! 🏆' : 'Поражение';
        const reasonText =
          msg.reason === 'opponent_left'
            ? 'Соперник покинул игру'
            : msg.mode === 'battle'
            ? 'Режим Баттл 1×1'
            : 'Итог по очкам';
        showResultModal({
          title,
          subtitle: reasonText,
          yourScore: msg.yourScore,
          oppScore: msg.opponentScore,
          showOpp: true,
          rematchText: 'Реванш'
        });
        // Refresh profile rating/stats
        net.getMe().then(({ user }) => {
          state.user = user;
          updateProfileUI();
        }).catch(() => {});
      }
      break;
    case 'rematch_requested':
      showToast('Соперник хочет реванш!');
      break;
    case 'opponent_left':
      showToast('Соперник вышел');
      break;
    case 'error':
      setStatus('lobby-status', msg.message || 'Ошибка сервера', true);
      break;
    default:
      break;
  }
});

// --- Auth & UI Wiring ---
function enterLobby(user, isOffline = false) {
  state.user = user;
  state.offline = isOffline;
  updateProfileUI();
  showScreen('lobby');
  setStatus('lobby-status', isOffline ? 'Вы в офлайн-режиме — доступна одиночная игра.' : '');
  if (!isOffline) net.connectWs();
}

$('input-server-url').value = net.serverUrl;
$('input-server-url').addEventListener('change', (e) => {
  net.setServerUrl(e.target.value);
});

$('btn-guest-login').addEventListener('click', async () => {
  try {
    setStatus('tg-auth-status', 'Входим...');
    const user = await net.loginGuest($('input-guest-name').value);
    setStatus('tg-auth-status', '');
    enterLobby(user, false);
  } catch (err) {
    setStatus(
      'tg-auth-status',
      `Не удалось подключиться к серверу: ${err.message}. Можно сыграть офлайн.`,
      true
    );
  }
});

$('btn-tg-login').addEventListener('click', async () => {
  try {
    setStatus('tg-auth-status', 'Создаём ссылку для входа через Telegram...');
    const { code, deepLink, tgLink } = await net.startTelegramAuth();
    const resolvedTgLink = tgLink || deriveTgDeepLink(deepLink);
    const statusBox = $('tg-auth-status');
    statusBox.classList.remove('hidden', 'error');
    const result = await openExternalUrl(deepLink, resolvedTgLink);
    statusBox.innerHTML =
      `Открыт Telegram (${result}). Нажмите <b>Start</b> в боте.<br>` +
      `<a id="tg-manual-link" href="${resolvedTgLink || deepLink}">Открыть Telegram вручную</a>`;
    $('tg-manual-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      openExternalUrl(deepLink, resolvedTgLink);
    });

    clearInterval(state.tgPollTimer);
    state.tgPollTimer = setInterval(async () => {
      try {
        const res = await net.pollTelegramAuth(code);
        if (res.status === 'approved') {
          clearInterval(state.tgPollTimer);
          net.setToken(res.token);
          setStatus('tg-auth-status', '');
          enterLobby(res.user, false);
        } else if (res.status === 'expired' || res.status === 'not_found') {
          clearInterval(state.tgPollTimer);
          setStatus('tg-auth-status', 'Код входа истёк. Попробуйте снова.', true);
        }
      } catch {
        // retry on next tick
      }
    }, 2000);
  } catch (err) {
    setStatus('tg-auth-status', err.message, true);
  }
});

$('btn-check-update').addEventListener('click', () => runUpdateCheck(true));
$('btn-update-close').addEventListener('click', () => $('update-banner').classList.add('hidden'));
$('btn-update-download').addEventListener('click', async () => {
  const info = state.updateInfo;
  if (!info?.apkUrl) {
    if (info?.releaseUrl) openExternalUrl(info.releaseUrl);
    return;
  }

  if (!Capacitor.isNativePlatform()) {
    openExternalUrl(info.apkUrl);
    return;
  }

  const btn = $('btn-update-download');
  const sub = $('update-sub');
  btn.disabled = true;
  btn.textContent = '0%';
  sub.textContent = 'Скачивание APK во временную папку...';

  let listener = null;
  try {
    listener = await AppUpdater.addListener('downloadProgress', (prog) => {
      const pct = prog?.percent ?? 0;
      btn.textContent = `${pct}%`;
      sub.textContent = `Загружено ${pct}%...`;
    });

    const res = await AppUpdater.downloadAndInstall({
      url: info.apkUrl,
      fileName: info.apkName || `tetris-online-v${info.version}.apk`
    });

    if (res?.status === 'needs_permission') {
      sub.textContent = 'Разрешите установку из этого источника и нажмите «Обновить» снова.';
      btn.textContent = 'Обновить';
    } else {
      sub.textContent = 'Открыт установщик. После запуска временный файл удалится сам.';
      btn.textContent = 'Готово';
    }
  } catch (err) {
    sub.textContent = err?.message || 'Не удалось скачать APK';
    btn.textContent = 'Повторить';
  } finally {
    btn.disabled = false;
    if (listener?.remove) listener.remove();
  }
});

$('btn-auth-offline').addEventListener('click', () => {
  enterLobby(
    {
      id: 0,
      displayName: $('input-guest-name').value.trim() || 'Офлайн игрок',
      rating: 1000,
      wins: 0,
      losses: 0,
      bestScore: 0,
      isGuest: true,
      isTelegram: false
    },
    true
  );
});

document.querySelectorAll('.mode-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.selectedMode = btn.dataset.mode;
  });
});

$('btn-quick-match').addEventListener('click', () => {
  if (state.offline) {
    setStatus('lobby-status', 'Онлайн недоступен в офлайн-режиме.', true);
    return;
  }
  net.connectWs();
  net.send({ type: 'quick_match', mode: state.selectedMode });
});

$('btn-create-room').addEventListener('click', () => {
  if (state.offline) {
    setStatus('lobby-status', 'Онлайн недоступен в офлайн-режиме.', true);
    return;
  }
  net.connectWs();
  net.send({ type: 'create_room', mode: state.selectedMode });
});

$('btn-join-room').addEventListener('click', () => {
  if (state.offline) {
    setStatus('lobby-status', 'Онлайн недоступен в офлайн-режиме.', true);
    return;
  }
  const code = $('input-room-code').value.trim().toUpperCase();
  if (code.length < 4) {
    setStatus('lobby-status', 'Введите 4-значный код комнаты.', true);
    return;
  }
  net.connectWs();
  net.send({ type: 'join_room', code });
});

$('btn-play-solo').addEventListener('click', () => {
  startGame({ mode: state.selectedMode, seed: Date.now(), multiplayer: false });
});

$('btn-leave-game').addEventListener('click', () => {
  stopGameLoop();
  if (state.isMultiplayer) net.send({ type: 'leave_room' });
  state.isMultiplayer = false;
  showScreen('lobby');
});

$('btn-mute').addEventListener('click', () => {
  sfx.muted = !sfx.muted;
  $('btn-mute').textContent = sfx.muted ? '🔇' : '🔊';
});

$('btn-pause').addEventListener('click', () => {
  if (state.isMultiplayer) return;
  state.paused = !state.paused;
  $('btn-pause').textContent = state.paused ? '▶' : '⏸';
  if (state.paused) showToast('ПАУЗА', 60000);
  else $('toast').classList.add('hidden');
});

$('btn-result-again').addEventListener('click', () => {
  if (state.isMultiplayer) {
    net.send({ type: 'rematch' });
    $('btn-result-again').textContent = 'Ждём соперника...';
  } else {
    startGame({ mode: state.selectedMode, seed: Date.now(), multiplayer: false });
  }
});

$('btn-result-menu').addEventListener('click', () => {
  $('modal-result').classList.add('hidden');
  if (state.isMultiplayer) net.send({ type: 'leave_room' });
  state.isMultiplayer = false;
  showScreen('lobby');
});

$('btn-logout').addEventListener('click', () => {
  stopGameLoop();
  net.disconnectWs();
  net.setToken(null);
  state.user = null;
  state.offline = false;
  showScreen('auth');
});

$('btn-open-leaders').addEventListener('click', async () => {
  $('modal-leaders').classList.remove('hidden');
  const list = $('leaders-list');
  if (state.offline) {
    list.textContent = 'Таблица лидеров доступна онлайн.';
    return;
  }
  list.textContent = 'Загрузка...';
  try {
    const rows = await net.getLeaderboard();
    list.innerHTML = rows.length
      ? rows
          .map(
            (u, i) => `
          <div class="leader-row">
            <span>${i + 1}. ${u.displayName} ${u.isTelegram ? '✈️' : ''}</span>
            <strong>${u.rating} · ${u.bestScore}</strong>
          </div>`
          )
          .join('')
      : 'Пока нет игроков';
  } catch (err) {
    list.textContent = `Ошибка: ${err.message}`;
  }
});

$('btn-close-leaders').addEventListener('click', () => {
  $('modal-leaders').classList.add('hidden');
});

// --- Touch Buttons (with repeat on hold for left/right/down) ---
document.querySelectorAll('.ctrl-btn').forEach((btn) => {
  const action = btn.dataset.action;
  let repeatTimer = null;
  let delayTimer = null;

  const stopRepeat = () => {
    clearTimeout(delayTimer);
    clearInterval(repeatTimer);
  };

  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    performAction(action);
    if (action === 'left' || action === 'right' || action === 'down') {
      stopRepeat();
      delayTimer = setTimeout(() => {
        repeatTimer = setInterval(() => performAction(action), action === 'down' ? 40 : 48);
      }, 120);
    }
  });
  btn.addEventListener('pointerup', stopRepeat);
  btn.addEventListener('pointercancel', stopRepeat);
  btn.addEventListener('pointerleave', stopRepeat);
});

// --- Continuous Touch Gestures & Hold-to-Soft-Drop on Board ---
let dragState = null;
let holdDropTimer = null;

function clearBoardTouch() {
  clearTimeout(holdDropTimer);
  holdDropTimer = null;
  state.softDropActive = false;
  dragState = null;
}

boardCanvas.addEventListener('pointerdown', (e) => {
  if (!state.running || state.paused || engine.gameOver) return;
  e.preventDefault();
  boardCanvas.setPointerCapture?.(e.pointerId);
  const now = performance.now();
  dragState = {
    startX: e.clientX,
    startY: e.clientY,
    lastX: e.clientX,
    lastY: e.clientY,
    accX: 0,
    accY: 0,
    axis: null, // 'x' | 'y'
    moved: false,
    startTime: now
  };
  clearTimeout(holdDropTimer);
  holdDropTimer = setTimeout(() => {
    if (dragState && !dragState.moved) {
      state.softDropActive = true;
      vibrate(8);
    }
  }, 240);
});

boardCanvas.addEventListener('pointermove', (e) => {
  if (!dragState || !state.running || state.paused || engine.gameOver) return;
  e.preventDefault();
  const rect = boardCanvas.getBoundingClientRect();
  const stepX = Math.max(30, (rect.width / BOARD_WIDTH) * 1.15);
  const stepY = Math.max(32, (rect.height / BOARD_HEIGHT) * 1.35);

  const totalDx = e.clientX - dragState.startX;
  const totalDy = e.clientY - dragState.startY;
  const dx = e.clientX - dragState.lastX;
  const dy = e.clientY - dragState.lastY;
  dragState.lastX = e.clientX;
  dragState.lastY = e.clientY;

  if (!dragState.axis && (Math.abs(totalDx) > 14 || Math.abs(totalDy) > 14)) {
    dragState.axis = Math.abs(totalDx) >= Math.abs(totalDy) ? 'x' : 'y';
    dragState.moved = true;
    clearTimeout(holdDropTimer);
    holdDropTimer = null;
  }

  if (dragState.axis === 'x') {
    dragState.accX += dx;
    if (dragState.accX >= stepX) {
      performAction('right');
      dragState.accX -= stepX;
    } else if (dragState.accX <= -stepX) {
      performAction('left');
      dragState.accX += stepX;
    }
  } else if (dragState.axis === 'y') {
    dragState.accY += dy;
    if (dragState.accY >= stepY) {
      performAction('down');
      dragState.accY -= stepY;
    }
  }
});

boardCanvas.addEventListener('pointerup', (e) => {
  if (!dragState) {
    clearBoardTouch();
    return;
  }
  const dt = performance.now() - dragState.startTime;
  const totalDx = e.clientX - dragState.startX;
  const totalDy = e.clientY - dragState.startY;
  const wasHoldingDrop = state.softDropActive;
  const wasMoved = dragState.moved;
  clearBoardTouch();

  if (wasHoldingDrop) return;

  if (!wasMoved && Math.abs(totalDx) < 16 && Math.abs(totalDy) < 16 && dt < 240) {
    performAction('rotate');
  } else if (totalDy > 95 && totalDy > Math.abs(totalDx) * 2 && dt < 200) {
    performAction('drop');
  }
});

boardCanvas.addEventListener('pointercancel', clearBoardTouch);
boardCanvas.addEventListener('pointerleave', (e) => {
  if (e.buttons === 0) clearBoardTouch();
});

// --- Keyboard Controls ---
window.addEventListener('keydown', (e) => {
  if (!state.running) return;
  if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space'].includes(e.code)) {
    e.preventDefault();
  }
  if (e.code === 'ArrowLeft' || e.code === 'KeyA') performAction('left');
  else if (e.code === 'ArrowRight' || e.code === 'KeyD') performAction('right');
  else if (e.code === 'ArrowDown' || e.code === 'KeyS') performAction('down');
  else if (e.code === 'ArrowUp' || e.code === 'KeyX' || e.code === 'KeyW') performAction('rotate');
  else if (e.code === 'KeyZ') performAction('rotate_ccw');
  else if (e.code === 'Space') performAction('drop');
  else if (e.code === 'KeyC' || e.code === 'ShiftLeft') performAction('hold');
  else if (e.code === 'KeyP' && !state.isMultiplayer) $('btn-pause').click();
});

// --- Bootstrap (auto-login Telegram Mini App or saved session) ---
async function bootstrap() {
  try {
    const tgApp = window.Telegram?.WebApp;
    if (tgApp) {
      tgApp.ready();
      tgApp.expand();
      if (tgApp.initData) {
        const user = await net.loginTelegramWebApp(tgApp.initData);
        enterLobby(user, false);
        return;
      }
    }
  } catch {
    // fall back to token or manual login
  }

  if (net.token) {
    try {
      const { user } = await net.getMe();
      enterLobby(user, false);
      return;
    } catch {
      net.setToken(null);
    }
  }

  const verEl = $('app-version');
  if (verEl && typeof __APP_VERSION__ !== 'undefined') {
    verEl.textContent = `v${__APP_VERSION__}`;
  }

  if (Capacitor.isNativePlatform()) {
    AppUpdater.cleanupTempApks().catch(() => {});
  }

  runUpdateCheck(false);
  showScreen('auth');
}

bootstrap();
