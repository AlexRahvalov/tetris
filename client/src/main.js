import './styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  GARBAGE_CELL,
  PIECE_COLORS,
  TetrisEngine,
  getRotatedShape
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
import {
  DEFAULT_KEY_BINDINGS,
  KEY_ACTIONS,
  KeyboardController,
  assignKeyBinding,
  formatKeyCodeLabel,
  normalizeKeyBindings,
  resolveActionForKeyCode
} from '@shared/keybindings.js';
import { renderQrSvg } from '@shared/qr-svg.js';
import {
  BOT_DIFFICULTIES,
  PlayerTelemetryTracker,
  normalizeBotDifficulty
} from '@bot/index.js';
import { DEFAULT_BOT_USERNAME, net } from './network.js';

const AppUpdater = registerPlugin('AppUpdater');
const SETTINGS_KEY = 'tetris_classic_settings_v1';
const AUTOSAVE_KEY = 'tetris_classic_autosave_v1';
const BATTERY_PROMPT_KEY = 'tetris_battery_opt_prompted_v1';
const APPLINK_BANNER_DISMISSED_KEY = 'tetris_applink_banner_dismissed_v1';

const $ = (id) => document.getElementById(id);

function getTelegramWebApp() {
  const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : null;
  return tg && typeof tg.initData === 'string' && tg.initData.length > 0 ? tg : null;
}

function getVibeWebApp() {
  const vb = typeof window !== 'undefined' ? window.Vibe?.WebApp : null;
  return vb && vb.isInVibe && typeof vb.initData === 'string' && vb.initData.length > 0
    ? vb
    : null;
}

function isTelegramMiniApp() {
  return Boolean(getTelegramWebApp());
}

function isVibeMiniApp() {
  return Boolean(getVibeWebApp());
}

function isEmbeddedMiniApp() {
  return isTelegramMiniApp() || isVibeMiniApp();
}

async function copyTextSafe(text) {
  const vb = getVibeWebApp();
  if (vb && typeof vb.copyText === 'function') {
    try {
      await vb.copyText(String(text));
      return true;
    } catch {
      // fall through to standard clipboard
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(String(text));
    return true;
  }
  throw new Error('Clipboard unavailable');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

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
  if (state.duel.active || engine.gameOver || !engine.current) return;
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

const THEME_OPTIONS = [
  {
    id: 'light',
    label: 'Светлая',
    tech: 'Дневная',
    note: 'Тёплый бумажный фон и контрастные фигуры',
    systemBg: '#F2EDE2',
    isLight: true,
    canvas: {
      field: '#fffef9',
      grid: '#ebe5d8',
      watermark: '#e8e2d4',
      flash: '#171610',
      pieces: PIECE_COLORS
    }
  },
  {
    id: 'dark',
    label: 'Тёмная',
    tech: 'Ночная',
    note: 'Мягкий графитовый фон для игры вечером',
    systemBg: '#17171A',
    isLight: false,
    canvas: {
      field: '#212126',
      grid: '#2b2b32',
      watermark: '#2d2d35',
      flash: '#f2eee4',
      pieces: {
        I: '#14b8de',
        O: '#f5b800',
        T: '#9b5de5',
        S: '#22a958',
        Z: '#eb3b2d',
        J: '#3a66ff',
        L: '#f7861e',
        G: '#63636e'
      }
    }
  },
  {
    id: 'amoled',
    label: 'AMOLED',
    tech: 'Чистый #000',
    note: 'Абсолютно чёрный экран для экономии заряда OLED',
    systemBg: '#000000',
    isLight: false,
    canvas: {
      field: '#000000',
      grid: '#141418',
      watermark: '#16161c',
      flash: '#f5f2ea',
      pieces: {
        I: '#14c2ea',
        O: '#f5b800',
        T: '#a366f0',
        S: '#24b35d',
        Z: '#f03e30',
        J: '#426eff',
        L: '#fa8b23',
        G: '#545460'
      }
    }
  }
];

function getActiveThemeMeta(themeId) {
  return THEME_OPTIONS.find((t) => t.id === themeId) || THEME_OPTIONS[0];
}

const SENSITIVITY_OPTIONS = [
  {
    value: 0.8,
    label: 'Плавно',
    tech: '0.8×',
    note: 'Сдвиг точнее, но вести палец дольше'
  },
  {
    value: 1.0,
    label: 'Норма',
    tech: '1.0×',
    note: 'Фигура сдвигается вслед за пальцем'
  },
  {
    value: 1.35,
    label: 'Быстро',
    tech: '1.35×',
    note: 'Короткое движение уводит фигуру дальше'
  }
];

const HARD_DROP_PRESETS = [
  {
    dist: 32,
    vel: 420,
    label: 'Лёгкий',
    tech: '32 dp · 420/с',
    note: 'Срабатывает от короткого свайпа вниз'
  },
  {
    dist: 38,
    vel: 500,
    label: 'Средний',
    tech: '38 dp · 500/с',
    note: 'Нужен уверенный свайп вниз'
  },
  {
    dist: 46,
    vel: 620,
    label: 'Строгий',
    tech: '46 dp · 620/с',
    note: 'Только резкий свайп: меньше случайных сбросов'
  }
];

function loadSettings() {
  const hostScheme = getTelegramWebApp()?.colorScheme || getVibeWebApp()?.colorScheme;
  const defaultTheme = hostScheme === 'dark' ? 'dark' : 'light';
  const defaults = {
    theme: defaultTheme,
    sound: true,
    vibration: true,
    showButtons: true,
    showGhost: true,
    swipeUpHold: true,
    sensitivity: 1.0,
    hardDropPreset: 1,
    updateChannel: UPDATE_CHANNELS.STABLE,
    keyBindings: { ...DEFAULT_KEY_BINDINGS },
    controlsTunedV3: true
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    const theme = THEME_OPTIONS.some((t) => t.id === parsed.theme) ? parsed.theme : 'light';
    const rawSens = parsed.sensitivity === 1.2 ? 1.35 : parsed.sensitivity;
    const sens = SENSITIVITY_OPTIONS.some((o) => o.value === rawSens) ? rawSens : 1.0;
    let hdIdx =
      Number.isInteger(parsed.hardDropPreset) &&
      parsed.hardDropPreset >= 0 &&
      parsed.hardDropPreset < HARD_DROP_PRESETS.length
        ? parsed.hardDropPreset
        : 1;
    // Migrate accidental default index 0 ('Лёгкий') from v0.2.2-dev.2 to balanced 'Средний' (1)
    if (!parsed.controlsTunedV3 && hdIdx === 0) {
      hdIdx = 1;
    }
    const updateChannel =
      parsed.updateChannel === UPDATE_CHANNELS.PRERELEASE
        ? UPDATE_CHANNELS.PRERELEASE
        : UPDATE_CHANNELS.STABLE;
    const next = {
      theme,
      sound: parsed.sound !== false,
      vibration: parsed.vibration !== false,
      showButtons: parsed.showButtons !== false,
      showGhost: parsed.showGhost !== false,
      swipeUpHold: parsed.swipeUpHold !== false,
      sensitivity: sens,
      hardDropPreset: hdIdx,
      updateChannel,
      keyBindings: normalizeKeyBindings(parsed.keyBindings),
      controlsTunedV3: true
    };
    if (!parsed.controlsTunedV3) {
      saveSettings(next);
    }
    return next;
  } catch {
    return defaults;
  }
}

function saveSettings(nextSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
  } catch {
    // ignore
  }
}

const settings = loadSettings();
sfx.muted = !settings.sound;

function applyTheme(themeId) {
  const meta = getActiveThemeMeta(themeId);
  settings.theme = meta.id;
  document.documentElement.setAttribute('data-theme', meta.id);

  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute('content', meta.systemBg);
  }

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    const active = btn.dataset.themeChoice === meta.id;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
    if (btn.classList.contains('seg-btn')) {
      btn.setAttribute('tabindex', active ? '0' : '-1');
    }
  });

  if ($('tech-theme')) $('tech-theme').textContent = meta.tech;
  if ($('note-theme')) $('note-theme').textContent = meta.note;

  if (Capacitor.isNativePlatform()) {
    AppUpdater.setSystemTheme({
      bgColor: meta.systemBg,
      isLight: meta.isLight
    }).catch(() => {});
  }

  const tg = getTelegramWebApp();
  if (tg) {
    try {
      tg.setHeaderColor?.(meta.systemBg);
      tg.setBackgroundColor?.(meta.systemBg);
      tg.setBottomBarColor?.(meta.systemBg);
    } catch {
      // ignore on older Telegram WebApp versions
    }
  }
}

const state = {
  paused: false,
  running: false,
  gameStartedAt: 0,
  softDropActive: false,
  scoreFlash: null,
  lineClearAnim: null,
  hardDropAnim: null,
  boardImpactAt: 0,
  lastNewRecordId: null,
  leadersTab: 'local', // 'local' | 'records' | 'ranked'
  leadersReturnTo: 'home', // 'home' | 'over'
  cachedRecordsBoard: null,
  cachedRankedBoard: null,
  posterMode: null, // 'pause' | 'over' | 'duel_end'
  lobbyMode: null, // 'search' | 'room_host' | 'room_join' | 'room_wait_peer'
  selectedDuelRules: 'race', // 'race' | 'attack'
  selectedBotDifficulty: BOT_DIFFICULTIES.MATCH, // 'easy' | 'match' | 'master'
  botOfferPromoted: false,
  botLearningSummary: null,
  lastInputMethod: 'touch', // 'touch' | 'keyboard'
  listeningKeyAction: null,
  keybindFeedbackNote: '',
  searchStartedAt: 0,
  searchTimer: null,
  hostedRoomCode: null,
  roomExpiresAt: 0,
  roomTimer: null,
  batteryIgnoring: true,
  appLinksEnabled: true,
  pendingInviteRoom: null,
  pendingAdminRoute: false,
  pendingWsAction: null,
  authProvider: null, // 'telegram' | 'vibe'
  authCode: null,
  authCommand: null,
  authDeepLink: null,
  vibeAppShortName: 'tetris',
  authPollTimer: null,
  authPollingBusy: false,
  tgWidgetMounted: false,
  sheetMode: null, // 'nickname' | 'updates' | 'clear' | 'logout' | 'auth_telegram' | 'auth_vibe' | 'lobby' | 'profile'
  sheetReturnFocus: null,
  profileUserId: null,
  profileReqSeq: 0,
  updateInfo: null,
  lastUpdateCheckAt: 0,
  updateInstalling: false,
  canvasDpr: 1,
  rafId: 0,
  lastTick: 0,
  visualPieceSeq: -1,
  visualPieceX: 0,
  toastTimer: null,
  hintTimer: null,
  duel: {
    active: false,
    kind: null, // 'ranked' | 'room' | 'bot'
    rules: 'race', // 'race' | 'attack'
    code: null,
    seed: 0,
    countdownEndAt: 0,
    waitingForOpponent: false,
    targetScore: null,
    opponentName: 'Соперник',
    opponentScore: 0,
    opponentLines: 0,
    opponentLevel: 0,
    opponentBoard: [],
    opponentStatus: 'ИГРАЕТ',
    rematchSent: false,
    rematchOffered: false,
    opponentLeftAfterEnd: false,
    resumedOnCurrentSocket: true,
    series: { you: 0, opponent: 0 },
    lastSyncAt: 0,
    syncTimer: null,
    topOutFallbackTimer: null,
    orphanCheckTimer: null,
    leaveConfirmArmed: false,
    leaveConfirmTimer: null
  }
};

const engine = new TetrisEngine();

// --- DOM refs ---
const screens = {
  auth: $('screen-auth'),
  home: $('screen-home'),
  game: $('screen-game'),
  leaders: $('screen-leaders'),
  settings: $('screen-settings'),
  admin: $('screen-admin')
};

let adminPanelController = null;

function canUseWebAdminPanel() {
  return !Capacitor.isNativePlatform() && Boolean(net.user?.isAdmin);
}

async function openWebAdminPanel() {
  if (!canUseWebAdminPanel()) {
    showToast('Доступ разрешён только администратору');
    return;
  }
  $('open-app-banner')?.classList.add('hidden');
  showScreen('admin');
  try {
    if (!Capacitor.isNativePlatform() && window.location.pathname !== '/admin') {
      window.history.replaceState({}, '', '/admin');
    }
  } catch {
    // ignore
  }
  if (!adminPanelController) {
    const mod = await import('./admin.js');
    adminPanelController = mod.createAdminPanel({
      rootEl: screens.admin,
      net,
      showToast,
      onBack: () => {
        try {
          if (!Capacitor.isNativePlatform() && window.location.pathname === '/admin') {
            window.history.replaceState({}, '', '/');
          }
        } catch {
          // ignore
        }
        showScreen('home');
      }
    });
  }
  adminPanelController.open();
}

const boardCanvas = $('canvas-board');
const boardCtx = boardCanvas.getContext('2d');
const oppCanvas = $('canvas-opponent');
const oppCtx = oppCanvas.getContext('2d');
const nextCanvas = $('canvas-next');
const nextCtx = nextCanvas.getContext('2d');
const holdCanvas = $('canvas-hold');
const holdCtx = holdCanvas ? holdCanvas.getContext('2d') : null;

function vibrate(ms = 10) {
  if (!settings.vibration) return;
  const hostHaptics = getTelegramWebApp()?.HapticFeedback || getVibeWebApp()?.HapticFeedback;
  if (hostHaptics && typeof hostHaptics.impactOccurred === 'function') {
    try {
      const style = ms >= 30 ? 'heavy' : ms >= 14 ? 'medium' : 'light';
      hostHaptics.impactOccurred(style);
      return;
    } catch {
      // fall back to navigator.vibrate
    }
  }
  if (navigator.vibrate) {
    try {
      navigator.vibrate(ms);
    } catch {
      // ignore
    }
  }
}

function syncTelegramMiniAppChrome() {
  const host = getTelegramWebApp() || getVibeWebApp();
  if (!host) return;

  try {
    const onSubView =
      Boolean(state.sheetMode) ||
      !$('poster-overlay').classList.contains('hidden') ||
      screens.game.classList.contains('active') ||
      screens.leaders.classList.contains('active') ||
      screens.settings.classList.contains('active');

    if (onSubView) {
      host.BackButton?.show?.();
    } else {
      host.BackButton?.hide?.();
    }

    const inActiveMatch =
      screens.game.classList.contains('active') && state.running && !engine.gameOver;
    if (inActiveMatch) {
      host.enableClosingConfirmation?.();
    } else {
      host.disableClosingConfirmation?.();
    }
  } catch {
    // ignore on older clients
  }
}

function syncPreviewCanvasSize(canvas, ctx, cssW, cssH, dpr) {
  if (!canvas || !ctx) return;
  const w = Math.max(24, Math.round(cssW));
  const h = Math.max(24, Math.round(cssH));
  const physW = Math.round(w * dpr);
  const physH = Math.round(h * dpr);
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  if (canvas.width !== physW || canvas.height !== physH) {
    canvas.width = physW;
    canvas.height = physH;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = false;
}

function fitBoardCanvas() {
  const dpr = Math.max(1, Math.min(4, window.devicePixelRatio || 1));
  state.canvasDpr = dpr;
  const isWideDesktop = window.innerWidth >= 860;

  // 1. Scale Next & Hold preview canvases to exact physical HiDPI backing stores
  if (isWideDesktop) {
    syncPreviewCanvasSize(nextCanvas, nextCtx, 112, 78, dpr);
    syncPreviewCanvasSize(holdCanvas, holdCtx, 112, 70, dpr);
  } else if (state.duel.active) {
    syncPreviewCanvasSize(nextCanvas, nextCtx, 54, 44, dpr);
    syncPreviewCanvasSize(holdCanvas, holdCtx, 54, 40, dpr);
  } else {
    syncPreviewCanvasSize(nextCanvas, nextCtx, 76, 62, dpr);
    syncPreviewCanvasSize(holdCanvas, holdCtx, 76, 54, dpr);
  }

  // 2. Snap main 10x20 board to exact integer physical hardware pixels per cell (zero subpixel blur at 125%/150%/200%)
  const wrap = boardCanvas.parentElement;
  if (wrap && wrap.clientWidth > 0 && wrap.clientHeight > 0) {
    const padCss = isWideDesktop ? 10 : 6;
    const availCssW = Math.max(120, wrap.clientWidth - padCss);
    const availCssH = Math.max(220, wrap.clientHeight - padCss);
    const availPhysW = Math.floor(availCssW * dpr);
    const availPhysH = Math.floor(availCssH * dpr);
    const minPhysCell = Math.max(11, Math.round(11 * dpr));
    const physCell = Math.max(
      minPhysCell,
      Math.floor(Math.min(availPhysW / BOARD_WIDTH, availPhysH / BOARD_HEIGHT))
    );
    const physW = physCell * BOARD_WIDTH;
    const physH = physCell * BOARD_HEIGHT;
    if (boardCanvas.width !== physW || boardCanvas.height !== physH) {
      boardCanvas.width = physW;
      boardCanvas.height = physH;
    }
    boardCanvas.style.width = `${physW / dpr}px`;
    boardCanvas.style.height = `${physH / dpr}px`;
    boardCtx.setTransform(1, 0, 0, 1, 0, 0);
    boardCtx.imageSmoothingEnabled = false;
  }

  // 3. Snap opponent 10x20 board in 1v1 Duel (compact stacked on mobile, large side-by-side arena on desktop)
  const selfPanel = document.querySelector('.rail-self-panel');
  if (state.duel.active) {
    const rail = document.querySelector('#screen-game.is-duel .game-rail');
    const oppWrap = $('opp-board-wrap');
    const stage = document.querySelector('#screen-game.is-duel .game-stage');
    if (rail && stage && stage.clientHeight > 0) {
      let availCssW;
      let availCssH;
      if (isWideDesktop) {
        if (selfPanel) selfPanel.style.maxWidth = '';
        availCssW = Math.max(120, (oppWrap?.clientWidth || rail.clientWidth * 0.55) - 10);
        availCssH = Math.max(220, stage.clientHeight - 10);
      } else {
        const selfH = selfPanel ? selfPanel.offsetHeight : 115;
        availCssW = Math.max(70, rail.clientWidth - 6);
        availCssH = Math.max(120, stage.clientHeight - selfH - 10);
      }
      const minOppPhysCell = Math.max(7, Math.round((isWideDesktop ? 10 : 7) * dpr));
      const oppPhysCell = Math.max(
        minOppPhysCell,
        Math.floor(Math.min((availCssW * dpr) / BOARD_WIDTH, (availCssH * dpr) / BOARD_HEIGHT))
      );
      const oppPhysW = oppPhysCell * BOARD_WIDTH;
      const oppPhysH = oppPhysCell * BOARD_HEIGHT;
      if (oppCanvas.width !== oppPhysW || oppCanvas.height !== oppPhysH) {
        oppCanvas.width = oppPhysW;
        oppCanvas.height = oppPhysH;
      }
      oppCanvas.style.width = `${oppPhysW / dpr}px`;
      oppCanvas.style.height = `${oppPhysH / dpr}px`;
      oppCtx.setTransform(1, 0, 0, 1, 0, 0);
      oppCtx.imageSmoothingEnabled = false;

      if (!isWideDesktop && selfPanel) {
        selfPanel.style.maxWidth = `${Math.max(oppPhysW / dpr + 6, 96)}px`;
      }
    }
  } else if (selfPanel) {
    selfPanel.style.maxWidth = '';
  }

  if (screens.game.classList.contains('active')) {
    renderBoard();
  }
}

function showScreen(name) {
  state.listeningKeyAction = null;
  state.keybindFeedbackNote = '';
  keyboardController.reset();
  if (state.sheetMode) {
    closeBottomSheet(false);
  }
  for (const [key, el] of Object.entries(screens)) {
    if (el) el.classList.toggle('active', key === name);
  }
  if (name !== 'admin' && adminPanelController) {
    adminPanelController.close();
  }
  if (name === 'auth') {
    // Service selection screen stays clean until player taps Telegram or Vibe
  } else if (name === 'game') {
    applyGameControlsVisibility();
    requestAnimationFrame(fitBoardCanvas);
  } else if (name === 'home') {
    renderHomeSummary();
  } else if (name === 'leaders') {
    renderLeaderboard();
  } else if (name === 'settings') {
    renderSettings();
  }
  syncTelegramMiniAppChrome();
}

window.addEventListener('resize', () => {
  if (screens.game.classList.contains('active')) fitBoardCanvas();
});

if (typeof ResizeObserver !== 'undefined') {
  const stageEl = document.querySelector('.game-stage');
  if (stageEl) {
    const ro = new ResizeObserver(() => {
      if (screens.game.classList.contains('active')) {
        fitBoardCanvas();
      }
    });
    ro.observe(stageEl);
  }
}

function watchDevicePixelRatioChanges() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  const dpr = window.devicePixelRatio || 1;
  const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
  const onChange = () => {
    mq.removeEventListener?.('change', onChange);
    if (screens.game.classList.contains('active')) {
      fitBoardCanvas();
    }
    watchDevicePixelRatioChanges();
  };
  mq.addEventListener?.('change', onChange);
}
watchDevicePixelRatioChanges();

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
  }, 600);
}

