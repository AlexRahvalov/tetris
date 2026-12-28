import './styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { AppLauncher } from '@capacitor/app-launcher';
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

const AppUpdater = registerPlugin('AppUpdater');
const net = new NetworkClient();

const MODE_DESC = {
  classic: 'Оба играют параллельно на очки, без помех',
  battle: 'Сжигайте 2–4 линии, чтобы слать мусор сопернику'
};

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
  scoreFlash: 0,
  scoreFlashTimer: null,
  updateInfo: null,
  posterMode: null, // 'pause' | 'over' | 'match_end' | 'waiting_opp'
  rafId: 0,
  lastTick: 0,
  dropAcc: 0,
  lastSyncAt: 0,
  tgPollTimer: null,
  toastTimer: null,
  hintTimer: null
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

function plural(n, one, few, many) {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
}

function fitBoardCanvas() {
  const wrap = boardCanvas.parentElement;
  if (!wrap) return;
  const availW = Math.max(140, wrap.clientWidth - (engine.mode === 'battle' ? 12 : 2));
  const availH = Math.max(260, wrap.clientHeight - 2);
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

function setStatus(id, text, isError = false) {
  const el = $(id);
  if (!el) return;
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

function showToast(text, duration = 1100) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

function highlightGesture(name) {
  document.querySelectorAll('.g-hint').forEach((el) => {
    el.classList.toggle('active', el.dataset.gesture === name);
  });
  clearTimeout(state.hintTimer);
  state.hintTimer = setTimeout(() => {
    document.querySelectorAll('.g-hint').forEach((el) => el.classList.remove('active'));
  }, 650);
}

function vibrate(ms = 10) {
  if (navigator.vibrate) {
    try {
      navigator.vibrate(ms);
    } catch {
      // ignore
    }
  }
}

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

async function openTelegramAuthUrl(httpsUrl, tgUrl) {
  const resolvedTg = tgUrl || deriveTgDeepLink(httpsUrl);
  if (Capacitor.isNativePlatform()) {
    try {
      const res = await AppUpdater.openTelegramLink({
        tgUrl: resolvedTg || '',
        httpsUrl: httpsUrl || ''
      });
      if (res?.ok && res?.launchedApp) {
        return { launched: true, method: res.method || 'tg_app' };
      }
      return {
        launched: false,
        reason: res?.reason || 'telegram_not_found',
        debug: res?.debug || ''
      };
    } catch (err) {
      if (resolvedTg) {
        try {
          const can = await AppLauncher.canOpenUrl({ url: resolvedTg });
          if (can?.value) {
            await AppLauncher.openUrl({ url: resolvedTg });
            return { launched: true, method: 'applauncher_tg' };
          }
        } catch {
          // do not auto-open browser
        }
      }
      return {
        launched: false,
        reason: 'plugin_error',
        debug: err?.message || ''
      };
    }
  }

  // Web browser environment: try tg:// without unconditional 600ms browser redirect
  if (resolvedTg) {
    window.location.href = resolvedTg;
    return { launched: true, method: 'web_tg' };
  }
  return { launched: false, reason: 'no_tg_link', debug: '' };
}

async function openExternalUrl(url) {
  if (Capacitor.isNativePlatform()) {
    try {
      await Browser.open({ url });
      return;
    } catch {
      // ignore
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function runUpdateCheck(manual = false) {
  if (typeof __APP_VERSION__ === 'undefined') return;
  try {
    if (manual) $('btn-check-update').textContent = 'Проверяем...';
    const info = await checkForAppUpdate(__APP_VERSION__);
    if (info.hasUpdate) {
      state.updateInfo = info;
      $('update-title').textContent = `Доступна версия v${info.version}`;
      $('update-sub').textContent = `У вас v${__APP_VERSION__} · скачать APK`;
      $('update-banner').classList.remove('hidden');
    } else if (manual) {
      $('btn-check-update').textContent = 'Последняя версия';
      setTimeout(() => {
        $('btn-check-update').textContent = 'Проверить обновления';
      }, 2200);
      return;
    }
  } catch {
    if (manual) {
      $('btn-check-update').textContent = 'Ошибка проверки';
      setTimeout(() => {
        $('btn-check-update').textContent = 'Проверить обновления';
      }, 2200);
      return;
    }
  }
  if (manual) $('btn-check-update').textContent = 'Проверить обновления';
}

function updateProfileUI() {
  const u = state.user;
  if (!u) return;
  $('profile-name').textContent = u.displayName;
  $('profile-meta').textContent = state.offline
    ? 'Офлайн режим'
    : `Рейтинг ${u.rating} · ${u.isTelegram ? 'Telegram' : 'Гость'}`;
  $('stat-best').textContent = String(u.bestScore || 0);
  const w = u.wins || 0;
  const l = u.losses || 0;
  $('stat-wl').innerHTML = `${w} ${plural(w, 'победа', 'победы', 'побед')} &nbsp;&nbsp; ${l} ${plural(
    l,
    'поражение',
    'поражения',
    'поражений'
  )}`;
}

function updateHud() {
  $('hud-score').textContent = String(engine.score);
  $('hud-lines').textContent = String(engine.lines);
  $('hud-level').textContent = String(engine.level);

  const holdBtn = $('btn-hold-rail');
  if (holdBtn) holdBtn.classList.toggle('used', !engine.canHold);

  const bar = $('garbage-bar');
  if (engine.mode === 'battle') {
    bar.classList.remove('hidden');
    const pct = Math.min(100, (engine.pendingGarbage / 12) * 100);
    $('garbage-fill').style.height = `${pct}%`;
    if (state.isMultiplayer) {
      $('opponent-label').textContent = 'Отправлено';
      $('opponent-score').textContent = String(engine.totalAttackSent);
    }
  } else {
    bar.classList.add('hidden');
    if (state.isMultiplayer) {
      $('opponent-label').textContent = 'Соперник';
      $('opponent-score').textContent = String(state.opponentScore);
    }
  }
}

// --- Light Minimalism Canvas Rendering ---
function drawFlatCell(ctx, x, y, size, color, ghost = false) {
  const pad = 1.5;
  const px = x * size + pad;
  const py = y * size + pad;
  const s = size - pad * 2;
  if (ghost) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.strokeRect(px + 1, py + 1, s - 2, s - 2);
  } else {
    ctx.fillStyle = color;
    ctx.fillRect(px, py, s, s);
  }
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
  const startX = Math.max(0, (boxW - w) / 2) - minX * cellSize;
  const startY = offsetY - minY * cellSize;

  ctx.fillStyle = color;
  for (let y = 0; y < shape.length; y++) {
    for (let x = 0; x < shape[y].length; x++) {
      if (!shape[y][x]) continue;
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
  // Paper off-white field
  boardCtx.fillStyle = '#fffdf8';
  boardCtx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);

  // Crisp light grid
  boardCtx.strokeStyle = '#f1ece1';
  boardCtx.lineWidth = 1;
  for (let x = 1; x < BOARD_WIDTH; x++) {
    boardCtx.beginPath();
    boardCtx.moveTo(x * cell + 0.5, 0);
    boardCtx.lineTo(x * cell + 0.5, boardCanvas.height);
    boardCtx.stroke();
  }
  for (let y = 1; y < BOARD_HEIGHT; y++) {
    boardCtx.beginPath();
    boardCtx.moveTo(0, y * cell + 0.5);
    boardCtx.lineTo(boardCanvas.width, y * cell + 0.5);
    boardCtx.stroke();
  }

  // Giant subtle watermark level (or +points flash) behind blocks
  boardCtx.save();
  boardCtx.textAlign = 'center';
  boardCtx.textBaseline = 'top';
  if (state.scoreFlash > 0) {
    boardCtx.fillStyle = '#17150f';
    boardCtx.font = `900 ${Math.round(cell * 4.5)}px "Sofia Sans Extra Condensed", sans-serif`;
    boardCtx.fillText(`+${state.scoreFlash}`, boardCanvas.width / 2, cell * 4.5);
  } else {
    boardCtx.fillStyle = '#ece6d9';
    const fontSize = engine.level > 9 ? cell * 9.5 : cell * 13;
    boardCtx.font = `900 ${Math.round(fontSize)}px "Sofia Sans Extra Condensed", sans-serif`;
    boardCtx.fillText(String(engine.level), boardCanvas.width / 2, cell * 2);
  }
  boardCtx.restore();

  // Locked blocks
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    for (let x = 0; x < BOARD_WIDTH; x++) {
      const code = engine.board[y][x];
      if (code) drawFlatCell(boardCtx, x, y, cell, PIECE_COLORS[code] || '#6f6a5e', false);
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
          drawFlatCell(boardCtx, px + x, ghostY + y, cell, color, true);
        }
      }
    }

    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        if (py + y >= 0) {
          drawFlatCell(boardCtx, px + x, py + y, cell, color, false);
        }
      }
    }
  }

  // Hold & Next (3 pieces)
  holdCtx.clearRect(0, 0, holdCanvas.width, holdCanvas.height);
  if (engine.holdType) {
    renderMiniPiece(holdCtx, engine.holdType, 10, holdCanvas.width, 11);
  }

  nextCtx.clearRect(0, 0, nextCanvas.width, nextCanvas.height);
  engine.queue.slice(0, 3).forEach((type, idx) => {
    renderMiniPiece(nextCtx, type, 8 + idx * 48, nextCanvas.width, 11);
  });

  // Opponent mini board
  if (state.isMultiplayer) {
    const oc = oppCanvas.width / BOARD_WIDTH;
    oppCtx.fillStyle = '#fffdf8';
    oppCtx.fillRect(0, 0, oppCanvas.width, oppCanvas.height);
    if (Array.isArray(state.opponentBoard)) {
      for (let y = 0; y < Math.min(BOARD_HEIGHT, state.opponentBoard.length); y++) {
        const row = state.opponentBoard[y];
        for (let x = 0; x < BOARD_WIDTH; x++) {
          const ch = row[x];
          if (ch && ch !== '.') {
            oppCtx.fillStyle = PIECE_COLORS[ch] || '#6f6a5e';
            oppCtx.fillRect(x * oc + 0.5, y * oc + 0.5, oc - 1, oc - 1);
          }
        }
      }
    }
  }
}

