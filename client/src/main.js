import './styles.css';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { TetrisEngine } from '@shared/tetris-core.js';
import { loadLeaderboard, recordGameScore } from '@shared/leaderboard.js';
import { getUserModeStats, resolveRankTier } from '@shared/ranks.js';
import { PlayerTelemetryTracker } from '@bot/index.js';
import { sfx } from './audio.js';
import { net } from './network.js';
import { $, getTelegramWebApp, getVibeWebApp } from './ui/dom.js';
import {
  clearSavedSession,
  createAppState,
  loadSavedSession,
  loadSettings,
  saveCurrentSession
} from './state/settings-store.js';
import { createBoardRenderer } from './canvas/board-renderer.js';
import { createApkUpdaterController } from './features/apk-updater.js';
import {
  extractRoomCodeFromStartParam,
  extractRoomCodeFromUrl,
  initTelegramMiniAppEnvironment,
  initVibeMiniAppEnvironment,
  setupAndroidBrowserOpenAppBanner,
  syncMiniAppChrome
} from './features/deep-links.js';
import { createSettingsAndSheetController } from './features/settings-sheet.js';
import { createLobbyController } from './features/lobby-controller.js';
import { createAuthController } from './features/auth-flow.js';
import { createLeaderboardAndProfileController } from './features/leaderboard-profile.js';
import { createDuelSessionController } from './features/duel-session.js';
import { createInputControls } from './features/input-controls.js';

const AppUpdater = registerPlugin('AppUpdater');

const settings = loadSettings();
sfx.muted = !settings.sound;

const state = createAppState();
const engine = new TetrisEngine();
const telemetry = new PlayerTelemetryTracker();

const screens = {
  auth: $('screen-auth'),
  home: $('screen-home'),
  game: $('screen-game'),
  leaders: $('screen-leaders'),
  settings: $('screen-settings'),
  admin: $('screen-admin')
};

let adminPanelController = null;
let lobby = null;
let auth = null;
let duel = null;
let inputs = null;
let leaderboardProfile = null;
let settingsSheet = null;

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

function syncHostChrome() {
  syncMiniAppChrome({ state, screens, engine });
}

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

const renderer = createBoardRenderer({
  state,
  settings,
  engine,
  screens
});

const updater = createApkUpdaterController({
  state,
  settings,
  screens,
  AppUpdater,
  onSettingsChanged: () => settingsSheet?.renderSettings()
});