function applyGameControlsVisibility() {
  $('controls-pad').classList.toggle('hidden', !settings.showButtons);
  $('gesture-hints').classList.toggle('hidden', settings.showButtons);
}

// --- Sync Pre-Existing Local Best Score with Global Records ---
function syncLocalBestWithServer() {
  if (!net.hasSession()) return;
  const entries = loadLeaderboard();
  const top = entries[0];
  if (top && top.score > (net.user?.bestScore || 0)) {
    net.queueBestRecordSync({
      score: top.score,
      level: top.level,
      lines: top.lines
    });
  } else {
    net.flushPendingBestRecord().catch(() => {});
  }
}

// --- Telegram & Vibe Authentication Flow (Start Screen) ---
function stopAuthPolling() {
  clearInterval(state.authPollTimer);
  state.authPollTimer = null;
  state.authProvider = null;
  state.authCode = null;
  state.authCommand = null;
  state.authPollingBusy = false;
}

function onAuthenticatedSuccess() {
  stopAuthPolling();
  $('auth-qr-card')?.classList.add('hidden');
  closeBottomSheet(false);
  $('btn-auth-copy-code')?.classList.add('hidden');
  syncLocalBestWithServer();
  net.connectWs();
  renderHomeSummary();
  renderSettings();
  showScreen('home');

  if (state.pendingInviteRoom) {
    const code = state.pendingInviteRoom;
    state.pendingInviteRoom = null;
    openJoinRoomLobby(code);
    submitRoomPinJoin(code);
  }
}

async function checkPendingTelegramPoll() {
  if (!state.authCode || state.authPollingBusy || net.hasSession()) return;
  state.authPollingBusy = true;
  try {
    const isVibe = state.authProvider === 'vibe';
    const res = isVibe
      ? await net.pollVibeBotAuth(state.authCode)
      : await net.pollTelegramBotAuth(state.authCode);
    if (res?.status === 'approved' && res.token && res.user) {
      net.setSession(res.token, res.user);
      onAuthenticatedSuccess();
    } else if (res?.status === 'expired' || res?.status === 'not_found') {
      stopAuthPolling();
      $('auth-status').textContent = isVibe
        ? 'Время ожидания кода Vibe истекло. Выберите сервис ещё раз.'
        : 'Время ожидания кода Telegram истекло. Выберите сервис ещё раз.';
    }
  } catch {
    // keep polling quietly while user switches back from bot
  } finally {
    state.authPollingBusy = false;
  }
}

function mountTelegramWebWidgetIfNeeded() {
  if (Capacitor.isNativePlatform()) return;
  const wrap = $('tg-widget-wrap');
  if (!wrap) return;
  wrap.classList.remove('hidden');
  if (state.tgWidgetMounted) return;
  state.tgWidgetMounted = true;

  window.__onTelegramWidgetAuth = async (tgUser) => {
    try {
      $('auth-status').textContent = 'Проверяем подпись Telegram...';
      await net.loginWithTelegramWidget(tgUser);
      onAuthenticatedSuccess();
    } catch (err) {
      $('auth-status').textContent = err.message || 'Ошибка входа через виджет Telegram';
    }
  };

  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://telegram.org/js/telegram-widget.js?22';
  script.setAttribute('data-telegram-login', DEFAULT_BOT_USERNAME);
  script.setAttribute('data-size', 'large');
  script.setAttribute('data-radius', '0');
  script.setAttribute('data-onauth', '__onTelegramWidgetAuth(user)');
  script.setAttribute('data-request-access', 'write');
  wrap.innerHTML = '';
  wrap.appendChild(script);
}

async function handleTelegramServiceChoose() {
  stopAuthPolling();
  openBottomSheet('auth_telegram');

  const statusEl = $('auth-status');
  const openBtn = $('btn-sheet-auth-open');
  const openBtnText = $('btn-sheet-auth-open-text');
  const qrCard = $('auth-qr-card');
  const qrSvgBox = $('auth-qr-svg');
  $('btn-auth-copy-code')?.classList.add('hidden');
  qrCard?.classList.add('hidden');
  mountTelegramWebWidgetIfNeeded();

  openBtn.disabled = true;
  openBtnText.textContent = 'Подключаемся...';
  statusEl.textContent = 'Создаём защищённый код входа через Telegram...';

  try {
    const start = await net.startTelegramBotAuth();
    state.authProvider = 'telegram';
    state.authCode = start.code;
    state.authDeepLink = start.deepLink;
    state.authPollTimer = setInterval(checkPendingTelegramPoll, 1500);
    openBtnText.textContent = `Открыть @${start.botUsername}`;
    openBtn.disabled = false;

    if (!Capacitor.isNativePlatform() && !isEmbeddedMiniApp() && qrCard && qrSvgBox) {
      try {
        qrSvgBox.innerHTML = renderQrSvg(start.deepLink);
        qrCard.classList.remove('hidden');
      } catch {
        qrCard.classList.add('hidden');
      }
    }

    if (Capacitor.isNativePlatform()) {
      const launchRes = await AppUpdater.openTelegramLink({
        tgUrl: start.tgLink,
        httpsUrl: start.deepLink
      });
      if (launchRes?.ok && launchRes?.launchedApp) {
        statusEl.textContent = `Нажмите «Запустить» (Start) в боте @${start.botUsername} и вернитесь в игру — вход выполнится автоматически.`;
      } else {
        statusEl.textContent =
          'Приложение Telegram не найдено на устройстве. Нажмите кнопку ниже, чтобы подтвердить вход в браузере.';
      }
    } else {
      statusEl.textContent = `Нажмите кнопку ниже (или кнопку виджета Telegram) и подтвердите «Start» в боте @${start.botUsername}.`;
    }
  } catch (err) {
    statusEl.textContent =
      err?.message || 'Не удалось связаться с сервером. Проверьте подключение к интернету.';
    openBtnText.textContent = 'Повторить';
    openBtn.disabled = false;
  }
}

$('btn-choose-telegram')?.addEventListener('click', handleTelegramServiceChoose);

/* [VIBE AUTH TEMPORARILY COMMENTED OUT]
async function handleVibeServiceChoose() {
  stopAuthPolling();
  openBottomSheet('auth_vibe');

  const statusEl = $('auth-status');
  const copyBox = $('btn-auth-copy-code');
  const codeValEl = $('auth-code-value');
  const codeBadgeEl = $('auth-code-badge');
  const openBtn = $('btn-sheet-auth-open');
  const openBtnText = $('btn-sheet-auth-open-text');

  $('tg-widget-wrap')?.classList.add('hidden');
  copyBox?.classList.add('hidden');
  openBtn.disabled = true;
  openBtnText.textContent = 'Подключаемся...';
  statusEl.textContent = 'Создаём код авторизации Vibe...';

  try {
    const start = await net.startVibeBotAuth();
    state.authProvider = 'vibe';
    state.authCode = start.code;
    state.authCommand = start.command;
    state.authDeepLink = start.directLoginUrl || start.profileUrl;
    if (start.appUrl) {
      const slug = start.appUrl.split('/apps/')[1];
      if (slug) state.vibeAppShortName = slug;
    }
    state.authPollTimer = setInterval(checkPendingTelegramPoll, 1500);

    let copied = false;
    try {
      await copyTextSafe(start.command);
      copied = true;
    } catch {
      copied = false;
    }

    if (copyBox && codeValEl && codeBadgeEl) {
      codeValEl.textContent = start.command;
      codeBadgeEl.textContent = copied ? 'СКОПИРОВАНО' : 'КОПИРОВАТЬ';
      copyBox.classList.remove('hidden');
    }

    openBtnText.textContent = start.vibeAppListed
      ? 'Подтвердить вход в Vibe'
      : `Открыть @${start.botUsername} в Vibe`;
    openBtn.disabled = false;

    statusEl.textContent = start.vibeAppListed
      ? 'Нажмите кнопку ниже для мгновенного входа через Vibe (или отправьте скопированный код боту @' +
        start.botUsername +
        ').'
      : `Код уже скопирован! Нажмите кнопку ниже, отправьте код ${start.command} боту @${start.botUsername} в Vibe и вернитесь в игру.`;
  } catch (err) {
    statusEl.textContent =
      err?.message || 'Не удалось связаться с сервером для входа через Vibe.';
    openBtnText.textContent = 'Повторить';
    openBtn.disabled = false;
  }
}

$('btn-choose-vibe')?.addEventListener('click', handleVibeServiceChoose);

$('btn-auth-copy-code')?.addEventListener('click', async () => {
  if (!state.authCommand) return;
  try {
    await copyTextSafe(state.authCommand);
    if ($('auth-code-badge')) $('auth-code-badge').textContent = 'СКОПИРОВАНО!';
  } catch {
    // ignore
  }
});
*/

$('btn-sheet-auth-open')?.addEventListener('click', () => {
  if (!state.authCode) {
    handleTelegramServiceChoose();
    return;
  }
  if (state.authDeepLink) {
    openExternalUrl(state.authDeepLink);
  }
});

// --- Home & Profile Rendering ---
function renderHomeSummary() {
  const user = net.user;
  if (user) {
    $('home-user-name').textContent = user.displayName || 'Игрок';
    $('home-mmr-score').textContent = String(user.mmr ?? 1000);
    $('home-league-meta').textContent = `Побед: ${user.rankedWins ?? 0} · Игр: ${
      user.rankedGames ?? 0
    }`;
  }

  const entries = loadLeaderboard();
  const localTop = entries[0];
  const serverBest = user?.bestScore || 0;

  if (localTop && localTop.score >= serverBest) {
    $('home-best-score').textContent = String(localTop.score);
    $('home-best-meta').textContent = `Ур. ${localTop.level} · Линий ${localTop.lines}`;
  } else if (serverBest > 0) {
    $('home-best-score').textContent = String(serverBest);
    $('home-best-meta').textContent = `Ур. ${user.bestLevel || 0} · Линий ${user.bestLines || 0}`;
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
    $('btn-home-play-text').textContent = 'Одиночная игра';
  }

  $('btn-home-admin')?.classList.toggle('hidden', !canUseWebAdminPanel());
}

net.onAuthChange((user) => {
  if (!user) {
    stopGameLoop();
    closeBottomSheet(false);
    closeLobbyOverlay(true);
    hidePoster();
    showScreen('auth');
    return;
  }
  if (screens.home.classList.contains('active')) {
    renderHomeSummary();
  } else if (screens.settings.classList.contains('active')) {
    renderSettings();
  }
  if (state.pendingAdminRoute && canUseWebAdminPanel()) {
    state.pendingAdminRoute = false;
    openWebAdminPanel();
  }
});

// --- 3-Tab Leaderboard Rendering (Zero Scroll) ---
function setLeaderboardTab(tab) {
  state.leadersTab = tab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  renderLeaderboard();
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => setLeaderboardTab(btn.dataset.tab));
});

function renderLocalLeaderboardRows() {
  $('leaders-subtitle').textContent = 'Топ-10 на устройстве';
  const head = $('leaders-head');
  head.className = 'table-head cols-local';
  head.innerHTML = '<span>#</span><span>Очки</span><span>Ур.</span><span>Линии</span><span>Дата</span>';
  $('leaders-me-footer').classList.add('hidden');

  const entries = loadLeaderboard();
  const lastId = getLastRecordId(entries);
  const rows = [];
  for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
    const item = entries[i];
    if (item) {
      const isNew = item.id === lastId;
      const isTop = i === 0;
      const cls = ['leader-item', 'cols-local', isTop ? 'is-top' : '', isNew ? 'is-new' : '']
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
        <li class="leader-item cols-local empty">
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

function renderGlobalRecordsRows(data, loading = false) {
  $('leaders-subtitle').textContent = loading ? 'Загрузка...' : '1 игрок = лучший счёт';
  const head = $('leaders-head');
  head.className = 'table-head cols-records';
  head.innerHTML = '<span>#</span><span>Игрок</span><span>Очки</span><span>Линии</span>';

  const top = data?.top || [];
  const myId = net.user?.id;
  const rows = [];

  for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
    const item = top[i];
    if (item) {
      const isTop = i === 0;
      const isMe = myId && item.id === myId;
      const cls = [
        'leader-item',
        'cols-records',
        'is-clickable',
        isTop ? 'is-top' : '',
        isMe ? 'is-me' : ''
      ]
        .filter(Boolean)
        .join(' ');
      const meTag = isMe ? '<span class="new-tag me-tag">ВЫ</span>' : '';
      rows.push(`
        <li class="${cls}" data-user-id="${item.id}" role="button" tabindex="0">
          <span class="leader-rank">${item.rank}</span>
          <span class="leader-name">${escapeHtml(item.displayName)}${meTag}</span>
          <span class="leader-score leader-score-right">${item.score}</span>
          <span class="leader-cell-right">${item.lines}</span>
        </li>
      `);
    } else {
      rows.push(`
        <li class="leader-item cols-records empty">
          <span class="leader-rank">${i + 1}</span>
          <span>${loading && i === 0 ? 'Загрузка...' : '—'}</span>
          <span class="leader-cell-right">—</span>
          <span class="leader-cell-right">—</span>
        </li>
      `);
    }
  }
  $('leaders-rows').innerHTML = rows.join('');

  const footer = $('leaders-me-footer');
  footer.classList.remove('hidden');
  if (data?.me) {
    footer.classList.add('is-clickable');
    footer.dataset.userId = String(data.me.id);
    footer.innerHTML = `<span>Ваше место: #${data.me.rank}</span><span>${data.me.score} очков · ${data.me.lines} лин. →</span>`;
  } else {
    footer.classList.remove('is-clickable');
    delete footer.dataset.userId;
    footer.innerHTML = `<span>Ваше место: —</span><span>Сыграйте партию для общего зачёта</span>`;
  }
}

function renderGlobalRankedRows(data, loading = false) {
  $('leaders-subtitle').textContent = loading ? 'Загрузка...' : 'Нажмите на игрока для профиля';
  const head = $('leaders-head');
  head.className = 'table-head cols-ranked';
  head.innerHTML = '<span>#</span><span>Игрок</span><span>Рейтинг</span><span>В/П</span>';

  const top = data?.top || [];
  const myId = net.user?.id;
  const rows = [];

  for (let i = 0; i < MAX_LEADERBOARD_ENTRIES; i++) {
    const item = top[i];
    if (item) {
      const isTop = i === 0;
      const isMe = myId && item.id === myId;
      const cls = [
        'leader-item',
        'cols-ranked',
        'is-clickable',
        isTop ? 'is-top' : '',
        isMe ? 'is-me' : ''
      ]
        .filter(Boolean)
        .join(' ');
      const meTag = isMe ? '<span class="new-tag me-tag">ВЫ</span>' : '';
      rows.push(`
        <li class="${cls}" data-user-id="${item.id}" role="button" tabindex="0">
          <span class="leader-rank">${item.rank}</span>
          <span class="leader-name">${escapeHtml(item.displayName)}${meTag}</span>
          <span class="leader-score leader-score-right">${item.mmr}</span>
          <span class="leader-cell-right">${item.wins}/${item.losses}</span>
        </li>
      `);
    } else {
      rows.push(`
        <li class="leader-item cols-ranked empty">
          <span class="leader-rank">${i + 1}</span>
          <span>${loading && i === 0 ? 'Загрузка...' : '—'}</span>
          <span class="leader-cell-right">—</span>
          <span class="leader-cell-right">—</span>
        </li>
      `);
    }
  }
  $('leaders-rows').innerHTML = rows.join('');

  const footer = $('leaders-me-footer');
  footer.classList.remove('hidden');
  if (data?.me) {
    footer.classList.add('is-clickable');
    footer.dataset.userId = String(data.me.id);
    footer.innerHTML = `<span>Ваше место: #${data.me.rank}</span><span>Рейтинг: ${data.me.mmr} · Побед: ${data.me.wins} →</span>`;
  } else {
    footer.classList.remove('is-clickable');
    delete footer.dataset.userId;
    footer.innerHTML = `<span>Ваш рейтинг: ${net.user?.mmr ?? 1000}</span><span>Соревнования 1×1</span>`;
  }
}

async function renderLeaderboard() {
  $('btn-leaders-play-text').textContent =
    state.leadersTab === 'ranked' ? 'Соревнование 1×1' : 'Одиночная игра';

  if (state.leadersTab === 'local') {
    renderLocalLeaderboardRows();
    return;
  }

  if (state.leadersTab === 'records') {
    renderGlobalRecordsRows(state.cachedRecordsBoard, !state.cachedRecordsBoard);
    try {
      await net.flushPendingBestRecord();
      const fresh = await net.fetchRecordsLeaderboard();
      state.cachedRecordsBoard = fresh;
      if (screens.leaders.classList.contains('active') && state.leadersTab === 'records') {
        renderGlobalRecordsRows(fresh, false);
      }
    } catch {
      if (screens.leaders.classList.contains('active') && state.leadersTab === 'records') {
        $('leaders-subtitle').textContent = 'Нет связи с сервером';
      }
    }
    return;
  }

  if (state.leadersTab === 'ranked') {
    renderGlobalRankedRows(state.cachedRankedBoard, !state.cachedRankedBoard);
    try {
      const fresh = await net.fetchRankedLeaderboard();
      state.cachedRankedBoard = fresh;
      if (screens.leaders.classList.contains('active') && state.leadersTab === 'ranked') {
        renderGlobalRankedRows(fresh, false);
      }
    } catch {
      if (screens.leaders.classList.contains('active') && state.leadersTab === 'ranked') {
        $('leaders-subtitle').textContent = 'Нет связи с сервером';
      }
    }
  }
}

function setSwitchRowState(id, checked) {
  const btn = $(id);
  if (btn) {
    btn.setAttribute('aria-checked', String(Boolean(checked)));
  }
}

function renderSettings() {
  const themeMeta = getActiveThemeMeta(settings.theme);
  let sensIdx = SENSITIVITY_OPTIONS.findIndex((o) => o.value === settings.sensitivity);
  if (sensIdx < 0) sensIdx = 1;
  const sensOpt = SENSITIVITY_OPTIONS[sensIdx];

  const hdIdx =
    settings.hardDropPreset >= 0 && settings.hardDropPreset < HARD_DROP_PRESETS.length
      ? settings.hardDropPreset
      : 0;
  const hdOpt = HARD_DROP_PRESETS[hdIdx];

  // Profile card
  $('val-nickname').textContent = net.user?.displayName || 'Игрок';
  if ($('val-auth-status')) {
    const handle = net.user?.username;
    const isVibeUser = isVibeMiniApp() || net.user?.provider === 'vibe';
    const prefix = isVibeMiniApp()
      ? 'Vibe Mini App'
      : isTelegramMiniApp()
        ? 'Telegram Mini App'
        : isVibeUser
          ? 'Вход через Vibe'
          : 'Вход через Telegram';
    $('val-auth-status').textContent = handle
      ? `${prefix} · @${handle}`
      : isVibeMiniApp()
        ? 'Профиль Vibe Mini App'
        : isTelegramMiniApp()
          ? 'Профиль Telegram Mini App'
          : isVibeUser
            ? 'Вход выполнен через Vibe'
            : 'Вход выполнен через Telegram';
  }

  // Group: Оформление (Theme Segmented)
  if ($('tech-theme')) $('tech-theme').textContent = themeMeta.tech;
  if ($('note-theme')) $('note-theme').textContent = themeMeta.note;
  document.querySelectorAll('#seg-theme .seg-btn').forEach((btn) => {
    const active = btn.dataset.themeChoice === themeMeta.id;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  });

  // Group: Управление (Sensitivity & Hard Drop Segmented + Buttons Switch)
  $('tech-sensitivity').textContent = sensOpt.tech;
  $('note-sensitivity').textContent = sensOpt.note;
  document.querySelectorAll('#seg-sensitivity .seg-btn').forEach((btn) => {
    const active = Number(btn.dataset.sensIdx) === sensIdx;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  });

  $('tech-harddrop').textContent = hdOpt.tech;
  $('note-harddrop').textContent = hdOpt.note;
  document.querySelectorAll('#seg-harddrop .seg-btn').forEach((btn) => {
    const active = Number(btn.dataset.dropIdx) === hdIdx;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  });

  setSwitchRowState('btn-toggle-swipe-hold', settings.swipeUpHold);
  setSwitchRowState('btn-toggle-buttons', settings.showButtons);

  // Group: Клавиатура (Web / Desktop custom keybindings)
  renderKeyboardSettings();

  // Group: Игра (Switches)
  setSwitchRowState('btn-toggle-vibration', settings.vibration);
  setSwitchRowState('btn-toggle-sound', settings.sound);
  setSwitchRowState('btn-toggle-ghost', settings.showGhost);

  // Group: Система
  const batteryBtn = $('btn-battery-opt');
  if (batteryBtn) {
    if (Capacitor.isNativePlatform()) {
      batteryBtn.classList.remove('hidden');
      batteryBtn.disabled = state.batteryIgnoring;
      $('val-battery-opt').textContent = state.batteryIgnoring ? 'Разрешена' : 'Разрешить';
      $('wrap-battery-val')?.classList.toggle('is-action', !state.batteryIgnoring);
      $('icon-battery-arrow')?.classList.toggle('hidden', state.batteryIgnoring);
    } else {
      batteryBtn.classList.add('hidden');
    }
  }

  const appLinksBtn = $('btn-applinks-opt');
  if (appLinksBtn) {
    if (Capacitor.isNativePlatform()) {
      appLinksBtn.classList.remove('hidden');
      $('val-applinks-opt').textContent = state.appLinksEnabled ? 'В игре' : 'Включить';
      if ($('note-applinks-opt')) {
        $('note-applinks-opt').textContent = state.appLinksEnabled
          ? 'Ссылки открываются сразу в игре'
          : 'Открывать ссылки сразу в игре';
      }
      $('wrap-applinks-val')?.classList.toggle('is-action', !state.appLinksEnabled);
      $('icon-applinks-arrow')?.classList.toggle('hidden', state.appLinksEnabled);
    } else {
      appLinksBtn.classList.add('hidden');
    }
  }

  const updatesBtn = $('btn-open-updates');
  if (updatesBtn) {
    updatesBtn.classList.toggle('hidden', isEmbeddedMiniApp());
  }
  $('val-channel-summary').textContent =
    settings.updateChannel === UPDATE_CHANNELS.PRERELEASE ? 'Предрелизы' : 'Стабильные';
  const updatesRowNote = $('note-updates-row');
  if (updatesRowNote) {
    const hasMatch =
      state.updateInfo && state.updateInfo.channel === settings.updateChannel;
    if (hasMatch) {
      updatesRowNote.textContent = `Доступна версия v${state.updateInfo.version}`;
      updatesRowNote.classList.remove('hidden');
    } else {
      updatesRowNote.classList.add('hidden');
    }
  }

  const verEl = $('app-version');
  if (verEl && typeof __APP_VERSION__ !== 'undefined') {
    verEl.textContent = `v${__APP_VERSION__}`;
  }
  $('btn-open-admin')?.classList.toggle('hidden', !canUseWebAdminPanel());

  // Group: Сброс и выход
  const hasRecords = loadLeaderboard().length > 0;
  const resetBtn = $('btn-reset-records');
  if (resetBtn) {
    resetBtn.disabled = !hasRecords;
    $('reset-records-note').textContent = hasRecords
      ? 'Топ-10 на этом устройстве'
      : 'Список рекордов пуст';
    $('icon-reset-cross')?.classList.toggle('hidden', !hasRecords);
  }
  const logoutBtn = $('btn-logout');
  if (logoutBtn) {
    logoutBtn.classList.toggle('hidden', isEmbeddedMiniApp());
  }
}

function areKeyBindingsDefault(bindings) {
  return KEY_ACTIONS.every((act) => bindings?.[act.id] === DEFAULT_KEY_BINDINGS[act.id]);
}

function syncDesktopKeyboardLegend() {
  const kb = settings.keyBindings || DEFAULT_KEY_BINDINGS;
  if ($('dkbd-move')) {
    $('dkbd-move').textContent = `${formatKeyCodeLabel(kb.left)} ${formatKeyCodeLabel(kb.right)}`;
  }
  if ($('dkbd-rotate')) {
    $('dkbd-rotate').textContent = formatKeyCodeLabel(kb.rotate);
  }
  if ($('dkbd-soft')) {
    $('dkbd-soft').textContent = formatKeyCodeLabel(kb.down);
  }
  if ($('dkbd-drop')) {
    $('dkbd-drop').textContent = formatKeyCodeLabel(kb.drop);
  }
  if ($('dkbd-hold')) {
    $('dkbd-hold').textContent = formatKeyCodeLabel(kb.hold);
  }
  if ($('dkbd-pause')) {
    $('dkbd-pause').textContent = formatKeyCodeLabel(kb.pause);
  }
}

function renderKeyboardSettings() {
  syncDesktopKeyboardLegend();
  const groupEl = $('settings-keyboard-group');
  const listEl = $('keyboard-bindings-list');
  const hintEl = $('keyboard-bind-hint');
  const resetBtn = $('btn-reset-keybindings');
  if (!groupEl || !listEl) return;

  // Hide custom physical keyboard section inside native Android APK
  if (Capacitor.isNativePlatform()) {
    groupEl.classList.add('hidden');
    return;
  }
  groupEl.classList.remove('hidden');

  const kb = normalizeKeyBindings(settings.keyBindings);
  settings.keyBindings = kb;

  if (hintEl) {
    if (state.listeningKeyAction) {
      const targetMeta = KEY_ACTIONS.find((a) => a.id === state.listeningKeyAction);
      hintEl.textContent = `Нажмите клавишу для «${targetMeta?.label || ''}» (Esc — отмена)...`;
    } else if (state.keybindFeedbackNote) {
      hintEl.textContent = state.keybindFeedbackNote;
    } else {
      hintEl.textContent = 'Нажмите на действие, чтобы назначить свою клавишу (Esc — отмена)';
    }
  }

  listEl.innerHTML = KEY_ACTIONS.map((act) => {
    const isListening = state.listeningKeyAction === act.id;
    const badgeText = isListening ? 'Нажмите...' : formatKeyCodeLabel(kb[act.id]);
    return `
      <button
        type="button"
        class="keybind-row ${isListening ? 'is-listening' : ''}"
        data-key-action="${act.id}"
      >
        <span class="keybind-action-label">${escapeHtml(act.label)}</span>
        <kbd class="keybind-badge">${escapeHtml(badgeText)}</kbd>
      </button>
    `;
  }).join('');

  if (resetBtn) {
    resetBtn.disabled = areKeyBindingsDefault(kb) && !state.listeningKeyAction;
  }
}

async function refreshAppLinkStatus() {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const res = await AppUpdater.getAppLinkStatus();
    state.appLinksEnabled = res?.enabled !== false;
    if (screens.settings.classList.contains('active')) {
      renderSettings();
    }
  } catch {
    // ignore on older Android versions
  }
}

