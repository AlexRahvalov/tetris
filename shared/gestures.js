export const DEFAULT_GESTURE_CONFIG = {
  tapMaxDistanceDp: 13,
  tapMaxPathDp: 18,
  tapMaxDurationMs: 235,
  minHorizontalStepDp: 25,
  maxBaseHorizontalStepDp: 29,
  firstHorizontalStepRatio: 0.78,
  horizontalSettleMs: 75,
  hardDropMinDistanceDp: 38,
  hardDropMinVelocityDpPerSec: 500,
  hardDropMaxDurationMs: 260,
  holdSwipeUpEnabled: true,
  holdSwipeMinDistanceDp: 34,
  directionSwitchDp: 24,
  softDropMinDistanceDp: 20,
  softDropHoldMs: 155,
  sensitivity: 1.0 // 1.0 => natural ~25-28dp 1:1 finger-to-cell step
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

  _schedulePendingSoftCheck(t, delayMs) {
    this._clearSoftTimer();
    this.softTimer = this.setTimer(() => {
      if (this.touch !== t || t.axis !== 'y' || t.verticalMode !== 'pending') return;
      const nowTime = t.lastTime + delayMs;
      const elapsed = nowTime - t.startTime;
      const maxDur = this.config.hardDropMaxDurationMs ?? 260;
      const minSoftDy = this.config.softDropMinDistanceDp ?? 20;
      const totalDy = t.lastY - t.startY;
      const recentVel = this._computeDownwardVelocity(t, t.lastY, t.lastTime);

      // Only enter Soft Drop if the finger actually moved meaningfully downward;
      // a tiny downward rest while aiming must never send the piece plummeting at 6x speed.
      if (totalDy < minSoftDy) {
        return;
      }

      // If finger stopped/slowed down OR exceeded maximum flick duration while still held -> Soft Drop
      if (
        elapsed >= maxDur ||
        recentVel < this.config.hardDropMinVelocityDpPerSec * 0.85
      ) {
        this._enterSoftDropMode(t.lastY);
      } else {
        // Finger is still actively flying downward in a long fast swipe; re-check at maxDur
        this._schedulePendingSoftCheck(t, Math.max(25, maxDur - elapsed));
      }
    }, Math.max(20, delayMs));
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
      pathDistance: 0,
      axis: null, // 'x' | 'y' | null
      verticalMode: null, // 'pending' | 'soft' | null
      horizontalSteps: 0,
      lastHorizDir: 0,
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
    t.pathDistance += Math.hypot(x - t.lastX, y - t.lastY);

    t.samples.push({ x, y, time });
    // Maintain a crisp 75ms sliding window so release flick speed isn't diluted by initial touch rest
    while (t.samples.length > 2 && time - t.samples[1].time > 75) {
      t.samples.shift();
    }

    const { width: rawCellW, height: rawCellH } = this.hooks.getCellSize();
    const sens = Math.max(0.5, Math.min(2.2, Number(this.config.sensitivity) || 1.0));
    const minStepDp = this.config.minHorizontalStepDp ?? 25;
    const maxBaseDp = this.config.maxBaseHorizontalStepDp ?? 29;
    const baseHorizDp = Math.min(maxBaseDp, Math.max(minStepDp, rawCellW));
    const stepX = Math.max(15, baseHorizDp / sens);
    const firstStepX = Math.max(15, stepX * (this.config.firstHorizontalStepRatio ?? 0.78));
    const stepY = Math.max(12, rawCellH);
    const minSoftDy = this.config.softDropMinDistanceDp ?? 20;

    // 1. Initial axis classification once finger leaves tap slop (13 dp)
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
          const elapsed = time - t.startTime;
          if ((t.hadHorizontalMove || elapsed >= this.config.softDropHoldMs) && totalDy >= minSoftDy) {
            this._enterSoftDropMode(y);
          } else {
            // Do NOT prematurely lock into soft drop on the first few accelerating pixels;
            // allow either a downward flick OR a curved horizontal sweep to develop cleanly.
            t.verticalMode = 'pending';
            this._schedulePendingSoftCheck(t, Math.max(25, this.config.softDropHoldMs - elapsed));
          }
        } else if (totalDy < 0) {
          t.verticalMode = 'up';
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
      const turnDx = x - t.turnOriginX;
      const turnDy = y - t.turnOriginY;
      // Rescue curved one-handed thumb sweeps that dipped slightly downward/upward in the first ~13dp
      // before sweeping sideways: immediately reclassify as horizontal!
      if (
        (t.verticalMode === 'pending' || (t.verticalMode === 'up' && !t.didAction)) &&
        Math.abs(totalDx) >= 16 &&
        Math.abs(totalDx) >= Math.abs(totalDy) * 1.05
      ) {
        this._clearSoftTimer();
        t.axis = 'x';
        t.verticalMode = null;
        t.hadHorizontalMove = true;
        t.anchorX = t.startX;
        t.turnOriginX = x;
        t.turnOriginY = y;
      } else if (
        (t.verticalMode === 'soft' || t.verticalMode === 'pending') &&
        Math.abs(turnDx) >= this.config.directionSwitchDp &&
        Math.abs(turnDx) >= Math.abs(turnDy) * 2.2
      ) {
        // Explicit ~90° turn sideways out of vertical / Soft Drop
        this._clearSoftTimer();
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
      // If finger paused cleanly in place (>= 75ms with tiny movement), settle anchorX
      // so lifting the thumb off glass never fires a phantom extra cell shift.
      const frameDt = time - t.lastTime;
      const frameDx = Math.abs(x - t.lastX);
      const settleMs = this.config.horizontalSettleMs ?? 75;
      if (t.horizontalSteps > 0 && frameDt >= settleMs && frameDx <= 5) {
        t.anchorX = x;
      }

      // If user reverses horizontal direction after moving, re-anchor near the turn peak
      // so a 1-cell correction back doesn't feel sluggish or rubber-banded.
      const moveDelta = x - t.lastX;
      if (t.lastHorizDir !== 0 && Math.abs(moveDelta) > 1.5) {
        const curDir = moveDelta > 0 ? 1 : -1;
        if (curDir !== t.lastHorizDir) {
          if (t.lastHorizDir > 0 && x < t.anchorX) {
            // already behind anchor
          } else if (t.lastHorizDir > 0 && t.lastX > t.anchorX) {
            t.anchorX = t.lastX;
            t.lastHorizDir = curDir;
          } else if (t.lastHorizDir < 0 && t.lastX < t.anchorX) {
            t.anchorX = t.lastX;
            t.lastHorizDir = curDir;
          }
        }
      }

      while (true) {
        const requiredStep = t.horizontalSteps === 0 ? firstStepX : stepX;
        if (Math.abs(x - t.anchorX) < requiredStep) break;
        if (!this._checkPieceStillSame()) return;

        const dir = x > t.anchorX ? 1 : -1;
        t.hadHorizontalMove = true;
        t.didAction = true;
        t.lastHorizDir = dir;
        const moved = this.hooks.onMoveHorizontal(dir);
        if (moved) {
          t.anchorX += dir * requiredStep;
          t.horizontalSteps++;
        } else {
          // Blocked by wall or stack: clamp anchor so reversing direction responds immediately
          t.anchorX = x - dir * (stepX * 0.25);
          break;
        }
      }
    } else if (t.axis === 'y') {
      if (t.verticalMode === 'pending' && totalDy > 0) {
        const elapsed = time - t.startTime;
        const maxDur = this.config.hardDropMaxDurationMs ?? 260;
        const recentVel = this._computeDownwardVelocity(t, y, time);
        if (
          totalDy >= minSoftDy &&
          (elapsed >= maxDur ||
            (elapsed >= this.config.softDropHoldMs &&
              recentVel < this.config.hardDropMinVelocityDpPerSec * 0.85) ||
            y < t.lastY - 6)
        ) {
          this._enterSoftDropMode(y);
        }
      } else if (
        t.verticalMode === 'up' &&
        !t.didAction &&
        !t.hadHorizontalMove &&
        this.config.holdSwipeUpEnabled !== false &&
        typeof this.hooks.onHold === 'function'
      ) {
        const minHoldUp = this.config.holdSwipeMinDistanceDp ?? 34;
        if (-totalDy >= minHoldUp && Math.abs(totalDy) >= Math.abs(totalDx) * 1.35) {
          t.didAction = true;
          this.hooks.onHold();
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
    const stepPath = Math.hypot(x - t.lastX, y - t.lastY);
    const totalPath = t.pathDistance + stepPath;
    const dist = Math.max(t.maxDistance, Math.hypot(totalDx, totalDy));
    const duration = Math.max(1, time - t.startTime);
    const maxPath = this.config.tapMaxPathDp ?? this.config.tapMaxDistanceDp + 5;

    this.touch = null;
    if (wasInvalidated) return;

    // Tap -> Rotate clockwise (forgiving to slight one-way thumb roll up to 13dp, rejects back-and-forth jitter)
    if (
      !t.didAction &&
      t.axis === null &&
      dist <= this.config.tapMaxDistanceDp &&
      totalPath <= maxPath &&
      duration <= this.config.tapMaxDurationMs
    ) {
      this.hooks.onRotate();
      return;
    }

    // Downward swipe / flick -> Hard Drop (strictly vertical, never after horizontal shift or soft drop)
    if (
      t.axis === 'y' &&
      !t.hadHorizontalMove &&
      !t.didAction &&
      t.verticalMode !== 'soft' &&
      totalDy >= this.config.hardDropMinDistanceDp &&
      totalDy > Math.abs(totalDx) * 1.35
    ) {
      const overallVel = (totalDy / duration) * 1000;
      const recentVel = this._computeDownwardVelocity(t, y, time);
      const vel = Math.max(overallVel, recentVel);
      if (vel >= this.config.hardDropMinVelocityDpPerSec) {
        this.hooks.onHardDrop();
      }
      return;
    }

    // Fast single-frame upward swipe -> Hold piece (if not already fired during pointerMove)
    if (
      t.axis === 'y' &&
      t.verticalMode === 'up' &&
      !t.hadHorizontalMove &&
      !t.didAction &&
      this.config.holdSwipeUpEnabled !== false &&
      typeof this.hooks.onHold === 'function' &&
      -totalDy >= (this.config.holdSwipeMinDistanceDp ?? 34) &&
      Math.abs(totalDy) >= Math.abs(totalDx) * 1.35
    ) {
      this.hooks.onHold();
    }
  }

  pointerCancel({ pointerId }) {
    if (!this.touch || this.touch.pointerId !== pointerId) return;
    this.reset();
  }

  _computeDownwardVelocity(t, currentY, currentTime) {
    let bestVel = 0;
    for (let i = 0; i < t.samples.length; i++) {
      const s = t.samples[i];
      const dt = currentTime - s.time;
      const dy = currentY - s.y;
      if (dt >= 20) {
        const v = (dy / dt) * 1000;
        if (v > bestVel) bestVel = v;
      }
    }
    if (bestVel > 0) return bestVel;
    const first = t.samples[0] || { y: t.startY, time: t.startTime };
    const dt = currentTime - first.time;
    const dy = currentY - first.y;
    if (dt <= 0) return dy > 0 ? 1000 : 0;
    return (dy / dt) * 1000;
  }
}