// --- Game Loop & Logic ---
function handleLockOutcome(res, prevScore = 0) {
  if (!res) return;
  if (res.linesCleared > 0) {
    const gained = Math.max(0, engine.score - prevScore);
    if (gained > 0) {
      state.scoreFlash = gained;
      clearTimeout(state.scoreFlashTimer);
      state.scoreFlashTimer = setTimeout(() => {
        state.scoreFlash = 0;
      }, 750);
    }
    sfx.clear(res.linesCleared);
    vibrate(res.linesCleared >= 4 ? 32 : 16);
    if (res.linesCleared === 4) showToast('ТЕТРИС!');
  }
  if (res.garbageReceived > 0) {
    sfx.garbage();
    vibrate(24);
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

function hideAllPosters() {
  $('poster-game').classList.add('hidden');
  $('poster-code').classList.add('hidden');
  $('poster-wait').classList.add('hidden');
  $('poster-leaders').classList.add('hidden');
}

function openGamePoster({ tone = 'yellow', title, subtitle = '', score, showOpp = false, oppScore = 0, primaryText, showRestart = false, homeText = 'На главный экран', mode }) {
  state.posterMode = mode;
  const el = $('poster-game');
  el.classList.remove('poster-yellow', 'poster-red', 'poster-blue', 'poster-ground', 'hidden');
  el.classList.add(`poster-${tone}`);

  $('poster-title').textContent = title;
  $('poster-sub').textContent = subtitle;
  $('poster-score').textContent = String(score);
  $('poster-opp-line').classList.toggle('hidden', !showOpp);
  $('poster-opp-score').textContent = String(oppScore);
  $('btn-poster-primary-text').textContent = primaryText;
  $('btn-poster-restart').classList.toggle('hidden', !showRestart);
  $('btn-poster-home-text').textContent = homeText;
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
  state.softDropActive = false;
  state.scoreFlash = 0;
  state.dropAcc = 0;
  state.lastTick = performance.now();

  const roomTag = $('game-room-label');
  if (roomCode) {
    roomTag.textContent = `#${roomCode}`;
    roomTag.classList.remove('hidden');
  } else {
    roomTag.classList.add('hidden');
  }

  $('opponent-top').classList.toggle('hidden', !multiplayer);
  $('opponent-mini-wrap').classList.toggle('hidden', !multiplayer);
  if (multiplayer && opponent) {
    $('opponent-name').textContent = opponent.displayName;
    $('opponent-score').textContent = '0';
  }

  hideAllPosters();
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
  state.softDropActive = false;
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
      const prevScore = engine.score;
      const res = engine.stepDown();
      if (res.locked) {
        state.softDropActive = false;
        handleLockOutcome(res, prevScore);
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
      openGamePoster({
        tone: 'blue',
        title: 'Финиш',
        subtitle: 'Ждём окончания игры соперника...',
        score: engine.score,
        showOpp: true,
        oppScore: state.opponentScore,
        primaryText: 'На главный экран',
        mode: 'waiting_opp'
      });
    }
    return;
  }

  const prevBest = state.user?.bestScore || 0;
  const isNewBest = engine.score > 0 && engine.score > prevBest;

  if (!state.offline && state.user) {
    const updated = await net.submitSoloScore(engine.score);
    if (updated) {
      state.user = updated;
      updateProfileUI();
    }
  } else if (state.user) {
    state.user.bestScore = Math.max(prevBest, engine.score);
    updateProfileUI();
  }

  openGamePoster({
    tone: isNewBest ? 'yellow' : 'red',
    title: isNewBest ? 'Новый рекорд' : 'Игра окончена',
    subtitle: isNewBest
      ? `Линий: ${engine.lines} · Уровень ${engine.level}`
      : `Рекорд ${state.user?.bestScore || 0} · Линий ${engine.lines}`,
    score: engine.score,
    primaryText: 'Ещё раз',
    mode: 'over'
  });
}

function performAction(action) {
  if (!state.running || state.paused || engine.gameOver) return;
  let changed = false;

  if (action === 'left') {
    changed = engine.move(-1, 0);
    if (changed) {
      sfx.move();
      highlightGesture('shift');
    }
  } else if (action === 'right') {
    changed = engine.move(1, 0);
    if (changed) {
      sfx.move();
      highlightGesture('shift');
    }
  } else if (action === 'down') {
    const prevScore = engine.score;
    const res = engine.stepDown();
    changed = true;
    if (res.locked) handleLockOutcome(res, prevScore);
    else engine.score += 1;
    state.dropAcc = 0;
  } else if (action === 'rotate') {
    changed = engine.rotate(1);
    if (changed) {
      sfx.rotate();
      highlightGesture('rotate');
    }
  } else if (action === 'rotate_ccw') {
    changed = engine.rotate(-1);
    if (changed) {
      sfx.rotate();
      highlightGesture('rotate');
    }
  } else if (action === 'hold') {
    changed = engine.hold();
    if (changed) {
      sfx.move();
      highlightGesture('hold');
    }
  } else if (action === 'drop') {
    const prevScore = engine.score;
    const res = engine.hardDrop();
    sfx.drop();
    vibrate(14);
    highlightGesture('drop');
    handleLockOutcome(res, prevScore);
    state.dropAcc = 0;
    changed = true;
  }

  if (changed) {
    updateHud();
    renderBoard();
    syncStateToServer(action === 'drop');
  }
}

// --- WebSocket Events ---
net.on('ws_open', () => setStatus('lobby-status', ''));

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
      hideAllPosters();
      $('poster-wait').classList.remove('poster-blue', 'poster-red', 'hidden');
      $('poster-wait').classList.add(msg.mode === 'battle' ? 'poster-red' : 'poster-blue');
      $('wait-title').textContent = msg.mode === 'battle' ? 'Баттл' : 'Классика';
      $('wait-sub').textContent = 'Ищем соперника...';
      $('wait-code').classList.add('hidden');
      break;
    case 'room_created':
      hideAllPosters();
      $('poster-wait').classList.remove('poster-blue', 'poster-red', 'hidden');
      $('poster-wait').classList.add(msg.mode === 'battle' ? 'poster-red' : 'poster-blue');
      $('wait-title').textContent = 'Комната';
      $('wait-sub').textContent = 'Отправьте этот код другу:';
      $('wait-code').textContent = msg.code;
      $('wait-code').classList.remove('hidden');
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
      if (engine.mode !== 'battle') {
        $('opponent-score').textContent = String(state.opponentScore);
      }
      break;
    case 'garbage':
      if (engine.mode === 'battle' && !engine.gameOver) {
        engine.queueGarbage(msg.lines);
        updateHud();
        showToast(`+${msg.lines} мусор`);
      }
      break;
    case 'opponent_finished':
      showToast('Соперник завершил!');
      break;
    case 'match_end':
      stopGameLoop();
      openGamePoster({
        tone: msg.draw ? 'yellow' : msg.youWon ? 'yellow' : 'red',
        title: msg.draw ? 'Ничья' : msg.youWon ? 'Победа' : 'Поражение',
        subtitle:
          msg.reason === 'opponent_left'
            ? 'Соперник покинул игру'
            : msg.mode === 'battle'
            ? 'Режим Баттл 1×1'
            : 'Итог по очкам',
        score: msg.yourScore,
        showOpp: true,
        oppScore: msg.opponentScore,
        primaryText: 'Реванш',
        mode: 'match_end'
      });
      net.getMe().then(({ user }) => {
        state.user = user;
        updateProfileUI();
      }).catch(() => {});
      break;
    case 'rematch_requested':
      showToast('Соперник хочет реванш!');
      break;
    case 'opponent_left':
      showToast('Соперник вышел');
      break;
    case 'error':
      if (!$('poster-code').classList.contains('hidden')) {
        setStatus('code-error', msg.message || 'Ошибка', true);
      } else {
        hideAllPosters();
        setStatus('lobby-status', msg.message || 'Ошибка сервера', true);
      }
      break;
    default:
      break;
  }
});