async function refreshBatteryOptimizationStatus(autoPromptOnFirstLaunch = false) {
  if (!Capacitor.isNativePlatform()) return;
  try {
    const res = await AppUpdater.isIgnoringBatteryOptimizations();
    state.batteryIgnoring = Boolean(res?.ignoring);
    if (screens.settings.classList.contains('active')) {
      renderSettings();
    }
    if (autoPromptOnFirstLaunch && !state.batteryIgnoring) {
      let alreadyPrompted = false;
      try {
        alreadyPrompted = localStorage.getItem(BATTERY_PROMPT_KEY) === '1';
        if (!alreadyPrompted) {
          localStorage.setItem(BATTERY_PROMPT_KEY, '1');
        }
      } catch {
        // ignore storage error
      }
      if (!alreadyPrompted) {
        await AppUpdater.requestIgnoreBatteryOptimizations();
      }
    }
  } catch {
    // ignore on unsupported platforms
  }
}

function renderUpdatesSheet() {
  document.querySelectorAll('.sheet-channel-option').forEach((card) => {
    const active = card.dataset.channel === settings.updateChannel;
    card.classList.toggle('active', active);
    card.setAttribute('aria-pressed', String(active));
  });

  const installBtn = $('btn-install-update');
  const checkBtn = $('btn-check-update');
  const statusEl = $('updates-status');
  const hasMatchingUpdate =
    Boolean(state.updateInfo) && state.updateInfo.channel === settings.updateChannel;

  if (hasMatchingUpdate) {
    installBtn.classList.remove('hidden');
    checkBtn.classList.add('hidden');
    $('btn-install-update-text').textContent = `Установить v${state.updateInfo.version}`;
    statusEl.classList.add('has-update');
    const skipNote =
      state.updateInfo.skippedCount > 0
        ? `, промежуточных сборок пропущено: ${state.updateInfo.skippedCount}`
        : '';
    statusEl.textContent = `Доступна последняя версия v${state.updateInfo.version} (${
      state.updateInfo.isPrerelease ? 'предрелиз' : 'стабильный релиз'
    }${skipNote}).`;
  } else {
    installBtn.classList.add('hidden');
    checkBtn.classList.remove('hidden');
    statusEl.classList.remove('has-update');
  }
}

function cleanupLobbyState(silent = false) {
  clearInterval(state.searchTimer);
  state.searchTimer = null;
  clearInterval(state.roomTimer);
  state.roomTimer = null;
  const prevMode = state.lobbyMode;
  state.lobbyMode = null;
  state.pendingWsAction = null;

  if (!silent && prevMode) {
    if (prevMode === 'search') {
      net.sendWs({ type: 'cancel_queue' });
    } else if (prevMode === 'room_host' || prevMode === 'room_wait_peer') {
      net.sendWs({ type: 'leave_room' });
      state.hostedRoomCode = null;
      state.roomExpiresAt = 0;
    }
  }
}

