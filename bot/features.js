import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  PIECE_TYPES,
  getRotatedShape
} from '../shared/tetris-core.js';

/**
 * Default heuristic weights before real-player imitation learning updates.
 * Every feature term is added linearly (`weight * featureValue`), so gradient signs are uniform.
 */
export const DEFAULT_HEURISTIC_WEIGHTS = Object.freeze({
  single: 0.45,
  double: 2.75,
  triple: 6.2,
  tetris: 14.2,
  highClearUrgency: 2.2,
  holes: -7.8,
  coveredWeight: -1.15,
  aggregateHeight: -0.42,
  bumpiness: -0.36,
  wellBonus: 0.92,
  dangerPenalty: -3.2
});

/**
 * Safe clamping bounds for online imitation learning so noisy/troll games can never invert core rules.
 */
export const WEIGHT_BOUNDS = Object.freeze({
  single: [-1.5, 4.0],
  double: [0.5, 8.0],
  triple: [2.0, 13.0],
  tetris: [5.0, 25.0],
  highClearUrgency: [0.5, 5.5],
  holes: [-15.0, -6.2],
  coveredWeight: [-3.5, -0.85],
  aggregateHeight: [-1.3, -0.3],
  bumpiness: [-1.2, -0.08],
  wellBonus: [0.0, 3.2],
  dangerPenalty: [-7.5, -2.2]
});

export const WEIGHT_KEYS = Object.freeze(Object.keys(DEFAULT_HEURISTIC_WEIGHTS));

export function sanitizeWeights(raw) {
  const out = {};
  for (const key of WEIGHT_KEYS) {
    const fallback = DEFAULT_HEURISTIC_WEIGHTS[key];
    const [minV, maxV] = WEIGHT_BOUNDS[key];
    const rawVal = raw?.[key];
    const val = rawVal === null || rawVal === undefined || rawVal === '' ? NaN : Number(rawVal);
    out[key] = Number.isFinite(val) ? Math.max(minV, Math.min(maxV, val)) : fallback;
  }
  return out;
}

/**
 * Encodes a 10x20 Tetris board into 20 10-bit integers (0..1023) for ultra-compact telemetry (< 80 bytes).
 */
export function encodeBoardBinaryRows(board) {
  if (!Array.isArray(board) || board.length !== BOARD_HEIGHT) return null;
  const rows = new Array(BOARD_HEIGHT);
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    let mask = 0;
    const row = board[y];
    if (Array.isArray(row)) {
      for (let x = 0; x < BOARD_WIDTH; x++) {
        if (row[x] !== null && row[x] !== undefined && row[x] !== '.' && row[x] !== 0 && row[x] !== false) {
          mask |= 1 << x;
        }
      }
    }
    rows[y] = mask;
  }
  return rows;
}

/**
 * Reconstructs a 10x20 board from 20 10-bit integers.
 */
export function decodeBoardBinaryRows(rows) {
  if (!Array.isArray(rows) || rows.length !== BOARD_HEIGHT) return null;
  const board = new Array(BOARD_HEIGHT);
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    const mask = Math.max(0, Math.min(1023, Math.floor(Number(rows[y]) || 0)));
    const row = new Array(BOARD_WIDTH);
    for (let x = 0; x < BOARD_WIDTH; x++) {
      row[x] = (mask & (1 << x)) !== 0 ? 'B' : null;
    }
    board[y] = row;
  }
  return board;
}

export function collidesOnGrid(board, matrix, px, py) {
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix[y].length; x++) {
      if (!matrix[y][x]) continue;
      const bx = px + x;
      const by = py + y;
      if (bx < 0 || bx >= BOARD_WIDTH || by >= BOARD_HEIGHT) {
        return true;
      }
      if (by >= 0 && board[by][bx] !== null) {
        return true;
      }
    }
  }
  return false;
}

export function countBoardHoles(board) {
  let holes = 0;
  let maxHeight = 0;
  for (let x = 0; x < BOARD_WIDTH; x++) {
    let seenBlock = false;
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      if (board[y][x] !== null) {
        if (!seenBlock) {
          const h = BOARD_HEIGHT - y;
          if (h > maxHeight) maxHeight = h;
          seenBlock = true;
        }
      } else if (seenBlock) {
        holes++;
      }
    }
  }
  return { holes, maxHeight };
}

/**
 * Simulates locking `matrix` at `(px, py)` and extracts normalized board features.
 */
