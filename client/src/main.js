import './styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  PIECE_COLORS,
  SHAPES,
  TetrisEngine
} from '@shared/tetris-core.js';
import {
  MAX_LEADERBOARD_ENTRIES,
  clearLeaderboard,
  formatRecordDate,
  getLastRecordId,
  loadLeaderboard,
  recordGameScore
} from '@shared/leaderboard.js';
import { sfx } from './audio.js';
import { UPDATE_CHANNELS, checkForAppUpdate } from './updater.js';
import { DEFAULT_GESTURE_CONFIG, GestureRecognizer } from '@shared/gestures.js';

const AppUpdater = registerPlugin('AppUpdater');
const SETTINGS_KEY = 'tetris_classic_settings_v1';
const AUTOSAVE_KEY = 'tetris_classic_autosave_v1';

function loadSavedSession() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

function saveCurrentSession() {
  if (engine.gameOver || !engine.current) return;
  try {
    const snap = engine.serializeSession();
    if (snap) {
      localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(snap));
    }
  } catch {
    // ignore storage errors
  }
}

function clearSavedSession() {
  try {
    localStorage.removeItem(AUTOSAVE_KEY);
  } catch {
    // ignore
  }
}

const SENSITIVITY_OPTIONS = [
  { value: 0.8, label: '0.8× (плавно)' },
  { value: 1.0, label: '1.0× (1 кл.)' },
  { value: 1.2, label: '1.2× (быстро)' },
  { value: 1.4, label: '1.4× (макс.)' }
];

const HARD_DROP_PRESETS = [
  { dist: 40, vel: 800, label: '40 dp · 800/с' },
  { dist: 52, vel: 950, label: '52 dp · 950/с' },
  { dist: 65, vel: 1100, label: '65 dp · 1100/с' },
  { dist: 32, vel: 650, label: '32 dp · 650/с' }
];

function loadSettings() {
  const defaults = {
    sound: true,
    vibration: true,
    showButtons: true,
    showGhost: true,
    sensitivity: 1.0,
    hardDropPreset: 0,
    updateChannel: UPDATE_CHANNELS.STABLE
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const sens = SENSITIVITY_OPTIONS.some((o) => o.value === parsed.sensitivity)
      ? parsed.sensitivity
      : 1.0;
    const hdIdx =
      Number.isInteger(parsed.hardDropPreset) &&
      parsed.hardDropPreset >= 0 &&
      parsed.hardDropPreset < HARD_DROP_PRESETS.length
        ? parsed.hardDropPreset
        : 0;
    const updateChannel =
      parsed.updateChannel === UPDATE_CHANNELS.PRERELEASE
        ? UPDATE_CHANNELS.PRERELEASE
        : UPDATE_CHANNELS.STABLE;
    return {
      sound: parsed.sound !== false,
      vibration: parsed.vibration !== false,
      showButtons: parsed.showButtons !== false,
      showGhost: parsed.showGhost !== false,
      sensitivity: sens,
      hardDropPreset: hdIdx,
      updateChannel
    };
  } catch {
    return defaults;
  }
}

function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

const settings = loadSettings();
sfx.muted = !settings.sound;

const state = {
  paused: false,
  running: false,
  softDropActive: false,
  scoreFlash: 0,
  scoreFlashTimer: null,
  lastNewRecordId: null,
  leadersReturnTo: 'home', // 'home' | 'over'
  posterMode: null, // 'pause' | 'over'
  resetConfirmArmed: false,
  resetConfirmTimer: null,
  updateInfo: null,
  rafId: 0,
  lastTick: 0,
  toastTimer: null,
  hintTimer: null
};

const engine = new TetrisEngine();

// --- DOM refs ---
const screens = {
  home: document.getElementById('screen-home'),
  game: document.getElementById('screen-game'),
  leaders: document.getElementById('screen-leaders'),
  settings: document.getElementById('screen-settings'),
  updates: document.getElementById('screen-updates')
};

const boardCanvas = document.getElementById('canvas-board');
const boardCtx = boardCanvas.getContext('2d');
const nextCanvas = document.getElementById('canvas-next');
const nextCtx = nextCanvas.getContext('2d');