function openBottomSheet(mode) {
  if (state.sheetMode === 'lobby' && mode !== 'lobby') {
    cleanupLobbyState(false);
  }
  if (!state.sheetMode) {
    state.sheetReturnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  state.sheetMode = mode;

  const root = $('sheet-root');
  const nickPanel = $('sheet-nickname');
  const updatesPanel = $('sheet-updates');
  const confirmPanel = $('sheet-confirm');
  const authPanel = $('sheet-auth');
  const lobbyPanel = $('sheet-lobby');
  const profilePanel = $('sheet-profile');
  const isAuthMode = mode === 'auth_telegram' || mode === 'auth_vibe';

  nickPanel.classList.toggle('hidden', mode !== 'nickname');
  updatesPanel.classList.toggle('hidden', mode !== 'updates');
  confirmPanel.classList.toggle('hidden', mode !== 'clear' && mode !== 'logout');
  authPanel?.classList.toggle('hidden', !isAuthMode);
  lobbyPanel?.classList.toggle('hidden', mode !== 'lobby');
  profilePanel?.classList.toggle('hidden', mode !== 'profile');

  root.classList.remove('hidden');
  root.setAttribute('aria-hidden', 'false');

  if (screens.settings.classList.contains('active')) {
    $('settings-page-wrap')?.setAttribute('inert', '');
  }

  if (isAuthMode) {
    $('sheet-auth-title').textContent =
      mode === 'auth_vibe' ? 'Вход через Vibe' : 'Вход через Telegram';
    setTimeout(() => $('btn-sheet-auth-open')?.focus(), 30);
  } else if (mode === 'nickname') {
    const input = $('sheet-nick-input');
    const note = $('sheet-nick-note');
    input.value = net.user?.nickname || net.user?.displayName || '';
    input.classList.remove('is-invalid');
    note.classList.remove('is-error');
    note.textContent = 'Его видят другие игроки в лидерборде';
    setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
  } else if (mode === 'updates') {
    renderUpdatesSheet();
    if (Date.now() - state.lastUpdateCheckAt > 10_000) {
      runUpdateCheck(false, { force: true });
    }
    setTimeout(() => {
      const activeOpt = document.querySelector('.sheet-channel-option.active');
      activeOpt?.focus();
    }, 30);
  } else if (mode === 'clear') {
    $('sheet-confirm-title').textContent = 'Очистить личные рекорды?';
    $('sheet-confirm-text').textContent =
      'Топ-10 результатов на этом устройстве будет удалён. Общий рейтинг в сети останется.';
    $('btn-sheet-confirm-action').textContent = 'Очистить';
    setTimeout(() => $('btn-sheet-confirm-action').focus(), 30);
  } else if (mode === 'logout') {
    $('sheet-confirm-title').textContent = 'Выйти из аккаунта?';
    $('sheet-confirm-text').textContent =
      'Онлайн-рейтинг и синхронизация остановятся до нового входа через Telegram.';
    $('btn-sheet-confirm-action').textContent = 'Выйти';
    setTimeout(() => $('btn-sheet-confirm-action').focus(), 30);
  }
  syncTelegramMiniAppChrome();
}

function closeBottomSheet(restoreFocus = true, options = {}) {
  if (!state.sheetMode) return;
  const wasAuthSheet =
    state.sheetMode === 'auth_telegram' || state.sheetMode === 'auth_vibe';
  const wasLobbySheet = state.sheetMode === 'lobby';
  const prevFocus = state.sheetReturnFocus;
  state.sheetMode = null;
  state.sheetReturnFocus = null;

  if (wasAuthSheet && !net.hasSession()) {
    stopAuthPolling();
  }
  if (wasLobbySheet) {
    cleanupLobbyState(Boolean(options.silentLobby));
  }

  const root = $('sheet-root');
  root.classList.add('hidden');
  root.setAttribute('aria-hidden', 'true');
  $('sheet-nickname').classList.add('hidden');
  $('sheet-updates').classList.add('hidden');
  $('sheet-confirm').classList.add('hidden');
  $('sheet-auth')?.classList.add('hidden');
  $('sheet-lobby')?.classList.add('hidden');
  $('sheet-profile')?.classList.add('hidden');
  $('settings-page-wrap')?.removeAttribute('inert');

  if (restoreFocus && prevFocus && typeof prevFocus.focus === 'function') {
    prevFocus.focus();
  }
  syncTelegramMiniAppChrome();
}

// --- Player Public Profile & Last 5 Matches Bottom Sheet ---
function renderPlayerProfileData(profile) {
  const isMe = Boolean(net.user?.id && profile.id === net.user.id);
  $('profile-me-badge').classList.toggle('hidden', !isMe);
  $('profile-sheet-name').textContent = profile.displayName || 'Игрок';

  $('profile-stat-best').textContent = String(profile.bestScore || 0);
  $('profile-stat-best-meta').textContent =
    profile.bestScore > 0 && profile.recordsRank
      ? `Место #${profile.recordsRank} в рекордах`
      : 'Пока без рекорда';

  $('profile-stat-mmr').textContent = String(profile.mmr ?? 1000);
  $('profile-stat-mmr-meta').textContent = profile.rankedRank
    ? `Место #${profile.rankedRank} в рейтинге`
    : 'Стартовый рейтинг';

  $('profile-stat-wl').textContent = `${profile.rankedWins ?? 0}В / ${profile.rankedLosses ?? 0}П`;
  $('profile-stat-wl-meta').textContent =
    profile.rankedGames > 0
      ? `Игр: ${profile.rankedGames} · Побед ${profile.winRate}%`
      : 'Рейтинговых игр: 0';

  $('profile-stat-lines').textContent = String(profile.bestLines || 0);
  $('profile-stat-lines-meta').textContent = `Уровень ${profile.bestLevel || 0}`;

  const listEl = $('profile-matches-list');
  const matches = Array.isArray(profile.recentMatches) ? profile.recentMatches : [];
  if (!matches.length) {
    listEl.innerHTML =
      '<li class="profile-matches-empty">Пока нет завершённых дуэлей 1×1</li>';
  } else {
    listEl.innerHTML = matches
      .map((m) => {
        const outcomeCls =
          m.outcome === 'win' ? 'is-win' : m.outcome === 'loss' ? 'is-loss' : 'is-draw';
        const outcomeWord =
          m.outcome === 'win' ? 'Победа' : m.outcome === 'loss' ? 'Поражение' : 'Ничья';
        const isRanked = m.kind === 'ranked';
        const deltaSign = m.mmrDelta > 0 ? '+' : '';
        const deltaLabel = isRanked
          ? `${deltaSign}${m.mmrDelta} MMR`
          : m.kind === 'bot'
            ? 'С БОТОМ'
            : 'ПРИВАТНАЯ КОМНАТА';
        const isAttackRules = m.rules === 'attack';
        const modeTag = `<span class="profile-rules-tag ${isAttackRules ? 'is-attack' : ''}">${
          isAttackRules ? 'АТАКА' : 'ГОНКА'
        }</span>`;
        const dateStr = m.createdAt ? formatRecordDate(m.createdAt) : '';
        return `
          <li class="profile-match-item ${outcomeCls}">
            <div class="profile-match-left">
              <span class="profile-match-opp">vs ${escapeHtml(m.opponent?.displayName || 'Соперник')}</span>
              <span class="profile-match-sub">${outcomeWord} · ${modeTag} · ${m.yourLines} лин.${dateStr ? ` · ${dateStr}` : ''}</span>
            </div>
            <div class="profile-match-right">
              <span class="profile-match-score">${m.yourScore} : ${m.opponentScore}</span>
              <span class="profile-match-delta ${isRanked ? 'is-ranked' : ''}">${deltaLabel}</span>
            </div>
          </li>
        `;
      })
      .join('');
  }

  $('btn-profile-edit-nick')?.classList.toggle('hidden', !isMe);
}

async function openPlayerProfileSheet(userId) {
  const cleanId = Math.floor(Number(userId) || 0);
  if (cleanId <= 0) return;

  state.profileUserId = cleanId;
  const reqSeq = ++state.profileReqSeq;
  const isMe = Boolean(net.user?.id && cleanId === net.user.id);

  $('profile-me-badge').classList.toggle('hidden', !isMe);
  $('profile-sheet-name').textContent = isMe ? net.user?.displayName || 'Вы' : 'Загрузка...';
  $('profile-status-box').textContent = 'Загружаем статистику и историю дуэлей...';
  $('profile-status-box').classList.remove('hidden');
  $('profile-content-wrap').classList.add('hidden');

  openBottomSheet('profile');

  try {
    const res = await net.fetchUserProfile(cleanId);
    if (reqSeq !== state.profileReqSeq || state.sheetMode !== 'profile') return;
    if (!res?.profile) throw new Error('Профиль не найден');
    $('profile-status-box').classList.add('hidden');
    $('profile-content-wrap').classList.remove('hidden');
    renderPlayerProfileData(res.profile);
  } catch (err) {
    if (reqSeq !== state.profileReqSeq || state.sheetMode !== 'profile') return;
    $('profile-sheet-name').textContent = 'Профиль игрока';
    $('profile-status-box').textContent =
      err?.message || 'Не удалось загрузить профиль игрока';
    $('profile-status-box').classList.remove('hidden');
  }
}

// --- Lobby Bottom Sheets (Ranked Search / 4-digit PIN Host / 4-digit PIN Join) ---
function sendWsWhenReady(payload) {
  if (net.sendWs(payload)) {
    state.pendingWsAction = null;
    return;
  }
  state.pendingWsAction = payload;
  net.connectWs();
}

function closeLobbyOverlay(silent = false) {
  if (state.sheetMode === 'lobby') {
    closeBottomSheet(!silent, { silentLobby: silent });
  } else {
    cleanupLobbyState(silent);
  }
}

function setLobbySquareColor(colorCls) {
  const sq = $('lobby-sheet-sq');
  if (!sq) return;
  sq.className = `group-square ${colorCls}`;
}

function setLobbyCopyCardInteractive(enabled) {
  const card = $('lobby-big-display-wrap');
  const badge = $('lobby-copy-badge');
  if (!card || !badge) return;
  card.classList.toggle('is-copyable', enabled);
  badge.classList.toggle('hidden', !enabled);
  if (enabled) {
    badge.textContent = 'КОПИРОВАТЬ';
  }
}

function startRoomCountdownTicker(baseStatusText) {
  clearInterval(state.roomTimer);
  const renderTick = () => {
    if (!state.roomExpiresAt) return;
    const leftMs = Math.max(0, state.roomExpiresAt - Date.now());
    const clock = formatSearchClock(leftMs);
    $('lobby-hint').textContent = `${baseStatusText} · код действует ${clock}`;
  };
  renderTick();
  state.roomTimer = setInterval(renderTick, 500);
}

function formatSearchClock(elapsedMs) {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function renderLobbyRulesSelector(visible, activeRules = state.selectedDuelRules) {
  const wrap = $('lobby-rules-wrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !visible);
  const clean = activeRules === 'attack' ? 'attack' : 'race';
  state.selectedDuelRules = clean;

  document.querySelectorAll('#seg-duel-rules .seg-btn').forEach((btn) => {
    const isSel = btn.dataset.duelRules === clean;
    btn.classList.toggle('active', isSel);
    btn.setAttribute('aria-checked', String(isSel));
    btn.setAttribute('tabindex', isSel ? '0' : '-1');
  });

  if ($('lobby-rules-tech')) {
    $('lobby-rules-tech').textContent = clean === 'attack' ? 'Мусорные ряды' : 'По очкам';
  }
  if ($('lobby-rules-note')) {
    $('lobby-rules-note').textContent =
      clean === 'attack'
        ? '2 / 3 / 4 линии отправляют 1 / 2 / 4 мусорных ряда сопернику (победа нокаутом)'
        : 'Побеждает тот, кто наберёт больше очков (гонка до обгона)';
  }
}

function getSearchWindowHint(elapsedMs) {
  const sec = elapsedMs / 1000;
  if (sec < 5) return 'Коридор поиска: ±75 MMR (равный рейтинг)';
  if (sec < 12) return 'Коридор поиска расширен до ±175 MMR';
  if (sec < 15) return 'Широкий коридор поиска: ±350 MMR';
  return 'Ожидание > 15 сек: начните бой с адаптивным ботом вашего уровня или ждите игрока!';
}

function formatBotButtonCaption(userMmr) {
  if (state.selectedBotDifficulty === BOT_DIFFICULTIES.EASY) {
    return 'Сыграть с ботом (Лёгкий · 800)';
  }
  if (state.selectedBotDifficulty === BOT_DIFFICULTIES.MASTER) {
    return 'Сыграть с ботом (Мастер · 1450)';
  }
  return `Сыграть с ботом (~${userMmr} MMR)`;
}

function renderLobbyBotDifficultySelector(visible, activeDiff = state.selectedBotDifficulty) {
  const wrap = $('lobby-bot-diff-wrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !visible);
  const clean = normalizeBotDifficulty(activeDiff);
  state.selectedBotDifficulty = clean;

  document.querySelectorAll('#seg-bot-diff .seg-btn').forEach((btn) => {
    const isSel = btn.dataset.botDiff === clean;
    btn.classList.toggle('active', isSel);
    btn.setAttribute('aria-checked', String(isSel));
    btn.setAttribute('tabindex', isSel ? '0' : '-1');
  });

  const userMmr = net.user?.mmr ?? 1000;
  if ($('lobby-bot-diff-tech')) {
    $('lobby-bot-diff-tech').textContent =
      clean === BOT_DIFFICULTIES.EASY
        ? '800 MMR'
        : clean === BOT_DIFFICULTIES.MASTER
          ? '1450 MMR'
          : `${userMmr} MMR`;
  }

  if (state.lobbyMode === 'search') {
    const label = formatBotButtonCaption(userMmr);
    if (state.botOfferPromoted) {
      $('btn-lobby-primary-text').textContent = label;
    } else {
      $('btn-lobby-secondary-text').textContent = label;
    }
  }
  updateLobbyBotNote();
}

function updateLobbyBotNote() {
  const noteEl = $('lobby-bot-note');
  if (!noteEl) return;
  const learnedGames = state.botLearningSummary?.totalGamesLearned || 0;
  if (learnedGames > 0) {
    noteEl.textContent = `Обучен на ${learnedGames} партиях игроков · подстраивается под ваш темп`;
  } else {
    noteEl.textContent = 'Бот учится на партиях живых игроков и подстраивается под ваш темп';
  }
}

function refreshBotLearningStatus() {
  net
    .fetchBotStatus()
    .then((summary) => {
      if (summary && typeof summary.totalGamesLearned === 'number') {
        state.botLearningSummary = summary;
        updateLobbyBotNote();
      }
    })
    .catch(() => {});
}

function launchBotDuelFromLobby() {
  const rules = state.selectedDuelRules;
  const difficulty = state.selectedBotDifficulty;
  cleanupLobbyState(true);
  net.sendWs({ type: 'cancel_queue' });
  closeBottomSheet(false, { silentLobby: true });
  sendWsWhenReady({
    type: 'start_bot_duel',
    rules,
    difficulty,
    inputMethod: state.lastInputMethod
  });
}

function openRankedSearchLobby() {
  cleanupLobbyState(false);
  state.lobbyMode = 'search';
  state.botOfferPromoted = false;
  state.searchStartedAt = Date.now();
  const userMmr = net.user?.mmr ?? 1000;

  setLobbySquareColor('sq-red');
  $('lobby-badge').textContent = 'РЕЙТИНГОВЫЙ МАТЧ 1×1';
  $('lobby-title').textContent = 'Поиск соперника';
  $('lobby-sub').textContent = `${net.user?.displayName || 'Вы'} · Рейтинг ${userMmr} MMR`;

  renderLobbyRulesSelector(true, state.selectedDuelRules);
  renderLobbyBotDifficultySelector(true, state.selectedBotDifficulty);

  $('lobby-big-display-wrap').classList.remove('hidden');
  setLobbyCopyCardInteractive(false);
  $('lobby-pin-wrap').classList.add('hidden');

  $('lobby-display-caption').textContent = 'Время в очереди';
  $('lobby-big-display').textContent = '00:00';
  $('lobby-hint').classList.remove('hidden');
  $('lobby-hint').textContent = getSearchWindowHint(0);

  $('btn-lobby-primary').classList.add('hidden');
  $('btn-lobby-secondary').classList.remove('hidden');
  $('btn-lobby-secondary-text').textContent = formatBotButtonCaption(userMmr);
  $('btn-lobby-cancel-text').textContent = 'Отменить поиск';

  openBottomSheet('lobby');

  clearInterval(state.searchTimer);
  state.searchTimer = setInterval(() => {
    const elapsed = Date.now() - state.searchStartedAt;
    $('lobby-big-display').textContent = formatSearchClock(elapsed);
    $('lobby-hint').textContent = getSearchWindowHint(elapsed);
    if (elapsed >= 15000 && !state.botOfferPromoted && state.lobbyMode === 'search') {
      state.botOfferPromoted = true;
      $('btn-lobby-secondary').classList.add('hidden');
      $('btn-lobby-primary').classList.remove('hidden');
      $('btn-lobby-primary-text').textContent = formatBotButtonCaption(net.user?.mmr ?? 1000);
    }
  }, 500);

  sendWsWhenReady({ type: 'find_ranked', rules: state.selectedDuelRules });
}

function showHostedRoomPinState({ code, rules, expiresAt, peerName = null }) {
  state.lobbyMode = 'room_host';
  state.hostedRoomCode = code;
  state.roomExpiresAt = Number(expiresAt) || Date.now() + 5 * 60 * 1000;
  if (rules) state.selectedDuelRules = rules === 'attack' ? 'attack' : 'race';

  setLobbySquareColor('sq-blue');
  $('lobby-badge').textContent = 'ДРУЖЕСКАЯ ДУЭЛЬ · БЕЗ ИЗМЕНЕНИЯ MMR';
  $('lobby-title').textContent = 'Код комнаты';
  $('lobby-sub').textContent = 'Комната активна 5 минут — отправьте код или ссылку сопернику';

  renderLobbyRulesSelector(true, state.selectedDuelRules);
  renderLobbyBotDifficultySelector(false);

  $('lobby-big-display-wrap').classList.remove('hidden');
  setLobbyCopyCardInteractive(true);
  $('lobby-pin-wrap').classList.add('hidden');

  $('lobby-display-caption').textContent = 'PIN-код (нажмите для копирования)';
  $('lobby-big-display').textContent = code;
  $('lobby-hint').classList.remove('hidden');

  $('btn-lobby-primary').classList.remove('hidden');
  $('btn-lobby-primary-text').textContent = 'Отправить приглашение';
  $('btn-lobby-secondary').classList.remove('hidden');
  $('btn-lobby-secondary-text').textContent = 'Скопировать код';
  $('btn-lobby-cancel-text').textContent = 'Закрыть комнату';

  if (state.sheetMode !== 'lobby') {
    openBottomSheet('lobby');
  }

  const statusText = peerName
    ? `Ждём возврата ${peerName} в игру`
    : 'Ожидаем подключения соперника';
  startRoomCountdownTicker(statusText);
}

function showJoinedWaitingPeerState({ code, rules, expiresAt, peerName }) {
  state.lobbyMode = 'room_wait_peer';
  state.hostedRoomCode = code;
  state.roomExpiresAt = Number(expiresAt) || Date.now() + 5 * 60 * 1000;
  const modeTitle = rules === 'attack' ? 'Режим: Атака' : 'Режим: Гонка на очки';

  setLobbySquareColor('sq-cyan');
  $('lobby-badge').textContent = `КОМНАТА НАЙДЕНА · ${modeTitle.toUpperCase()}`;
  $('lobby-title').textContent = 'Ожидание старта';
  $('lobby-sub').textContent = `Соперник (${peerName || 'Хост'}) сейчас вернётся в игру`;

  renderLobbyRulesSelector(false);
  renderLobbyBotDifficultySelector(false);

  $('lobby-big-display-wrap').classList.remove('hidden');
  setLobbyCopyCardInteractive(false);
  $('lobby-pin-wrap').classList.add('hidden');

  $('lobby-display-caption').textContent = 'Код комнаты';
  $('lobby-big-display').textContent = code;
  $('lobby-hint').classList.remove('hidden');

  $('btn-lobby-primary').classList.add('hidden');
  $('btn-lobby-secondary').classList.add('hidden');
  $('btn-lobby-cancel-text').textContent = 'Покинуть комнату';

  if (state.sheetMode !== 'lobby') {
    openBottomSheet('lobby');
  }

  startRoomCountdownTicker(`Ждём возврата ${peerName || 'соперника'}`);
}

function openCreateRoomLobby() {
  cleanupLobbyState(false);
  state.lobbyMode = 'room_host';
  state.hostedRoomCode = null;
  state.roomExpiresAt = 0;

  setLobbySquareColor('sq-blue');
  $('lobby-badge').textContent = 'ДРУЖЕСКАЯ ДУЭЛЬ · БЕЗ ИЗМЕНЕНИЯ MMR';
  $('lobby-title').textContent = 'Код комнаты';
  $('lobby-sub').textContent = 'Комната активна 5 минут — отправьте код или ссылку сопернику';

  renderLobbyRulesSelector(true, state.selectedDuelRules);
  renderLobbyBotDifficultySelector(false);

  $('lobby-big-display-wrap').classList.remove('hidden');
  setLobbyCopyCardInteractive(false);
  $('lobby-pin-wrap').classList.add('hidden');

  $('lobby-display-caption').textContent = 'PIN-код подключения';
  $('lobby-big-display').textContent = '····';
  $('lobby-hint').classList.remove('hidden');
  $('lobby-hint').textContent = 'Создаём комнату на сервере...';

  $('btn-lobby-primary').classList.remove('hidden');
  $('btn-lobby-primary-text').textContent = 'Отправить приглашение';
  $('btn-lobby-secondary').classList.remove('hidden');
  $('btn-lobby-secondary-text').textContent = 'Скопировать код';
  $('btn-lobby-cancel-text').textContent = 'Закрыть комнату';

  openBottomSheet('lobby');
  sendWsWhenReady({ type: 'create_room', rules: state.selectedDuelRules });
}

function openJoinRoomLobby(prefillCode = '') {
  cleanupLobbyState(false);
  state.lobbyMode = 'room_join';

  setLobbySquareColor('sq-cyan');
  $('lobby-badge').textContent = 'ПОДКЛЮЧЕНИЕ К СОПЕРНИКУ';
  $('lobby-title').textContent = 'Вход по коду';
  $('lobby-sub').textContent = 'Введите 4-значный цифровой PIN-код комнаты';

  renderLobbyRulesSelector(false);
  renderLobbyBotDifficultySelector(false);

  $('lobby-big-display-wrap').classList.add('hidden');
  setLobbyCopyCardInteractive(false);
  $('lobby-pin-wrap').classList.remove('hidden');
  $('lobby-hint').classList.remove('hidden');
  $('lobby-hint').textContent = 'Дружеская дуэль 1×1 без изменения рейтинга MMR.';

  const input = $('room-pin-input');
  input.value = String(prefillCode || '').replace(/\D/g, '').slice(0, 4);
  $('lobby-input-error').textContent = '';
  $('lobby-input-error').classList.add('hidden');

  $('btn-lobby-primary').classList.remove('hidden');
  $('btn-lobby-primary-text').textContent = 'Подключиться';
  $('btn-lobby-secondary').classList.add('hidden');
  $('btn-lobby-cancel-text').textContent = 'Отмена';

  openBottomSheet('lobby');
  setTimeout(() => input.focus(), 60);
}

function submitRoomPinJoin(explicitCode = null) {
  const code = String(explicitCode ?? $('room-pin-input').value)
    .replace(/\D/g, '')
    .trim();
  const errEl = $('lobby-input-error');
  if (code.length < 4) {
    errEl.textContent = 'Введите все 4 цифры кода';
    errEl.classList.remove('hidden');
    return;
  }
  errEl.classList.add('hidden');
  $('lobby-hint').textContent = `Подключаемся к комнате #${code}...`;
  sendWsWhenReady({ type: 'join_room', code });
}

async function shareRoomInvite(code) {
  if (!code) return;
  const inviteUrl = `https://tetris.rahvalov.by/?room=${encodeURIComponent(code)}`;
  const shareTitle = 'Приглашение в Тетрис 1×1';
  const shareMessage = `Заходи сыграть 1×1 в Тетрис! Код комнаты: ${code}`;
  const fullText = `${shareMessage}\n${inviteUrl}`;

  const tg = getTelegramWebApp();
  if (tg && typeof tg.openTelegramLink === 'function') {
    try {
      const botRoomUrl = `https://t.me/${DEFAULT_BOT_USERNAME}?start=room_${encodeURIComponent(
        code
      )}`;
      const tgComment = `\n⚔️ ${shareMessage}\nВеб / Android: ${inviteUrl}`;
      const tgShare = `https://t.me/share/url?url=${encodeURIComponent(
        botRoomUrl
      )}&text=${encodeURIComponent(tgComment)}`;
      tg.openTelegramLink(tgShare);
      return;
    } catch {
      // fall through to Web Share / clipboard fallback
    }
  }

  const vb = getVibeWebApp();
  if (vb) {
    const slug = encodeURIComponent(state.vibeAppShortName || 'tetris');
    const vibeInviteUrl = `https://invibe.world/apps/${slug}?startapp=room_${encodeURIComponent(
      code
    )}`;
    const vibeText = `⚔️ ${shareMessage}\nВ Vibe: ${vibeInviteUrl}\nВеб / Android: ${inviteUrl}`;
    try {
      await copyTextSafe(vibeText);
      $('lobby-hint').textContent = `Приглашение и код ${code} скопированы — отправьте их сопернику в чат Vibe!`;
      return;
    } catch {
      // fall through
    }
  }

  if (Capacitor.isNativePlatform()) {
    try {
      await AppUpdater.shareInvite({
        title: shareTitle,
        text: fullText
      });
      return;
    } catch {
      // fall through to Web Share / clipboard fallback
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: shareTitle,
        text: shareMessage,
        url: inviteUrl
      });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  try {
    await copyTextSafe(fullText);
    $('lobby-hint').textContent = `Ссылка и код ${code} скопированы — отправьте их сопернику!`;
  } catch {
    $('lobby-hint').textContent = `Код комнаты: ${code} · ${inviteUrl}`;
  }
}

async function copyHostedRoomPin() {
  if (state.lobbyMode !== 'room_host' || !state.hostedRoomCode) return;
  try {
    await copyTextSafe(state.hostedRoomCode);
    if ($('lobby-copy-badge')) $('lobby-copy-badge').textContent = 'СКОПИРОВАНО!';
    $('lobby-hint').textContent = `Код ${state.hostedRoomCode} скопирован в буфер обмена!`;
  } catch {
    $('lobby-hint').textContent = `Код комнаты: ${state.hostedRoomCode}`;
  }
}

$('room-pin-input').addEventListener('input', (e) => {
  const clean = e.target.value.replace(/\D/g, '').slice(0, 4);
  if (e.target.value !== clean) e.target.value = clean;
  $('lobby-input-error').textContent = '';
  $('lobby-input-error').classList.add('hidden');
});

$('room-pin-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitRoomPinJoin();
  }
});

$('lobby-big-display-wrap').addEventListener('click', copyHostedRoomPin);

document.querySelectorAll('#seg-duel-rules .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextRules = btn.dataset.duelRules === 'attack' ? 'attack' : 'race';
    if (nextRules === state.selectedDuelRules) return;
    renderLobbyRulesSelector(true, nextRules);
    if (state.lobbyMode === 'search') {
      state.searchStartedAt = Date.now();
      state.botOfferPromoted = false;
      const userMmr = net.user?.mmr ?? 1000;
      $('lobby-big-display').textContent = '00:00';
      $('lobby-hint').textContent = getSearchWindowHint(0);
      $('btn-lobby-primary').classList.add('hidden');
      $('btn-lobby-secondary').classList.remove('hidden');
      $('btn-lobby-secondary-text').textContent = formatBotButtonCaption(userMmr);
      sendWsWhenReady({ type: 'find_ranked', rules: nextRules });
    } else if (state.lobbyMode === 'room_host' && state.hostedRoomCode) {
      sendWsWhenReady({ type: 'set_room_rules', rules: nextRules });
    }
  });
});

document.querySelectorAll('#seg-bot-diff .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextDiff = normalizeBotDifficulty(btn.dataset.botDiff);
    if (nextDiff === state.selectedBotDifficulty) return;
    renderLobbyBotDifficultySelector(true, nextDiff);
  });
});

$('btn-lobby-primary').addEventListener('click', () => {
  if (state.lobbyMode === 'search') {
    launchBotDuelFromLobby();
  } else if (state.lobbyMode === 'room_host' && state.hostedRoomCode) {
    shareRoomInvite(state.hostedRoomCode);
  } else if (state.lobbyMode === 'room_join') {
    submitRoomPinJoin();
  }
});

$('btn-lobby-secondary').addEventListener('click', () => {
  if (state.lobbyMode === 'search') {
    launchBotDuelFromLobby();
  } else {
    copyHostedRoomPin();
  }
});

$('btn-lobby-cancel').addEventListener('click', () => closeLobbyOverlay(false));

$('leaders-rows').addEventListener('click', (e) => {
  const row = e.target.closest('[data-user-id]');
  if (row?.dataset?.userId) {
    openPlayerProfileSheet(row.dataset.userId);
  }
});

$('leaders-rows').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = e.target.closest('[data-user-id]');
  if (row?.dataset?.userId) {
    e.preventDefault();
    openPlayerProfileSheet(row.dataset.userId);
  }
});

$('leaders-me-footer').addEventListener('click', () => {
  const uid = $('leaders-me-footer').dataset.userId;
  if (uid) {
    openPlayerProfileSheet(uid);
  }
});

$('btn-profile-edit-nick')?.addEventListener('click', () => {
  openBottomSheet('nickname');
});

// --- HUD & Canvas Rendering ---
function updateHud() {
  $('hud-score').textContent = String(engine.score);
  $('hud-lines').textContent = String(engine.lines);
  $('hud-level').textContent = String(engine.level);

  if (state.duel.active) {
    $('duel-your-score').textContent = String(engine.score);
    $('duel-opp-score').textContent = String(state.duel.opponentScore);
    $('duel-opp-status').textContent = state.duel.opponentStatus;

    const rulesBadge = $('duel-rules-badge');
    if (rulesBadge) {
      const isAttack = state.duel.rules === 'attack';
      rulesBadge.textContent = isAttack ? 'АТАКА' : 'ГОНКА';
      rulesBadge.classList.toggle('is-attack', isAttack);
    }

    const garbagePill = $('duel-garbage-pill');
    if (garbagePill) {
      const pending = state.duel.rules === 'attack' ? engine.getPendingGarbageCount() : 0;
      if (pending > 0) {
        garbagePill.textContent = `⚠ +${pending}`;
        garbagePill.classList.remove('hidden');
      } else {
        garbagePill.classList.add('hidden');
      }
    }

    const targetPill = $('duel-target-pill');
    if (state.duel.targetScore !== null && state.duel.rules === 'race') {
      targetPill.textContent = `ЦЕЛЬ ${state.duel.targetScore}`;
      targetPill.classList.remove('hidden');
    } else {
      targetPill.classList.add('hidden');
    }
  }
}