export function extractPlacementFeatures(board, matrix, px, py, includeBoard = false) {
  // Inspect pre-move board state to enforce human 9-0 right-well discipline when safe
  let preMaxHeight = 0;
  let preHoles = 0;
  let preRightColHeight = 0;
  let preRightColHoles = 0;
  let preCol8Height = 0;
  for (let x = 0; x < BOARD_WIDTH; x++) {
    let seen = false;
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      if (board[y][x] !== null) {
        if (!seen) {
          const h = BOARD_HEIGHT - y;
          if (h > preMaxHeight) preMaxHeight = h;
          if (x === BOARD_WIDTH - 1) preRightColHeight = h;
          if (x === BOARD_WIDTH - 2) preCol8Height = h;
          seen = true;
        }
      } else if (seen) {
        preHoles++;
        if (x === BOARD_WIDTH - 1) preRightColHoles++;
      }
    }
  }
  const preHasCleanRightWell =
    preRightColHeight === 0 && preHoles <= 1 && preMaxHeight <= 10;

  let touchesRightCol = false;
  const sim = board.map((row) => [...row]);
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix[y].length; x++) {
      if (!matrix[y][x]) continue;
      const bx = px + x;
      const by = py + y;
      if (by < 0 || bx < 0 || bx >= BOARD_WIDTH || by >= BOARD_HEIGHT) {
        return { toppedOut: true };
      }
      if (bx === BOARD_WIDTH - 1) touchesRightCol = true;
      sim[by][bx] = 'B';
    }
  }

  let cleared = 0;
  const kept = [];
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    if (sim[y].every((cell) => cell !== null)) {
      cleared++;
    } else {
      kept.push(sim[y]);
    }
  }
  while (kept.length < BOARD_HEIGHT) {
    kept.unshift(Array(BOARD_WIDTH).fill(null));
  }

  const heights = Array(BOARD_WIDTH).fill(0);
  const colHoles = Array(BOARD_WIDTH).fill(0);
  let holes = 0;
  let coveredWeight = 0;

  for (let x = 0; x < BOARD_WIDTH; x++) {
    let seenBlock = false;
    let blocksAbove = 0;
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      if (kept[y][x] !== null) {
        if (!seenBlock) {
          heights[x] = BOARD_HEIGHT - y;
          seenBlock = true;
        }
        blocksAbove++;
      } else if (seenBlock) {
        holes++;
        colHoles[x]++;
        coveredWeight += Math.min(4, blocksAbove);
      }
    }
  }

  let aggregateHeight = 0;
  let maxHeight = 0;
  for (let x = 0; x < BOARD_WIDTH; x++) {
    aggregateHeight += heights[x];
    if (heights[x] > maxHeight) maxHeight = heights[x];
  }

  // Identify dedicated 9-0 Tetris edge well (prefer right col 9 on ties, matching human mobile play)
  const leftDiff = heights[1] - heights[0];
  const rightDiff = heights[BOARD_WIDTH - 2] - heights[BOARD_WIDTH - 1];
  const useRightWell = rightDiff >= leftDiff;
  const wellCol = useRightWell ? BOARD_WIDTH - 1 : 0;
  const wellDepth = Math.max(0, useRightWell ? rightDiff : leftDiff);
  const isCleanSafeWell =
    maxHeight <= 13 &&
    holes <= 2 &&
    colHoles[wellCol] === 0 &&
    heights[wellCol] <= 5 &&
    wellDepth >= 1;

  // Exclude up to 4 rows of the intentional outer well cliff from bumpiness so the bot doesn't plug its own well!
  let bumpiness = 0;
  for (let x = 1; x < BOARD_WIDTH; x++) {
    let diff = Math.abs(heights[x] - heights[x - 1]);
    if (isCleanSafeWell) {
      const isWellEdge = (wellCol === 0 && x === 1) || (wellCol === BOARD_WIDTH - 1 && x === BOARD_WIDTH - 1);
      if (isWellEdge) {
        diff = Math.max(0, diff - 4);
      }
    }
    bumpiness += diff;
  }

  // Reward clean 1-wide edge well + complete 9-wide rows ready for a vertical I-piece Tetris
  let wellBonus = 0;
  if (isCleanSafeWell) {
    let readyRows = 0;
    const baseRowY = BOARD_HEIGHT - 1 - heights[wellCol];
    for (let dy = 0; dy < Math.min(4, wellDepth); dy++) {
      const ry = baseRowY - dy;
      if (ry < 0) break;
      let filledOther = 0;
      for (let x = 0; x < BOARD_WIDTH; x++) {
        if (x !== wellCol && kept[ry][x] !== null) filledOther++;
      }
      if (filledOther === BOARD_WIDTH - 1) {
        readyRows += 1.0;
      } else if (filledOther === BOARD_WIDTH - 2) {
        readyRows += 0.35;
      }
    }
    wellBonus = Math.min(4, wellDepth) * 0.55 + readyRows * 0.75;
  }

  // 9-0 Tetris well discipline (capped strictly below single-hole penalty so bot never creates a hole to save the well)
  let wellViolation = 0;
  if (touchesRightCol && preHasCleanRightWell && cleared < 4) {
    if (cleared === 0) wellViolation = 1.0;
    else if (cleared === 1) wellViolation = 1.35;
    else if (cleared === 2) wellViolation = 1.15;
    else if (cleared === 3) wellViolation = 0.2;
  }

  const highClearUrgency = maxHeight >= 13 ? cleared : 0;
  const dangerPenalty = maxHeight > 14 ? maxHeight - 14 : 0;

  return {
    toppedOut: false,
    linesCleared: cleared,
    single: cleared === 1 ? 1 : 0,
    double: cleared === 2 ? 1 : 0,
    triple: cleared === 3 ? 1 : 0,
    tetris: cleared >= 4 ? 1 : 0,
    highClearUrgency,
    holes,
    coveredWeight,
    aggregateHeight,
    maxHeight,
    bumpiness,
    wellBonus: Number(wellBonus.toFixed(3)),
    wellViolation,
    dangerPenalty,
    afterBoard: includeBoard ? kept : null
  };
}