const $ = (id) => document.getElementById(id);

function vibrate(ms = 10) {
  if (!settings.vibration) return;
  if (navigator.vibrate) {
    try {
      navigator.vibrate(ms);
    } catch {
      // ignore
    }
  }
}

function fitBoardCanvas() {
  const wrap = boardCanvas.parentElement;
  if (!wrap) return;
  const availW = Math.max(140, wrap.clientWidth - 2);
  const availH = Math.max(240, wrap.clientHeight - 2);
  const cell = Math.max(12, Math.floor(Math.min(availW / BOARD_WIDTH, availH / BOARD_HEIGHT)));
  boardCanvas.style.width = `${cell * BOARD_WIDTH}px`;
  boardCanvas.style.height = `${cell * BOARD_HEIGHT}px`;
}

function showScreen(name) {
  for (const [key, el] of Object.entries(screens)) {
    el.classList.toggle('active', key === name);
  }
  if (name === 'game') {
    applyGameControlsVisibility();
    requestAnimationFrame(fitBoardCanvas);
  } else if (name === 'home') {
    renderHomeSummary();
  } else if (name === 'leaders') {
    renderLeaderboard();
  } else if (name === 'settings') {
    renderSettings();
  } else if (name === 'updates') {
    renderUpdatesScreen();
  }
}

window.addEventListener('resize', () => {
  if (screens.game.classList.contains('active')) fitBoardCanvas();
});

function showToast(text, duration = 1000) {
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
  }, 600);
}

function applyGameControlsVisibility() {
  $('controls-pad').classList.toggle('hidden', !settings.showButtons);
  $('gesture-hints').classList.toggle('hidden', settings.showButtons);
}

function renderHomeSummary() {
  const entries = loadLeaderboard();
  const top = entries[0];
  if (top) {
    $('home-best-score').textContent = String(top.score);
    $('home-best-meta').textContent = `Уровень ${top.level} · Линий ${top.lines} · ${formatRecordDate(top.date)}`;
  } else {
    $('home-best-score').textContent = '0';
    $('home-best-meta').textContent = 'Сыграйте первую партию';
  }

  const saved = loadSavedSession();
  if (saved) {
    $('btn-home-new').classList.remove('hidden');
    $('btn-home-play-text').textContent = `Продолжить (${saved.score})`;
  } else {
    $('btn-home-new').classList.add('hidden');
    $('btn-home-play-text').textContent = 'Играть';
  }
}

function renderLeaderboard() {
  const entries = loadLeaderboard();
  const lastId = getLastRecordId(entries);
  const rows = [];
  for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
    const item = entries[i];
    if (item) {
      const isNew = item.id === lastId;
      const isTop = i === 0;
      const cls = ['leader-item', isTop ? 'is-top' : '', isNew ? 'is-new' : '']
        .filter(Boolean)
        .join(' ');
      const badge = isNew ? '<span class="new-tag">НОВЫЙ</span>' : '';
      rows.push(`
        <li class="${cls}">
          <span class="leader-rank">${i + 1}</span>
          <span class="leader-score">${item.score}${badge}</span>
          <span class="leader-cell-right">${item.level}</span>
          <span class="leader-cell-right">${item.lines}</span>
          <span class="leader-date">${formatRecordDate(item.date)}</span>
        </li>
      `);
    } else {
      rows.push(`
        <li class="leader-item empty">
          <span class="leader-rank">${i + 1}</span>
          <span>—</span>
          <span class="leader-cell-right">—</span>
          <span class="leader-cell-right">—</span>
          <span class="leader-date">—</span>
        </li>
      `);
    }
  }
  $('leaders-rows').innerHTML = rows.join('');
}