function drawFlatCell(ctx, x, y, size, color, ghost = false, basePad = 1.5) {
  const dpr = state.canvasDpr || 1;
  const pad = Math.max(1, Math.round(basePad * dpr));
  const px = Math.round(x * size) + pad;
  const py = Math.round(y * size) + pad;
  const s = Math.max(2, Math.round(size) - pad * 2);
  if (ghost) {
    const lw = Math.max(2, Math.round(2 * dpr));
    const inset = lw / 2;
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.strokeRect(px + inset, py + inset, Math.max(1, s - lw), Math.max(1, s - lw));
  } else {
    ctx.fillStyle = color;
    ctx.fillRect(px, py, s, s);
  }
}

function renderMiniPiecePreview(canvas, ctx, entry, dimmed = false) {
  if (!canvas || !ctx) return;
  const dpr = state.canvasDpr || 1;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!entry) return;
  const type = typeof entry === 'object' ? entry.type : entry;
  const rot = typeof entry === 'object' ? entry.rot : 0;
  if (!type) return;

  const palette = getActiveThemeMeta(settings.theme).canvas;
  const shape = getRotatedShape(type, rot);
  if (!shape.length) return;
  const color = palette.pieces[type] || PIECE_COLORS[type];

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
  const cols = maxX - minX + 1;
  const rows = maxY - minY + 1;
  const margin = Math.round(4 * dpr);
  const maxCell = Math.round(20 * dpr);
  const gap = Math.max(1, Math.round(dpr));
  const cellSize = Math.max(
    4,
    Math.min(
      maxCell,
      Math.floor(Math.min((canvas.width - margin) / cols, (canvas.height - margin) / rows))
    )
  );
  const w = cols * cellSize;
  const h = rows * cellSize;
  const startX = Math.round(Math.max(0, (canvas.width - w) / 2) - minX * cellSize);
  const startY = Math.round(Math.max(0, (canvas.height - h) / 2) - minY * cellSize);

  ctx.save();
  if (dimmed) ctx.globalAlpha = 0.55;
  ctx.fillStyle = color;
  for (let y = 0; y < shape.length; y++) {
    for (let x = 0; x < shape[y].length; x++) {
      if (!shape[y][x]) continue;
      ctx.fillRect(
        startX + x * cellSize + gap,
        startY + y * cellSize + gap,
        Math.max(2, cellSize - gap * 2),
        Math.max(2, cellSize - gap * 2)
      );
    }
  }
  ctx.restore();
}

function syncHoldSlotUi() {
  const locked = Boolean(engine.holdUsed);
  $('btn-hold-slot')?.classList.toggle('is-locked', locked);
  document
    .querySelector('.pad-btn[data-action="hold"]')
    ?.classList.toggle('is-locked', locked);
}

function renderOpponentBoard() {
  if (!state.duel.active) return;
  const dpr = state.canvasDpr || 1;
  const palette = getActiveThemeMeta(settings.theme).canvas;
  const cell = oppCanvas.width / BOARD_WIDTH;
  oppCtx.fillStyle = palette.field;
  oppCtx.fillRect(0, 0, oppCanvas.width, oppCanvas.height);

  const gridLineW = Math.max(1, Math.round(dpr));
  const half = gridLineW % 2 === 1 ? 0.5 : 0;
  oppCtx.strokeStyle = palette.grid;
  oppCtx.lineWidth = gridLineW;
  for (let x = 1; x < BOARD_WIDTH; x++) {
    const gx = Math.round(x * cell) + half;
    oppCtx.beginPath();
    oppCtx.moveTo(gx, 0);
    oppCtx.lineTo(gx, oppCanvas.height);
    oppCtx.stroke();
  }
  for (let y = 1; y < BOARD_HEIGHT; y++) {
    const gy = Math.round(y * cell) + half;
    oppCtx.beginPath();
    oppCtx.moveTo(0, gy);
    oppCtx.lineTo(oppCanvas.width, gy);
    oppCtx.stroke();
  }

  const rows = state.duel.opponentBoard;
  if (Array.isArray(rows)) {
    for (let y = 0; y < Math.min(BOARD_HEIGHT, rows.length); y++) {
      const rowStr = String(rows[y] || '');
      for (let x = 0; x < Math.min(BOARD_WIDTH, rowStr.length); x++) {
        const ch = rowStr[x];
        const color = palette.pieces[ch] || PIECE_COLORS[ch];
        if (color) {
          drawFlatCell(oppCtx, x, y, cell, color, false, 1.0);
        }
      }
    }
  }
}

function drawDissolvingCell(ctx, x, y, size, color, flashColor, localP, basePad = 1.5) {
  if (localP >= 1) return;
  const dpr = state.canvasDpr || 1;
  const pad = Math.max(1, Math.round(basePad * dpr));
  const fullInner = Math.max(2, size - pad * 2);
  const shrinkPhase = localP <= 0.16 ? 0 : (localP - 0.16) / 0.84;
  const scale = Math.max(0, 1 - shrinkPhase * shrinkPhase);
  if (scale <= 0.02) return;

  const s = fullInner * scale;
  const cx = x * size + size / 2;
  const cy = y * size + size / 2;
  const alpha = Math.max(0, 1 - shrinkPhase * 0.88);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.fillRect(cx - s / 2, cy - s / 2, s, s);

  // Crisp initial flash highlight on clear impact
  if (localP < 0.32) {
    ctx.globalAlpha = alpha * (1 - localP / 0.32) * 0.72;
    ctx.fillStyle = flashColor;
    ctx.fillRect(cx - s / 2, cy - s / 2, s, s);
  }
  ctx.restore();
}

function renderBoard() {
  const now = performance.now();
  const dpr = state.canvasDpr || 1;
  const palette = getActiveThemeMeta(settings.theme).canvas;
  const cell = boardCanvas.width / BOARD_WIDTH;

  // Tactile ~85ms micro-bounce of the board on Hard Drop impact
  if (state.boardImpactAt > 0) {
    const ip = (now - state.boardImpactAt) / 85;
    if (ip >= 1) {
      state.boardImpactAt = 0;
      boardCanvas.style.transform = '';
    } else if (ip >= 0) {
      const offsetY = Math.sin(ip * Math.PI) * (1 - ip * 0.4) * 2.6;
      boardCanvas.style.transform = `translate3d(0, ${offsetY.toFixed(2)}px, 0)`;
    }
  }

  boardCtx.fillStyle = palette.field;
  boardCtx.fillRect(0, 0, boardCanvas.width, boardCanvas.height);

  const gridLineW = Math.max(1, Math.round(dpr));
  const half = gridLineW % 2 === 1 ? 0.5 : 0;
  boardCtx.strokeStyle = palette.grid;
  boardCtx.lineWidth = gridLineW;
  for (let x = 1; x < BOARD_WIDTH; x++) {
    const gx = Math.round(x * cell) + half;
    boardCtx.beginPath();
    boardCtx.moveTo(gx, 0);
    boardCtx.lineTo(gx, boardCanvas.height);
    boardCtx.stroke();
  }
  for (let y = 1; y < BOARD_HEIGHT; y++) {
    const gy = Math.round(y * cell) + half;
    boardCtx.beginPath();
    boardCtx.moveTo(0, gy);
    boardCtx.lineTo(boardCanvas.width, gy);
    boardCtx.stroke();
  }

  // Watermark level numeral (or delicate semi-transparent +points flash behind blocks)
  boardCtx.save();
  boardCtx.textAlign = 'center';
  boardCtx.textBaseline = 'top';
  let drewFlash = false;
  if (state.scoreFlash) {
    const fp = (now - state.scoreFlash.startAt) / state.scoreFlash.durationMs;
    if (fp >= 1) {
      state.scoreFlash = null;
    } else {
      drewFlash = true;
      const clampedFp = Math.max(0, fp);
      const peakAlpha = settings.theme === 'light' ? 0.17 : 0.21;
      const alpha = peakAlpha * (1 - clampedFp * clampedFp);
      const floatUp = clampedFp * cell * 0.85;
      boardCtx.globalAlpha = alpha;
      boardCtx.fillStyle = palette.flash;
      if (state.scoreFlash.isTetris && state.scoreFlash.combo >= 1) {
        boardCtx.font = `900 ${Math.round(cell * 1.9)}px "Sofia Sans Extra Condensed", sans-serif`;
        boardCtx.fillText(
          `ТЕТРИС · КОМБО ×${state.scoreFlash.combo + 1}`,
          boardCanvas.width / 2,
          cell * 3.1 - floatUp
        );
      } else if (state.scoreFlash.isTetris) {
        boardCtx.font = `900 ${Math.round(cell * 2.1)}px "Sofia Sans Extra Condensed", sans-serif`;
        boardCtx.fillText('ТЕТРИС', boardCanvas.width / 2, cell * 3.1 - floatUp);
      } else if (state.scoreFlash.combo >= 1) {
        boardCtx.font = `900 ${Math.round(cell * 2.0)}px "Sofia Sans Extra Condensed", sans-serif`;
        boardCtx.fillText(
          `КОМБО ×${state.scoreFlash.combo + 1}`,
          boardCanvas.width / 2,
          cell * 3.1 - floatUp
        );
      }
      boardCtx.font = `900 ${Math.round(cell * 4.4)}px "Sofia Sans Extra Condensed", sans-serif`;
      boardCtx.fillText(`+${state.scoreFlash.points}`, boardCanvas.width / 2, cell * 5.0 - floatUp);
    }
  }
  if (!drewFlash) {
    boardCtx.fillStyle = palette.watermark;
    const fontSize = engine.level > 9 ? cell * 9.5 : cell * 13;
    boardCtx.font = `900 ${Math.round(fontSize)}px "Sofia Sans Extra Condensed", sans-serif`;
    boardCtx.fillText(String(engine.level), boardCanvas.width / 2, cell * 2);
  }
  boardCtx.restore();

  // Translucent Hard Drop vertical trail (~110ms, drawn behind blocks so view stays 100% clear)
  if (state.hardDropAnim) {
    const hd = state.hardDropAnim;
    const tp = (now - hd.startAt) / hd.durationMs;
    if (tp >= 1) {
      state.hardDropAnim = null;
    } else if (tp >= 0) {
      const trailColor = palette.pieces[hd.type] || PIECE_COLORS[hd.type];
      const cols = hd.matrix[0]?.length || 0;
      boardCtx.save();
      for (let mx = 0; mx < cols; mx++) {
        let minMy = -1;
        let maxMy = -1;
        for (let my = 0; my < hd.matrix.length; my++) {
          if (hd.matrix[my][mx]) {
            if (minMy === -1) minMy = my;
            maxMy = my;
          }
        }
        if (minMy === -1) continue;
        const bx = hd.x + mx;
        if (bx < 0 || bx >= BOARD_WIDTH) continue;

        const topRow = Math.max(0, hd.fromY + minMy + (hd.toY - hd.fromY) * tp * 0.55);
        const botRow = Math.min(BOARD_HEIGHT, hd.toY + maxMy + 1);
        const y0 = topRow * cell;
        const y1 = botRow * cell;
        if (y1 <= y0 + 1) continue;

        const grad = boardCtx.createLinearGradient(0, y0, 0, y1);
        grad.addColorStop(0, 'rgba(0,0,0,0)');
        grad.addColorStop(1, trailColor);
        const trailPad = Math.max(2, Math.round(2 * dpr));
        boardCtx.globalAlpha = (1 - tp) * 0.26;
        boardCtx.fillStyle = grad;
        boardCtx.fillRect(
          Math.round(bx * cell) + trailPad,
          y0,
          Math.max(2, Math.round(cell) - trailPad * 2),
          y1 - y0
        );
      }
      boardCtx.restore();
    }
  }

  // Check active line-clear animation progress
  let anim = state.lineClearAnim;
  let animP = 1;
  let collapseRemain = 0;
  if (anim) {
    animP = Math.max(0, (now - anim.startAt) / anim.durationMs);
    if (animP >= 1) {
      state.lineClearAnim = null;
      anim = null;
    } else {
      const collapseT = animP <= 0.32 ? 0 : (animP - 0.32) / 0.68;
      const collapseEase = 1 - Math.pow(1 - collapseT, 3);
      collapseRemain = 1 - collapseEase;
    }
  }

  // Dissolving cleared rows (center-outward block shrink & flash)
  if (anim && Array.isArray(anim.rows)) {
    const flashHighlight = settings.theme === 'light' ? '#ffffff' : palette.flash;
    const halfSpan = (BOARD_WIDTH - 1) / 2;
    for (const cleared of anim.rows) {
      // Subtle horizontal clear band fading across the row
      if (animP < 0.55) {
        boardCtx.save();
        boardCtx.globalAlpha = (1 - animP / 0.55) * 0.22;
        boardCtx.fillStyle = palette.flash;
        boardCtx.fillRect(0, cleared.y * cell + 1, boardCanvas.width, cell - 2);
        boardCtx.restore();
      }
      for (let x = 0; x < BOARD_WIDTH; x++) {
        const code = cleared.cells[x];
        if (!code) continue;
        const distFromCenter = Math.abs(x - halfSpan) / halfSpan;
        const localP = Math.max(0, Math.min(1, (animP - distFromCenter * 0.22) / 0.78));
        const baseColor = palette.pieces[code] || PIECE_COLORS[code];
        drawDissolvingCell(boardCtx, x, cleared.y, cell, baseColor, flashHighlight, localP);
      }
    }
  }

  // Locked blocks (smoothly settling downward when rows below dissolve)
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    const dropRows =
      anim && anim.rowDropOffsets && collapseRemain > 0 ? anim.rowDropOffsets[y] || 0 : 0;
    const drawY = dropRows > 0 ? y - dropRows * collapseRemain : y;
    for (let x = 0; x < BOARD_WIDTH; x++) {
      const code = engine.board[y][x];
      if (code) {
        drawFlatCell(boardCtx, x, drawY, cell, palette.pieces[code] || PIECE_COLORS[code], false);
      }
    }
  }

  // Incoming pending garbage meter along left edge of board (Attack mode)
  if (state.duel.active && state.duel.rules === 'attack') {
    const pending = engine.getPendingGarbageCount();
    if (pending > 0) {
      const capped = Math.min(BOARD_HEIGHT, pending);
      const barColor = pending >= 4 ? palette.pieces.Z : palette.pieces.L;
      const barInset = Math.max(1, Math.round(1.5 * dpr));
      const barW = Math.max(4, Math.round(4.5 * dpr));
      const segGap = Math.max(2, Math.round(2 * dpr));
      boardCtx.save();
      boardCtx.fillStyle = barColor;
      for (let i = 0; i < capped; i++) {
        const gy = Math.round((BOARD_HEIGHT - 1 - i) * cell) + segGap;
        boardCtx.fillRect(barInset, gy, barW, Math.max(2, Math.round(cell) - segGap * 2));
      }
      boardCtx.restore();
    }
  }

  // Ghost + active piece
  if (engine.current && !engine.gameOver) {
    const { matrix, x: px, y: py, type } = engine.current;
    const color = palette.pieces[type] || PIECE_COLORS[type];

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

    if (state.visualPieceSeq !== engine.pieceSeq) {
      state.visualPieceSeq = engine.pieceSeq;
      state.visualPieceX = px;
    }
    const drawX =
      Math.abs(state.visualPieceX - px) > 0.005 ? state.visualPieceX : px;

    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        if (py + y >= 0) {
          drawFlatCell(boardCtx, drawX + x, py + y, cell, color, false);
        }
      }
    }
  }

  renderMiniPiecePreview(nextCanvas, nextCtx, engine.getNextPiece(), false);
  renderMiniPiecePreview(holdCanvas, holdCtx, engine.getHoldPiece(), engine.holdUsed);
  syncHoldSlotUi();
  if (state.duel.active) {
    renderOpponentBoard();
  }
}

// --- Poster Overlay (Pause / Solo Game Over / Duel End) ---
function openPoster({
  tone,
  badge = '',
  title,
  subtitle,
  score = 0,
  duelCompare = null,
  primaryText,
  secondaryText,
  homeText = 'На главный экран',
  mode
}) {
  state.posterMode = mode;
  const el = $('poster-overlay');
  el.classList.remove('poster-yellow', 'poster-red', 'poster-blue', 'hidden');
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

  if (duelCompare) {
    $('poster-solo-score-wrap').classList.add('hidden');
    $('poster-duel-compare').classList.remove('hidden');
    $('compare-your-name').textContent = duelCompare.yourName;
    $('compare-your-score').textContent = String(duelCompare.yourScore);
    $('compare-your-meta').textContent = `Ур. ${duelCompare.yourLevel} · Линий ${duelCompare.yourLines}`;
    $('compare-opp-name').textContent = duelCompare.oppName;
    $('compare-opp-score').textContent = String(duelCompare.oppScore);
    $('compare-opp-meta').textContent = `Ур. ${duelCompare.oppLevel} · Линий ${duelCompare.oppLines}`;
  } else {
    $('poster-duel-compare').classList.add('hidden');
    $('poster-solo-score-wrap').classList.remove('hidden');
    $('poster-score').textContent = String(score);
  }

  $('btn-poster-primary').disabled = false;
  $('btn-poster-primary-text').textContent = primaryText;
  $('btn-poster-secondary-text').textContent = secondaryText;
  $('btn-poster-home-text').textContent = homeText;
  syncTelegramMiniAppChrome();
}

function hidePoster() {
  $('poster-overlay').classList.add('hidden');
  state.posterMode = null;
  syncTelegramMiniAppChrome();
}

// --- Duel Network Sync Helpers ---
function applyGameLayoutMode(isDuel) {
  $('screen-game').classList.toggle('is-duel', isDuel);
  $('solo-header').classList.toggle('hidden', isDuel);
  $('duel-header').classList.toggle('hidden', !isDuel);
  $('opp-panel').classList.toggle('hidden', !isDuel);
  if (!isDuel) {
    $('duel-board-overlay').classList.add('hidden');
  }
}

function sendDuelState(force = false) {
  if (!state.duel.active || engine.gameOver) return;
  const now = performance.now();
  if (!force && now - state.duel.lastSyncAt < 90) {
    if (!state.duel.syncTimer) {
      state.duel.syncTimer = setTimeout(() => {
        state.duel.syncTimer = null;
        sendDuelState(true);
      }, 95);
    }
    return;
  }
  clearTimeout(state.duel.syncTimer);
  state.duel.syncTimer = null;
  state.duel.lastSyncAt = now;

  net.sendWs({
    type: 'state',
    score: engine.score,
    lines: engine.lines,
    level: engine.level,
    board: engine.serializeBoardCompact()
  });
}

function isDuelInCountdown() {
  return state.duel.active && performance.now() < state.duel.countdownEndAt;
}

function updateDuelBoardOverlay() {
  const overlay = $('duel-board-overlay');
  if (!state.duel.active) {
    overlay.classList.add('hidden');
    return;
  }
  if (isDuelInCountdown()) {
    const secLeft = Math.max(1, Math.ceil((state.duel.countdownEndAt - performance.now()) / 1000));
    $('duel-overlay-num').textContent = String(secLeft);
    $('duel-overlay-text').textContent =
      state.duel.rules === 'attack' ? 'АТАКА · МУСОРНЫЕ РЯДЫ' : 'ГОНКА НА ОЧКИ';
    overlay.classList.remove('hidden');
  } else if (state.duel.waitingForOpponent) {
    $('duel-overlay-num').textContent = String(engine.score);
    $('duel-overlay-text').textContent =
      state.duel.kind === 'bot' ? 'БОТ ДОИГРЫВАЕТ...' : 'ЖДЁМ СОПЕРНИКА...';
    overlay.classList.remove('hidden');
  } else {
    overlay.classList.add('hidden');
  }
}

const telemetry = new PlayerTelemetryTracker();

