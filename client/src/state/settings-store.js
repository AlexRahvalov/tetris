import { PIECE_COLORS } from '@shared/tetris-core.js';
import { DEFAULT_KEY_BINDINGS, normalizeKeyBindings } from '@shared/keybindings.js';
import { BOT_DIFFICULTIES } from '@bot/index.js';
import { UPDATE_CHANNELS } from '../updater.js';
import { $, getTelegramWebApp, getVibeWebApp } from '../ui/dom.js';

export const SETTINGS_KEY = 'tetris_classic_settings_v1';
export const AUTOSAVE_KEY = 'tetris_classic_autosave_v1';
export const BATTERY_PROMPT_KEY = 'tetris_battery_opt_prompted_v1';
export const APPLINK_BANNER_DISMISSED_KEY = 'tetris_applink_banner_dismissed_v1';

export const THEME_OPTIONS = [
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

export function getActiveThemeMeta(themeId) {
  return THEME_OPTIONS.find((t) => t.id === themeId) || THEME_OPTIONS[0];
}

export const SENSITIVITY_OPTIONS = [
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

export const HARD_DROP_PRESETS = [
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

export function saveSettings(nextSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
  } catch {
    // ignore
  }
}

export function loadSettings() {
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

export function applyThemeToDocument(themeId, settings, { isNative = false, AppUpdater = null } = {}) {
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

  if (isNative && AppUpdater) {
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

export function loadSavedSession() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function saveCurrentSession(state, engine) {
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

export function clearSavedSession() {
  try {
    localStorage.removeItem(AUTOSAVE_KEY);
  } catch {
    // ignore
  }
}

export function createAppState() {
  return {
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
    leadersRankedRules: 'race', // 'race' | 'attack'
    leadersReturnTo: 'home', // 'home' | 'over'
    cachedRecordsBoard: null,
    cachedRankedBoards: { race: null, attack: null },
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
}
