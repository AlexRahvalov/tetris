import { Capacitor } from '@capacitor/core';
import { clearLeaderboard, loadLeaderboard } from '@shared/leaderboard.js';
import {
  DEFAULT_KEY_BINDINGS,
  KEY_ACTIONS,
  assignKeyBinding,
  formatKeyCodeLabel,
  normalizeKeyBindings
} from '@shared/keybindings.js';
import { UPDATE_CHANNELS } from '../updater.js';
import {
  $,
  attachSegmentedKeyboardNav,
  escapeHtml,
  isEmbeddedMiniApp,
  isTelegramMiniApp,
  isVibeMiniApp
} from '../ui/dom.js';
import {
  APPLINK_BANNER_DISMISSED_KEY,
  BATTERY_PROMPT_KEY,
  HARD_DROP_PRESETS,
  SENSITIVITY_OPTIONS,
  THEME_OPTIONS,
  applyThemeToDocument,
  getActiveThemeMeta,
  saveSettings
} from '../state/settings-store.js';

export function createSettingsAndSheetController({
  state,
  settings,
  net,
  sfx,
  AppUpdater,
  screens,
  vibrate,
  updater,
  onSyncGestureConfig,
  onRenderHomeSummary,
  onOpenWebAdminPanel,
  canUseWebAdminPanel,
  onCleanupLobby,
  onStopAuthPolling,
  onSyncMiniAppChrome,
  onRenderBoard,
  onShowScreen
}) {
  function setSwitchRowState(id, checked) {
    const btn = $(id);
    if (btn) {
      btn.setAttribute('aria-checked', String(Boolean(checked)));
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

    // Group: Оформление
    if ($('tech-theme')) $('tech-theme').textContent = themeMeta.tech;
    if ($('note-theme')) $('note-theme').textContent = themeMeta.note;
    document.querySelectorAll('#seg-theme .seg-btn').forEach((btn) => {
      const active = btn.dataset.themeChoice === themeMeta.id;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
      btn.setAttribute('tabindex', active ? '0' : '-1');
    });

    // Group: Управление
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

    // Group: Клавиатура
    renderKeyboardSettings();

    // Group: Игра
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

  function openBottomSheet(mode) {
    if (state.sheetMode === 'lobby' && mode !== 'lobby') {
      onCleanupLobby?.(false);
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
      updater.renderUpdatesSheet();
      if (Date.now() - state.lastUpdateCheckAt > 10_000) {
        updater.runUpdateCheck(false, { force: true });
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
    onSyncMiniAppChrome?.();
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
      onStopAuthPolling?.();
    }
    if (wasLobbySheet) {
      onCleanupLobby?.(Boolean(options.silentLobby));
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
    onSyncMiniAppChrome?.();
  }

  function applyTheme(themeId) {
    applyThemeToDocument(themeId, settings, {
      isNative: Capacitor.isNativePlatform(),
      AppUpdater
    });
  }

  function setThemePreference(nextThemeId) {
    applyTheme(nextThemeId);
    saveSettings(settings);
    if (screens.settings.classList.contains('active')) {
      renderSettings();
    }
    if (screens.game.classList.contains('active')) {
      onRenderBoard?.();
    }
  }

  function handleSettingsKeydownIntercept(e) {
    if (!state.listeningKeyAction || !screens.settings.classList.contains('active') || state.sheetMode) {
      return false;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.code === 'Escape') {
      state.listeningKeyAction = null;
      state.keybindFeedbackNote = 'Назначение клавиши отменено';
      renderKeyboardSettings();
      return true;
    }
    const res = assignKeyBinding(settings.keyBindings, state.listeningKeyAction, e.code);
    if (!res.ok) {
      state.keybindFeedbackNote = 'Системная клавиша зарезервирована — выберите другую';
      renderKeyboardSettings();
      return true;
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
    return true;
  }

  // --- Settings & Bottom Sheet DOM Bindings ---
  $('btn-edit-nickname')?.addEventListener('click', () => openBottomSheet('nickname'));

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setThemePreference(btn.dataset.themeChoice);
    });
  });

  attachSegmentedKeyboardNav('seg-theme', (idx) => {
    const opt = THEME_OPTIONS[idx];
    if (opt) setThemePreference(opt.id);
  });

  attachSegmentedKeyboardNav('seg-sensitivity', (idx) => {
    const opt = SENSITIVITY_OPTIONS[idx];
    if (!opt) return;
    settings.sensitivity = opt.value;
    saveSettings(settings);
    onSyncGestureConfig?.();
    renderSettings();
  });

  attachSegmentedKeyboardNav('seg-harddrop', (idx) => {
    if (idx < 0 || idx >= HARD_DROP_PRESETS.length) return;
    settings.hardDropPreset = idx;
    saveSettings(settings);
    onSyncGestureConfig?.();
    renderSettings();
  });

  document.querySelectorAll('#seg-sensitivity .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.sensIdx);
      const opt = SENSITIVITY_OPTIONS[idx];
      if (!opt) return;
      settings.sensitivity = opt.value;
      saveSettings(settings);
      onSyncGestureConfig?.();
      renderSettings();
    });
  });

  document.querySelectorAll('#seg-harddrop .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.dropIdx);
      if (idx < 0 || idx >= HARD_DROP_PRESETS.length) return;
      settings.hardDropPreset = idx;
      saveSettings(settings);
      onSyncGestureConfig?.();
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

  $('btn-toggle-sound')?.addEventListener('click', () => {
    settings.sound = !settings.sound;
    sfx.muted = !settings.sound;
    saveSettings(settings);
    renderSettings();
  });

  $('btn-toggle-vibration')?.addEventListener('click', () => {
    settings.vibration = !settings.vibration;
    saveSettings(settings);
    if (settings.vibration) vibrate(15);
    renderSettings();
  });

  $('btn-toggle-swipe-hold')?.addEventListener('click', () => {
    settings.swipeUpHold = !settings.swipeUpHold;
    saveSettings(settings);
    onSyncGestureConfig?.();
    renderSettings();
  });

  $('btn-toggle-buttons')?.addEventListener('click', () => {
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

  $('btn-toggle-ghost')?.addEventListener('click', () => {
    settings.showGhost = !settings.showGhost;
    saveSettings(settings);
    renderSettings();
  });

  $('btn-open-updates')?.addEventListener('click', () => openBottomSheet('updates'));
  $('btn-open-admin')?.addEventListener('click', () => onOpenWebAdminPanel?.());
  $('btn-home-admin')?.addEventListener('click', () => onOpenWebAdminPanel?.());

  $('sheet-backdrop')?.addEventListener('click', () => closeBottomSheet(true));
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => closeBottomSheet(true));
  });

  $('sheet-nick-input')?.addEventListener('input', () => {
    $('sheet-nick-input').classList.remove('is-invalid');
    const note = $('sheet-nick-note');
    note.classList.remove('is-error');
    note.textContent = 'Его видят другие игроки в лидерборде';
  });

  $('form-sheet-nickname')?.addEventListener('submit', async (e) => {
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
      onRenderHomeSummary?.();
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
      updater.renderUpdatesSheet();
      updater.runUpdateCheck(true, { force: true });
    });
  });

  $('btn-check-update')?.addEventListener('click', () => updater.runUpdateCheck(true, { force: true }));

  $('btn-reset-records')?.addEventListener('click', () => {
    if (loadLeaderboard().length === 0) return;
    openBottomSheet('clear');
  });

  $('btn-logout')?.addEventListener('click', () => {
    openBottomSheet('logout');
  });

  $('btn-sheet-confirm-action')?.addEventListener('click', () => {
    const mode = state.sheetMode;
    if (mode === 'clear') {
      clearLeaderboard();
      state.lastNewRecordId = null;
      closeBottomSheet(true);
      renderSettings();
      onRenderHomeSummary?.();
    } else if (mode === 'logout') {
      closeBottomSheet(false);
      net.logout();
    }
  });

  $('btn-settings-back')?.addEventListener('click', () => onShowScreen?.('home'));

  return {
    applyTheme,
    renderSettings,
    renderKeyboardSettings,
    refreshAppLinkStatus,
    refreshBatteryOptimizationStatus,
    openBottomSheet,
    closeBottomSheet,
    handleSettingsKeydownIntercept
  };
}