function flushGameTelemetry(durationMs, { won = null } = {}) {
  const report = telemetry.finishGame({
    score: engine.score,
    lines: engine.lines,
    level: engine.level,
    toppedOut: Boolean(engine.gameOver),
    won,
    durationMs
  });
  if (report && net.hasSession()) {
    net
      .submitBotTelemetry(report)
      .then((res) => {
        if (res?.ok) {
          refreshBotLearningStatus();
        }
      })
      .catch(() => {});
  }
}

function recordAndSyncScore(durationMs) {
  const recorded = recordGameScore({
    score: engine.score,
    level: engine.level,
    lines: engine.lines
  });
  state.lastNewRecordId = recorded.entryId;

  if (engine.score > 0 && engine.score > (net.user?.bestScore || 0)) {
    net.queueBestRecordSync({
      score: engine.score,
      level: engine.level,
      lines: engine.lines,
      durationMs
    });
  }
  return recorded;
}

function handleLockOutcome(res) {
  gestures.invalidateForNewPiece();
  if (!res) return;
  const now = Math.max(1, performance.now());
  telemetry.onPieceLocked(res, engine, now);
  if (res.linesCleared > 0) {
    state.lineClearAnim = {
      rows: res.clearedRows || [],
      rowDropOffsets: res.rowDropOffsets || null,
      startAt: now,
      durationMs: 250
    };
    if (res.pointsGained > 0) {
      state.scoreFlash = {
        points: res.pointsGained,
        isTetris: res.linesCleared >= 4,
        combo: res.combo || 0,
        startAt: now,
        durationMs: 850
      };
    }
    sfx.clear(res.linesCleared);
    vibrate(res.linesCleared >= 4 ? 32 : 16);
  } else {
    state.lineClearAnim = null;
  }

  if (state.duel.active) {
    if (state.duel.rules === 'attack' && res.garbageInserted > 0 && !res.gameOver) {
      sfx.garbage();
      vibrate(20);
    }
    if (res.gameOver) {
      onDuelLocalTopOut();
    } else {
      sendDuelState(true);
      if (state.duel.rules === 'attack' && res.garbageSent > 0) {
        net.sendWs({ type: 'attack', lines: res.garbageSent });
        const comboPrefix = res.combo >= 1 ? `КОМБО ×${res.combo + 1} · ` : '';
        showToast(`${comboPrefix}АТАКА +${res.garbageSent}!`, 950);
      } else if (state.duel.rules === 'attack' && res.garbageCancelled > 0) {
        showToast(`ОТРАЖЕНО ${res.garbageCancelled}`, 850);
      }
    }
    return;
  }

  if (res.gameOver) {
    onSoloGameOver();
  } else {
    saveCurrentSession();
  }
}

function launchGameLoop() {
  state.paused = false;
  state.running = true;
  state.softDropActive = false;
  state.scoreFlash = null;
  state.lineClearAnim = null;
  state.hardDropAnim = null;
  state.boardImpactAt = 0;
  boardCanvas.style.transform = '';
  state.lastTick = performance.now();

  hidePoster();
  updateHud();
  showScreen('game');
  renderBoard();

  cancelAnimationFrame(state.rafId);
  state.rafId = requestAnimationFrame(gameLoop);
}

// --- Solo Start / Resume ---
function startSoloGame() {
  if (telemetry.active) {
    flushGameTelemetry(Math.max(1000, Date.now() - state.gameStartedAt));
  }
  gestures.reset();
  state.duel.active = false;
  applyGameLayoutMode(false);
  clearSavedSession();
  engine.reset(Date.now());
  state.gameStartedAt = Date.now();
  telemetry.startGame({
    mode: 'solo',
    rules: 'race',
    defaultInputMethod: state.lastInputMethod,
    engine,
    nowMs: Math.max(1, performance.now())
  });
  saveCurrentSession();
  launchGameLoop();
}

function resumeOrStartSoloGame() {
  gestures.reset();
  state.duel.active = false;
  applyGameLayoutMode(false);
  const saved = loadSavedSession();
  if (saved && engine.restoreSession(saved)) {
    state.gameStartedAt = Date.now();
    telemetry.startGame({
      mode: 'solo',
      rules: 'race',
      defaultInputMethod: state.lastInputMethod,
      engine,
      nowMs: Math.max(1, performance.now())
    });
    launchGameLoop();
    return;
  }
  startSoloGame();
}

// --- Duel Start / Lifecycle ---
function startDuelMatch(msg) {
  closeLobbyOverlay(true);
  hidePoster();
  gestures.reset();

  clearTimeout(state.duel.syncTimer);
  clearTimeout(state.duel.topOutFallbackTimer);
  clearTimeout(state.duel.orphanCheckTimer);
  clearTimeout(state.duel.leaveConfirmTimer);

  const countdownMs = Math.max(0, Number(msg.countdownMs) || 0);
  state.duel = {
    active: true,
    kind: msg.kind,
    rules: msg.rules === 'attack' ? 'attack' : 'race',
    code: msg.code,
    seed: msg.seed,
    countdownEndAt: performance.now() + countdownMs,
    waitingForOpponent: false,
    targetScore: null,
    opponentName: msg.opponent?.displayName || 'Соперник',
    opponentScore: msg.opponent?.score || 0,
    opponentLines: msg.opponent?.lines || 0,
    opponentLevel: msg.opponent?.level || 0,
    opponentBoard: Array.isArray(msg.opponent?.board) ? msg.opponent.board : [],
    opponentStatus: msg.opponent?.toppedOut ? 'ЗАВЕРШИЛ' : 'ИГРАЕТ',
    rematchSent: false,
    rematchOffered: false,
    opponentLeftAfterEnd: false,
    resumedOnCurrentSocket: true,
    series: msg.series ? { ...msg.series } : { you: 0, opponent: 0 },
    lastSyncAt: 0,
    syncTimer: null,
    topOutFallbackTimer: null,
    orphanCheckTimer: null,
    leaveConfirmArmed: false,
    leaveConfirmTimer: null
  };

  $('duel-your-name').textContent = net.user?.displayName || 'Вы';
  $('duel-opp-name').textContent = state.duel.opponentName;

  applyGameLayoutMode(true);
  engine.reset(msg.seed);
  state.gameStartedAt = Date.now();
  telemetry.startGame({
    mode: msg.kind || 'duel',
    rules: state.duel.rules,
    defaultInputMethod: state.lastInputMethod,
    engine,
    nowMs: Math.max(1, performance.now()) + countdownMs
  });
  launchGameLoop();
  requestAnimationFrame(fitBoardCanvas);
  sendDuelState(true);
}

function armDuelTopOutSafetyFallback(delayMs = 4200) {
  clearTimeout(state.duel.topOutFallbackTimer);
  state.duel.topOutFallbackTimer = setTimeout(() => {
    state.duel.topOutFallbackTimer = null;
    if (!state.duel.active || state.posterMode === 'duel_end') return;
    // If server connection is offline/dropped and no match_end arrived, synthesize local result menu
    const isAttack = state.duel.rules === 'attack';
    const youWon = isAttack ? false : engine.score > state.duel.opponentScore;
    const draw = !isAttack && engine.score === state.duel.opponentScore;
    onDuelMatchEnd({
      kind: state.duel.kind,
      rules: state.duel.rules,
      reason: isAttack ? 'knockout' : 'both_topped_out',
      youWon,
      draw,
      yourScore: engine.score,
      yourLines: engine.lines,
      yourLevel: engine.level,
      opponentScore: state.duel.opponentScore,
      opponentLines: state.duel.opponentLines,
      opponentLevel: state.duel.opponentLevel,
      mmrDelta: 0,
      series: state.duel.series || { you: 0, opponent: 0 }
    });
  }, delayMs);
}

function onDuelLocalTopOut() {
  sfx.gameOver();
  vibrate(35);
  state.softDropActive = false;
  gestures.reset();
  keyboardController.reset();

  const durationMs = Math.max(1000, Date.now() - state.gameStartedAt);
  flushGameTelemetry(durationMs);
  recordAndSyncScore(durationMs);

  // Immediately show waiting overlay and arm safety fallback so player is never left without a result menu
  state.duel.waitingForOpponent = true;
  updateDuelBoardOverlay();
  armDuelTopOutSafetyFallback(4200);

  net.sendWs({
    type: 'game_over',
    kind: state.duel.kind,
    rules: state.duel.rules,
    score: engine.score,
    lines: engine.lines,
    level: engine.level,
    opponentScore: state.duel.opponentScore,
    opponentLines: state.duel.opponentLines,
    opponentLevel: state.duel.opponentLevel,
    board: engine.serializeBoardCompact()
  });
}

function describeDuelReason(msg) {
  if (msg.draw) return 'Оба игрока набрали одинаковое количество очков';
  if (msg.reason === 'knockout') {
    return msg.youWon
      ? 'Нокаут! Соперник не выдержал атаки мусорными рядами'
      : 'Нокаут: стакан переполнился в режиме «Атака»';
  }
  if (msg.reason === 'forfeit') {
    return msg.youWon ? 'Соперник покинул матч' : 'Вы покинули матч';
  }
  if (msg.reason === 'overtake') {
    return msg.youWon
      ? 'Вы обогнали результат соперника в гонке!'
      : 'Соперник обогнал ваш итоговый счёт';
  }
  if (msg.reason === 'ahead_on_topout') {
    return msg.youWon
      ? 'Соперник забился, уступая вам по очкам'
      : 'Ваш стакан заполнился при меньшем счёте';
  }
  return msg.youWon ? 'У вас больше очков к концу партии' : 'У соперника больше очков';
}

function onDuelMatchEnd(msg) {
  clearTimeout(state.duel.syncTimer);
  clearTimeout(state.duel.topOutFallbackTimer);
  clearTimeout(state.duel.orphanCheckTimer);
  clearTimeout(state.duel.leaveConfirmTimer);
  state.duel.topOutFallbackTimer = null;
  state.duel.waitingForOpponent = false;
  state.duel.resumedOnCurrentSocket = true;
  if (msg.series) {
    state.duel.series = { ...msg.series };
  }
  stopGameLoop();

  if (msg.youWon) {
    sfx.clear(4);
    vibrate(28);
  } else {
    sfx.gameOver();
    vibrate(40);
  }

  // Ensure our best score & gameplay telemetry are saved if match ended while we were still alive
  const matchDurationMs = Math.max(1000, Date.now() - state.gameStartedAt);
  flushGameTelemetry(matchDurationMs, {
    won: msg.draw ? null : Boolean(msg.youWon)
  });
  if (!engine.gameOver && engine.score > 0) {
    recordAndSyncScore(matchDurationMs);
  }

  const tone = msg.draw ? 'yellow' : msg.youWon ? 'blue' : 'red';
  const title = msg.draw ? 'Ничья' : msg.youWon ? 'Победа!' : 'Поражение';

  let badge = '';
  if (msg.kind === 'ranked') {
    const sign = msg.mmrDelta > 0 ? '+' : '';
    const newMmr = msg.user?.mmr ?? net.user?.mmr ?? 1000;
    badge = `${sign}${msg.mmrDelta} MMR → ${newMmr} MMR`;
  } else if (msg.kind === 'bot') {
    const sYou = msg.series?.you ?? 0;
    const sOpp = msg.series?.opponent ?? 0;
    badge = `СЕРИЯ ${sYou} : ${sOpp} · ДУЭЛЬ С БОТОМ`;
  } else {
    const sYou = msg.series?.you ?? 0;
    const sOpp = msg.series?.opponent ?? 0;
    badge = `СЧЁТ СЕРИИ ${sYou} : ${sOpp} · БЕЗ MMR`;
  }

  const isRematchable = msg.kind === 'room' || msg.kind === 'bot';
  state.duel.rematchSent = false;
  state.duel.rematchOffered = false;

  openPoster({
    tone,
    badge,
    title,
    subtitle: describeDuelReason(msg),
    duelCompare: {
      yourName: net.user?.displayName || 'Вы',
      yourScore: msg.yourScore,
      yourLevel: msg.yourLevel,
      yourLines: msg.yourLines,
      oppName: state.duel.opponentName,
      oppScore: msg.opponentScore,
      oppLevel: msg.opponentLevel,
      oppLines: msg.opponentLines
    },
    primaryText: msg.kind === 'bot' ? 'Реванш с ботом' : isRematchable ? 'Реванш' : 'Новый бой 1×1',
    secondaryText: 'Лидерборд',
    homeText: msg.kind === 'room' ? 'Выйти из комнаты' : 'На главный экран',
    mode: 'duel_end'
  });

  state.cachedRecordsBoard = null;
  state.cachedRankedBoard = null;
}

function requestDuelForfeitOrConfirm() {
  if (!state.duel.active) return;
  if (!state.duel.leaveConfirmArmed) {
    state.duel.leaveConfirmArmed = true;
    showToast('НАЖМИТЕ ЕЩЁ РАЗ ДЛЯ ВЫХОДА', 2200);
    clearTimeout(state.duel.leaveConfirmTimer);
    state.duel.leaveConfirmTimer = setTimeout(() => {
      state.duel.leaveConfirmArmed = false;
    }, 2300);
    return;
  }
  clearTimeout(state.duel.leaveConfirmTimer);
  clearTimeout(state.duel.topOutFallbackTimer);
  clearTimeout(state.duel.orphanCheckTimer);
  state.duel.leaveConfirmArmed = false;
  if (telemetry.active) {
    flushGameTelemetry(Math.max(1000, Date.now() - state.gameStartedAt));
  }
  net.sendWs({ type: 'leave_room' });
  state.duel.active = false;
  stopGameLoop();
  applyGameLayoutMode(false);
  hidePoster();
  showScreen('home');
}

$('btn-duel-leave').addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-duel-leave').addEventListener('click', requestDuelForfeitOrConfirm);

// --- WebSocket Event Dispatcher ---
net.onEvent((msg) => {
  switch (msg.type) {
    case 'ws_open':
      if (state.pendingWsAction) {
        net.sendWs(state.pendingWsAction);
        state.pendingWsAction = null;
      }
      break;

    case 'ws_close':
      if (state.duel.active) {
        state.duel.resumedOnCurrentSocket = false;
      }
      break;

    case 'connected':
      if (state.duel.active && state.posterMode !== 'duel_end') {
        clearTimeout(state.duel.orphanCheckTimer);
        state.duel.orphanCheckTimer = setTimeout(() => {
          if (!state.duel.active || state.duel.resumedOnCurrentSocket || state.posterMode === 'duel_end') {
            return;
          }
          // Server reconnected without match_resume (e.g. server restarted mid-duel)
          if (engine.gameOver) {
            net.sendWs({
              type: 'game_over',
              kind: state.duel.kind,
              rules: state.duel.rules,
              score: engine.score,
              lines: engine.lines,
              level: engine.level,
              opponentScore: state.duel.opponentScore,
              opponentLines: state.duel.opponentLines,
              opponentLevel: state.duel.opponentLevel,
              board: engine.serializeBoardCompact()
            });
          } else if (state.duel.kind === 'bot') {
            net.sendWs({
              type: 'resume_bot_duel',
              seed: state.duel.seed,
              rules: state.duel.rules,
              difficulty: state.selectedBotDifficulty,
              inputMethod: state.lastInputMethod,
              yourScore: engine.score,
              yourLines: engine.lines,
              botScore: state.duel.opponentScore,
              botLines: state.duel.opponentLines,
              botBoard: state.duel.opponentBoard,
              series: state.duel.series
            });
          } else {
            // Human duel room lost on server restart -> end cleanly and preserve player's score
            onDuelMatchEnd({
              kind: state.duel.kind,
              rules: state.duel.rules,
              reason: 'both_topped_out',
              youWon: engine.score > state.duel.opponentScore,
              draw: engine.score === state.duel.opponentScore,
              yourScore: engine.score,
              yourLines: engine.lines,
              yourLevel: engine.level,
              opponentScore: state.duel.opponentScore,
              opponentLines: state.duel.opponentLines,
              opponentLevel: state.duel.opponentLevel,
              mmrDelta: 0,
              series: state.duel.series || { you: 0, opponent: 0 }
            });
          }
        }, 160);
      }
      break;

    case 'room_created':
      showHostedRoomPinState({
        code: msg.code,
        rules: msg.rules,
        expiresAt: msg.expiresAt
      });
      break;

    case 'room_rules_updated':
      if (state.lobbyMode === 'room_host' && state.hostedRoomCode === msg.code) {
        renderLobbyRulesSelector(true, msg.rules);
      }
      break;

    case 'room_resume':
      if (!state.duel.active) {
        showHostedRoomPinState({
          code: msg.code,
          rules: msg.rules,
          expiresAt: msg.expiresAt,
          peerName: msg.peerName
        });
      }
      break;

    case 'room_waiting_peer':
      showJoinedWaitingPeerState({
        code: msg.code,
        rules: msg.rules,
        expiresAt: msg.expiresAt,
        peerName: msg.peerName
      });
      break;

    case 'room_expired':
      clearInterval(state.roomTimer);
      state.roomTimer = null;
      state.hostedRoomCode = null;
      state.roomExpiresAt = 0;
      if (state.lobbyMode === 'room_host' || state.lobbyMode === 'room_wait_peer') {
        setLobbyCopyCardInteractive(false);
        $('lobby-big-display').textContent = '----';
        $('lobby-hint').textContent =
          msg.message || 'Время жизни комнаты (5 минут) истекло. Создайте новый код.';
        $('btn-lobby-primary').classList.add('hidden');
        $('btn-lobby-secondary').classList.add('hidden');
        $('btn-lobby-cancel-text').textContent = 'Закрыть';
      }
      break;

    case 'match_start':
      startDuelMatch(msg);
      break;

    case 'match_resume':
      state.duel.resumedOnCurrentSocket = true;
      clearTimeout(state.duel.orphanCheckTimer);
      if (state.duel.active && (state.duel.code === msg.code || msg.kind === 'bot')) {
        state.duel.code = msg.code;
        // Socket reconnected smoothly mid-duel; push our live state immediately!
        if (msg.opponent) {
          state.duel.opponentScore = msg.opponent.score || 0;
          state.duel.opponentLines = msg.opponent.lines || 0;
          state.duel.opponentLevel = msg.opponent.level || 0;
          if (Array.isArray(msg.opponent.board)) state.duel.opponentBoard = msg.opponent.board;
          state.duel.opponentStatus = msg.opponent.toppedOut ? 'ЗАВЕРШИЛ' : 'ИГРАЕТ';
        }
        updateHud();
        sendDuelState(true);
      } else if (msg.status === 'playing' || msg.status === 'countdown') {
        startDuelMatch({
          ...msg,
          countdownMs: 0
        });
      }
      break;

    case 'opponent_state':
      if (!state.duel.active) break;
      state.duel.opponentScore = msg.score || 0;
      state.duel.opponentLines = msg.lines || 0;
      state.duel.opponentLevel = msg.level || 0;
      if (Array.isArray(msg.board)) {
        state.duel.opponentBoard = msg.board;
      }
      if (engine.gameOver && state.duel.topOutFallbackTimer) {
        // Opponent is actively playing out their remaining turn -> postpone offline fallback
        armDuelTopOutSafetyFallback(6000);
      }
      updateHud();
      break;

    case 'garbage':
      if (!state.duel.active || state.duel.rules !== 'attack' || engine.gameOver) break;
      if (engine.enqueueGarbage(msg.lines, msg.hole) > 0) {
        sfx.garbage();
        vibrate(18);
        updateHud();
        showToast(`⚠ ВХОДЯЩИЙ МУСОР +${msg.lines}`, 1100);
      }
      break;

    case 'opponent_topped_out':
      if (!state.duel.active) break;
      state.duel.opponentScore = msg.opponentScore ?? state.duel.opponentScore;
      state.duel.opponentStatus = 'ЗАВЕРШИЛ';
      state.duel.targetScore = msg.targetScore;
      updateHud();
      showToast(`ЦЕЛЬ ДЛЯ ПОБЕДЫ: ${msg.targetScore}!`, 1800);
      break;

    case 'waiting_for_opponent':
      if (!state.duel.active) break;
      state.duel.waitingForOpponent = true;
      if (state.duel.topOutFallbackTimer) {
        armDuelTopOutSafetyFallback(12000);
      }
      updateDuelBoardOverlay();
      break;

    case 'opponent_reconnecting':
      if (!state.duel.active) break;
      state.duel.opponentStatus = `СЕТЬ (${msg.graceSeconds || 15}С)`;
      updateHud();
      break;

    case 'opponent_reconnected':
      if (!state.duel.active) break;
      state.duel.opponentStatus = 'ИГРАЕТ';
      updateHud();
      break;

    case 'rematch_requested':
      state.duel.rematchOffered = true;
      if (state.posterMode === 'duel_end' && state.duel.kind === 'room' && !state.duel.rematchSent) {
        $('btn-poster-primary-text').textContent = 'Принять реванш';
      }
      break;

    case 'opponent_left':
      state.duel.opponentLeftAfterEnd = true;
      if (state.posterMode === 'duel_end' && state.duel.kind === 'room') {
        $('btn-poster-primary').disabled = true;
        $('btn-poster-primary-text').textContent = 'Соперник вышел из комнаты';
      }
      break;

    case 'match_end':
      onDuelMatchEnd(msg);
      break;

    case 'error':
      if (state.lobbyMode === 'room_join') {
        $('lobby-input-error').textContent = msg.message || 'Ошибка подключения';
        $('lobby-input-error').classList.remove('hidden');
      } else if (state.lobbyMode === 'room_host' || state.lobbyMode === 'search') {
        $('lobby-hint').textContent = msg.message || 'Ошибка сервера';
      }
      break;

    default:
      break;
  }
});

