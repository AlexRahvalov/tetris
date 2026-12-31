import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  PIECE_TYPES,
  getRotatedShape
} from '../shared/tetris-core.js';

const FULL_ROW_MASK = (1 << BOARD_WIDTH) - 1; // 0x3ff (1023)
const SCRATCH_SIM_MASKS = new Uint16Array(BOARD_HEIGHT);
const SCRATCH_KEPT_MASKS = new Uint16Array(BOARD_HEIGHT);
const SCRATCH_HEIGHTS = new Int32Array(BOARD_WIDTH);
const SCRATCH_COL_HOLES = new Int32Array(BOARD_WIDTH);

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

function popcount10(mask) {
  let c = 0;
  let m = mask & FULL_ROW_MASK;
  while (m) {
    m &= m - 1;
    c++;
  }
  return c;
}

/**
 * Encodes a 10x20 Tetris board into 20 10-bit integers (0..1023) for ultra-compact telemetry & fast bitboard search.
 */
export function encodeBoardBinaryRows(board) {
  if (!Array.isArray(board) || board.length !== BOARD_HEIGHT) return null;
  const rows = new Array(BOARD_HEIGHT);
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    let mask = 0;
    const row = board[y];
    if (Array.isArray(row)) {
      for (let x = 0; x < BOARD_WIDTH; x++) {
        const cell = row[x];
        if (cell !== null && cell !== undefined && cell !== '.' && cell !== 0 && cell !== false) {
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
    const mask = Math.max(0, Math.min(FULL_ROW_MASK, Math.floor(Number(rows[y]) || 0)));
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

function collidesOnMasks(rowMasks, pieceRowSpecs, px, py) {
  for (let i = 0; i < pieceRowSpecs.length; i++) {
    const spec = pieceRowSpecs[i];
    const minBx = px + spec.minX;
    const maxBx = px + spec.maxX;
    const by = py + spec.dy;
    if (minBx < 0 || maxBx >= BOARD_WIDTH || by >= BOARD_HEIGHT) {
      return true;
    }
    if (by >= 0) {
      const shiftedMask = px >= 0 ? spec.mask << px : spec.mask >> -px;
      if ((rowMasks[by] & shiftedMask) !== 0) {
        return true;
      }
    }
  }
  return false;
}

// Cache precompiled bitmask row specs per (pieceType, rotation) for zero-allocation drop finding
const PIECE_MASK_CACHE = new Map();

function getPieceRowSpecs(type, rot) {
  const key = `${type}:${rot}`;
  let cached = PIECE_MASK_CACHE.get(key);
  if (cached) return cached;

  const matrix = getRotatedShape(type, rot);
  const rows = [];
  let minFilledY = BOARD_HEIGHT;
  for (let y = 0; y < matrix.length; y++) {
    let mask = 0;
    let minX = BOARD_WIDTH;
    let maxX = -1;
    for (let x = 0; x < matrix[y].length; x++) {
      if (matrix[y][x]) {
        mask |= 1 << x;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    if (mask !== 0) {
      if (y < minFilledY) minFilledY = y;
      rows.push({ dy: y, mask, minX, maxX });
    }
  }
  if (minFilledY === BOARD_HEIGHT) minFilledY = 0;
  cached = { matrix, rows, minFilledY };
  PIECE_MASK_CACHE.set(key, cached);
  return cached;
}

function inspectPreBoardMasks(rowMasks) {
  let preMaxHeight = 0;
  let preHoles = 0;
  let preRightColHeight = 0;
  for (let x = 0; x < BOARD_WIDTH; x++) {
    const bit = 1 << x;
    let seen = false;
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      if ((rowMasks[y] & bit) !== 0) {
        if (!seen) {
          const h = BOARD_HEIGHT - y;
          if (h > preMaxHeight) preMaxHeight = h;
          if (x === BOARD_WIDTH - 1) preRightColHeight = h;
          seen = true;
        }
      } else if (seen) {
        preHoles++;
      }
    }
  }
  return {
    preMaxHeight,
    preHoles,
    preRightColHeight,
    preHasCleanRightWell: preRightColHeight === 0 && preHoles <= 1 && preMaxHeight <= 10
  };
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
 * Bitboard-accelerated core of `extractPlacementFeatures` (~10x faster, zero 2D-grid cloning).
 */
function extractFeaturesFromMasks(
  rowMasks,
  preInfo,
  matrix,
  px,
  py,
  includeBoard = false,
  includeMasks = false
) {
  for (let y = 0; y < BOARD_HEIGHT; y++) {
    SCRATCH_SIM_MASKS[y] = rowMasks[y];
  }

  let touchesRightCol = false;
  for (let y = 0; y < matrix.length; y++) {
    const mRow = matrix[y];
    for (let x = 0; x < mRow.length; x++) {
      if (!mRow[x]) continue;
      const bx = px + x;
      const by = py + y;
      if (by < 0 || bx < 0 || bx >= BOARD_WIDTH || by >= BOARD_HEIGHT) {
        return { toppedOut: true };
      }
      if (bx === BOARD_WIDTH - 1) touchesRightCol = true;
      SCRATCH_SIM_MASKS[by] |= 1 << bx;
    }
  }

  let cleared = 0;
  let writeY = BOARD_HEIGHT - 1;
  for (let y = BOARD_HEIGHT - 1; y >= 0; y--) {
    const m = SCRATCH_SIM_MASKS[y];
    if (m === FULL_ROW_MASK) {
      cleared++;
    } else {
      SCRATCH_KEPT_MASKS[writeY--] = m;
    }
  }
  while (writeY >= 0) {
    SCRATCH_KEPT_MASKS[writeY--] = 0;
  }

  let holes = 0;
  let coveredWeight = 0;
  let aggregateHeight = 0;
  let maxHeight = 0;

  for (let x = 0; x < BOARD_WIDTH; x++) {
    const bit = 1 << x;
    let seenBlock = false;
    let blocksAbove = 0;
    let colH = 0;
    let colHoleCnt = 0;
    for (let y = 0; y < BOARD_HEIGHT; y++) {
      if ((SCRATCH_KEPT_MASKS[y] & bit) !== 0) {
        if (!seenBlock) {
          colH = BOARD_HEIGHT - y;
          seenBlock = true;
        }
        blocksAbove++;
      } else if (seenBlock) {
        holes++;
        colHoleCnt++;
        coveredWeight += blocksAbove < 4 ? blocksAbove : 4;
      }
    }
    SCRATCH_HEIGHTS[x] = colH;
    SCRATCH_COL_HOLES[x] = colHoleCnt;
    aggregateHeight += colH;
    if (colH > maxHeight) maxHeight = colH;
  }

  // Identify dedicated 9-0 Tetris edge well (prefer right col 9 on ties, matching human mobile play)
  const leftDiff = SCRATCH_HEIGHTS[1] - SCRATCH_HEIGHTS[0];
  const rightDiff = SCRATCH_HEIGHTS[BOARD_WIDTH - 2] - SCRATCH_HEIGHTS[BOARD_WIDTH - 1];
  const useRightWell = rightDiff >= leftDiff;
  const wellCol = useRightWell ? BOARD_WIDTH - 1 : 0;
  const wellDepth = Math.max(0, useRightWell ? rightDiff : leftDiff);
  const isCleanSafeWell =
    maxHeight <= 13 &&
    holes <= 2 &&
    SCRATCH_COL_HOLES[wellCol] === 0 &&
    SCRATCH_HEIGHTS[wellCol] <= 5 &&
    wellDepth >= 1;

  // Exclude up to 4 rows of the intentional outer well cliff from bumpiness
  let bumpiness = 0;
  for (let x = 1; x < BOARD_WIDTH; x++) {
    let diff = Math.abs(SCRATCH_HEIGHTS[x] - SCRATCH_HEIGHTS[x - 1]);
    if (isCleanSafeWell) {
      const isWellEdge =
        (wellCol === 0 && x === 1) ||
        (wellCol === BOARD_WIDTH - 1 && x === BOARD_WIDTH - 1);
      if (isWellEdge && diff > 4) {
        diff -= 4;
      } else if (isWellEdge) {
        diff = 0;
      }
    }
    bumpiness += diff;
  }

  // Reward clean 1-wide edge well + complete 9-wide rows ready for a vertical I-piece Tetris
  let wellBonus = 0;
  if (isCleanSafeWell) {
    let readyRows = 0;
    const baseRowY = BOARD_HEIGHT - 1 - SCRATCH_HEIGHTS[wellCol];
    const wellBit = 1 << wellCol;
    const fullNineMask = FULL_ROW_MASK ^ wellBit;
    const checkDepth = wellDepth < 4 ? wellDepth : 4;
    for (let dy = 0; dy < checkDepth; dy++) {
      const ry = baseRowY - dy;
      if (ry < 0) break;
      const otherMask = SCRATCH_KEPT_MASKS[ry] & fullNineMask;
      if (otherMask === fullNineMask) {
        readyRows += 1.0;
      } else if (popcount10(otherMask) === BOARD_WIDTH - 2) {
        readyRows += 0.35;
      }
    }
    wellBonus = (wellDepth < 4 ? wellDepth : 4) * 0.55 + readyRows * 0.75;
  }

  // 9-0 Tetris well discipline (capped strictly below single-hole penalty)
  let wellViolation = 0;
  if (touchesRightCol && preInfo.preHasCleanRightWell && cleared < 4) {
    if (cleared === 0) wellViolation = 1.0;
    else if (cleared === 1) wellViolation = 1.35;
    else if (cleared === 2) wellViolation = 1.15;
    else if (cleared === 3) wellViolation = 0.2;
  }

  const highClearUrgency = maxHeight >= 13 ? cleared : 0;
  const dangerPenalty = maxHeight > 14 ? maxHeight - 14 : 0;

  let afterBoard = null;
  if (includeBoard) {
    afterBoard = decodeBoardBinaryRows(Array.from(SCRATCH_KEPT_MASKS));
  }
  const afterMasks = includeMasks ? Array.from(SCRATCH_KEPT_MASKS) : null;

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
    afterBoard,
    afterMasks
  };
}

/**
 * Simulates locking `matrix` at `(px, py)` and extracts normalized board features.
 */
export function extractPlacementFeatures(board, matrix, px, py, includeBoard = false) {
  const rowMasks = encodeBoardBinaryRows(board);
  if (!rowMasks) return { toppedOut: true };
  const preInfo = inspectPreBoardMasks(rowMasks);
  const res = extractFeaturesFromMasks(rowMasks, preInfo, matrix, px, py, includeBoard, false);
  if (!res.toppedOut) {
    delete res.afterMasks;
  }
  return res;
}

/**
 * Computes scalar placement utility under heuristic `weights`, game `rules`, and live combat context
 * (`pendingGarbage` defense + `combo` streak continuation).
 */
export function scorePlacementFeatures(
  features,
  weights = DEFAULT_HEURISTIC_WEIGHTS,
  rules = 'race',
  wellAwareness = 1,
  combatCtx = null
) {
  if (!features || features.toppedOut) return -1e6;
  const w = weights || DEFAULT_HEURISTIC_WEIGHTS;
  const pendingGarbage = combatCtx ? Math.max(0, Number(combatCtx.pendingGarbage) || 0) : 0;
  const combo = combatCtx ? Math.max(0, Number(combatCtx.combo) || 0) : 0;
  const level = combatCtx ? Math.max(0, Math.floor(Number(combatCtx.level) || 0)) : 0;
  const pointsToWin =
    combatCtx && combatCtx.pointsToWin !== null && combatCtx.pointsToWin !== undefined
      ? Number(combatCtx.pointsToWin)
      : null;
  const opponentMaxHeight = combatCtx ? Math.max(0, Number(combatCtx.opponentMaxHeight) || 0) : 0;
  const aggressionSkill = combatCtx
    ? Math.max(0, Math.min(1, Number(combatCtx.skill) || 0))
    : 0;
  const cleared = features.linesCleared || 0;

  // In Attack mode, 2-line and 3-line clears send immediate garbage, so value doubles slightly more
  const singleW = rules === 'attack' ? w.single * 0.6 : w.single;
  const doubleW = rules === 'attack' ? w.double * 1.25 : w.double;
  const tripleW = rules === 'attack' ? w.triple * 1.08 : w.triple;
  const tetrisW = w.tetris;

  // Estimate guaranteed points from this clear when chasing a topped-out opponent's targetScore in Race
  const LINE_BASE_POINTS = [0, 40, 100, 300, 1200];
  const estClearPoints =
    cleared > 0
      ? LINE_BASE_POINTS[Math.min(4, cleared)] * (level + 1) +
        (combo >= 1 ? 50 * combo * (level + 1) : 0)
      : 0;
  const sealsRaceVictory =
    rules === 'race' &&
    pointsToWin !== null &&
    pointsToWin > 0 &&
    cleared > 0 &&
    estClearPoints >= pointsToWin;
  const closeToRaceTarget =
    rules === 'race' &&
    pointsToWin !== null &&
    pointsToWin > 0 &&
    pointsToWin <= 300 * (level + 1);

  // When incoming garbage pushes imminent stack height >= 10, or we can close out Race / KO opponent, relax 9-0 well stubbornness!
  const imminentPreClearHeight = (features.maxHeight || 0) + pendingGarbage;
  let tacticalWellRelax = 1.0;
  if (sealsRaceVictory) {
    tacticalWellRelax = 0.0;
  } else if (pendingGarbage > 0 && imminentPreClearHeight >= 12) {
    tacticalWellRelax = 0.1;
  } else if (pendingGarbage > 0 && imminentPreClearHeight >= 10) {
    tacticalWellRelax = 0.35;
  } else if (closeToRaceTarget) {
    tacticalWellRelax = 0.35;
  } else if (
    rules === 'attack' &&
    pendingGarbage === 0 &&
    opponentMaxHeight >= 15 &&
    aggressionSkill >= 0.35
  ) {
    tacticalWellRelax = Math.max(0.25, 0.75 - aggressionSkill * 0.45);
  }

  const disciplineScale =
    (rules === 'attack' ? 0.65 : 1.0) *
    Math.max(0, Math.min(1.25, wellAwareness)) *
    tacticalWellRelax;

  const wellViolationPenalty = Math.min(
    6.8,
    (features.wellViolation || 0) * 7.2 * disciplineScale
  );

  let combatBonus = 0;
  if (sealsRaceVictory) {
    // Decisive guaranteed match-winning clear in Race mode
    combatBonus += 24.0;
  } else if (closeToRaceTarget && cleared > 0) {
    const progressShare = Math.min(1, estClearPoints / Math.max(1, pointsToWin));
    combatBonus += progressShare * 4.5;
  }

  if (pendingGarbage > 0) {
    const canceled = Math.min(pendingGarbage, cleared);
    const remainingGarbage = Math.max(0, pendingGarbage - cleared);
    const effectiveHeight = (features.maxHeight || 0) + remainingGarbage;

    // Direct reward for canceling incoming garbage rows before they enter the board
    if (canceled > 0) {
      combatBonus += canceled * (1.25 + (imminentPreClearHeight >= 11 ? 1.1 : 0));
    }
    // Imminent top-out awareness when pending garbage will push stack above row 13/14
    if (effectiveHeight >= 13 && (features.maxHeight || 0) < 13 && cleared > 0) {
      combatBonus += cleared * (w.highClearUrgency || 2.2) * 0.85;
    }
    if (remainingGarbage > 0 && effectiveHeight > 14) {
      const extraDanger = effectiveHeight - Math.max(14, features.maxHeight || 0);
      combatBonus += extraDanger * (w.dangerPenalty || -3.2) * 0.85;
    }
  }

  // Opponent Knockout Pressure in Attack mode: when opponent is near ceiling (14..18+ rows),
  // skilled bots press immediate garbage attacks (Double / Triple / Combo) instead of passive hoarding!
  if (
    rules === 'attack' &&
    opponentMaxHeight >= 14 &&
    aggressionSkill >= 0.35 &&
    (features.maxHeight || 0) <= 13
  ) {
    const sentEst =
      (cleared === 2 ? 1 : cleared === 3 ? 2 : cleared >= 4 ? 4 : 0) +
      (cleared > 0 && combo >= 1 ? Math.min(3, Math.floor((combo + 1) / 2)) : 0);
    if (sentEst > 0) {
      const koUrgency = 1 + Math.min(1.2, (opponentMaxHeight - 13) * 0.28);
      combatBonus += sentEst * 1.15 * aggressionSkill * koUrgency;
    }
  }

  // Reward continuing an active Combo streak (sends +1..+4 bonus garbage in Attack & extra points in Race!)
  if (combo >= 1 && cleared > 0) {
    combatBonus += Math.min(4, combo) * (rules === 'attack' ? 1.35 : 0.65);
  }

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
    features.dangerPenalty * w.dangerPenalty +
    combatBonus
  );
}

/**
 * Fast bitmask placement enumeration used directly by 1-ply & 2-ply lookahead with zero 2D board allocations.
 * When `options.allowTucks` is true (1150+ MMR / Master), also discovers 1-cell horizontal overhang tucks/slides.
 */
export function enumerateLegalPlacementsFromMasks(rowMasks, type, startY = 0, options = {}) {
  if (!PIECE_TYPES.includes(type) || !Array.isArray(rowMasks) || rowMasks.length !== BOARD_HEIGHT) {
    return [];
  }
  const includeBoard = Boolean(options?.includeBoard);
  const includeMasks = Boolean(options?.includeMasks);
  const allowTucks = Boolean(options?.allowTucks);
  const preInfo = inspectPreBoardMasks(rowMasks);
  const maxRots = type === 'O' ? 1 : 4;
  const placements = [];
  const directDropsByRot = allowTucks ? new Array(maxRots) : null;

  for (let rot = 0; rot < maxRots; rot++) {
    const spec = getPieceRowSpecs(type, rot);
    const spawnY = Math.max(startY, -spec.minFilledY);
    const directMap = allowTucks ? new Map() : null;
    if (directDropsByRot) directDropsByRot[rot] = directMap;

    for (let x = -2; x < BOARD_WIDTH + 2; x++) {
      if (collidesOnMasks(rowMasks, spec.rows, x, spawnY)) continue;
      let dropY = spawnY;
      while (!collidesOnMasks(rowMasks, spec.rows, x, dropY + 1)) {
        dropY++;
      }
      if (directMap) directMap.set(x, dropY);
      const features = extractFeaturesFromMasks(
        rowMasks,
        preInfo,
        spec.matrix,
        x,
        dropY,
        includeBoard,
        includeMasks
      );
      if (features.toppedOut) continue;
      const afterBoard = features.afterBoard;
      const afterMasks = features.afterMasks;
      delete features.afterBoard;
      delete features.afterMasks;
      placements.push({
        rot,
        x,
        entryX: x,
        entryDropY: dropY,
        tuckDx: 0,
        isTuck: false,
        dropY,
        features,
        afterBoard: afterBoard || null,
        afterMasks: afterMasks || null
      });
    }
  }

  // Overhang Tuck Discovery: from each direct landing (rot, entryX, entryDropY), test 1-cell horizontal slide under roof
  if (allowTucks) {
    const seenTuckKeys = new Set();
    const directCount = placements.length;
    for (let idx = 0; idx < directCount; idx++) {
      const base = placements[idx];
      const spec = getPieceRowSpecs(base.rot, base.rot);
      const rotSpec = getPieceRowSpecs(type, base.rot);
      const directMap = directDropsByRot[base.rot];
      void spec;

      for (const dx of [-1, 1]) {
        const tuckX = base.x + dx;
        if (collidesOnMasks(rowMasks, rotSpec.rows, tuckX, base.dropY)) continue;

        let tuckY = base.dropY;
        while (!collidesOnMasks(rowMasks, rotSpec.rows, tuckX, tuckY + 1)) {
          tuckY++;
        }

        // Only register as a tuck if (tuckX, tuckY) was NOT already reachable via direct vertical drop!
        if (directMap.get(tuckX) === tuckY) continue;
        const key = `${base.rot}:${tuckX}:${tuckY}`;
        if (seenTuckKeys.has(key)) continue;
        seenTuckKeys.add(key);

        const features = extractFeaturesFromMasks(
          rowMasks,
          preInfo,
          rotSpec.matrix,
          tuckX,
          tuckY,
          includeBoard,
          includeMasks
        );
        if (features.toppedOut) continue;
        const afterBoard = features.afterBoard;
        const afterMasks = features.afterMasks;
        delete features.afterBoard;
        delete features.afterMasks;
        placements.push({
          rot: base.rot,
          x: tuckX,
          entryX: base.x,
          entryDropY: base.dropY,
          tuckDx: dx,
          isTuck: true,
          dropY: tuckY,
          features,
          afterBoard: afterBoard || null,
          afterMasks: afterMasks || null
        });
      }
    }
  }

  return placements;
}

/**
 * Enumerates all reachable drop placements for `type` on `board`.
 */
export function enumerateLegalPlacements(board, type, startY = 0, options = {}) {
  const rowMasks = encodeBoardBinaryRows(board);
  if (!rowMasks) return [];
  return enumerateLegalPlacementsFromMasks(rowMasks, type, startY, options);
}
