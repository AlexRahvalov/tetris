export const BOARD_WIDTH = 10;
export const BOARD_HEIGHT = 20;

export const PIECE_TYPES = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];
export const GARBAGE_CELL = 'G';

export const PIECE_COLORS = {
  I: '#0a9fc4',
  O: '#f5b800',
  T: '#7b36c9',
  S: '#178a45',
  Z: '#d9291c',
  J: '#1d3fd6',
  L: '#f27a12',
  G: '#8f8878'
};

// Piece matrices in spawn orientation (rotation 0)
export const SHAPES = {
  I: [
    [0, 0, 0, 0],
    [1, 1, 1, 1],
    [0, 0, 0, 0],
    [0, 0, 0, 0]
  ],
  O: [
    [1, 1],
    [1, 1]
  ],
  T: [
    [0, 1, 0],
    [1, 1, 1],
    [0, 0, 0]
  ],
  S: [
    [0, 1, 1],
    [1, 1, 0],
    [0, 0, 0]
  ],
  Z: [
    [1, 1, 0],
    [0, 1, 1],
    [0, 0, 0]
  ],
  J: [
    [1, 0, 0],
    [1, 1, 1],
    [0, 0, 0]
  ],
  L: [
    [0, 0, 1],
    [1, 1, 1],
    [0, 0, 0]
  ]
};

// Standard SRS wall-kick offsets (dx, dy where +y is down)
const JLSTZ_KICKS = {
  '0>1': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
  '1>0': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  '1>2': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  '2>1': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
  '2>3': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
  '3>2': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  '3>0': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
  '0>3': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]]
};

const I_KICKS = {
  '0>1': [[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]],
  '1>0': [[0, 0], [2, 0], [-1, 0], [2, -1], [-1, 2]],
  '1>2': [[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]],
  '2>1': [[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]],
  '2>3': [[0, 0], [2, 0], [-1, 0], [2, -1], [-1, 2]],
  '3>2': [[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]],
  '3>0': [[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]],
  '0>3': [[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]]
};

// Classic Nintendo line scoring: 40 / 100 / 300 / 1200 * (level + 1)
// Guideline drop scoring: Soft Drop = +1 pt/cell, Hard Drop = +2 pts/cell
// Guideline 1v1 garbage attack table: 1->0, 2->1, 3->2, 4->4 rows + Combo streak bonus
export const LINE_CLEAR_POINTS = [0, 40, 100, 300, 1200];
export const GARBAGE_SENT_TABLE = [0, 0, 1, 2, 4];
export const COMBO_GARBAGE_TABLE = [0, 1, 1, 2, 2, 3, 3, 4];
export const MAX_PENDING_GARBAGE = 16;
export const MAX_GARBAGE_INSERT_PER_LOCK = 6;
export const HARD_DROP_POINTS_PER_CELL = 2;
export const LOCK_DELAY_MS = 450;
export const MAX_LOCK_RESETS = 8;
export const MAX_GROUNDED_MS = 1600;

export function calculateGarbageSent(linesCleared) {
  const ln = Math.max(0, Math.floor(Number(linesCleared) || 0));
  if (ln <= 0) return 0;
  return GARBAGE_SENT_TABLE[Math.min(4, ln)] || 0;
}

export function calculateComboGarbage(comboIndex) {
  const c = Math.floor(Number(comboIndex) || 0);
  if (c <= 0) return 0;
  return COMBO_GARBAGE_TABLE[Math.min(COMBO_GARBAGE_TABLE.length - 1, c)] || 0;
}

export function calculateComboScore(comboIndex, level = 0) {
  const c = Math.floor(Number(comboIndex) || 0);
  if (c <= 0) return 0;
  return 50 * c * (Math.max(0, Math.floor(Number(level) || 0)) + 1);
}

/**
 * Computes generous mathematical upper bound of legitimate score for a given number of cleared lines.
 */
export function computeMaxPlausibleScore(totalLines) {
  const ln = Math.max(0, Math.min(20_000, Math.floor(Number(totalLines) || 0)));
  let maxScore = 2400; // max drop points on initial stack before any line clears
  let remaining = ln;
  let lv = 0;
  while (remaining > 0) {
    const chunk = Math.min(10, remaining);
    // Max line + combo streak + drop score margin per cleared line
    maxScore += chunk * (650 * (lv + 1) + 160);
    remaining -= chunk;
    lv++;
  }
  return maxScore;
}