function renderSettings() {
  const sensOpt =
    SENSITIVITY_OPTIONS.find((o) => o.value === settings.sensitivity) || SENSITIVITY_OPTIONS[1];
  const hdOpt = HARD_DROP_PRESETS[settings.hardDropPreset] || HARD_DROP_PRESETS[0];
  $('val-sensitivity').textContent = sensOpt.label;
  $('val-harddrop').textContent = hdOpt.label;
  $('val-sound').textContent = settings.sound ? 'Вкл' : 'Выкл';
  $('val-vibration').textContent = settings.vibration ? 'Вкл' : 'Выкл';
  $('val-buttons').textContent = settings.showButtons ? 'Вкл' : 'Выкл';
  $('val-ghost').textContent = settings.showGhost ? 'Вкл' : 'Выкл';
  $('val-channel-summary').textContent =
    settings.updateChannel === UPDATE_CHANNELS.PRERELEASE ? 'Предрелизы →' : 'Стабильная →';
}

function renderUpdatesScreen() {
  const ver = typeof __APP_VERSION__ !== 'undefined' ? `v${__APP_VERSION__}` : '';
  $('updates-current-version').textContent = ver ? `Текущая: ${ver}` : '';

  document.querySelectorAll('.channel-card').forEach((card) => {
    const active = card.dataset.channel === settings.updateChannel;
    card.classList.toggle('active', active);
    card.setAttribute('aria-checked', String(active));
  });

  const installBtn = $('btn-install-update');
  const statusEl = $('updates-status');
  if (state.updateInfo && state.updateInfo.channel === settings.updateChannel) {
    installBtn.classList.remove('hidden');
    $('btn-install-update-text').textContent = `Установить v${state.updateInfo.version}`;
    statusEl.classList.add('has-update');
    statusEl.textContent = `Доступна новая версия v${state.updateInfo.version} (${
      state.updateInfo.isPrerelease ? 'предрелизный патч' : 'стабильный релиз'
    }).`;
  } else {
    installBtn.classList.add('hidden');
    statusEl.classList.remove('has-update');
  }
}

function updateHud() {
  $('hud-score').textContent = String(engine.score);
  $('hud-lines').textContent = String(engine.lines);
  $('hud-level').textContent = String(engine.level);
}

// --- Canvas Rendering ---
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

