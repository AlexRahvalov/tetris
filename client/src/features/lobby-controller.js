import { Capacitor } from '@capacitor/core';
import { getUserModeStats } from '@shared/ranks.js';
import { BOT_DIFFICULTIES, normalizeBotDifficulty } from '@bot/index.js';
import { DEFAULT_BOT_USERNAME } from '../network.js';
import { $, copyTextSafe, getTelegramWebApp, getVibeWebApp } from '../ui/dom.js';

export function createLobbyController({
  state,
  net,
  AppUpdater,
  openBottomSheet,
  closeBottomSheet
}) {
  function sendWsWhenReady(payload) {
    if (net.sendWs(payload)) {
      state.pendingWsAction = null;
      return;
    }
    state.pendingWsAction = payload;
    net.connectWs();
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

  function formatSearchClock(elapsedMs) {
    const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    return `${mm}:${ss}`;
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

  function getActiveSearchModeMeta() {
    const stats = getUserModeStats(net.user, state.selectedDuelRules);
    const modeLabel = state.selectedDuelRules === 'attack' ? 'Атака' : 'Гонка';
    return {
      mmr: stats.mmr,
      rankTitle: stats.rank.title,
      modeLabel
    };
  }

  function syncSearchLobbySubtitle() {
    if (state.lobbyMode !== 'search') return;
    const { mmr, rankTitle, modeLabel } = getActiveSearchModeMeta();
    $('lobby-sub').textContent = `${net.user?.displayName || 'Вы'} · ${modeLabel}: ${mmr} MMR (${rankTitle})`;
  }

  function formatBotButtonCaption(modeMmr) {
    if (state.selectedBotDifficulty === BOT_DIFFICULTIES.EASY) {
      return 'Сыграть с ботом (Лёгкий · без MMR)';
    }
    if (state.selectedBotDifficulty === BOT_DIFFICULTIES.MASTER) {
      return 'Сыграть с ботом (Мастер · без MMR)';
    }
    return `Сыграть с ботом (~${modeMmr} MMR · рейтинг)`;
  }

  function updateLobbyBotNote() {
    const noteEl = $('lobby-bot-note');
    if (!noteEl) return;
    const rules = state.selectedDuelRules === 'attack' ? 'attack' : 'race';
    const modeBuckets = state.botLearningSummary?.bucketsByRules?.[rules];
    const modeGames = Array.isArray(modeBuckets)
      ? modeBuckets.reduce((acc, b) => acc + (b.sampleGames || 0), 0)
      : state.botLearningSummary?.totalGamesLearned || 0;
    const isRankedBot = state.selectedBotDifficulty === BOT_DIFFICULTIES.MATCH;
    const mmrNote = isRankedBot
      ? 'начисляет рейтинг этого режима (уменьшенный шаг)'
      : 'тренировочный бой без изменения рейтинга';
    if (modeGames > 0) {
      noteEl.textContent = `Изучено ${modeGames} парт. режима · ${mmrNote}`;
    } else {
      noteEl.textContent = `Бот калибруется отдельно под этот режим · ${mmrNote}`;
    }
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

    const { mmr: userModeMmr } = getActiveSearchModeMeta();
    if ($('lobby-bot-diff-tech')) {
      $('lobby-bot-diff-tech').textContent =
        clean === BOT_DIFFICULTIES.EASY
          ? '800 · без MMR'
          : clean === BOT_DIFFICULTIES.MASTER
            ? '1450 · без MMR'
            : `${userModeMmr} MMR · ±рейтинг`;
    }

    if (state.lobbyMode === 'search') {
      const label = formatBotButtonCaption(userModeMmr);
      if (state.botOfferPromoted) {
        $('btn-lobby-primary-text').textContent = label;
      } else {
        $('btn-lobby-secondary-text').textContent = label;
      }
    }
    updateLobbyBotNote();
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

    setLobbySquareColor('sq-red');
    $('lobby-badge').textContent = 'РЕЙТИНГОВЫЙ МАТЧ 1×1';
    $('lobby-title').textContent = 'Поиск соперника';

    renderLobbyRulesSelector(true, state.selectedDuelRules);
    syncSearchLobbySubtitle();
    renderLobbyBotDifficultySelector(true, state.selectedBotDifficulty);
    const { mmr: userModeMmr } = getActiveSearchModeMeta();

    $('lobby-big-display-wrap').classList.remove('hidden');
    setLobbyCopyCardInteractive(false);
    $('lobby-pin-wrap').classList.add('hidden');

    $('lobby-display-caption').textContent = 'Время в очереди';
    $('lobby-big-display').textContent = '00:00';
    $('lobby-hint').classList.remove('hidden');
    $('lobby-hint').textContent = getSearchWindowHint(0);

    $('btn-lobby-primary').classList.add('hidden');
    $('btn-lobby-secondary').classList.remove('hidden');
    $('btn-lobby-secondary-text').textContent = formatBotButtonCaption(userModeMmr);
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
        $('btn-lobby-primary-text').textContent = formatBotButtonCaption(
          getActiveSearchModeMeta().mmr
        );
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
        // fall through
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

  function handleRoomExpired(message) {
    clearInterval(state.roomTimer);
    state.roomTimer = null;
    state.hostedRoomCode = null;
    state.roomExpiresAt = 0;
    if (state.lobbyMode === 'room_host' || state.lobbyMode === 'room_wait_peer') {
      setLobbyCopyCardInteractive(false);
      $('lobby-big-display').textContent = '----';
      $('lobby-hint').textContent =
        message || 'Время жизни комнаты (5 минут) истекло. Создайте новый код.';
      $('btn-lobby-primary').classList.add('hidden');
      $('btn-lobby-secondary').classList.add('hidden');
      $('btn-lobby-cancel-text').textContent = 'Закрыть';
    }
  }

  function handleLobbyError(message) {
    if (state.lobbyMode === 'room_join') {
      $('lobby-input-error').textContent = message || 'Ошибка подключения';
      $('lobby-input-error').classList.remove('hidden');
    } else if (state.lobbyMode === 'room_host' || state.lobbyMode === 'search') {
      $('lobby-hint').textContent = message || 'Ошибка сервера';
    }
  }

  $('room-pin-input')?.addEventListener('input', (e) => {
    const clean = e.target.value.replace(/\D/g, '').slice(0, 4);
    if (e.target.value !== clean) e.target.value = clean;
    $('lobby-input-error').textContent = '';
    $('lobby-input-error').classList.add('hidden');
  });

  $('room-pin-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitRoomPinJoin();
    }
  });

  $('lobby-big-display-wrap')?.addEventListener('click', copyHostedRoomPin);

  document.querySelectorAll('#seg-duel-rules .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextRules = btn.dataset.duelRules === 'attack' ? 'attack' : 'race';
      if (nextRules === state.selectedDuelRules) return;
      renderLobbyRulesSelector(true, nextRules);
      if (state.lobbyMode === 'search') {
        state.searchStartedAt = Date.now();
        state.botOfferPromoted = false;
        syncSearchLobbySubtitle();
        renderLobbyBotDifficultySelector(true, state.selectedBotDifficulty);
        const { mmr: userModeMmr } = getActiveSearchModeMeta();
        $('lobby-big-display').textContent = '00:00';
        $('lobby-hint').textContent = getSearchWindowHint(0);
        $('btn-lobby-primary').classList.add('hidden');
        $('btn-lobby-secondary').classList.remove('hidden');
        $('btn-lobby-secondary-text').textContent = formatBotButtonCaption(userModeMmr);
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

  $('btn-lobby-primary')?.addEventListener('click', () => {
    if (state.lobbyMode === 'search') {
      launchBotDuelFromLobby();
    } else if (state.lobbyMode === 'room_host' && state.hostedRoomCode) {
      shareRoomInvite(state.hostedRoomCode);
    } else if (state.lobbyMode === 'room_join') {
      submitRoomPinJoin();
    }
  });

  $('btn-lobby-secondary')?.addEventListener('click', () => {
    if (state.lobbyMode === 'search') {
      launchBotDuelFromLobby();
    } else {
      copyHostedRoomPin();
    }
  });

  $('btn-lobby-cancel')?.addEventListener('click', () => closeLobbyOverlay(false));

  return {
    sendWsWhenReady,
    cleanupLobbyState,
    closeLobbyOverlay,
    renderLobbyRulesSelector,
    refreshBotLearningStatus,
    openRankedSearchLobby,
    openCreateRoomLobby,
    openJoinRoomLobby,
    submitRoomPinJoin,
    showHostedRoomPinState,
    showJoinedWaitingPeerState,
    handleRoomExpired,
    handleLobbyError
  };
}