// --- UI Wiring ---
function enterLobby(user, isOffline = false) {
  state.user = user;
  state.offline = isOffline;
  updateProfileUI();
  hideAllPosters();
  showScreen('lobby');
  setStatus('lobby-status', '');
  if (!isOffline) net.connectWs();
}

$('input-server-url').value = net.serverUrl;
$('input-server-url').addEventListener('change', (e) => net.setServerUrl(e.target.value));

$('btn-guest-login').addEventListener('click', async () => {
  try {
    setStatus('tg-auth-status', 'Подключаемся...');
    const user = await net.loginGuest($('input-guest-name').value);
    setStatus('tg-auth-status', '');
    enterLobby(user, false);
  } catch (err) {
    setStatus('tg-auth-status', `Сервер недоступен (${err.message}). Доступна тренировка офлайн.`, true);
  }
});

$('btn-tg-login').addEventListener('click', async () => {
  try {
    setStatus('tg-auth-status', 'Запрашиваем ссылку Telegram...');
    const { code, deepLink, tgLink } = await net.startTelegramAuth();
    const resolvedTgLink = tgLink || deriveTgDeepLink(deepLink);
    const launch = await openTelegramAuthUrl(deepLink, resolvedTgLink);

    const statusBox = $('tg-auth-status');
    statusBox.classList.remove('hidden');

    if (launch.launched) {
      statusBox.classList.remove('error');
      statusBox.innerHTML =
        `Запрос отправлен в Telegram (${launch.method}). Нажмите <b>Start</b> в боте и вернитесь в игру.<br>` +
        `<a id="tg-manual-link" href="${resolvedTgLink || deepLink}">Открыть Telegram ещё раз</a>`;
    } else {
      statusBox.classList.add('error');
      const details = launch.debug ? ` (${launch.debug.trim()})` : '';
      statusBox.innerHTML =
        `Не удалось запустить приложение Telegram${details}. Убедитесь, что Telegram установлен.<br>` +
        `<a id="tg-manual-link" href="${resolvedTgLink || deepLink}">Повторить запуск Telegram</a> · ` +
        `<a id="tg-browser-link" href="${deepLink}">Открыть в браузере</a>`;
    }

    $('tg-manual-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      openTelegramAuthUrl(deepLink, resolvedTgLink);
    });
    $('tg-browser-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      openExternalUrl(deepLink);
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
        // retry
      }
    }, 2000);
  } catch (err) {
    setStatus('tg-auth-status', err.message, true);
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
  sub.textContent = 'Скачиваем APK...';

  let listener = null;
  try {
    listener = await AppUpdater.addListener('downloadProgress', (prog) => {
      const pct = prog?.percent ?? 0;
      btn.textContent = `${pct}%`;
      sub.textContent = `Загружено ${pct}%`;
    });
    const res = await AppUpdater.downloadAndInstall({
      url: info.apkUrl,
      fileName: info.apkName || `tetris-online-v${info.version}.apk`
    });
    if (res?.status === 'needs_permission') {
      sub.textContent = 'Разрешите установку и нажмите снова';
      btn.textContent = 'Обновить';
    } else {
      sub.textContent = 'Открыт установщик';
      btn.textContent = 'Готово';
    }
  } catch (err) {
    sub.textContent = err?.message || 'Ошибка загрузки';
    btn.textContent = 'Повторить';
  } finally {
    btn.disabled = false;
    if (listener?.remove) listener.remove();
  }
});

