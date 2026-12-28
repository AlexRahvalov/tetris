export const BOARD_WIDTH = 10;
export const BOARD_HEIGHT = 20;

export const PIECE_TYPES = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];

export const PIECE_COLORS = {
  I: '#0a9fc4',
  O: '#f5b800',
  T: '#7b36c9',
  S: '#178a45',
  Z: '#d9291c',
  J: '#1d3fd6',
  L: '#f27a12',
  G: '#6f6a5e' // Garbage cell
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

const LINE_CLEAR_POINTS = [0, 100, 300, 500, 800];
const BATTLE_GARBAGE_TABLE = [0, 0, 1, 2, 4];
export const LOCK_DELAY_MS = 500;
export const MAX_LOCK_RESETS = 15;

// Deterministic PRNG (Mulberry32) so both players share identical piece sequence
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

export function getDropIntervalMs(level) {
  // Classic-inspired speed curve, capped at 90ms
  return Math.max(90, Math.round(800 * Math.pow(0.86, Math.max(0, level - 1))));
}

export function calculateAttackLines(linesCleared, combo) {
  if (linesCleared <= 0) return 0;
  let attack = BATTLE_GARBAGE_TABLE[linesCleared] || 0;
  if (combo >= 2) {
    attack += Math.min(4, Math.floor((combo - 1) / 2) + 1);
  }
  return attack;
}

export class TetrisEngine {
  /**
   * @param {{ mode?: 'classic' | 'battle', seed?: number }} options
   */
  constructor(options = {}) {
    this.mode = options.mode === 'battle' ? 'battle' : 'classic';
    this.seed = (options.seed ?? Date.now()) >>> 0;
    this.reset(this.mode, this.seed);
  }

  reset(mode = this.mode, seed = Date.now()) {
    this.mode = mode === 'battle' ? 'battle' : 'classic';
    this.seed = seed >>> 0;
    this.rng = createRng(this.seed);
    this.garbageRng = createRng(this.seed ^ 0x9e3779b9);

    this.board = createEmptyBoard();
    this.queue = [];
    this.bag = [];
    this.lastBagPiece = null;
    this.lastLockedType = null;

    this.current = null;
    this.holdType = null;
    this.canHold = true;

    this.gravityAcc = 0;
    this.lockTimer = 0;
    this.lockResets = 0;
    this.lowestY = -2;

    this.score = 0;
    this.lines = 0;
    this.level = 1;
    this.combo = 0;
    this.pendingGarbage = 0;
    this.totalAttackSent = 0;
    this.gameOver = false;
    this.lastEvent = null;

    this._ensureQueue();
    this.spawnNext();
  }

  _refillBag() {
    const bag = [...PIECE_TYPES];
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    // Prevent two identical pieces in a row across 7-bag boundaries
    if (this.lastBagPiece !== null && bag[0] === this.lastBagPiece) {
      const swapIdx = 1 + Math.floor(this.rng() * (bag.length - 1));
      [bag[0], bag[swapIdx]] = [bag[swapIdx], bag[0]];
    }
    this.lastBagPiece = bag[bag.length - 1];
    this.bag.push(...bag);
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
    this.lowestY = initialY;
  }

  _onPieceMovedOrRotated(movedDown = false) {
    if (!this.current) return;
    if (movedDown && this.current.y > this.lowestY) {
      this.lowestY = this.current.y;
      this.lockTimer = 0;
      this.lockResets = 0;
      return;
    }
    if (this.lockTimer > 0 && this.lockResets < MAX_LOCK_RESETS) {
      this.lockTimer = 0;
      this.lockResets++;
    }
  }

  _spawnPiece(type) {
    const matrix = SHAPES[type].map((row) => [...row]);
    const x = Math.floor((BOARD_WIDTH - matrix[0].length) / 2);
    const y = type === 'I' ? -1 : 0;
    const piece = { type, matrix, x, y, rot: 0 };

    if (this._collides(piece.matrix, piece.x, piece.y)) {
      this.current = piece;
      this.gameOver = true;
      this.lastEvent = { type: 'gameover' };
      return false;
    }

    this.current = piece;
    this._resetLockState(y);
    return true;
  }

  spawnNext(avoidType = this.lastLockedType) {
    this._ensureQueue();
    let idx = 0;
    if (avoidType) {
      const altIdx = this.queue.findIndex((t) => t !== avoidType);
      if (altIdx > 0) idx = altIdx;
    }
    const [nextType] = this.queue.splice(idx, 1);
    this._ensureQueue();
    this.canHold = true;
    return this._spawnPiece(nextType);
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
      if (dy > 0) this.score += dy;
      this._onPieceMovedOrRotated(dy > 0);
      return true;
    }
    return false;
  }

  rotate(dir = 1) {
    if (this.gameOver || !this.current) return false;
    if (this.current.type === 'O') {
      this._onPieceMovedOrRotated(false);
      return true;
    }

    const fromRot = this.current.rot;
    const toRot = (fromRot + (dir === 1 ? 1 : 3)) % 4;
    const rotated = rotateMatrix(this.current.matrix, dir);
    const kickTable = this.current.type === 'I' ? I_KICKS : JLSTZ_KICKS;
    const kicks = kickTable[`${fromRot}>${toRot}`] || [[0, 0]];

    for (const [kx, ky] of kicks) {
      const nx = this.current.x + kx;
      const ny = this.current.y + ky;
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

  hold() {
    if (this.gameOver || !this.current || !this.canHold) return false;
    const activeType = this.current.type;
    if (this.holdType === activeType) return false;

    if (this.holdType === null) {
      this.holdType = activeType;
      this.spawnNext(activeType);
    } else {
      const swapType = this.holdType;
      if (swapType === this.lastLockedType) return false;
      this.holdType = activeType;
      this._spawnPiece(swapType);
    }
    this.canHold = false;
    return true;
  }

  hardDrop() {
    if (this.gameOver || !this.current) {
      return { dropped: 0, linesCleared: 0, attackSent: 0, gameOver: this.gameOver };
    }
    let dropped = 0;
    while (!this._collides(this.current.matrix, this.current.x, this.current.y + 1)) {
      this.current.y++;
      dropped++;
    }
    this.score += dropped * 2;
    const lockResult = this.lockCurrent();
    return { dropped, ...lockResult };
  }

  stepDown() {
    if (this.gameOver || !this.current) {
      return { locked: false, linesCleared: 0, attackSent: 0, gameOver: this.gameOver };
    }
    if (!this._collides(this.current.matrix, this.current.x, this.current.y + 1)) {
      this.current.y++;
      this._onPieceMovedOrRotated(true);
      return { locked: false, linesCleared: 0, attackSent: 0, gameOver: false };
    }
    const lockResult = this.lockCurrent();
    return { locked: true, ...lockResult };
  }

  /**
   * Frame-accurate gravity + Lock Delay (500ms) update.
   */
  tick(dtMs, dropIntervalMs = this.getDropInterval(), isSoftDrop = false) {
    if (this.gameOver || !this.current || dtMs <= 0) {
      return { moved: false, locked: false, softRows: 0, linesCleared: 0, attackSent: 0, gameOver: this.gameOver };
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
      if (this.lockTimer >= LOCK_DELAY_MS) {
        const lockResult = this.lockCurrent();
        return { moved, locked: true, softRows, ...lockResult };
      }
    } else {
      this.lockTimer = 0;
    }

    return { moved, locked: false, softRows, linesCleared: 0, attackSent: 0, gameOver: this.gameOver };
  }

  queueGarbage(count) {
    if (this.mode !== 'battle' || count <= 0 || this.gameOver) return;
    this.pendingGarbage = Math.min(20, this.pendingGarbage + count);
  }

  _applyPendingGarbage() {
    if (this.mode !== 'battle' || this.pendingGarbage <= 0) return 0;
    const toAdd = Math.min(this.pendingGarbage, 12);
    this.pendingGarbage -= toAdd;

    const hole = Math.floor(this.garbageRng() * BOARD_WIDTH);
    for (let i = 0; i < toAdd; i++) {
      this.board.shift();
      const row = Array(BOARD_WIDTH).fill('G');
      row[hole] = null;
      this.board.push(row);
    }
    return toAdd;
  }

  lockCurrent() {
    if (!this.current || this.gameOver) {
      return { linesCleared: 0, attackSent: 0, gameOver: this.gameOver };
    }

    const { matrix, x: px, y: py, type } = this.current;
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
      return { linesCleared: 0, attackSent: 0, gameOver: true };
    }

    // Clear filled lines
    const remaining = this.board.filter((row) => row.some((cell) => cell === null));
    const linesCleared = BOARD_HEIGHT - remaining.length;
    while (remaining.length < BOARD_HEIGHT) {
      remaining.unshift(Array(BOARD_WIDTH).fill(null));
    }
    this.board = remaining;

    let attackSent = 0;
    let garbageReceived = 0;

    if (linesCleared > 0) {
      this.combo++;
      this.lines += linesCleared;
      this.level = Math.floor(this.lines / 10) + 1;
      const basePoints = LINE_CLEAR_POINTS[linesCleared] || linesCleared * 200;
      this.score += basePoints * this.level;
      if (this.combo > 1) {
        this.score += 50 * (this.combo - 1) * this.level;
      }

      if (this.mode === 'battle') {
        let attack = calculateAttackLines(linesCleared, this.combo);
        // Cancel incoming garbage first
        if (this.pendingGarbage > 0 && attack > 0) {
          const canceled = Math.min(this.pendingGarbage, attack);
          this.pendingGarbage -= canceled;
          attack -= canceled;
        }
        attackSent = attack;
        this.totalAttackSent += attackSent;
      }
      this.lastEvent = { type: 'clear', linesCleared, combo: this.combo, attackSent };
    } else {
      this.combo = 0;
      garbageReceived = this._applyPendingGarbage();
      this.lastEvent = garbageReceived > 0
        ? { type: 'garbage', count: garbageReceived }
        : { type: 'lock' };
    }

    this.spawnNext();
    return {
      linesCleared,
      attackSent,
      garbageReceived,
      gameOver: this.gameOver
    };
  }

  /**
   * Compact board snapshot for WebSocket multiplayer preview.
   * Each row is a 10-char string where '.' is empty and letter is color code.
   */
  serializeBoardCompact() {
    const out = this.board.map((row) => row.map((c) => c || '.').join(''));
    if (this.current && !this.gameOver) {
      const { matrix, x: px, y: py, type } = this.current;
      const rows = out.map((s) => s.split(''));
      for (let y = 0; y < matrix.length; y++) {
        for (let x = 0; x < matrix[y].length; x++) {
          if (!matrix[y][x]) continue;
          const bx = px + x;
          const by = py + y;
          if (by >= 0 && by < BOARD_HEIGHT && bx >= 0 && bx < BOARD_WIDTH) {
            rows[by][bx] = type;
          }
        }
      }
      return rows.map((r) => r.join(''));
    }
    return out;
  }

  getDropInterval() {
    return getDropIntervalMs(this.level);
  }
}