// --- Core Game Loop ---
function stopGameLoop() {
  gestures.reset();
  keyboardController.reset();
  state.running = false;
  state.softDropActive = false;
  state.boardImpactAt = 0;
  if (boardCanvas) boardCanvas.style.transform = '';
  cancelAnimationFrame(state.rafId);
}

function gameLoop(now) {
  if (!state.running) return;
  const dt = Math.min(100, now - state.lastTick);
  state.lastTick = now;

  if (state.duel.active) {
    updateDuelBoardOverlay();
  }

  const frozenByCountdown = isDuelInCountdown();
  if (!state.paused && !engine.gameOver && !frozenByCountdown) {
    const baseInterval = engine.getDropInterval();
    const interval = state.softDropActive ? Math.min(60, baseInterval / 6) : baseInterval;
    const res = engine.tick(dt, interval, state.softDropActive);
    if (res.locked) {
      state.softDropActive = false;
      handleLockOutcome(res);
    }
    if (res.moved || res.locked) {
      updateHud();
      if (state.duel.active && res.softRows > 0) {
        sendDuelState(false);
      }
    }
  }

  if (engine.current && !engine.gameOver) {
    if (state.visualPieceSeq !== engine.pieceSeq) {
      state.visualPieceSeq = engine.pieceSeq;
      state.visualPieceX = engine.current.x;
    } else {
      const diff = engine.current.x - state.visualPieceX;
      if (Math.abs(diff) <= 0.01) {
        state.visualPieceX = engine.current.x;
      } else {
        // Crisp ~22ms horizontal glide: smooth within 1 cell with zero lag during fast sweeps
        const alpha = 1 - Math.exp(-dt / 11);
        state.visualPieceX += diff * alpha;
      }
    }
  }

  renderBoard();
  state.rafId = requestAnimationFrame(gameLoop);
}

function onSoloGameOver() {
  clearSavedSession();
  sfx.gameOver();
  vibrate(40);
  stopGameLoop();

  const durationMs = Math.max(1000, Date.now() - state.gameStartedAt);
  flushGameTelemetry(durationMs);
  const recorded = recordAndSyncScore(durationMs);
  state.cachedRecordsBoard = null;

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
  if (state.duel.active) return; // Real-time 1v1 duels do not pause locally
  if (!state.running || engine.gameOver || state.paused) return;
  gestures.reset();
  keyboardController.reset();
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

function performAction(action, source = state.lastInputMethod) {
  if (!state.running || state.paused || engine.gameOver || isDuelInCountdown()) return false;
  if (source === 'keyboard' || source === 'touch') {
    state.lastInputMethod = source;
  }
  const nowPerf = Math.max(1, performance.now());
  let changed = false;

  if (action === 'left') {
    changed = engine.move(-1, 0);
    if (changed) {
      telemetry.recordInput('left', source, nowPerf);
      sfx.move();
      highlightGesture('shift');
    }
  } else if (action === 'right') {
    changed = engine.move(1, 0);
    if (changed) {
      telemetry.recordInput('right', source, nowPerf);
      sfx.move();
      highlightGesture('shift');
    }
  } else if (action === 'down') {
    changed = engine.softDropStep();
    if (changed) {
      telemetry.recordInput('down', source, nowPerf);
      highlightGesture('soft');
    }
  } else if (action === 'rotate') {
    changed = engine.rotate(1);
    if (changed) {
      telemetry.recordInput('rotate', source, nowPerf);
      sfx.rotate();
      highlightGesture('rotate');
    }
  } else if (action === 'rotate_ccw') {
    changed = engine.rotate(-1);
    if (changed) {
      telemetry.recordInput('rotate_ccw', source, nowPerf);
      sfx.rotate();
      highlightGesture('rotate');
    }
  } else if (action === 'hold') {
    changed = engine.hold();
    if (changed) {
      telemetry.recordInput('hold', source, nowPerf);
      state.softDropActive = false;
      gestures.invalidateForNewPiece();
      if (engine.current) {
        state.visualPieceSeq = engine.pieceSeq;
        state.visualPieceX = engine.current.x;
      }
      sfx.hold();
      vibrate(10);
      highlightGesture('hold');
      if (engine.gameOver) {
        if (state.duel.active) onDuelLocalTopOut();
        else onSoloGameOver();
        return true;
      }
      telemetry.onHoldSwapped(engine, nowPerf);
      if (!state.duel.active) {
        saveCurrentSession();
      }
    }
  } else if (action === 'drop') {
    if (engine.current) {
      state.visualPieceX = engine.current.x;
    }
    telemetry.recordInput('drop', source, nowPerf);
    const res = engine.hardDrop();
    if (res.dropped > 0 && res.trail) {
      const now = performance.now();
      state.hardDropAnim = {
        ...res.trail,
        startAt: now,
        durationMs: 110
      };
      state.boardImpactAt = now;
    }
    sfx.drop();
    vibrate(14);
    highlightGesture('drop');
    handleLockOutcome(res);
    changed = true;
  }

  if (changed) {
    updateHud();
    renderBoard();
    if (state.duel.active && action !== 'drop') {
      sendDuelState(false);
    }
  }
  return changed;
}

// --- Auto-Updater (GitHub Releases APK) ---
async function openExternalUrl(url) {
  const vb = getVibeWebApp();
  if (vb && typeof vb.openLink === 'function') {
    try {
      if (String(url).startsWith('https://invibe.world/')) {
        const path = String(url).slice('https://invibe.world'.length) || '/';
        vb.openVibeLink?.(path);
      } else {
        vb.openLink(url);
      }
      return;
    } catch {
      // fall through
    }
  }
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

function applyDiscoveredUpdateUi(info) {
  state.updateInfo = info;
  const installBtn = $('btn-install-update');
  const statusEl = $('updates-status');
  const typeLabel = info.isPrerelease ? 'предрелиз' : 'стабильная';
  const skipShort =
    info.skippedCount > 0 ? ` · сразу последняя (+${info.skippedCount} пропущено)` : '';
  $('update-title').textContent = `Доступна версия v${info.version}`;
  $('update-sub').textContent = `Канал: ${typeLabel} · у вас v${__APP_VERSION__}${skipShort}`;
  $('update-banner').classList.remove('hidden');

  installBtn.classList.remove('hidden');
  $('btn-check-update')?.classList.add('hidden');
  $('btn-install-update-text').textContent = `Установить v${info.version}`;
  statusEl.classList.add('has-update');
  const skipDetail =
    info.skippedCount > 0
      ? `, промежуточных сборок пропущено: ${info.skippedCount}`
      : '';
  statusEl.textContent = `Найдена последняя версия v${info.version} (${
    info.isPrerelease ? 'предрелиз' : 'стабильный релиз'
  }${skipDetail}).`;
}

async function runUpdateCheck(manual = false, { force = false } = {}) {
  if (typeof __APP_VERSION__ === 'undefined' || isEmbeddedMiniApp() || state.updateInstalling) {
    return state.updateInfo;
  }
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
      statusEl.textContent = `Ищем последнюю сборку канала ${channelLabel}...`;
    }
    const info = await checkForAppUpdate(__APP_VERSION__, channel, {
      force: Boolean(manual || force)
    });
    state.lastUpdateCheckAt = Date.now();

    if (info.hasUpdate) {
      applyDiscoveredUpdateUi(info);
    } else {
      state.updateInfo = null;
      $('update-banner').classList.add('hidden');
      installBtn.classList.add('hidden');
      $('btn-check-update')?.classList.remove('hidden');
      statusEl.classList.remove('has-update');
      if (manual) {
        statusEl.textContent = info.latestInChannel
          ? `У вас уже установлена последняя версия канала (v${__APP_VERSION__}).`
          : `В стабильной ветке пока нет более новых релизов (сейчас установлена v${__APP_VERSION__}).`;
      }
    }
    if (screens.settings.classList.contains('active')) {
      renderSettings();
    }
    return state.updateInfo;
  } catch {
    if (manual) {
      statusEl.classList.remove('has-update');
      statusEl.textContent = 'Не удалось проверить обновления. Проверьте подключение к интернету.';
    }
    return state.updateInfo;
  } finally {
    if (manual) {
      checkText.textContent = 'Проверить обновления';
    }
  }
}

async function triggerUpdateInstall() {
  if (state.updateInstalling) return;
  const bannerBtn = $('btn-update-download');
  const bannerSub = $('update-sub');
  const sectionBtn = $('btn-install-update');
  const sectionBtnText = $('btn-install-update-text');
  const statusEl = $('updates-status');

  state.updateInstalling = true;
  bannerBtn.disabled = true;
  sectionBtn.disabled = true;

  // Always re-query the absolute latest release right before downloading so intermediate releases are skipped!
  if (typeof __APP_VERSION__ !== 'undefined' && !isEmbeddedMiniApp()) {
    bannerBtn.textContent = '...';
    sectionBtnText.textContent = 'Проверяем актуальную версию...';
    statusEl.textContent = 'Проверяем, не вышла ли более свежая сборка...';
    try {
      const fresh = await Promise.race([
        checkForAppUpdate(__APP_VERSION__, settings.updateChannel, { force: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500))
      ]);
      state.lastUpdateCheckAt = Date.now();
      if (fresh?.hasUpdate) {
        applyDiscoveredUpdateUi(fresh);
      } else if (fresh && !fresh.hasUpdate) {
        state.updateInfo = null;
        $('update-banner').classList.add('hidden');
        sectionBtn.classList.add('hidden');
        $('btn-check-update')?.classList.remove('hidden');
        statusEl.classList.remove('has-update');
        statusEl.textContent = `У вас уже актуальная версия (v${__APP_VERSION__}).`;
        state.updateInstalling = false;
        bannerBtn.disabled = false;
        sectionBtn.disabled = false;
        return;
      }
    } catch {
      // Proceed with currently known updateInfo if quick refresh timed out
    }
  }

  const info = state.updateInfo;
  if (!info?.apkUrl) {
    state.updateInstalling = false;
    bannerBtn.disabled = false;
    sectionBtn.disabled = false;
    if (info?.releaseUrl) openExternalUrl(info.releaseUrl);
    return;
  }
  if (!Capacitor.isNativePlatform()) {
    state.updateInstalling = false;
    bannerBtn.disabled = false;
    sectionBtn.disabled = false;
    openExternalUrl(info.apkUrl);
    return;
  }

  bannerBtn.textContent = '0%';
  sectionBtnText.textContent = `Загрузка v${info.version} (0%)...`;
  bannerSub.textContent = `Скачиваем последнюю v${info.version}...`;
  statusEl.textContent = `Скачиваем последнюю сборку v${info.version} во временную папку...`;

  let listener = null;
  try {
    listener = await AppUpdater.addListener('downloadProgress', (prog) => {
      const pct = prog?.percent ?? 0;
      bannerBtn.textContent = `${pct}%`;
      bannerSub.textContent = `v${info.version} · загружено ${pct}%`;
      sectionBtnText.textContent = `Загрузка v${info.version} (${pct}%)...`;
      statusEl.textContent = `Скачивание v${info.version}: ${pct}%...`;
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
      bannerSub.textContent = `Открыт установщик v${info.version}`;
      bannerBtn.textContent = 'Готово';
      sectionBtnText.textContent = 'Открыт установщик';
      statusEl.textContent = `Запущен системный установщик Android для версии v${info.version}.`;
    }
  } catch (err) {
    const msg = err?.message || 'Ошибка загрузки';
    bannerSub.textContent = msg;
    bannerBtn.textContent = 'Повторить';
    sectionBtnText.textContent = `Повторить (v${info.version})`;
    statusEl.textContent = msg;
  } finally {
    state.updateInstalling = false;
    bannerBtn.disabled = false;
    sectionBtn.disabled = false;
    if (listener?.remove) listener.remove();
  }
}

$('btn-update-close').addEventListener('click', () => $('update-banner').classList.add('hidden'));
$('btn-update-download').addEventListener('click', triggerUpdateInstall);
$('btn-install-update').addEventListener('click', triggerUpdateInstall);

// --- UI Navigation & Settings Listeners ---
$('btn-home-play').addEventListener('click', resumeOrStartSoloGame);
$('btn-home-new').addEventListener('click', startSoloGame);
$('btn-home-ranked').addEventListener('click', openRankedSearchLobby);
$('btn-home-create-room').addEventListener('click', openCreateRoomLobby);
$('btn-home-join-room').addEventListener('click', () => openJoinRoomLobby(''));
$('btn-home-profile').addEventListener('click', () => {
  if (net.user?.id) {
    openPlayerProfileSheet(net.user.id);
  } else {
    openBottomSheet('nickname');
  }
});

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

$('btn-leaders-play').addEventListener('click', () => {
  if (state.leadersTab === 'ranked') {
    showScreen('home');
    openRankedSearchLobby();
  } else {
    startSoloGame();
  }
});

function syncGestureConfig() {
  const hd = HARD_DROP_PRESETS[settings.hardDropPreset] || HARD_DROP_PRESETS[1];
  gestures.updateConfig({
    sensitivity: settings.sensitivity,
    tapMaxDistanceDp: DEFAULT_GESTURE_CONFIG.tapMaxDistanceDp,
    tapMaxPathDp: DEFAULT_GESTURE_CONFIG.tapMaxPathDp,
    tapMaxDurationMs: DEFAULT_GESTURE_CONFIG.tapMaxDurationMs,
    hardDropMinDistanceDp: hd.dist,
    hardDropMinVelocityDpPerSec: hd.vel,
    holdSwipeUpEnabled: settings.swipeUpHold !== false
  });
}

$('btn-edit-nickname').addEventListener('click', () => openBottomSheet('nickname'));

function setThemePreference(nextThemeId) {
  applyTheme(nextThemeId);
  saveSettings(settings);
  if (screens.settings.classList.contains('active')) {
    renderSettings();
  }
  if (screens.game.classList.contains('active')) {
    renderBoard();
  }
}

document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
  btn.addEventListener('click', () => {
    setThemePreference(btn.dataset.themeChoice);
  });
});

function attachSegmentedKeyboardNav(containerId, onSelectIndex) {
  const container = $(containerId);
  if (!container) return;
  container.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const buttons = Array.from(container.querySelectorAll('.seg-btn'));
    if (!buttons.length) return;
    const cur = buttons.findIndex((b) => b.classList.contains('active'));
    const idx = cur >= 0 ? cur : 0;
    const nextIdx =
      e.key === 'ArrowRight'
        ? (idx + 1) % buttons.length
        : (idx - 1 + buttons.length) % buttons.length;
    e.preventDefault();
    onSelectIndex(nextIdx);
    buttons[nextIdx]?.focus();
  });
}

attachSegmentedKeyboardNav('seg-theme', (idx) => {
  const opt = THEME_OPTIONS[idx];
  if (opt) setThemePreference(opt.id);
});

attachSegmentedKeyboardNav('seg-sensitivity', (idx) => {
  const opt = SENSITIVITY_OPTIONS[idx];
  if (!opt) return;
  settings.sensitivity = opt.value;
  saveSettings(settings);
  syncGestureConfig();
  renderSettings();
});

attachSegmentedKeyboardNav('seg-harddrop', (idx) => {
  if (idx < 0 || idx >= HARD_DROP_PRESETS.length) return;
  settings.hardDropPreset = idx;
  saveSettings(settings);
  syncGestureConfig();
  renderSettings();
});

document.querySelectorAll('#seg-sensitivity .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const idx = Number(btn.dataset.sensIdx);
    const opt = SENSITIVITY_OPTIONS[idx];
    if (!opt) return;
    settings.sensitivity = opt.value;
    saveSettings(settings);
    syncGestureConfig();
    renderSettings();
  });
});

document.querySelectorAll('#seg-harddrop .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const idx = Number(btn.dataset.dropIdx);
    if (idx < 0 || idx >= HARD_DROP_PRESETS.length) return;
    settings.hardDropPreset = idx;
    saveSettings(settings);
    syncGestureConfig();
    renderSettings();
  });
});

$('btn-battery-opt')?.addEventListener('click', async () => {
  if (!Capacitor.isNativePlatform() || state.batteryIgnoring) return;
  try {
    await AppUpdater.requestIgnoreBatteryOptimizations();
    setTimeout(() => refreshBatteryOptimizationStatus(false), 800);
  } catch {
    // ignore
  }
});

$('btn-applinks-opt')?.addEventListener('click', async () => {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await AppUpdater.openAppLinkSettings();
  } catch {
    // ignore
  }
});

$('btn-enable-applinks')?.addEventListener('click', async () => {
  if (!Capacitor.isNativePlatform()) return;
  try {
    await AppUpdater.openAppLinkSettings();
  } catch {
    // ignore
  }
});

$('btn-close-applinks')?.addEventListener('click', () => {
  $('native-applink-banner')?.classList.add('hidden');
  try {
    sessionStorage.setItem(APPLINK_BANNER_DISMISSED_KEY, '1');
  } catch {
    // ignore
  }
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

$('btn-toggle-swipe-hold')?.addEventListener('click', () => {
  settings.swipeUpHold = !settings.swipeUpHold;
  saveSettings(settings);
  syncGestureConfig();
  renderSettings();
});

$('btn-toggle-buttons').addEventListener('click', () => {
  settings.showButtons = !settings.showButtons;
  saveSettings(settings);
  renderSettings();
});

$('keyboard-bindings-list')?.addEventListener('click', (e) => {
  const row = e.target.closest('[data-key-action]');
  if (!row) return;
  const actionId = row.dataset.keyAction;
  state.keybindFeedbackNote = '';
  state.listeningKeyAction = state.listeningKeyAction === actionId ? null : actionId;
  renderKeyboardSettings();
});

$('btn-reset-keybindings')?.addEventListener('click', () => {
  settings.keyBindings = { ...DEFAULT_KEY_BINDINGS };
  state.listeningKeyAction = null;
  state.keybindFeedbackNote = 'Восстановлена стандартная раскладка клавиш';
  saveSettings(settings);
  renderKeyboardSettings();
});

$('btn-toggle-ghost').addEventListener('click', () => {
  settings.showGhost = !settings.showGhost;
  saveSettings(settings);
  renderSettings();
});

$('btn-open-updates').addEventListener('click', () => openBottomSheet('updates'));
$('btn-open-admin')?.addEventListener('click', () => openWebAdminPanel());
$('btn-home-admin')?.addEventListener('click', () => openWebAdminPanel());

$('sheet-backdrop').addEventListener('click', () => closeBottomSheet(true));
document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
  btn.addEventListener('click', () => closeBottomSheet(true));
});

$('sheet-nick-input').addEventListener('input', () => {
  $('sheet-nick-input').classList.remove('is-invalid');
  const note = $('sheet-nick-note');
  note.classList.remove('is-error');
  note.textContent = 'Его видят другие игроки в лидерборде';
});

$('form-sheet-nickname').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('sheet-nick-input');
  const note = $('sheet-nick-note');
  const saveBtn = $('btn-sheet-nick-save');
  const trimmed = input.value.trim();

  if (trimmed.length < 2) {
    input.classList.add('is-invalid');
    note.classList.add('is-error');
    note.textContent = 'Минимум 2 символа';
    input.focus();
    return;
  }

  saveBtn.disabled = true;
  try {
    await net.updateNickname(trimmed);
    closeBottomSheet(true);
    renderSettings();
    renderHomeSummary();
  } catch (err) {
    input.classList.add('is-invalid');
    note.classList.add('is-error');
    note.textContent = err?.message || 'Не удалось сохранить никнейм';
  } finally {
    saveBtn.disabled = false;
  }
});

