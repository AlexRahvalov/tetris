import { getUserModeStats } from '@shared/ranks.js';
import { $ } from '../ui/dom.js';

export function createDuelSessionController({
  state,
  engine,
  net,
  sfx,
  telemetry,
  vibrate,
  showToast,
  fitBoardCanvas,
  updateHud,
  launchGameLoop,
  stopGameLoop,
  showScreen,
  openPoster,
  hidePoster,
  lobby,
  onResetInputs,
  flushGameTelemetry,
  recordAndSyncScore
}) {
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

    const matchDurationMs = Math.max(1000, Date.now() - state.gameStartedAt);
    flushGameTelemetry(matchDurationMs, {
      won: msg.draw ? null : Boolean(msg.youWon)
    });
    if (!engine.gameOver && engine.score > 0) {
      recordAndSyncScore(matchDurationMs);
    }

    const tone = msg.draw ? 'yellow' : msg.youWon ? 'blue' : 'red';
    const title = msg.draw ? 'Ничья' : msg.youWon ? 'Победа!' : 'Поражение';

    const cleanRules = msg.rules === 'attack' ? 'attack' : 'race';
    const modeTag = cleanRules === 'attack' ? 'АТАКА' : 'ГОНКА';
    const modeStats = getUserModeStats(msg.user || net.user, cleanRules);
    const nextModeMmr = msg.modeMmr ?? modeStats.mmr;
    const rankTitle = (msg.modeRank?.title || modeStats.rank.title).toUpperCase();
    const botDiff = msg.botDifficulty || state.duel.botDifficulty || 'match';
    const isRankedBotMatch =
      msg.kind === 'bot' && (botDiff === 'match' || (Number(msg.mmrDelta) || 0) !== 0);

    let badge = '';
    if (msg.kind === 'ranked' || isRankedBotMatch) {
      const delta = Number(msg.mmrDelta) || 0;
      const sign = delta > 0 ? '+' : '';
      badge = `${modeTag}: ${sign}${delta} MMR → ${nextModeMmr} MMR · ${rankTitle}`;
    } else if (msg.kind === 'bot') {
      const sYou = msg.series?.you ?? 0;
      const sOpp = msg.series?.opponent ?? 0;
      badge = `СЕРИЯ ${sYou} : ${sOpp} · ТРЕНИРОВКА С БОТОМ (БЕЗ MMR)`;
    } else {
      const sYou = msg.series?.you ?? 0;
      const sOpp = msg.series?.opponent ?? 0;
      badge = `СЧЁТ СЕРИИ ${sYou} : ${sOpp} · КОМНАТА (БЕЗ MMR)`;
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
      primaryText:
        msg.kind === 'bot' ? 'Реванш с ботом' : isRematchable ? 'Реванш' : 'Новый бой 1×1',
      secondaryText: 'Лидерборд',
      homeText: msg.kind === 'room' ? 'Выйти из комнаты' : 'На главный экран',
      mode: 'duel_end'
    });

    state.cachedRecordsBoard = null;
    state.cachedRankedBoards = { race: null, attack: null };
  }

  function armDuelTopOutSafetyFallback(delayMs = 4200) {
    clearTimeout(state.duel.topOutFallbackTimer);
    state.duel.topOutFallbackTimer = setTimeout(() => {
      state.duel.topOutFallbackTimer = null;
      if (!state.duel.active || state.posterMode === 'duel_end') return;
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
    onResetInputs?.();

    const durationMs = Math.max(1000, Date.now() - state.gameStartedAt);
    flushGameTelemetry(durationMs);
    recordAndSyncScore(durationMs);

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

  function startDuelMatch(msg) {
    lobby.closeLobbyOverlay(true);
    hidePoster();
    onResetInputs?.();

    clearTimeout(state.duel.syncTimer);
    clearTimeout(state.duel.topOutFallbackTimer);
    clearTimeout(state.duel.orphanCheckTimer);
    clearTimeout(state.duel.leaveConfirmTimer);

    const countdownMs = Math.max(0, Number(msg.countdownMs) || 0);
    const cleanRules = msg.rules === 'attack' ? 'attack' : 'race';
    const botDifficulty = msg.botDifficulty || state.selectedBotDifficulty || 'match';
    state.duel = {
      active: true,
      kind: msg.kind,
      rules: cleanRules,
      botDifficulty,
      code: msg.code,
      seed: msg.seed,
      countdownEndAt: performance.now() + countdownMs,
      waitingForOpponent: false,
      targetScore: null,
      opponentName: msg.opponent?.displayName || 'Соперник',
      opponentRank: msg.opponent?.rank || null,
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

    const myModeStats = getUserModeStats(net.user, cleanRules);
    const showRanksInHeader =
      msg.kind === 'ranked' || (msg.kind === 'bot' && botDifficulty === 'match');
    $('duel-your-name').textContent = showRanksInHeader
      ? `${net.user?.displayName || 'Вы'} · ${myModeStats.rank.short}`
      : net.user?.displayName || 'Вы';
    $('duel-opp-name').textContent =
      msg.kind === 'ranked' && msg.opponent?.rank?.short
        ? `${state.duel.opponentName} · ${msg.opponent.rank.short}`
        : state.duel.opponentName;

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

  $('btn-duel-leave')?.addEventListener('pointerdown', (e) => e.stopPropagation());
  $('btn-duel-leave')?.addEventListener('click', requestDuelForfeitOrConfirm);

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
            if (
              !state.duel.active ||
              state.duel.resumedOnCurrentSocket ||
              state.posterMode === 'duel_end'
            ) {
              return;
            }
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
        lobby.showHostedRoomPinState({
          code: msg.code,
          rules: msg.rules,
          expiresAt: msg.expiresAt
        });
        break;

      case 'room_rules_updated':
        if (state.lobbyMode === 'room_host' && state.hostedRoomCode === msg.code) {
          lobby.renderLobbyRulesSelector(true, msg.rules);
        }
        break;

      case 'room_resume':
        if (!state.duel.active) {
          lobby.showHostedRoomPinState({
            code: msg.code,
            rules: msg.rules,
            expiresAt: msg.expiresAt,
            peerName: msg.peerName
          });
        }
        break;

      case 'room_waiting_peer':
        lobby.showJoinedWaitingPeerState({
          code: msg.code,
          rules: msg.rules,
          expiresAt: msg.expiresAt,
          peerName: msg.peerName
        });
        break;

      case 'room_expired':
        lobby.handleRoomExpired(msg.message);
        break;

      case 'match_start':
        startDuelMatch(msg);
        break;

      case 'match_resume':
        state.duel.resumedOnCurrentSocket = true;
        clearTimeout(state.duel.orphanCheckTimer);
        if (state.duel.active && (state.duel.code === msg.code || msg.kind === 'bot')) {
          state.duel.code = msg.code;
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
        if (
          state.posterMode === 'duel_end' &&
          state.duel.kind === 'room' &&
          !state.duel.rematchSent
        ) {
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
        lobby.handleLobbyError(msg.message);
        break;

      default:
        break;
    }
  });

  return {
    applyGameLayoutMode,
    sendDuelState,
    isDuelInCountdown,
    updateDuelBoardOverlay,
    startDuelMatch,
    onDuelLocalTopOut,
    onDuelMatchEnd,
    requestDuelForfeitOrConfirm
  };
}