// Lobby mode selection
document.querySelectorAll('.mode-option').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-option').forEach((b) => {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-checked', String(active));
    });
    state.selectedMode = btn.dataset.mode;
    $('mode-description').textContent = MODE_DESC[state.selectedMode];
    const slab = $('btn-quick-match');
    slab.classList.toggle('slab-red', state.selectedMode === 'battle');
    slab.classList.toggle('slab-blue', state.selectedMode !== 'battle');
  });
});

$('btn-quick-match').addEventListener('click', () => {
  if (state.offline) {
    setStatus('lobby-status', 'Онлайн-матч недоступен в офлайн-режиме.', true);
    return;
  }
  net.connectWs();
  net.send({ type: 'quick_match', mode: state.selectedMode });
});

$('btn-create-room').addEventListener('click', () => {
  if (state.offline) {
    setStatus('lobby-status', 'Комнаты недоступны в офлайн-режиме.', true);
    return;
  }
  net.connectWs();
  net.send({ type: 'create_room', mode: state.selectedMode });
});

$('btn-open-join').addEventListener('click', () => {
  if (state.offline) {
    setStatus('lobby-status', 'Комнаты недоступны в офлайн-режиме.', true);
    return;
  }
  setStatus('code-error', '');
  $('input-room-code').value = '';
  $('poster-code').classList.remove('hidden');
  $('input-room-code').focus();
});

