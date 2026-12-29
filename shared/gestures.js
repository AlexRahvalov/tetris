export const DEFAULT_GESTURE_CONFIG = {
  tapMaxDistanceDp: 10,
  tapMaxDurationMs: 200,
  hardDropMinDistanceDp: 40,
  hardDropMinVelocityDpPerSec: 800,
  directionSwitchDp: 28,
  softDropHoldMs: 150,
  sensitivity: 1.0 // 1.0 => 1 finger cellWidth == 1 piece column shift
};

/**
 * Stateful single-finger touch gesture recognizer for mobile Tetris.
 * Decoupled from DOM so all edge cases can be deterministically unit-tested.
 */
export class GestureRecognizer {
  /**
   * @param {{
   *   config?: Partial<typeof DEFAULT_GESTURE_CONFIG>,
   *   isEnabled: () => boolean,
   *   getPieceId: () => number,
   *   getCellSize: () => { width: number, height: number },
   *   onMoveHorizontal: (dir: -1 | 1) => boolean,
   *   onRotate: () => void,
   *   onSoftDropStep: () => boolean,
   *   onSoftDropActive: (active: boolean) => void,
   *   onHardDrop: () => void,
   *   setTimer?: (fn: () => void, ms: number) => any,
   *   clearTimer?: (id: any) => void
   * }} hooks
   */
  constructor(hooks) {
    this.hooks = hooks;
    this.config = { ...DEFAULT_GESTURE_CONFIG, ...(hooks.config || {}) };
    this.setTimer = hooks.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = hooks.clearTimer || ((id) => clearTimeout(id));
    this.touch = null;
    this.softTimer = null;
  }

  updateConfig(partial) {
    Object.assign(this.config, partial);
  }

  _clearSoftTimer() {
    if (this.softTimer !== null) {
      this.clearTimer(this.softTimer);
      this.softTimer = null;
    }
  }

  _setSoftDrop(active) {
    if (!this.touch) return;
    if (this.touch.softDropActive === active) return;
    this.touch.softDropActive = active;
    this.hooks.onSoftDropActive(active);
  }

  /**
   * Cancels the current gesture completely (e.g. on pause or game end).
   */
  reset() {
    this._clearSoftTimer();
    if (this.touch && this.touch.softDropActive) {
      this.hooks.onSoftDropActive(false);
    }
    this.touch = null;
  }

  /**
   * Invalidates the active touch when the piece locks/spawns so the new piece
   * never reacts to a finger still held down from the previous piece.
   */
  invalidateForNewPiece() {
    if (!this.touch) return;
    this._clearSoftTimer();
    if (this.touch.softDropActive) {
      this.touch.softDropActive = false;
      this.hooks.onSoftDropActive(false);
    }
    this.touch.invalidated = true;
  }

  _checkPieceStillSame() {
    if (!this.touch || this.touch.invalidated) return false;
    if (!this.hooks.isEnabled()) {
      this.invalidateForNewPiece();
      return false;
    }
    if (this.hooks.getPieceId() !== this.touch.pieceId) {
      this.invalidateForNewPiece();
      return false;
    }
    return true;
  }

  _enterSoftDropMode(nowY) {
    if (!this._checkPieceStillSame()) return;
    const t = this.touch;
    if (t.verticalMode === 'soft') return;
    this._clearSoftTimer();
    t.verticalMode = 'soft';
    t.didAction = true;
    t.anchorY = nowY;
    // Perform one immediate step for crisp feedback, then maintain continuous soft drop while held
    this.hooks.onSoftDropStep();
    if (this._checkPieceStillSame()) {
      this._setSoftDrop(true);
    }
  }