function renderHomeSummary() {
  const user = net.user;
  if (user) {
    $('home-user-name').textContent = user.displayName || 'Игрок';
    const race = getUserModeStats(user, 'race');
    const attack = getUserModeStats(user, 'attack');
    const headlineMmr = user.mmr ?? Math.max(race.mmr, attack.mmr);
    const headlineRank = user.rank || resolveRankTier(headlineMmr);
    $('home-mmr-score').textContent = String(headlineMmr);
    const badgeEl = $('home-rank-badge');
    if (badgeEl) {
      badgeEl.textContent = headlineRank.title;
      badgeEl.className = `rank-pill rank-${headlineRank.id}`;
    }
    $('home-league-meta').textContent = `Гонка: ${race.mmr} · Атака: ${attack.mmr}`;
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

function showScreen(name) {
  state.listeningKeyAction = null;
  state.keybindFeedbackNote = '';
  inputs?.resetKeyboard();
  if (state.sheetMode) {
    settingsSheet?.closeBottomSheet(false);
  }
  for (const [key, el] of Object.entries(screens)) {
    if (el) el.classList.toggle('active', key === name);
  }
  if (name !== 'admin' && adminPanelController) {
    adminPanelController.close();
  }
  if (name === 'game') {
    applyGameControlsVisibility();
    requestAnimationFrame(renderer.fitBoardCanvas);
  } else if (name === 'home') {
    renderHomeSummary();
  } else if (name === 'leaders') {
    leaderboardProfile?.renderLeaderboard();
  } else if (name === 'settings') {
    settingsSheet?.renderSettings();
  }
  syncHostChrome();
}

settingsSheet = createSettingsAndSheetController({
  state,
  settings,
  net,
  sfx,
  AppUpdater,
  screens,
  vibrate,
  updater,
  onSyncGestureConfig: () => inputs?.syncGestureConfig(),
  onRenderHomeSummary: renderHomeSummary,
  onOpenWebAdminPanel: openWebAdminPanel,
  canUseWebAdminPanel,
  onCleanupLobby: (silent) => lobby?.cleanupLobbyState(silent),
  onStopAuthPolling: () => auth?.stopAuthPolling(),
  onSyncMiniAppChrome: syncHostChrome,
  onRenderBoard: renderer.renderBoard,
  onShowScreen: showScreen
});

lobby = createLobbyController({
  state,
  net,
  AppUpdater,
  openBottomSheet: settingsSheet.openBottomSheet,
  closeBottomSheet: settingsSheet.closeBottomSheet
});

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

auth = createAuthController({
  state,
  net,
  AppUpdater,
  openBottomSheet: settingsSheet.openBottomSheet,
  closeBottomSheet: settingsSheet.closeBottomSheet,
  openExternalUrl: updater.openExternalUrl,
  onAuthenticated: () => {
    syncLocalBestWithServer();
    net.connectWs();
    renderHomeSummary();
    settingsSheet.renderSettings();
    showScreen('home');

    if (state.pendingInviteRoom) {
      const code = state.pendingInviteRoom;
      state.pendingInviteRoom = null;
      lobby.openJoinRoomLobby(code);
      lobby.submitRoomPinJoin(code);
    }
  }
});

leaderboardProfile = createLeaderboardAndProfileController({
  state,
  net,
  screens,
  openBottomSheet: settingsSheet.openBottomSheet
});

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
  syncHostChrome();
}

function hidePoster() {
  $('poster-overlay').classList.add('hidden');
  state.posterMode = null;
  syncHostChrome();
}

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
          lobby.refreshBotLearningStatus();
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

function stopGameLoop() {
  inputs?.resetAll();
  state.running = false;
  state.softDropActive = false;
  state.boardImpactAt = 0;
  renderer.resetBoardTransform();
  cancelAnimationFrame(state.rafId);
}

function launchGameLoop() {
  state.paused = false;
  state.running = true;
  state.softDropActive = false;
  state.scoreFlash = null;
  state.lineClearAnim = null;
  state.hardDropAnim = null;
  state.boardImpactAt = 0;
  renderer.resetBoardTransform();
  state.lastTick = performance.now();

  hidePoster();
  renderer.updateHud();
  showScreen('game');
  renderer.renderBoard();

  cancelAnimationFrame(state.rafId);
  state.rafId = requestAnimationFrame(gameLoop);
}

duel = createDuelSessionController({
  state,
  engine,
  net,
  sfx,
  telemetry,
  vibrate,
  showToast,
  fitBoardCanvas: renderer.fitBoardCanvas,
  updateHud: renderer.updateHud,
  launchGameLoop,
  stopGameLoop,
  showScreen,
  openPoster,
  hidePoster,
  lobby,
  onResetInputs: () => inputs?.resetAll(),
  flushGameTelemetry,
  recordAndSyncScore
});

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

function handleLockOutcome(res) {
  inputs?.invalidatePiece();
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
      duel.onDuelLocalTopOut();
    } else {
      duel.sendDuelState(true);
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
    saveCurrentSession(state, engine);
  }
}

function gameLoop(now) {
  if (!state.running) return;
  const dt = Math.min(100, now - state.lastTick);
  state.lastTick = now;

  if (state.duel.active) {
    duel.updateDuelBoardOverlay();
  }

  const frozenByCountdown = duel.isDuelInCountdown();
  if (!state.paused && !engine.gameOver && !frozenByCountdown) {
    const baseInterval = engine.getDropInterval();
    const interval = state.softDropActive ? Math.min(60, baseInterval / 6) : baseInterval;
    const res = engine.tick(dt, interval, state.softDropActive);
    if (res.locked) {
      state.softDropActive = false;
      handleLockOutcome(res);
    }
    if (res.moved || res.locked) {
      renderer.updateHud();
      if (state.duel.active && res.softRows > 0) {
        duel.sendDuelState(false);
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
        const alpha = 1 - Math.exp(-dt / 11);
        state.visualPieceX += diff * alpha;
      }
    }
  }

  renderer.renderBoard();
  state.rafId = requestAnimationFrame(gameLoop);
}

function startSoloGame() {
  if (telemetry.active) {
    flushGameTelemetry(Math.max(1000, Date.now() - state.gameStartedAt));
  }
  inputs?.resetAll();
  state.duel.active = false;
  duel.applyGameLayoutMode(false);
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
  saveCurrentSession(state, engine);
  launchGameLoop();
}