export function createRng(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createEmptyBoard() {
  return Array.from({ length: BOARD_HEIGHT }, () => Array(BOARD_WIDTH).fill(null));
}

export function rotateMatrix(matrix, dir = 1) {
  const n = matrix.length;
  const out = Array.from({ length: n }, () => Array(n).fill(0));
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (dir === 1) {
        out[x][n - 1 - y] = matrix[y][x];
      } else {
        out[n - 1 - x][y] = matrix[y][x];
      }
    }
  }
  return out;
}

export function getRotatedShape(type, rot = 0) {
  const base = SHAPES[type];
  if (!base) return [];
  let matrix = base.map((row) => [...row]);
  if (type === 'O') return matrix;
  const steps = ((Math.floor(Number(rot) || 0) % 4) + 4) % 4;
  for (let i = 0; i < steps; i++) {
    matrix = rotateMatrix(matrix, 1);
  }
  return matrix;
}

function getMinFilledY(matrix) {
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix[y].length; x++) {
      if (matrix[y][x]) return y;
    }
  }
  return 0;
}

function normalizeQueueEntry(item) {
  if (typeof item === 'string' && PIECE_TYPES.includes(item)) {
    return { type: item, rot: 0 };
  }
  if (item && typeof item === 'object' && PIECE_TYPES.includes(item.type)) {
    const rot = item.type === 'O' ? 0 : ((Math.floor(Number(item.rot) || 0) % 4) + 4) % 4;
    return { type: item.type, rot };
  }
  return null;
}

/**
 * Starts at 800ms on level 0 and speeds up by 15% per level, capped at 50ms.
 */
export function getDropIntervalMs(level) {
  return Math.max(50, Math.round(800 * Math.pow(0.85, Math.max(0, level))));
}

export function calculateLineScore(linesCleared, level) {
  if (linesCleared <= 0) return 0;
  const base = LINE_CLEAR_POINTS[linesCleared] || 1200;
  return base * (Math.max(0, level) + 1);
}

export class TetrisEngine {
  /**
   * @param {{ seed?: number }} options
   */
  constructor(options = {}) {
    this.seed = (options.seed ?? Date.now()) >>> 0;
    this.reset(this.seed);
  }

  reset(seed = Date.now()) {
    this.seed = seed >>> 0;
    this.rng = createRng(this.seed);

    this.board = createEmptyBoard();
    this.queue = [];
    this.bag = [];
    this.lastBagPiece = null;
    this.lastLockedType = null;

    this.current = null;
    this.holdPiece = null;
    this.holdUsed = false;
    this.pieceSeq = 0;

    this.score = 0;
    this.lines = 0;
    this.level = 0;
    this.combo = -1;
    this.pendingGarbage = [];
    this.gameOver = false;
    this.lastEvent = null;

    this.gravityAcc = 0;
    this.lockTimer = 0;
    this.lockResets = 0;
    this.groundedMs = 0;
    this.lowestY = -2;

    this._ensureQueue();
    this.spawnNext();
  }

  _refillBag() {
    const types = [...PIECE_TYPES];
    for (let i = types.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [types[i], types[j]] = [types[j], types[i]];
    }
    // Prevent two identical pieces in a row at 7-bag seams
    if (this.lastBagPiece !== null && types[0] === this.lastBagPiece) {
      const swapIdx = 1 + Math.floor(this.rng() * (types.length - 1));
      [types[0], types[swapIdx]] = [types[swapIdx], types[0]];
    }
    this.lastBagPiece = types[types.length - 1];
    const entries = types.map((type) => {
      const rawRot = Math.floor(this.rng() * 4);
      return {
        type,
        rot: type === 'O' ? 0 : rawRot
      };
    });
    this.bag.push(...entries);
  }

  _ensureQueue(minSize = 7) {
    while (this.queue.length < minSize) {
      if (this.bag.length === 0) this._refillBag();
      this.queue.push(this.bag.shift());
    }
  }