$('btn-join-room').addEventListener('click', () => {
  const code = $('input-room-code').value.trim().toUpperCase();
  if (code.length < 4) {
    setStatus('code-error', 'Введите 4-значный код комнаты.', true);
    return;
  }
  net.connectWs();
  net.send({ type: 'join_room', code });
});

$('btn-close-code').addEventListener('click', () => $('poster-code').classList.add('hidden'));

$('btn-cancel-wait').addEventListener('click', () => {
  net.send({ type: 'cancel_queue' });
  net.send({ type: 'leave_room' });
  $('poster-wait').classList.add('hidden');
});

$('btn-play-solo').addEventListener('click', () => {
  startGame({ mode: state.selectedMode, seed: Date.now(), multiplayer: false });
});

$('btn-logout').addEventListener('click', () => {
  stopGameLoop();
  net.disconnectWs();
  net.setToken(null);
  state.user = null;
  state.offline = false;
  hideAllPosters();
  showScreen('auth');
});

$('btn-open-leaders').addEventListener('click', async () => {
  $('poster-leaders').classList.remove('hidden');
  const list = $('leaders-list');
  if (state.offline) {
    list.textContent = 'Таблица лидеров доступна в онлайн-режиме.';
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
            <strong>${u.bestScore}</strong>
          </div>`
          )
          .join('')
      : 'Пока нет игроков';
  } catch (err) {
    list.textContent = `Ошибка: ${err.message}`;
  }
});

$('btn-close-leaders').addEventListener('click', () => $('poster-leaders').classList.add('hidden'));

// Game footer & poster buttons
$('btn-hold-rail').addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-hold-rail').addEventListener('click', () => performAction('hold'));

$('btn-mute').addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-mute').addEventListener('click', () => {
  sfx.muted = !sfx.muted;
  $('btn-mute').textContent = sfx.muted ? '🔇' : '🔊';
});

$('btn-pause').addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-pause').addEventListener('click', () => {
  if (!state.running) return;
  if (!state.isMultiplayer) state.paused = true;
  openGamePoster({
    tone: 'yellow',
    title: 'Пауза',
    subtitle: state.isMultiplayer ? 'Онлайн-матч продолжается' : `Уровень ${engine.level} · Линий ${engine.lines}`,
    score: engine.score,
    primaryText: 'Продолжить',
    showRestart: !state.isMultiplayer,
    homeText: state.isMultiplayer ? 'Сдаться и выйти' : 'На главный экран',
    mode: 'pause'
  });
});

$('btn-poster-primary').addEventListener('click', () => {
  if (state.posterMode === 'pause') {
    state.paused = false;
    $('poster-game').classList.add('hidden');
  } else if (state.posterMode === 'over') {
    startGame({ mode: state.selectedMode, seed: Date.now(), multiplayer: false });
  } else if (state.posterMode === 'match_end') {
    net.send({ type: 'rematch' });
    $('btn-poster-primary-text').textContent = 'Ждём соперника...';
  } else if (state.posterMode === 'waiting_opp') {
    $('btn-poster-home').click();
  }
});

$('btn-poster-restart').addEventListener('click', () => {
  startGame({ mode: state.selectedMode, seed: Date.now(), multiplayer: false });
});

$('btn-poster-home').addEventListener('click', () => {
  stopGameLoop();
  if (state.isMultiplayer) net.send({ type: 'leave_room' });
  state.isMultiplayer = false;
  hideAllPosters();
  showScreen('lobby');
});

// --- Whole-screen Gestures with Strict Deadzone & Angle-Based Axis Locking ---
const gameScreen = $('screen-game');
const GESTURE_DEADZONE = 14; // px before locking an axis
const HORIZ_LOCK_DEG = 35;   // <= 35 deg from X axis -> hard-lock horizontal
const VERT_LOCK_DEG = 60;    // >= 60 deg from X axis -> hard-lock vertical
const STEP_X = 30;           // px per column shift
const STEP_Y = 34;           // px per soft-drop step when dragging slowly down

let dragState = null;
let holdDropTimer = null;

function clearTouch() {
  clearTimeout(holdDropTimer);
  holdDropTimer = null;
  state.softDropActive = false;
  dragState = null;
}

gameScreen.addEventListener('pointerdown', (e) => {
  if (!state.running || state.paused || engine.gameOver) return;
  if (e.target.closest('button')) return;
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  gameScreen.setPointerCapture?.(e.pointerId);

  dragState = {
    id: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    stepX: e.clientX,
    stepY: e.clientY,
    axis: null, // 'x' | 'y' — locked until pointerup
    moved: false,
    softDroppedByDrag: false,
    startTime: performance.now()
  };

  clearTimeout(holdDropTimer);
  holdDropTimer = setTimeout(() => {
    if (dragState && !dragState.moved && !dragState.axis) {
      state.softDropActive = true;
      vibrate(8);
    }
  }, 240);
});

gameScreen.addEventListener('pointermove', (e) => {
  if (!dragState || dragState.id !== e.pointerId || !state.running || state.paused || engine.gameOver) return;
  const dx = e.clientX - dragState.startX;
  const dy = e.clientY - dragState.startY;
  const dist = Math.hypot(dx, dy);

  // Stay inside deadzone until initial vector is clear
  if (!dragState.axis) {
    if (dist < GESTURE_DEADZONE) return;

    dragState.moved = true;
    clearTimeout(holdDropTimer);
    holdDropTimer = null;

    const angleDeg = (Math.atan2(Math.abs(dy), Math.abs(dx)) * 180) / Math.PI;
    if (angleDeg <= HORIZ_LOCK_DEG) {
      dragState.axis = 'x';
      dragState.stepX = dragState.startX;
    } else if (angleDeg >= VERT_LOCK_DEG) {
      dragState.axis = 'y';
      dragState.stepY = dragState.startY;
    } else if (dist >= 28) {
      // Diagonal arc (35..60 deg): safely prefer horizontal so thumb arcs never cause accidental Hard Drops
      dragState.axis = 'x';
      dragState.stepX = dragState.startX;
    } else {
      return;
    }
  }

  // Hard axis lock: while 'x', vertical actions are completely ignored until finger lifts
  if (dragState.axis === 'x') {
    while (Math.abs(e.clientX - dragState.stepX) >= STEP_X) {
      const dir = Math.sign(e.clientX - dragState.stepX);
      dragState.stepX += dir * STEP_X;
      performAction(dir > 0 ? 'right' : 'left');
    }
  } else if (dragState.axis === 'y') {
    // Slow deliberate downward drag steps the piece smoothly; fast downward flick triggers Hard Drop on pointerup
    const elapsed = performance.now() - dragState.startTime;
    if (elapsed > 220 && e.clientY - dragState.stepY >= STEP_Y) {
      while (e.clientY - dragState.stepY >= STEP_Y) {
        dragState.stepY += STEP_Y;
        dragState.softDroppedByDrag = true;
        performAction('down');
      }
    }
  }
});

gameScreen.addEventListener('pointerup', (e) => {
  if (!dragState || dragState.id !== e.pointerId) return;
  const dx = e.clientX - dragState.startX;
  const dy = e.clientY - dragState.startY;
  const dt = performance.now() - dragState.startTime;
  const axis = dragState.axis;
  const moved = dragState.moved;
  const wasSoftDrop = state.softDropActive || dragState.softDroppedByDrag;
  clearTouch();

  if (wasSoftDrop) return;

  if (!axis && !moved && Math.hypot(dx, dy) < GESTURE_DEADZONE && dt < 260) {
    performAction('rotate');
  } else if (axis === 'y') {
    // Require clearly vertical flick for Hard Drop / Hold
    const isClearlyVertical = Math.abs(dy) > Math.abs(dx) * 1.6;
    if (isClearlyVertical && dy > 56 && dt < 320) {
      performAction('drop');
    } else if (isClearlyVertical && dy < -52 && dt < 350) {
      performAction('hold');
    }
  }
});

gameScreen.addEventListener('pointercancel', clearTouch);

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
  else if (e.code === 'KeyP' || e.code === 'Escape') $('btn-pause').click();
});

// --- Bootstrap ---
async function bootstrap() {
  const verEl = $('app-version');
  if (verEl && typeof __APP_VERSION__ !== 'undefined') {
    verEl.textContent = `v${__APP_VERSION__}`;
  }

  if (Capacitor.isNativePlatform()) {
    AppUpdater.cleanupTempApks().catch(() => {});
  }

  runUpdateCheck(false);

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
    // fallback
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

  showScreen('auth');
}

bootstrap();