  pointerDown({ pointerId, x, y, time }) {
    // Only the first finger is tracked; ignore secondary fingers
    if (this.touch !== null) return false;
    if (!this.hooks.isEnabled()) return false;

    this.touch = {
      pointerId,
      pieceId: this.hooks.getPieceId(),
      startX: x,
      startY: y,
      lastX: x,
      lastY: y,
      lastTime: time,
      startTime: time,
      anchorX: x,
      anchorY: y,
      turnOriginX: x,
      turnOriginY: y,
      maxDistance: 0,
      axis: null, // 'x' | 'y' | null
      verticalMode: null, // 'pending' | 'soft' | null
      hadHorizontalMove: false,
      didAction: false,
      softDropActive: false,
      invalidated: false,
      samples: [{ x, y, time }]
    };
    return true;
  }

  pointerMove({ pointerId, x, y, time }) {
    const t = this.touch;
    if (!t || t.pointerId !== pointerId) return;
    if (!this._checkPieceStillSame()) return;

    const totalDx = x - t.startX;
    const totalDy = y - t.startY;
    const distFromStart = Math.hypot(totalDx, totalDy);
    if (distFromStart > t.maxDistance) {
      t.maxDistance = distFromStart;
    }

    t.samples.push({ x, y, time });
    while (t.samples.length > 8 && time - t.samples[0].time > 100) {
      t.samples.shift();
    }

    const { width: rawCellW, height: rawCellH } = this.hooks.getCellSize();
    const sens = Math.max(0.5, Math.min(2.0, Number(this.config.sensitivity) || 1.0));
    const stepX = Math.max(12, rawCellW / sens);
    const stepY = Math.max(12, rawCellH);

    // 1. Initial axis classification once finger leaves tap slop (10 dp)
    if (t.axis === null) {
      if (distFromStart <= this.config.tapMaxDistanceDp) {
        t.lastX = x;
        t.lastY = y;
        t.lastTime = time;
        return;
      }

      // Angle <= ~50 deg from horizontal -> horizontal; steeper -> vertical
      const isHorizontal = Math.abs(totalDx) * 1.19 >= Math.abs(totalDy);
      if (isHorizontal) {
        t.axis = 'x';
        t.hadHorizontalMove = true; // Permanently blocks Hard Drop for this touch
        t.anchorX = t.startX;
        t.turnOriginX = x;
        t.turnOriginY = y;
      } else {
        t.axis = 'y';
        t.anchorY = t.startY;
        t.turnOriginX = x;
        t.turnOriginY = y;

        if (totalDy > 0) {
          // Determine whether this downward motion is a calm drag (Soft Drop) or potential fast swipe (Hard Drop)
          const velocity = this._computeDownwardVelocity(t, y, time);
          const fastThreshold = this.config.hardDropMinVelocityDpPerSec * 0.75;
          if (t.hadHorizontalMove || velocity < fastThreshold || time - t.startTime >= this.config.softDropHoldMs) {
            this._enterSoftDropMode(y);
          } else {
            t.verticalMode = 'pending';
            this._clearSoftTimer();
            this.softTimer = this.setTimer(() => {
              if (this.touch === t && t.axis === 'y' && t.verticalMode === 'pending') {
                this._enterSoftDropMode(t.lastY);
              }
            }, this.config.softDropHoldMs);
          }
        }
      }
    } else if (t.axis === 'x') {
      // Check for explicit ~90° turn straight downward into Soft Drop (Hard Drop stays forbidden!)
      const turnDx = x - t.turnOriginX;
      const turnDy = y - t.turnOriginY;
      if (turnDy >= this.config.directionSwitchDp && turnDy >= Math.abs(turnDx) * 2.4) {
        t.axis = 'y';
        t.turnOriginX = x;
        t.turnOriginY = y;
        this._enterSoftDropMode(y);
      } else if (Math.abs(x - t.lastX) > Math.abs(y - t.lastY)) {
        // Keep refreshing turn origin while actively moving horizontally
        t.turnOriginX = x;
        t.turnOriginY = y;
      }
    } else if (t.axis === 'y') {
      // Check for explicit ~90° turn sideways out of Soft Drop
      const turnDx = x - t.turnOriginX;
      const turnDy = y - t.turnOriginY;
      if (
        t.verticalMode === 'soft' &&
        Math.abs(turnDx) >= this.config.directionSwitchDp &&
        Math.abs(turnDx) >= Math.abs(turnDy) * 2.4
      ) {
        this._setSoftDrop(false);
        t.axis = 'x';
        t.verticalMode = null;
        t.hadHorizontalMove = true;
        t.anchorX = t.turnOriginX;
        t.turnOriginX = x;
        t.turnOriginY = y;
      } else if (Math.abs(y - t.lastY) > Math.abs(x - t.lastX)) {
        t.turnOriginX = x;
        t.turnOriginY = y;
      }
    }

    // 2. Execute movement along the locked axis
    if (t.axis === 'x') {
      while (Math.abs(x - t.anchorX) >= stepX) {
        if (!this._checkPieceStillSame()) return;
        const dir = x > t.anchorX ? 1 : -1;
        t.hadHorizontalMove = true;
        t.didAction = true;
        const moved = this.hooks.onMoveHorizontal(dir);
        if (moved) {
          t.anchorX += dir * stepX;
        } else {
          // Blocked by wall or stack: clamp anchor so reversing direction responds immediately
          t.anchorX = x - dir * (stepX * 0.25);
          break;
        }
      }
    } else if (t.axis === 'y') {
      if (t.verticalMode === 'pending' && totalDy > 0) {
        const velocity = this._computeDownwardVelocity(t, y, time);
        if (
          time - t.startTime >= this.config.softDropHoldMs ||
          velocity < this.config.hardDropMinVelocityDpPerSec * 0.65
        ) {
          this._enterSoftDropMode(y);
        }
      } else if (t.verticalMode === 'soft') {
        while (y - t.anchorY >= stepY) {
          if (!this._checkPieceStillSame()) return;
          const stepped = this.hooks.onSoftDropStep();
          t.anchorY += stepY;
          if (!stepped) {
            t.anchorY = y;
            break;
          }
        }
      }
    }

    t.lastX = x;
    t.lastY = y;
    t.lastTime = time;
  }