  _resetLockState(initialY) {
    this.gravityAcc = 0;
    this.lockTimer = 0;
    this.lockResets = 0;
    this.groundedMs = 0;
    this.lowestY = initialY;
  }

  _onPieceMovedOrRotated(movedDown = false) {
    if (!this.current) return;
    if (movedDown && this.current.y > this.lowestY) {
      this.lowestY = this.current.y;
      this.lockTimer = 0;
      this.lockResets = 0;
      this.groundedMs = 0;
      return;
    }
    if (this.lockTimer > 0 && this.lockResets < MAX_LOCK_RESETS && this.groundedMs < MAX_GROUNDED_MS) {
      this.lockTimer = 0;
      this.lockResets++;
    }
  }

  _spawnPiece(entry) {
    const normalized = normalizeQueueEntry(entry);
    if (!normalized) return false;
    const { type, rot } = normalized;
    const matrix = getRotatedShape(type, rot);
    const x = Math.floor((BOARD_WIDTH - matrix[0].length) / 2);
    // Align top-most occupied row of the rotated piece with row 0 of the 10x20 field
    const y = -getMinFilledY(matrix);
    const piece = { type, matrix, x, y, rot, spawnRot: rot };

    if (this._collides(piece.matrix, piece.x, piece.y)) {
      this.current = piece;
      this.gameOver = true;
      this.lastEvent = { type: 'gameover' };
      return false;
    }

    this.current = piece;
    this.pieceSeq++;
    this._resetLockState(y);
    return true;
  }

  spawnNext(avoidType = this.lastLockedType) {
    this._ensureQueue();
    let idx = 0;
    if (avoidType) {
      const altIdx = this.queue.findIndex((item) => item.type !== avoidType);
      if (altIdx > 0) idx = altIdx;
    }
    const [nextEntry] = this.queue.splice(idx, 1);
    this._ensureQueue();
    return this._spawnPiece(nextEntry);
  }

  getNextPiece() {
    const next = this.queue[0];
    return next ? { type: next.type, rot: next.rot } : null;
  }

  getHoldPiece() {
    return this.holdPiece ? { type: this.holdPiece.type, rot: this.holdPiece.rot } : null;
  }

  canHold() {
    return Boolean(!this.gameOver && this.current && !this.holdUsed);
  }

  /**
   * Swaps active piece with the Hold pocket (at most once per locked piece).
   */
  hold() {
    if (!this.canHold()) return false;
    const outgoing = {
      type: this.current.type,
      rot:
        typeof this.current.spawnRot === 'number'
          ? this.current.spawnRot
          : this.current.type === 'O'
            ? 0
            : this.current.rot
    };
    const prevHeld = this.holdPiece;
    this.holdPiece = outgoing;
    this.holdUsed = true;

    if (prevHeld) {
      this._spawnPiece(prevHeld);
    } else {
      // Pull exact next piece shown in Next preview
      this.spawnNext(null);
    }
    if (!this.gameOver) {
      this.lastEvent = { type: 'hold', held: outgoing.type };
    }
    return true;
  }

  getPendingGarbageCount() {
    let total = 0;
    for (const pkt of this.pendingGarbage) {
      total += pkt.lines;
    }
    return total;
  }

  enqueueGarbage(lines, holeCol = null) {
    const cleanLines = Math.max(0, Math.floor(Number(lines) || 0));
    if (cleanLines <= 0 || this.gameOver) return 0;
    const roomLeft = Math.max(0, MAX_PENDING_GARBAGE - this.getPendingGarbageCount());
    const toAdd = Math.min(cleanLines, roomLeft);
    if (toAdd <= 0) return 0;

    const hole =
      holeCol !== null && holeCol !== undefined && Number.isFinite(Number(holeCol))
        ? Math.max(0, Math.min(BOARD_WIDTH - 1, Math.floor(Number(holeCol))))
        : Math.floor(this.rng() * BOARD_WIDTH);
    this.pendingGarbage.push({ lines: toAdd, hole });
    return toAdd;
  }