function renderNextPiece(type) {
  nextCtx.clearRect(0, 0, nextCanvas.width, nextCanvas.height);
  if (!type) return;
  const shape = SHAPES[type];
  const color = PIECE_COLORS[type];
  const cellSize = 13;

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
  const h = (maxY - minY + 1) * cellSize;
  const startX = Math.max(0, (nextCanvas.width - w) / 2) - minX * cellSize;
  const startY = Math.max(0, (nextCanvas.height - h) / 2) - minY * cellSize;

  nextCtx.fillStyle = color;
  for (let y = 0; y < shape.length; y++) {
    for (let x = 0; x < shape[y].length; x++) {
      if (!shape[y][x]) continue;
      nextCtx.fillRect(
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
  boardCtx.fillStyle = '#fffdf8';
  boardCtx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);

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

  // Watermark level numeral (or +points flash)
  boardCtx.save();
  boardCtx.textAlign = 'center';
  boardCtx.textBaseline = 'top';
  if (state.scoreFlash > 0) {
    boardCtx.fillStyle = '#17150f';
    boardCtx.font = `900 ${Math.round(cell * 4.4)}px "Sofia Sans Extra Condensed", sans-serif`;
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
      if (code) drawFlatCell(boardCtx, x, y, cell, PIECE_COLORS[code], false);
    }
  }

  // Ghost + active piece
  if (engine.current && !engine.gameOver) {
    const { matrix, x: px, y: py, type } = engine.current;
    const color = PIECE_COLORS[type];

    if (settings.showGhost) {
      const ghostY = engine.getGhostY();
      for (let y = 0; y < matrix.length; y++) {
        for (let x = 0; x < matrix[y].length; x++) {
          if (!matrix[y][x]) continue;
          if (ghostY + y >= 0) {
            drawFlatCell(boardCtx, px + x, ghostY + y, cell, color, true);
          }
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

  renderNextPiece(engine.getNextPiece());
}

// --- Game Loop & Flow ---
function openPoster({ tone, badge = '', title, subtitle, score, primaryText, secondaryText, mode }) {
  state.posterMode = mode;
  const el = $('poster-overlay');
  el.classList.remove('poster-yellow', 'poster-red', 'hidden');
  el.classList.add(`poster-${tone}`);

  const badgeEl = $('poster-badge');
  if (badge) {
    badgeEl.textContent = badge;
    badgeEl.classList.remove('hidden');
  } else {
    badgeEl.classList.add('hidden');
  }

  $('poster-title').textContent = title;
  $('poster-sub').textContent = subtitle;
  $('poster-score').textContent = String(score);
  $('btn-poster-primary-text').textContent = primaryText;
  $('btn-poster-secondary-text').textContent = secondaryText;
}

function hidePoster() {
  $('poster-overlay').classList.add('hidden');
  state.posterMode = null;
}

function handleLockOutcome(res) {
  gestures.invalidateForNewPiece();
  if (!res) return;
  if (res.linesCleared > 0) {
    if (res.pointsGained > 0) {
      state.scoreFlash = res.pointsGained;
      clearTimeout(state.scoreFlashTimer);
      state.scoreFlashTimer = setTimeout(() => {
        state.scoreFlash = 0;
      }, 750);
    }
    sfx.clear(res.linesCleared);
    vibrate(res.linesCleared >= 4 ? 32 : 16);
    if (res.linesCleared === 4) showToast('ТЕТРИС!');
  }
  if (res.gameOver) {
    onGameOver();
  } else {
    saveCurrentSession();
  }
}

function launchGameLoop() {
  state.paused = false;
  state.running = true;
  state.softDropActive = false;
  state.scoreFlash = 0;
  state.lastTick = performance.now();

  hidePoster();
  updateHud();
  showScreen('game');
  renderBoard();

  cancelAnimationFrame(state.rafId);
  state.rafId = requestAnimationFrame(gameLoop);
}

function startGame() {
  gestures.reset();
  clearSavedSession();
  engine.reset(Date.now());
  saveCurrentSession();
  launchGameLoop();
}

function resumeOrStartGame() {
  gestures.reset();
  const saved = loadSavedSession();
  if (saved && engine.restoreSession(saved)) {
    launchGameLoop();
    return;
  }
  startGame();
}

function stopGameLoop() {
  gestures.reset();
  state.running = false;
  state.softDropActive = false;
  cancelAnimationFrame(state.rafId);
}

function gameLoop(now) {
  if (!state.running) return;
  const dt = Math.min(100, now - state.lastTick);
  state.lastTick = now;

  if (!state.paused && !engine.gameOver) {
    const baseInterval = engine.getDropInterval();
    const interval = state.softDropActive ? Math.min(60, baseInterval / 6) : baseInterval;
    const res = engine.tick(dt, interval, state.softDropActive);
    if (res.locked) {
      state.softDropActive = false;
      handleLockOutcome(res);
    }
    if (res.moved || res.locked) {
      updateHud();
    }
  }

  renderBoard();
  state.rafId = requestAnimationFrame(gameLoop);
}

function onGameOver() {
  clearSavedSession();
  sfx.gameOver();
  vibrate(40);
  stopGameLoop();

  const recorded = recordGameScore({
    score: engine.score,
    level: engine.level,
    lines: engine.lines
  });

  state.lastNewRecordId = recorded.entryId;

  let badge = '';
  if (recorded.isNewBest) {
    badge = 'НОВЫЙ РЕКОРД №1';
  } else if (recorded.inTop10) {
    badge = `МЕСТО #${recorded.rank} В ТОП-10`;
  }

  openPoster({
    tone: recorded.isNewBest ? 'yellow' : 'red',
    badge,
    title: recorded.isNewBest ? 'Новый рекорд' : 'Игра окончена',
    subtitle: `Уровень ${engine.level} · Линии ${engine.lines} · Рекорд ${recorded.bestScore}`,
    score: engine.score,
    primaryText: 'Играть ещё',
    secondaryText: 'Лидерборд',
    mode: 'over'
  });
}

function pauseGame() {
  if (!state.running || engine.gameOver || state.paused) return;
  gestures.reset();
  saveCurrentSession();
  state.paused = true;
  state.softDropActive = false;
  openPoster({
    tone: 'yellow',
    title: 'Пауза',
    subtitle: `Уровень ${engine.level} · Линии ${engine.lines}`,
    score: engine.score,
    primaryText: 'Продолжить',
    secondaryText: 'Начать заново',
    mode: 'pause'
  });
}

function resumeGame() {
  if (!state.running || engine.gameOver) return;
  state.paused = false;
  state.lastTick = performance.now();
  hidePoster();
}

function performAction(action) {
  if (!state.running || state.paused || engine.gameOver) return false;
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
    changed = engine.softDropStep();
    if (changed) highlightGesture('soft');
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
  } else if (action === 'drop') {
    const res = engine.hardDrop();
    sfx.drop();
    vibrate(14);
    highlightGesture('drop');
    handleLockOutcome(res);
    changed = true;
  }

  if (changed) {
    updateHud();
    renderBoard();
  }
  return changed;
}

// --- Auto-Updater (GitHub Releases APK) ---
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
  const statusEl = $('updates-status');
  const checkText = $('btn-check-update-text');
  const installBtn = $('btn-install-update');
  const channel = settings.updateChannel;
  const channelLabel =
    channel === UPDATE_CHANNELS.PRERELEASE ? 'предрелизных патчей' : 'стабильной ветки';

  try {
    if (manual) {
      checkText.textContent = 'Проверяем...';
      statusEl.classList.remove('has-update');
      statusEl.textContent = `Проверяем канал ${channelLabel} на GitHub...`;
    }
    const info = await checkForAppUpdate(__APP_VERSION__, channel);
    if (info.hasUpdate) {
      state.updateInfo = info;
      const typeLabel = info.isPrerelease ? 'предрелиз' : 'стабильная';
      $('update-title').textContent = `Доступна версия v${info.version}`;
      $('update-sub').textContent = `Канал: ${typeLabel} · у вас v${__APP_VERSION__}`;
      $('update-banner').classList.remove('hidden');

      installBtn.classList.remove('hidden');
      $('btn-install-update-text').textContent = `Установить v${info.version}`;
      statusEl.classList.add('has-update');
      statusEl.textContent = `Найдена новая версия v${info.version} (${
        info.isPrerelease ? 'предрелизный патч' : 'стабильный релиз'
      }).`;
    } else {
      state.updateInfo = null;
      $('update-banner').classList.add('hidden');
      installBtn.classList.add('hidden');
      statusEl.classList.remove('has-update');
      if (manual) {
        statusEl.textContent = info.latestInChannel
          ? `У вас актуальная версия для выбранного канала (v${__APP_VERSION__}).`
          : `В стабильной ветке пока нет опубликованных релизов (сейчас установлена v${__APP_VERSION__}).`;
      }
    }
  } catch {
    if (manual) {
      statusEl.classList.remove('has-update');
      statusEl.textContent = 'Не удалось проверить обновления. Проверьте подключение к интернету.';
    }
  } finally {
    if (manual) {
      checkText.textContent = 'Проверить обновления';
    }
  }
}

async function triggerUpdateInstall() {
  const info = state.updateInfo;
  if (!info?.apkUrl) {
    if (info?.releaseUrl) openExternalUrl(info.releaseUrl);
    return;
  }
  if (!Capacitor.isNativePlatform()) {
    openExternalUrl(info.apkUrl);
    return;
  }

  const bannerBtn = $('btn-update-download');
  const bannerSub = $('update-sub');
  const sectionBtn = $('btn-install-update');
  const sectionBtnText = $('btn-install-update-text');
  const statusEl = $('updates-status');

  bannerBtn.disabled = true;
  sectionBtn.disabled = true;
  bannerBtn.textContent = '0%';
  sectionBtnText.textContent = 'Загрузка 0%...';
  bannerSub.textContent = 'Скачиваем APK...';
  statusEl.textContent = 'Скачиваем APK во временную папку приложения...';

  let listener = null;
  try {
    listener = await AppUpdater.addListener('downloadProgress', (prog) => {
      const pct = prog?.percent ?? 0;
      bannerBtn.textContent = `${pct}%`;
      bannerSub.textContent = `Загружено ${pct}%`;
      sectionBtnText.textContent = `Загрузка ${pct}%...`;
      statusEl.textContent = `Загружено ${pct}%...`;
    });
    const res = await AppUpdater.downloadAndInstall({
      url: info.apkUrl,
      fileName: info.apkName || `tetris-classic-v${info.version}.apk`
    });
    if (res?.status === 'needs_permission') {
      bannerSub.textContent = 'Разрешите установку и нажмите снова';
      bannerBtn.textContent = 'Обновить';
      sectionBtnText.textContent = `Установить v${info.version}`;
      statusEl.textContent = 'Разрешите установку из этого источника и нажмите «Установить» снова.';
    } else {
      bannerSub.textContent = 'Открыт установщик';
      bannerBtn.textContent = 'Готово';
      sectionBtnText.textContent = 'Открыт установщик';
      statusEl.textContent = 'Запущен системный установщик Android.';
    }
  } catch (err) {
    const msg = err?.message || 'Ошибка загрузки';
    bannerSub.textContent = msg;
    bannerBtn.textContent = 'Повторить';
    sectionBtnText.textContent = `Повторить (v${info.version})`;
    statusEl.textContent = msg;
  } finally {
    bannerBtn.disabled = false;
    sectionBtn.disabled = false;
    if (listener?.remove) listener.remove();
  }
}

$('btn-update-close').addEventListener('click', () => $('update-banner').classList.add('hidden'));
$('btn-update-download').addEventListener('click', triggerUpdateInstall);
$('btn-install-update').addEventListener('click', triggerUpdateInstall);

// --- UI Navigation & Settings ---
$('btn-home-play').addEventListener('click', resumeOrStartGame);
$('btn-home-new').addEventListener('click', startGame);
$('btn-home-leaders').addEventListener('click', () => {
  state.leadersReturnTo = 'home';
  showScreen('leaders');
});
$('btn-home-settings').addEventListener('click', () => showScreen('settings'));

$('btn-leaders-back').addEventListener('click', () => {
  if (state.leadersReturnTo === 'over') {
    showScreen('game');
    $('poster-overlay').classList.remove('hidden');
  } else {
    showScreen('home');
  }
});
$('btn-leaders-play').addEventListener('click', startGame);

function syncGestureConfig() {
  const hd = HARD_DROP_PRESETS[settings.hardDropPreset] || HARD_DROP_PRESETS[0];
  gestures.updateConfig({
    sensitivity: settings.sensitivity,
    tapMaxDistanceDp: DEFAULT_GESTURE_CONFIG.tapMaxDistanceDp,
    tapMaxDurationMs: DEFAULT_GESTURE_CONFIG.tapMaxDurationMs,
    hardDropMinDistanceDp: hd.dist,
    hardDropMinVelocityDpPerSec: hd.vel
  });
}

$('btn-cycle-sensitivity').addEventListener('click', () => {
  const idx = SENSITIVITY_OPTIONS.findIndex((o) => o.value === settings.sensitivity);
  const next = SENSITIVITY_OPTIONS[(idx + 1) % SENSITIVITY_OPTIONS.length];
  settings.sensitivity = next.value;
  saveSettings(settings);
  syncGestureConfig();
  renderSettings();
});

$('btn-cycle-harddrop').addEventListener('click', () => {
  settings.hardDropPreset = (settings.hardDropPreset + 1) % HARD_DROP_PRESETS.length;
  saveSettings(settings);
  syncGestureConfig();
  renderSettings();
});

$('btn-toggle-sound').addEventListener('click', () => {
  settings.sound = !settings.sound;
  sfx.muted = !settings.sound;
  saveSettings(settings);
  renderSettings();
});

$('btn-toggle-vibration').addEventListener('click', () => {
  settings.vibration = !settings.vibration;
  saveSettings(settings);
  if (settings.vibration) vibrate(15);
  renderSettings();
});

$('btn-toggle-buttons').addEventListener('click', () => {
  settings.showButtons = !settings.showButtons;
  saveSettings(settings);
  renderSettings();
});

$('btn-toggle-ghost').addEventListener('click', () => {
  settings.showGhost = !settings.showGhost;
  saveSettings(settings);
  renderSettings();
});

$('btn-open-updates').addEventListener('click', () => showScreen('updates'));
$('btn-updates-back').addEventListener('click', () => showScreen('settings'));

document.querySelectorAll('.channel-card').forEach((card) => {
  card.addEventListener('click', () => {
    const ch =
      card.dataset.channel === UPDATE_CHANNELS.PRERELEASE
        ? UPDATE_CHANNELS.PRERELEASE
        : UPDATE_CHANNELS.STABLE;
    if (settings.updateChannel === ch) return;
    settings.updateChannel = ch;
    saveSettings(settings);
    state.updateInfo = null;
    $('update-banner').classList.add('hidden');
    $('updates-status').classList.remove('has-update');
    $('updates-status').textContent =
      ch === UPDATE_CHANNELS.PRERELEASE
        ? 'Выбран канал предрелизных патчей. Нажмите «Проверить обновления».'
        : 'Выбрана стабильная ветка. Нажмите «Проверить обновления».';
    renderSettings();
    renderUpdatesScreen();
  });
});

$('btn-check-update').addEventListener('click', () => runUpdateCheck(true));

$('btn-reset-records').addEventListener('click', () => {
  if (!state.resetConfirmArmed) {
    state.resetConfirmArmed = true;
    $('reset-records-label').textContent = 'Нажмите ещё раз для очистки';
    clearTimeout(state.resetConfirmTimer);
    state.resetConfirmTimer = setTimeout(() => {
      state.resetConfirmArmed = false;
      $('reset-records-label').textContent = 'Очистить таблицу рекордов';
    }, 3000);
    return;
  }
  clearTimeout(state.resetConfirmTimer);
  state.resetConfirmArmed = false;
  clearLeaderboard();
  state.lastNewRecordId = null;
  $('reset-records-label').textContent = 'Рекорды очищены';
  setTimeout(() => {
    $('reset-records-label').textContent = 'Очистить таблицу рекордов';
  }, 1600);
});

$('btn-settings-back').addEventListener('click', () => showScreen('home'));

// Pause & Poster Overlay buttons
$('btn-pause').addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-pause').addEventListener('click', pauseGame);

$('btn-poster-primary').addEventListener('click', () => {
  if (state.posterMode === 'pause') {
    resumeGame();
  } else {
    startGame();
  }
});

$('btn-poster-secondary').addEventListener('click', () => {
  if (state.posterMode === 'pause') {
    startGame();
  } else {
    state.leadersReturnTo = 'over';
    $('poster-overlay').classList.add('hidden');
    showScreen('leaders');
  }
});

$('btn-poster-home').addEventListener('click', () => {
  if (!engine.gameOver) {
    saveCurrentSession();
  }
  stopGameLoop();
  hidePoster();
  showScreen('home');
});

// Auto-save & auto-pause when switching away from the app
document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.running && !engine.gameOver) {
    saveCurrentSession();
    if (!state.paused) pauseGame();
  }
});
window.addEventListener('pagehide', () => {
  if (state.running && !engine.gameOver) {
    saveCurrentSession();
  }
});