/**
 * Computes scalar placement utility under heuristic `weights` and game `rules`.
 */
export function scorePlacementFeatures(
  features,
  weights = DEFAULT_HEURISTIC_WEIGHTS,
  rules = 'race',
  wellAwareness = 1
) {
  if (!features || features.toppedOut) return -1e6;
  const w = weights || DEFAULT_HEURISTIC_WEIGHTS;

  // In Attack mode, 2-line and 3-line clears send immediate garbage, so value doubles slightly more
  const singleW = rules === 'attack' ? w.single * 0.6 : w.single;
  const doubleW = rules === 'attack' ? w.double * 1.25 : w.double;
  const tripleW = rules === 'attack' ? w.triple * 1.08 : w.triple;
  const tetrisW = w.tetris;

  // In Attack mode, 2-line clears send garbage, so relax 9-0 well discipline slightly compared to Score Race
  const disciplineScale =
    (rules === 'attack' ? 0.65 : 1.0) * Math.max(0, Math.min(1.25, wellAwareness));

  const wellViolationPenalty = Math.min(
    6.8,
    (features.wellViolation || 0) * 7.2 * disciplineScale
  );

  return (
    features.single * singleW +
    features.double * doubleW +
    features.triple * tripleW +
    features.tetris * tetrisW +
    features.highClearUrgency * w.highClearUrgency +
    features.holes * w.holes +
    features.coveredWeight * w.coveredWeight +
    features.aggregateHeight * w.aggregateHeight +
    features.bumpiness * w.bumpiness +
    features.wellBonus * w.wellBonus * Math.max(0, Math.min(1.25, wellAwareness)) -
    wellViolationPenalty +
    features.dangerPenalty * w.dangerPenalty
  );
}

/**
 * Enumerates all reachable drop placements for `type` on `board`.
 */
export function enumerateLegalPlacements(board, type, startY = 0, options = {}) {
  if (!PIECE_TYPES.includes(type)) return [];
  const includeBoard = Boolean(options?.includeBoard);
  const maxRots = type === 'O' ? 1 : 4;
  const placements = [];

  for (let rot = 0; rot < maxRots; rot++) {
    const matrix = getRotatedShape(type, rot);
    let minFilledY = 0;
    outer: for (let y = 0; y < matrix.length; y++) {
      for (let x = 0; x < matrix[y].length; x++) {
        if (matrix[y][x]) {
          minFilledY = y;
          break outer;
        }
      }
    }
    const spawnY = Math.max(startY, -minFilledY);

    for (let x = -2; x < BOARD_WIDTH + 2; x++) {
      if (collidesOnGrid(board, matrix, x, spawnY)) continue;
      let dropY = spawnY;
      while (!collidesOnGrid(board, matrix, x, dropY + 1)) {
        dropY++;
      }
      const features = extractPlacementFeatures(board, matrix, x, dropY, includeBoard);
      if (features.toppedOut) continue;
      const afterBoard = features.afterBoard;
      if (includeBoard) delete features.afterBoard;
      placements.push({
        rot,
        x,
        dropY,
        features,
        afterBoard: afterBoard || null
      });
    }
  }

  return placements;
}