  pointerUp({ pointerId, x, y, time }) {
    const t = this.touch;
    if (!t || t.pointerId !== pointerId) return;
    this._clearSoftTimer();

    const wasInvalidated = t.invalidated || !this._checkPieceStillSame();
    if (t.softDropActive) {
      this._setSoftDrop(false);
    }

    const totalDx = x - t.startX;
    const totalDy = y - t.startY;
    const dist = Math.max(t.maxDistance, Math.hypot(totalDx, totalDy));
    const duration = Math.max(1, time - t.startTime);

    this.touch = null;
    if (wasInvalidated) return;

    // Tap -> Rotate clockwise (strictly short & stationary, no prior action)
    if (
      !t.didAction &&
      t.axis === null &&
      dist <= this.config.tapMaxDistanceDp &&
      duration <= this.config.tapMaxDurationMs
    ) {
      this.hooks.onRotate();
      return;
    }

    // Fast downward swipe -> Hard Drop (strictly vertical, never after horizontal shift or soft drop)
    if (
      t.axis === 'y' &&
      !t.hadHorizontalMove &&
      !t.didAction &&
      t.verticalMode !== 'soft' &&
      totalDy >= this.config.hardDropMinDistanceDp &&
      totalDy > Math.abs(totalDx) * 1.4
    ) {
      const overallVel = (totalDy / duration) * 1000;
      const recentVel = this._computeDownwardVelocity(t, y, time);
      const vel = Math.max(overallVel, recentVel);
      if (vel >= this.config.hardDropMinVelocityDpPerSec) {
        this.hooks.onHardDrop();
      }
    }
  }

  pointerCancel({ pointerId }) {
    if (!this.touch || this.touch.pointerId !== pointerId) return;
    this.reset();
  }

  _computeDownwardVelocity(t, currentY, currentTime) {
    const first = t.samples[0] || { y: t.startY, time: t.startTime };
    const dt = currentTime - first.time;
    const dy = currentY - first.y;
    if (dt <= 0) return dy > 0 ? 1000 : 0;
    return (dy / dt) * 1000;
  }
}