document.querySelectorAll('.sheet-channel-option').forEach((card) => {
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
    renderSettings();
    renderUpdatesSheet();
    runUpdateCheck(true, { force: true });
  });
});

$('btn-check-update').addEventListener('click', () => runUpdateCheck(true, { force: true }));

$('btn-reset-records').addEventListener('click', () => {
  if (loadLeaderboard().length === 0) return;
  openBottomSheet('clear');
});

$('btn-logout').addEventListener('click', () => {
  openBottomSheet('logout');
});

$('btn-sheet-confirm-action').addEventListener('click', () => {
  const mode = state.sheetMode;
  if (mode === 'clear') {
    clearLeaderboard();
    state.lastNewRecordId = null;
    closeBottomSheet(true);
    renderSettings();
    renderHomeSummary();
  } else if (mode === 'logout') {
    closeBottomSheet(false);
    net.logout();
  }
});

$('btn-settings-back').addEventListener('click', () => showScreen('home'));

// Pause & Hold Slot buttons
$('btn-pause').addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-pause').addEventListener('click', pauseGame);

$('btn-hold-slot')?.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  e.stopPropagation();
  performAction('hold', 'touch');
});
$('btn-hold-slot')?.addEventListener('click', (e) => {
  if (e.detail === 0) {
    performAction('hold', 'touch');
  }
});

$('btn-poster-primary').addEventListener('click', () => {
  if (state.posterMode === 'pause') {
    resumeGame();
  } else if (state.posterMode === 'duel_end') {
    if (state.duel.kind === 'room' || state.duel.kind === 'bot') {
      if (state.duel.rematchSent || state.duel.opponentLeftAfterEnd) return;
      state.duel.rematchSent = true;
      $('btn-poster-primary').disabled = true;
      $('btn-poster-primary-text').textContent =
        state.duel.kind === 'bot' ? 'Запускаем реванш...' : 'Ожидаем соперника...';
      net.sendWs({
        type: 'rematch',
        kind: state.duel.kind,
        rules: state.duel.rules,
        difficulty: state.selectedBotDifficulty,
        inputMethod: state.lastInputMethod
      });
    } else {
      net.sendWs({ type: 'leave_room' });
      state.duel.active = false;
      applyGameLayoutMode(false);
      hidePoster();
      showScreen('home');
      openRankedSearchLobby();
    }
  } else {
    startSoloGame();
  }
});

$('btn-poster-secondary').addEventListener('click', () => {
  if (state.posterMode === 'pause') {
    startSoloGame();
  } else if (state.posterMode === 'duel_end') {
    state.leadersReturnTo = 'over';
    state.leadersTab = state.duel.kind === 'ranked' ? 'ranked' : 'records';
    setLeaderboardTab(state.leadersTab);
    $('poster-overlay').classList.add('hidden');
    showScreen('leaders');
  } else {
    state.leadersReturnTo = 'over';
    $('poster-overlay').classList.add('hidden');
    showScreen('leaders');
  }
});

$('btn-poster-home').addEventListener('click', () => {
  if (telemetry.active) {
    flushGameTelemetry(Math.max(1000, Date.now() - state.gameStartedAt));
  }
  if (state.duel.active) {
    clearTimeout(state.duel.topOutFallbackTimer);
    clearTimeout(state.duel.orphanCheckTimer);
    net.sendWs({ type: 'leave_room' });
    state.duel.active = false;
    applyGameLayoutMode(false);
  } else if (!engine.gameOver) {
    saveCurrentSession();
  }
  stopGameLoop();
  hidePoster();
  showScreen('home');
});

// Auto-save, auto-pause (solo), update refresh, and instant Telegram auth pickup on app focus/visibility
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refreshBatteryOptimizationStatus(false);
    refreshAppLinkStatus();
    if (!state.running && Date.now() - state.lastUpdateCheckAt > 45_000) {
      runUpdateCheck(false);
    }
    if (state.authCode && !net.hasSession()) {
      checkPendingTelegramPoll();
    } else if (net.hasSession()) {
      net.connectWs();
    }
    return;
  }
  if (!state.duel.active && state.running && !engine.gameOver) {
    saveCurrentSession();
    if (!state.paused) pauseGame();
  }
});

window.addEventListener('focus', () => {
  refreshBatteryOptimizationStatus(false);
  refreshAppLinkStatus();
  if (state.authCode && !net.hasSession()) {
    checkPendingTelegramPoll();
  }
});

window.addEventListener('pagehide', () => {
  if (!state.duel.active && state.running && !engine.gameOver) {
    saveCurrentSession();
  }
});

// Android Hardware / System Edge-Back handler invoked by MainActivity.java
window.__handleAndroidBack = () => {
  if (state.sheetMode) {
    closeBottomSheet(true);
    return 'handled';
  }
  if (!$('poster-overlay').classList.contains('hidden')) {
    if (state.posterMode === 'pause') {
      resumeGame();
    } else {
      $('btn-poster-home').click();
    }
    return 'handled';
  }
  if (screens.game.classList.contains('active')) {
    if (state.duel.active) {
      requestDuelForfeitOrConfirm();
    } else {
      pauseGame();
    }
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
    btn.setPointerCapture?.(e.pointerId);
    performAction(action, 'touch');
    if (action === 'left' || action === 'right' || action === 'down') {
      stopRepeat();
      const initialDelay = action === 'down' ? 130 : 160;
      const repeatInterval = action === 'down' ? 44 : 48;
      delayTimer = setTimeout(() => {
        repeatTimer = setInterval(() => performAction(action, 'touch'), repeatInterval);
      }, initialDelay);
    }
  });

  btn.addEventListener('pointerup', stopRepeat);
  btn.addEventListener('pointercancel', stopRepeat);
  btn.addEventListener('lostpointercapture', stopRepeat);
});

// --- Touch Gestures on Whole Play Area (GestureRecognizer) ---
const gameScreen = $('screen-game');

const gestures = new GestureRecognizer({
  isEnabled: () =>
    state.running && !state.paused && !engine.gameOver && !isDuelInCountdown(),
  getPieceId: () => engine.pieceSeq,
  getCellSize: () => {
    const rect = boardCanvas.getBoundingClientRect();
    return {
      width: rect.width > 0 ? rect.width / BOARD_WIDTH : 28,
      height: rect.height > 0 ? rect.height / BOARD_HEIGHT : 28
    };
  },
  onMoveHorizontal: (dir) => performAction(dir > 0 ? 'right' : 'left', 'touch'),
  onRotate: () => performAction('rotate', 'touch'),
  onSoftDropStep: () => performAction('down', 'touch'),
  onSoftDropActive: (active) => {
    state.softDropActive = active;
    if (active) {
      state.lastInputMethod = 'touch';
      telemetry.recordInput('soft_hold', 'touch', Math.max(1, performance.now()));
      highlightGesture('soft');
      vibrate(8);
    }
  },
  onHardDrop: () => performAction('drop', 'touch'),
  onHold: () => performAction('hold', 'touch')
});

syncGestureConfig();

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

// --- Physical Keyboard Controls (Custom Keybindings + Smooth DAS / ARR) ---
const keyboardController = new KeyboardController({
  dasMs: 145,
  arrMs: 38,
  softDelayMs: 110,
  softArrMs: 36,
  isEnabled: () =>
    state.running && !state.paused && !engine.gameOver && !isDuelInCountdown() && !state.sheetMode,
  onAction: (action) => performAction(action, 'keyboard')
});

window.addEventListener('blur', () => {
  keyboardController.reset();
});

window.addEventListener('keyup', (e) => {
  keyboardController.handleKeyUp(e.code);
});

window.addEventListener('keydown', (e) => {
  // 1. Interactive key-rebinding listener inside Settings -> Клавиатура
  if (state.listeningKeyAction && screens.settings.classList.contains('active') && !state.sheetMode) {
    e.preventDefault();
    e.stopPropagation();
    if (e.code === 'Escape') {
      state.listeningKeyAction = null;
      state.keybindFeedbackNote = 'Назначение клавиши отменено';
      renderKeyboardSettings();
      return;
    }
    const res = assignKeyBinding(settings.keyBindings, state.listeningKeyAction, e.code);
    if (!res.ok) {
      state.keybindFeedbackNote = 'Системная клавиша зарезервирована — выберите другую';
      renderKeyboardSettings();
      return;
    }
    settings.keyBindings = res.bindings;
    saveSettings(settings);
    state.listeningKeyAction = null;
    if (res.swappedWith) {
      const swappedMeta = KEY_ACTIONS.find((a) => a.id === res.swappedWith);
      state.keybindFeedbackNote = `Сохранено (обмен клавишами с «${swappedMeta?.shortLabel || swappedMeta?.label || ''}»)`;
    } else {
      state.keybindFeedbackNote = `Клавиша «${formatKeyCodeLabel(e.code)}» сохранена`;
    }
    sfx.move();
    renderKeyboardSettings();
    return;
  }

  if (e.code === 'Escape' && state.sheetMode) {
    e.preventDefault();
    closeBottomSheet(true);
    return;
  }

  if (e.target && e.target.tagName === 'INPUT') return;

  const mappedAction = resolveActionForKeyCode(settings.keyBindings, e.code);

  if (e.code === 'Escape' || mappedAction === 'pause') {
    if (e.repeat) return;
    if (state.running && !engine.gameOver) {
      e.preventDefault();
      keyboardController.reset();
      if (state.duel.active) {
        requestDuelForfeitOrConfirm();
      } else if (state.paused) {
        resumeGame();
      } else {
        pauseGame();
      }
    }
    return;
  }

  if (!state.running || state.paused || engine.gameOver || isDuelInCountdown() || state.sheetMode) {
    return;
  }

  if (
    mappedAction ||
    ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'Space'].includes(e.code)
  ) {
    e.preventDefault();
  }

  if (mappedAction) {
    keyboardController.handleKeyDown(e.code, mappedAction, e.repeat);
  }
});

// --- Incoming Android App Links & Deep-Link Router ---
function extractRoomCodeFromStartParam(param) {
  if (!param) return null;
  const match = String(param).trim().match(/^(?:room_)?(\d{4})$/i);
  return match ? match[1] : null;
}

function extractRoomCodeFromUrl(rawUrl) {
  if (!rawUrl) return null;
  const raw = String(rawUrl);
  const match = raw.match(/[?&]room=(\d{4})(?:\D|$)/);
  if (match) return match[1];
  const startAppMatch = raw.match(/[?&](?:tgWebAppStartParam|startapp)=(?:room_)?(\d{4})(?:\D|$)/i);
  if (startAppMatch) return startAppMatch[1];
  try {
    const parsed = new URL(raw, 'https://tetris.rahvalov.by');
    const fromRoom = (parsed.searchParams.get('room') || '').replace(/\D/g, '').slice(0, 4);
    if (fromRoom.length === 4) return fromRoom;
    return (
      extractRoomCodeFromStartParam(parsed.searchParams.get('tgWebAppStartParam')) ||
      extractRoomCodeFromStartParam(parsed.searchParams.get('startapp'))
    );
  } catch {
    return null;
  }
}

function handleIncomingDeepLink(rawUrl) {
  const roomCode = extractRoomCodeFromUrl(rawUrl);
  if (!roomCode) return;

  if (!net.hasSession()) {
    state.pendingInviteRoom = roomCode;
    return;
  }

  if (state.duel.active && state.duel.code === roomCode) {
    return;
  }

  if (state.duel.active) {
    clearTimeout(state.duel.topOutFallbackTimer);
    clearTimeout(state.duel.orphanCheckTimer);
    net.sendWs({ type: 'leave_room' });
    state.duel.active = false;
    stopGameLoop();
    applyGameLayoutMode(false);
  }
  hidePoster();
  closeLobbyOverlay(true);
  showScreen('home');
  openJoinRoomLobby(roomCode);
  submitRoomPinJoin(roomCode);
}

window.__onAndroidDeepLink = (rawUrl) => {
  if (Capacitor.isNativePlatform()) {
    AppUpdater.consumePendingDeepLink().catch(() => {});
  }
  handleIncomingDeepLink(rawUrl);
};

function setupAndroidBrowserOpenAppBanner(roomCode = null) {
  if (Capacitor.isNativePlatform() || isEmbeddedMiniApp()) return;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (!/Android/i.test(ua)) return;

  const banner = $('open-app-banner');
  const titleEl = $('open-app-title');
  const subEl = $('open-app-sub');
  const linkEl = $('btn-open-native-app');
  const closeEl = $('btn-open-app-close');
  if (!banner || !linkEl) return;

  const query = roomCode ? `?room=${encodeURIComponent(roomCode)}` : '';
  const customSchemeUrl = `tetris://open${query}`;
  const fallback = `https://tetris.rahvalov.by/${query}`;
  // Use scheme=tetris + host=open in intent:// so OEMs with 0 verified HTTPS links always open the app
  const intentUrl = `intent://open${query}#Intent;scheme=tetris;package=com.alexrahvalov.tetris;S.browser_fallback_url=${encodeURIComponent(
    fallback
  )};end`;

  linkEl.href = intentUrl;
  if (roomCode) {
    banner.classList.add('is-invite');
    if (titleEl) titleEl.textContent = `Комната #${roomCode} — открыть в игре`;
    if (subEl) subEl.textContent = 'Нажмите «В игру», чтобы войти через приложение';

    // Show full-screen 1-tap handoff poster so browser/MIUI users jump into the installed app effortlessly
    const handoffOverlay = $('invite-handoff-overlay');
    const handoffCode = $('handoff-room-code');
    const handoffOpenBtn = $('btn-handoff-open-app');
    const handoffStayBtn = $('btn-handoff-stay-web');
    if (handoffOverlay && handoffOpenBtn) {
      if (handoffCode) handoffCode.textContent = roomCode;
      handoffOpenBtn.href = intentUrl;
      handoffOverlay.classList.remove('hidden');
      handoffStayBtn?.addEventListener('click', () => handoffOverlay.classList.add('hidden'));
    }

    // Also attempt automatic handoff to tetris://open when inside Telegram's Android In-App WebView
    setTimeout(() => {
      try {
        window.location.href = customSchemeUrl;
      } catch {
        // ignore if browser requires user tap
      }
    }, 80);
  }

  banner.classList.remove('hidden');
  closeEl?.addEventListener('click', () => banner.classList.add('hidden'));
}

function initTelegramMiniAppEnvironment() {
  const tg = getTelegramWebApp();
  if (!tg) return null;

  document.documentElement.classList.add('is-tg-miniapp');
  try {
    tg.ready?.();
    tg.expand?.();
    tg.disableVerticalSwipes?.();
    tg.BackButton?.onClick?.(() => {
      window.__handleAndroidBack();
      syncTelegramMiniAppChrome();
    });
    tg.onEvent?.('viewportChanged', () => {
      if (screens.game.classList.contains('active')) {
        requestAnimationFrame(fitBoardCanvas);
      }
    });
  } catch {
    // ignore SDK capability differences across Telegram clients
  }
  return tg;
}

function initVibeMiniAppEnvironment() {
  const vb = getVibeWebApp();
  if (!vb) return null;

  document.documentElement.classList.add('is-vibe-miniapp');
  try {
    vb.ready?.();
    vb.expand?.();
    vb.BackButton?.onClick?.(() => {
      window.__handleAndroidBack();
      syncTelegramMiniAppChrome();
    });
    vb.onEvent?.('viewportChanged', () => {
      if (screens.game.classList.contains('active')) {
        requestAnimationFrame(fitBoardCanvas);
      }
    });
  } catch {
    // ignore SDK capability differences across Vibe clients
  }
  return vb;
}

// --- Bootstrap ---
async function bootstrap() {
  const tg = initTelegramMiniAppEnvironment();
  const vb = tg ? null : initVibeMiniAppEnvironment();
  applyTheme(settings.theme);
  const verEl = $('app-version');
  if (verEl && typeof __APP_VERSION__ !== 'undefined') {
    verEl.textContent = `v${__APP_VERSION__}`;
  }
  $('btn-open-admin')?.classList.toggle('hidden', !canUseWebAdminPanel());

  // Check direct /admin route on web version
  try {
    if (
      !Capacitor.isNativePlatform() &&
      (/^\/admin(?:\/|$)/i.test(window.location.pathname) || window.location.hash === '#admin')
    ) {
      state.pendingAdminRoute = true;
    }
  } catch {
    // ignore
  }

  // Check invite room code (?room=1234 or Telegram/Vibe start_param=room_1234)
  let browserInviteRoom = null;
  try {
    const urlRoom = extractRoomCodeFromUrl(window.location.href);
    const hostStartRoom =
      extractRoomCodeFromStartParam(tg?.initDataUnsafe?.start_param) ||
      extractRoomCodeFromStartParam(vb?.initDataUnsafe?.start_param);
    const inviteRoom = urlRoom || hostStartRoom;
    if (inviteRoom) {
      browserInviteRoom = inviteRoom;
      state.pendingInviteRoom = inviteRoom;
      if (urlRoom) {
        window.history.replaceState({}, '', window.location.pathname + window.location.hash);
      }
    }
  } catch {
    // ignore
  }

  setupAndroidBrowserOpenAppBanner(browserInviteRoom);

  if (Capacitor.isNativePlatform()) {
    AppUpdater.cleanupTempApks().catch(() => {});
    refreshBatteryOptimizationStatus(true);
    refreshAppLinkStatus();
    try {
      const pending = await AppUpdater.consumePendingDeepLink();
      if (pending?.url) {
        const nativeRoom = extractRoomCodeFromUrl(pending.url);
        if (nativeRoom) {
          state.pendingInviteRoom = nativeRoom;
        }
      }
    } catch {
      // ignore
    }
  }

  // Auto-login & active account sync inside Telegram Mini App or Vibe Mini App
  const tgInitData = tg?.initData;
  const tgUserId = tg?.initDataUnsafe?.user?.id;
  if (
    tgInitData &&
    (!net.hasSession() ||
      net.user?.provider !== 'telegram' ||
      (tgUserId && String(net.user?.telegramId) !== String(tgUserId)))
  ) {
    try {
      await net.loginWithTelegramWebApp(tgInitData);
    } catch {
      // fall through to standard auth screen if signature expired
    }
  }

  /* [VIBE AUTH TEMPORARILY COMMENTED OUT]
  const vbInitData = vb?.initData;
  const vbUserId = vb?.initDataUnsafe?.user?.id;
  const vbStartParam = String(vb?.initDataUnsafe?.start_param || '').trim();
  const vbLoginMatch = vbStartParam.match(/^login_([a-f0-9]{6,32})$/i);

  if (vbInitData && vbLoginMatch) {
    try {
      await net.approveVibeLoginFromWebApp(vbInitData, vbLoginMatch[1]);
    } catch {
      // fall through
    }
  } else if (
    vbInitData &&
    (!net.hasSession() ||
      net.user?.provider !== 'vibe' ||
      (vbUserId && String(net.user?.vibeId) !== String(vbUserId)))
  ) {
    try {
      await net.loginWithVibeWebApp(vbInitData);
    } catch {
      // fall through to standard auth screen if signature expired
    }
  }

  net
    .fetchHealth()
    .then((h) => {
      if (h?.vibeAppShortName) state.vibeAppShortName = h.vibeAppShortName;
      if (h && h.vibeConfigured === false) {
        $('btn-choose-vibe')?.classList.add('hidden');
      }
    })
    .catch(() => {});
  */

  renderSettings();

  if (net.hasSession()) {
    renderHomeSummary();
    showScreen('home');
    syncLocalBestWithServer();
    net
      .refreshMe()
      .then(() => {
        if (state.pendingAdminRoute && canUseWebAdminPanel()) {
          state.pendingAdminRoute = false;
          openWebAdminPanel();
        }
      })
      .catch(() => {});
    net.connectWs();

    if (state.pendingAdminRoute && canUseWebAdminPanel()) {
      state.pendingAdminRoute = false;
      openWebAdminPanel();
    } else if (state.pendingInviteRoom) {
      const code = state.pendingInviteRoom;
      state.pendingInviteRoom = null;
      openJoinRoomLobby(code);
      submitRoomPinJoin(code);
    }
  } else {
    showScreen('auth');
  }

  runUpdateCheck(false);
  refreshBotLearningStatus();
}

bootstrap();