  _cancelPendingGarbage(attackPower) {
    let remaining = Math.max(0, Math.floor(Number(attackPower) || 0));
    let cancelled = 0;
    while (remaining > 0 && this.pendingGarbage.length > 0) {
      const front = this.pendingGarbage[0];
      const take = Math.min(remaining, front.lines);
      front.lines -= take;
      remaining -= take;
      cancelled += take;
      if (front.lines <= 0) {
        this.pendingGarbage.shift();
      }
    }
    return { cancelled, remaining };
  }

  _injectPendingGarbage(maxRows = MAX_GARBAGE_INSERT_PER_LOCK) {
    let budget = Math.max(0, Math.floor(Number(maxRows) || 0));
    const rowsToPush = [];
    while (budget > 0 && this.pendingGarbage.length > 0) {
      const front = this.pendingGarbage[0];
      const take = Math.min(budget, front.lines);
      for (let i = 0; i < take; i++) {
        const row = Array(BOARD_WIDTH).fill(GARBAGE_CELL);
        row[front.hole] = null;
        rowsToPush.push(row);
      }
      front.lines -= take;
      budget -= take;
      if (front.lines <= 0) {
        this.pendingGarbage.shift();
      }
    }

    const inserted = rowsToPush.length;
    if (inserted === 0) {
      return { inserted: 0, pushedOutTop: false };
    }

    let pushedOutTop = false;
    for (let y = 0; y < Math.min(inserted, BOARD_HEIGHT); y++) {
      if (this.board[y].some((cell) => cell !== null)) {
        pushedOutTop = true;
        break;
      }
    }

    this.board = [...this.board.slice(inserted), ...rowsToPush].slice(-BOARD_HEIGHT);
    return { inserted, pushedOutTop };
  }