// Android Hardware / System Edge-Back handler invoked by MainActivity.java
window.__handleAndroidBack = () => {
  if (!$('poster-overlay').classList.contains('hidden')) {
    if (state.posterMode === 'pause') {
      resumeGame();
    } else {
      stopGameLoop();
      hidePoster();
      showScreen('home');
    }
    return 'handled';
  }
  if (screens.game.classList.contains('active')) {
    pauseGame();
    return 'handled';
  }
  if (screens.updates.classList.contains('active')) {
    showScreen('settings');
    return 'handled';
  }
  if (screens.settings.classList.contains('active')) {
    showScreen('home');
    return 'handled';
  }
  if (screens.leaders.classList.contains('active')) {
    $('btn-leaders-back').click();
    return 'handled';
  }
  return 'exit';
};

// --- On-screen Control Pad (with DAS/ARR hold repeat for Left / Right / Soft Drop) ---
document.querySelectorAll('.pad-btn').forEach((btn) => {
  const action = btn.dataset.action;
  let delayTimer = null;
  let repeatTimer = null;

  const stopRepeat = () => {
    clearTimeout(delayTimer);
    clearInterval(repeatTimer);
    delayTimer = null;
    repeatTimer = null;
  };

  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    performAction(action);
    if (action === 'left' || action === 'right' || action === 'down') {
      stopRepeat();
      delayTimer = setTimeout(() => {
        repeatTimer = setInterval(() => performAction(action), action === 'down' ? 45 : 55);
      }, 135);
    }
  });

  btn.addEventListener('pointerup', stopRepeat);
  btn.addEventListener('pointercancel', stopRepeat);
  btn.addEventListener('pointerleave', stopRepeat);
});