function resumeOrStartSoloGame() {
  inputs?.resetAll();
  state.duel.active = false;
  duel.applyGameLayoutMode(false);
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

function pauseGame() {
  if (state.duel.active) return;
  if (!state.running || engine.gameOver || state.paused) return;
  inputs?.resetAll();
  saveCurrentSession(state, engine);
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
  if (!state.running || state.paused || engine.gameOver || duel.isDuelInCountdown()) return false;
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
      inputs?.invalidatePiece();
      if (engine.current) {
        state.visualPieceSeq = engine.pieceSeq;
        state.visualPieceX = engine.current.x;
      }
      sfx.hold();
      vibrate(10);
      highlightGesture('hold');
      if (engine.gameOver) {
        if (state.duel.active) duel.onDuelLocalTopOut();
        else onSoloGameOver();
        return true;
      }
      telemetry.onHoldSwapped(engine, nowPerf);
      if (!state.duel.active) {
        saveCurrentSession(state, engine);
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
    renderer.updateHud();
    renderer.renderBoard();
    if (state.duel.active && action !== 'drop') {
      duel.sendDuelState(false);
    }
  }
  return changed;
}

inputs = createInputControls({
  state,
  settings,
  engine,
  telemetry,
  vibrate,
  highlightGesture,
  isDuelInCountdown: duel.isDuelInCountdown,
  performAction,
  getBoardRect: renderer.getBoardRect,
  closeBottomSheet: settingsSheet.closeBottomSheet,
  handleSettingsKeydownIntercept: settingsSheet.handleSettingsKeydownIntercept,
  requestDuelForfeitOrConfirm: duel.requestDuelForfeitOrConfirm,
  pauseGame,
  resumeGame
});

net.onAuthChange((user) => {
  if (!user) {
    stopGameLoop();
    settingsSheet.closeBottomSheet(false);
    lobby.closeLobbyOverlay(true);
    hidePoster();
    showScreen('auth');
    return;
  }
  if (screens.home.classList.contains('active')) {
    renderHomeSummary();
  } else if (screens.settings.classList.contains('active')) {
    settingsSheet.renderSettings();
  }
  if (state.pendingAdminRoute && canUseWebAdminPanel()) {
    state.pendingAdminRoute = false;
    openWebAdminPanel();
  }
});

// --- Primary Screen Navigation & Poster Buttons ---
$('btn-home-play')?.addEventListener('click', resumeOrStartSoloGame);
$('btn-home-new')?.addEventListener('click', startSoloGame);
$('btn-home-ranked')?.addEventListener('click', lobby.openRankedSearchLobby);
$('btn-home-create-room')?.addEventListener('click', lobby.openCreateRoomLobby);
$('btn-home-join-room')?.addEventListener('click', () => lobby.openJoinRoomLobby(''));
$('btn-home-profile')?.addEventListener('click', () => {
  if (net.user?.id) {
    leaderboardProfile.openPlayerProfileSheet(net.user.id);
  } else {
    settingsSheet.openBottomSheet('nickname');
  }
});

$('btn-home-leaders')?.addEventListener('click', () => {
  state.leadersReturnTo = 'home';
  showScreen('leaders');
});
$('btn-home-settings')?.addEventListener('click', () => showScreen('settings'));

$('btn-leaders-back')?.addEventListener('click', () => {
  if (state.leadersReturnTo === 'over') {
    showScreen('game');
    $('poster-overlay').classList.remove('hidden');
  } else {
    showScreen('home');
  }
});

$('btn-leaders-play')?.addEventListener('click', () => {
  if (state.leadersTab === 'ranked') {
    state.selectedDuelRules = state.leadersRankedRules === 'attack' ? 'attack' : 'race';
    showScreen('home');
    lobby.openRankedSearchLobby();
  } else {
    startSoloGame();
  }
});

$('btn-pause')?.addEventListener('pointerdown', (e) => e.stopPropagation());
$('btn-pause')?.addEventListener('click', pauseGame);

$('btn-poster-primary')?.addEventListener('click', () => {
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
      duel.applyGameLayoutMode(false);
      hidePoster();
      showScreen('home');
      lobby.openRankedSearchLobby();
    }
  } else {
    startSoloGame();
  }
});

