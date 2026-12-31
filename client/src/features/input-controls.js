import { BOARD_HEIGHT, BOARD_WIDTH } from '@shared/tetris-core.js';
import { DEFAULT_GESTURE_CONFIG, GestureRecognizer } from '@shared/gestures.js';
import { KeyboardController, resolveActionForKeyCode } from '@shared/keybindings.js';
import { HARD_DROP_PRESETS } from '../state/settings-store.js';
import { $ } from '../ui/dom.js';

export function createInputControls({
  state,
  settings,
  engine,
  telemetry,
  vibrate,
  highlightGesture,
  isDuelInCountdown,
  performAction,
  getBoardRect,
  closeBottomSheet,
  handleSettingsKeydownIntercept,
  requestDuelForfeitOrConfirm,
  pauseGame,
  resumeGame
}) {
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

  // --- Touch Gestures on Whole Play Area (GestureRecognizer) ---
  const gameScreen = $('screen-game');

  const gestures = new GestureRecognizer({
    isEnabled: () =>
      state.running && !state.paused && !engine.gameOver && !isDuelInCountdown(),
    getPieceId: () => engine.pieceSeq,
    getCellSize: () => {
      const rect = getBoardRect();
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
    if (handleSettingsKeydownIntercept(e)) {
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

  return {
    gestures,
    keyboardController,
    syncGestureConfig,
    resetAll() {
      gestures.reset();
      keyboardController.reset();
    },
    resetKeyboard() {
      keyboardController.reset();
    },
    invalidatePiece() {
      gestures.invalidateForNewPiece();
    }
  };
}