// --- Touch Gestures on Whole Play Area (GestureRecognizer) ---
const gameScreen = $('screen-game');

const gestures = new GestureRecognizer({
  isEnabled: () => state.running && !state.paused && !engine.gameOver,
  getPieceId: () => engine.pieceSeq,
  getCellSize: () => {
    const rect = boardCanvas.getBoundingClientRect();
    return {
      width: rect.width > 0 ? rect.width / BOARD_WIDTH : 28,
      height: rect.height > 0 ? rect.height / BOARD_HEIGHT : 28
    };
  },
  onMoveHorizontal: (dir) => performAction(dir > 0 ? 'right' : 'left'),
  onRotate: () => performAction('rotate'),
  onSoftDropStep: () => performAction('down'),
  onSoftDropActive: (active) => {
    state.softDropActive = active;
    if (active) {
      highlightGesture('soft');
      vibrate(8);
    }
  },
  onHardDrop: () => performAction('drop')
});

syncGestureConfig();

// Prevent browser/WebView scroll, pinch-zoom, double-tap zoom, and long-press menu during play
gameScreen.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length > 1) e.preventDefault();
  },
  { passive: false }
);
gameScreen.addEventListener(
  'touchmove',
  (e) => {
    e.preventDefault();
  },
  { passive: false }
);
gameScreen.addEventListener('dblclick', (e) => e.preventDefault());
gameScreen.addEventListener('contextmenu', (e) => e.preventDefault());
gameScreen.addEventListener('gesturestart', (e) => e.preventDefault());