  _collides(matrix, px, py) {
    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        const bx = px + x;
        const by = py + y;
        if (bx < 0 || bx >= BOARD_WIDTH || by >= BOARD_HEIGHT) {
          return true;
        }
        if (by >= 0 && this.board[by][bx] !== null) {
          return true;
        }
      }
    }
    return false;
  }

  isGrounded() {
    if (this.gameOver || !this.current) return false;
    return this._collides(this.current.matrix, this.current.x, this.current.y + 1);
  }

  move(dx, dy = 0) {
    if (this.gameOver || !this.current) return false;
    const nx = this.current.x + dx;
    const ny = this.current.y + dy;
    if (!this._collides(this.current.matrix, nx, ny)) {
      this.current.x = nx;
      this.current.y = ny;
      this._onPieceMovedOrRotated(dy > 0);
      return true;
    }
    return false;
  }

  /**
   * Soft drop by 1 cell: awards +1 point if moved down.
   */
  softDropStep() {
    if (this.move(0, 1)) {
      this.score += 1;
      this.gravityAcc = 0;
      return true;
    }
    return false;
  }

  rotate(dir = 1) {
    if (this.gameOver || !this.current) return false;
    if (this.current.type === 'O') {
      return true;
    }

    const fromRot = this.current.rot;
    const toRot = (fromRot + (dir === 1 ? 1 : 3)) % 4;
    const rotated = rotateMatrix(this.current.matrix, dir);
    const rotMinY = getMinFilledY(rotated);
    const kickTable = this.current.type === 'I' ? I_KICKS : JLSTZ_KICKS;
    const kicks = kickTable[`${fromRot}>${toRot}`] || [[0, 0]];

    for (const [kx, ky] of kicks) {
      const nx = this.current.x + kx;
      // Keep rotated blocks inside the visible top border (row >= 0) when rotating right at spawn
      const ny = Math.max(this.current.y + ky, -rotMinY);
      if (!this._collides(rotated, nx, ny)) {
        const movedDown = ny > this.current.y;
        this.current.matrix = rotated;
        this.current.x = nx;
        this.current.y = ny;
        this.current.rot = toRot;
        this._onPieceMovedOrRotated(movedDown);
        return true;
      }
    }
    return false;
  }

  getGhostY() {
    if (!this.current) return 0;
    let gy = this.current.y;
    while (!this._collides(this.current.matrix, this.current.x, gy + 1)) {
      gy++;
    }
    return gy;
  }

  /**
   * Hard drop: drops immediately to bottom and awards +2 points per dropped cell.
   */
  hardDrop() {
    if (this.gameOver || !this.current) {
      return {
        dropped: 0,
        dropPoints: 0,
        trail: null,
        linesCleared: 0,
        pointsGained: 0,
        combo: 0,
        comboGarbage: 0,
        clearedRows: [],
        rowDropOffsets: null,
        garbageCancelled: 0,
        garbageSent: 0,
        garbageInserted: 0,
        pendingGarbage: this.getPendingGarbageCount(),
        gameOver: this.gameOver
      };
    }
    const fromY = this.current.y;
    const trailMatrix = this.current.matrix.map((row) => [...row]);
    const trailX = this.current.x;
    const trailType = this.current.type;

    let dropped = 0;
    while (!this._collides(this.current.matrix, this.current.x, this.current.y + 1)) {
      this.current.y++;
      dropped++;
    }
    const toY = this.current.y;
    const dropPoints = dropped * HARD_DROP_POINTS_PER_CELL;
    this.score += dropPoints;
    const lockResult = this.lockCurrent();
    const trail =
      dropped > 0
        ? { x: trailX, fromY, toY, type: trailType, matrix: trailMatrix }
        : null;
    return { dropped, dropPoints, trail, ...lockResult };
  }

  stepDown() {
    if (this.gameOver || !this.current) {
      return { locked: false, linesCleared: 0, pointsGained: 0, gameOver: this.gameOver };
    }
    if (!this._collides(this.current.matrix, this.current.x, this.current.y + 1)) {
      this.current.y++;
      this._onPieceMovedOrRotated(true);
      return { locked: false, linesCleared: 0, pointsGained: 0, gameOver: false };
    }
    const lockResult = this.lockCurrent();
    return { locked: true, ...lockResult };
  }

  /**
   * Frame-accurate gravity + Lock Delay (500ms) update.
   * When isSoftDrop is true, each downward cell awards +1 point.
   */
  tick(dtMs, dropIntervalMs = this.getDropInterval(), isSoftDrop = false) {
    if (this.gameOver || !this.current || dtMs <= 0) {
      return { moved: false, locked: false, softRows: 0, linesCleared: 0, pointsGained: 0, gameOver: this.gameOver };
    }

    let moved = false;
    let softRows = 0;
    this.gravityAcc += dtMs;

    while (this.gravityAcc >= dropIntervalMs) {
      this.gravityAcc -= dropIntervalMs;
      if (!this._collides(this.current.matrix, this.current.x, this.current.y + 1)) {
        this.current.y++;
        this._onPieceMovedOrRotated(true);
        moved = true;
        if (isSoftDrop) {
          this.score += 1;
          softRows++;
        }
      } else {
        this.gravityAcc = 0;
        break;
      }
    }

    if (this.isGrounded()) {
      this.lockTimer += dtMs;
      this.groundedMs += dtMs;
      if (this.lockTimer >= LOCK_DELAY_MS || this.groundedMs >= MAX_GROUNDED_MS) {
        const lockResult = this.lockCurrent();
        return { moved, locked: true, softRows, ...lockResult };
      }
    } else {
      this.lockTimer = 0;
    }

    return { moved, locked: false, softRows, linesCleared: 0, pointsGained: 0, gameOver: this.gameOver };
  }

  lockCurrent() {
    if (!this.current || this.gameOver) {
      return {
        linesCleared: 0,
        pointsGained: 0,
        combo: 0,
        comboGarbage: 0,
        clearedRows: [],
        rowDropOffsets: null,
        garbageCancelled: 0,
        garbageSent: 0,
        garbageInserted: 0,
        pendingGarbage: this.getPendingGarbageCount(),
        gameOver: this.gameOver
      };
    }

    const { matrix, x: px, y: py, type, rot: prot } = this.current;
    const lockedPiece = { type, rot: prot ?? 0, x: px, y: py };
    this.lastLockedType = type;
    let toppedOut = false;

    for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (!matrix[y][x]) continue;
        const bx = px + x;
        const by = py + y;
        if (by < 0) {
          toppedOut = true;
          continue;
        }
        if (by < BOARD_HEIGHT && bx >= 0 && bx < BOARD_WIDTH) {
          this.board[by][bx] = type;
        }
      }
    }

    if (toppedOut) {
      this.gameOver = true;
      this.lastEvent = { type: 'gameover' };
      return {
        linesCleared: 0,
        pointsGained: 0,
        combo: 0,
        comboGarbage: 0,
        clearedRows: [],
        rowDropOffsets: null,
        garbageCancelled: 0,
        garbageSent: 0,
        garbageInserted: 0,
        pendingGarbage: this.getPendingGarbageCount(),
        gameOver: true
      };
    }

    // Identify filled rows (preserving cell colors for disappearing animation) and per-row drop offsets
    const clearedRows = [];
    const survivingOldYs = [];
    const remaining = [];
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      const row = this.board[y];
      if (row.every((cell) => cell !== null)) {
        clearedRows.push({ y, cells: [...row] });
      } else {
        survivingOldYs.push(y);
        remaining.push(row);
      }
    }

    const linesCleared = clearedRows.length;
    while (remaining.length < BOARD_HEIGHT) {
      remaining.unshift(Array(BOARD_WIDTH).fill(null));
    }
    this.board = remaining;

    let rowDropOffsets = null;
    if (linesCleared > 0) {
      rowDropOffsets = Array(BOARD_HEIGHT).fill(0);
      for (let newY = linesCleared; newY < BOARD_HEIGHT; newY++) {
        const oldY = survivingOldYs[newY - linesCleared];
        rowDropOffsets[newY] = newY - oldY;
      }
    }

    let pointsGained = 0;
    let activeCombo = 0;
    let comboGarbage = 0;
    let garbageCancelled = 0;
    let garbageSent = 0;
    let garbageInserted = 0;

    if (linesCleared > 0) {
      this.combo += 1;
      activeCombo = Math.max(0, this.combo);
      const comboBonusPts = calculateComboScore(activeCombo, this.level);
      pointsGained = calculateLineScore(linesCleared, this.level) + comboBonusPts;
      this.score += pointsGained;
      this.lines += linesCleared;
      this.level = Math.floor(this.lines / 10);

      comboGarbage = calculateComboGarbage(activeCombo);
      const rawAttack = calculateGarbageSent(linesCleared) + comboGarbage;
      if (rawAttack > 0) {
        const cancelRes = this._cancelPendingGarbage(rawAttack);
        garbageCancelled = cancelRes.cancelled;
        garbageSent = cancelRes.remaining;
      }
      this.lastEvent = {
        type: 'clear',
        linesCleared,
        pointsGained,
        combo: activeCombo,
        comboGarbage,
        clearedRows,
        garbageCancelled,
        garbageSent
      };
    } else {
      this.combo = -1;
      if (this.pendingGarbage.length > 0) {
        const inj = this._injectPendingGarbage(MAX_GARBAGE_INSERT_PER_LOCK);
        garbageInserted = inj.inserted;
        if (inj.pushedOutTop) {
          this.gameOver = true;
          this.lastEvent = { type: 'gameover' };
        }
      }
      if (!this.gameOver) {
        this.lastEvent = { type: 'lock', garbageInserted };
      }
    }

    this.holdUsed = false;
    if (!this.gameOver) {
      this.spawnNext();
    }
    return {
      lockedPiece,
      linesCleared,
      pointsGained,
      combo: activeCombo,
      comboGarbage,
      clearedRows,
      rowDropOffsets,
      garbageCancelled,
      garbageSent,
      garbageInserted,
      pendingGarbage: this.getPendingGarbageCount(),
      gameOver: this.gameOver
    };
  }

  getDropInterval() {
    return getDropIntervalMs(this.level);
  }

  /**
   * Encodes the 10x20 field (locked blocks + active falling piece) into 20 strings of 10 chars
   * ('.' for empty, piece letter 'I'|'O'|'T'|'S'|'Z'|'J'|'L' for filled) for compact 1v1 sync.
   */
  serializeBoardCompact() {
    const grid = this.board.map((row) => row.map((cell) => cell || '.'));
    if (this.current && !this.gameOver) {
      const { matrix, x: px, y: py, type } = this.current;
      for (let y = 0; y < matrix.length; y++) {
        for (let x = 0; x < matrix[y].length; x++) {
          if (!matrix[y][x]) continue;
          const bx = px + x;
          const by = py + y;
          if (by >= 0 && by < BOARD_HEIGHT && bx >= 0 && bx < BOARD_WIDTH) {
            grid[by][bx] = type;
          }
        }
      }
    }
    return grid.map((row) => row.join(''));
  }

  serializeSession() {
    if (this.gameOver || !this.current) return null;
    return {
      version: 1,
      seed: this.seed,
      board: this.board.map((row) => [...row]),
      queue: this.queue.map((item) => ({ type: item.type, rot: item.rot })),
      bag: this.bag.map((item) => ({ type: item.type, rot: item.rot })),
      lastBagPiece: this.lastBagPiece,
      lastLockedType: this.lastLockedType,
      current: {
        type: this.current.type,
        matrix: this.current.matrix.map((row) => [...row]),
        x: this.current.x,
        y: this.current.y,
        rot: this.current.rot,
        spawnRot:
          typeof this.current.spawnRot === 'number' ? this.current.spawnRot : this.current.rot
      },
      holdPiece: this.holdPiece ? { type: this.holdPiece.type, rot: this.holdPiece.rot } : null,
      holdUsed: Boolean(this.holdUsed),
      combo: this.combo,
      score: this.score,
      lines: this.lines,
      level: this.level
    };
  }

  restoreSession(snapshot) {
    if (!snapshot || snapshot.version !== 1 || !snapshot.current) return false;
    if (!Array.isArray(snapshot.board) || snapshot.board.length !== BOARD_HEIGHT) return false;
    if (!PIECE_TYPES.includes(snapshot.current.type)) return false;

    const cleanBoard = [];
    for (const row of snapshot.board) {
      if (!Array.isArray(row) || row.length !== BOARD_WIDTH) return false;
      cleanBoard.push(
        row.map((cell) =>
          PIECE_TYPES.includes(cell) || cell === GARBAGE_CELL ? cell : null
        )
      );
    }

    const cur = snapshot.current;
    if (!Array.isArray(cur.matrix) || cur.matrix.length === 0) return false;

    this.seed = (Number(snapshot.seed) || Date.now()) >>> 0;
    this.rng = createRng(this.seed ^ ((Number(snapshot.lines) || 0) * 2654435761));
    this.board = cleanBoard;
    this.queue = Array.isArray(snapshot.queue)
      ? snapshot.queue.map(normalizeQueueEntry).filter(Boolean)
      : [];
    this.bag = Array.isArray(snapshot.bag)
      ? snapshot.bag.map(normalizeQueueEntry).filter(Boolean)
      : [];
    this.lastBagPiece = PIECE_TYPES.includes(snapshot.lastBagPiece) ? snapshot.lastBagPiece : null;
    this.lastLockedType = PIECE_TYPES.includes(snapshot.lastLockedType)
      ? snapshot.lastLockedType
      : null;

    const cleanRot = ((Math.floor(Number(cur.rot) || 0) % 4) + 4) % 4;
    const cleanSpawnRot =
      cur.spawnRot !== undefined
        ? ((Math.floor(Number(cur.spawnRot) || 0) % 4) + 4) % 4
        : cleanRot;
    this.current = {
      type: cur.type,
      matrix: cur.matrix.map((r) => r.map((v) => (v ? 1 : 0))),
      x: Math.floor(Number(cur.x) || 0),
      y: Math.floor(Number(cur.y) || 0),
      rot: cleanRot,
      spawnRot: cur.type === 'O' ? 0 : cleanSpawnRot
    };
    this.holdPiece = normalizeQueueEntry(snapshot.holdPiece);
    this.holdUsed = Boolean(snapshot.holdUsed);

    if (this._collides(this.current.matrix, this.current.x, this.current.y)) {
      return false;
    }

    this.score = Math.max(0, Math.floor(Number(snapshot.score) || 0));
    this.lines = Math.max(0, Math.floor(Number(snapshot.lines) || 0));
    this.level = Math.max(0, Math.floor(Number(snapshot.level) ?? Math.floor(this.lines / 10)));
    this.combo = Number.isInteger(snapshot.combo) ? Math.max(-1, snapshot.combo) : -1;
    this.gameOver = false;
    this.lastEvent = null;
    this.pieceSeq++;
    this._resetLockState(this.current.y);
    this._ensureQueue();
    return true;
  }
}