$('btn-poster-secondary')?.addEventListener('click', () => {
  if (state.posterMode === 'pause') {
    startSoloGame();
  } else if (state.posterMode === 'duel_end') {
    state.leadersReturnTo = 'over';
    const isCompetitiveDuel =
      state.duel.kind === 'ranked' ||
      (state.duel.kind === 'bot' && state.duel.botDifficulty === 'match');
    state.leadersRankedRules = state.duel.rules === 'attack' ? 'attack' : 'race';
    state.leadersTab = isCompetitiveDuel ? 'ranked' : 'records';
    leaderboardProfile.setLeaderboardTab(state.leadersTab);
    $('poster-overlay').classList.add('hidden');
    showScreen('leaders');
  } else {
    state.leadersReturnTo = 'over';
    $('poster-overlay').classList.add('hidden');
    showScreen('leaders');
  }
});

$('btn-poster-home')?.addEventListener('click', () => {
  if (telemetry.active) {
    flushGameTelemetry(Math.max(1000, Date.now() - state.gameStartedAt));
  }
  if (state.duel.active) {
    clearTimeout(state.duel.topOutFallbackTimer);
    clearTimeout(state.duel.orphanCheckTimer);
    net.sendWs({ type: 'leave_room' });
    state.duel.active = false;
    duel.applyGameLayoutMode(false);
  } else if (!engine.gameOver) {
    saveCurrentSession(state, engine);
  }
  stopGameLoop();
  hidePoster();
  showScreen('home');
});

// --- Lifecycle & System Integration Hooks ---
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    settingsSheet.refreshBatteryOptimizationStatus(false);
    settingsSheet.refreshAppLinkStatus();
    if (!state.running && Date.now() - state.lastUpdateCheckAt > 45_000) {
      updater.runUpdateCheck(false);
    }
    if (state.authCode && !net.hasSession()) {
      auth.checkPendingTelegramPoll();
    } else if (net.hasSession()) {
      net.connectWs();
    }
    return;
  }
  if (!state.duel.active && state.running && !engine.gameOver) {
    saveCurrentSession(state, engine);
    if (!state.paused) pauseGame();
  }
});

window.addEventListener('focus', () => {
  settingsSheet.refreshBatteryOptimizationStatus(false);
  settingsSheet.refreshAppLinkStatus();
  if (state.authCode && !net.hasSession()) {
    auth.checkPendingTelegramPoll();
  }
});

window.addEventListener('pagehide', () => {
  if (!state.duel.active && state.running && !engine.gameOver) {
    saveCurrentSession(state, engine);
  }
});

window.__handleAndroidBack = () => {
  if (state.sheetMode) {
    settingsSheet.closeBottomSheet(true);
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
      duel.requestDuelForfeitOrConfirm();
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
    duel.applyGameLayoutMode(false);
  }
  hidePoster();
  lobby.closeLobbyOverlay(true);
  showScreen('home');
  lobby.openJoinRoomLobby(roomCode);
  lobby.submitRoomPinJoin(roomCode);
}

window.__onAndroidDeepLink = (rawUrl) => {
  if (Capacitor.isNativePlatform()) {
    AppUpdater.consumePendingDeepLink().catch(() => {});
  }
  handleIncomingDeepLink(rawUrl);
};

// --- Bootstrap ---
async function bootstrap() {
  const tg = initTelegramMiniAppEnvironment({
    screens,
    fitBoardCanvas: renderer.fitBoardCanvas,
    syncChrome: syncHostChrome
  });
  const vb = tg
    ? null
    : initVibeMiniAppEnvironment({
        screens,
        fitBoardCanvas: renderer.fitBoardCanvas,
        syncChrome: syncHostChrome
      });

  settingsSheet.applyTheme(settings.theme);
  const verEl = $('app-version');
  if (verEl && typeof __APP_VERSION__ !== 'undefined') {
    verEl.textContent = `v${__APP_VERSION__}`;
  }
  $('btn-open-admin')?.classList.toggle('hidden', !canUseWebAdminPanel());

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
    settingsSheet.refreshBatteryOptimizationStatus(true);
    settingsSheet.refreshAppLinkStatus();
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

  settingsSheet.renderSettings();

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
      lobby.openJoinRoomLobby(code);
      lobby.submitRoomPinJoin(code);
    }
  } else {
    showScreen('auth');
  }

  updater.runUpdateCheck(false);
  lobby.refreshBotLearningStatus();
}

bootstrap();