gameScreen.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  // Reserve 18px outer edge bezel so Android system Edge-Back swipe does not move blocks
  if (e.pointerType === 'touch' && (e.clientX < 18 || e.clientX > window.innerWidth - 18)) {
    return;
  }
  const accepted = gestures.pointerDown({
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    time: performance.now()
  });
  if (accepted) {
    gameScreen.setPointerCapture?.(e.pointerId);
  }
});

gameScreen.addEventListener('pointermove', (e) => {
  gestures.pointerMove({
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    time: performance.now()
  });
});

gameScreen.addEventListener('pointerup', (e) => {
  gestures.pointerUp({
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    time: performance.now()
  });
});

gameScreen.addEventListener('pointercancel', (e) => {
  gestures.pointerCancel({ pointerId: e.pointerId });
});

// --- Keyboard Controls ---
window.addEventListener('keydown', (e) => {
  if (e.code === 'KeyP' || e.code === 'Escape') {
    if (state.running && !engine.gameOver) {
      e.preventDefault();
      if (state.paused) resumeGame();
      else pauseGame();
    }
    return;
  }

  if (!state.running || state.paused || engine.gameOver) return;
  if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space'].includes(e.code)) {
    e.preventDefault();
  }
  if (e.code === 'ArrowLeft' || e.code === 'KeyA') performAction('left');
  else if (e.code === 'ArrowRight' || e.code === 'KeyD') performAction('right');
  else if (e.code === 'ArrowDown' || e.code === 'KeyS') performAction('down');
  else if (e.code === 'ArrowUp' || e.code === 'KeyX' || e.code === 'KeyW') performAction('rotate');
  else if (e.code === 'KeyZ') performAction('rotate_ccw');
  else if (e.code === 'Space') performAction('drop');
});

// --- Bootstrap ---
function bootstrap() {
  const verEl = $('app-version');
  if (verEl && typeof __APP_VERSION__ !== 'undefined') {
    verEl.textContent = `v${__APP_VERSION__}`;
  }

  if (Capacitor.isNativePlatform()) {
    AppUpdater.cleanupTempApks().catch(() => {});
  }

  renderHomeSummary();
  renderSettings();
  showScreen('home');
  runUpdateCheck(false);
}

bootstrap();
