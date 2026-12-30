import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  TetrisEngine,
  createRng,
  getRotatedShape
} from './tetris-core.js';

export const BOT_DIFFICULTIES = {
  EASY: 'easy',
  MATCH: 'match',
  MASTER: 'master'
};

export function normalizeBotDifficulty(raw) {
  if (raw === BOT_DIFFICULTIES.EASY) return BOT_DIFFICULTIES.EASY;
  if (raw === BOT_DIFFICULTIES.MASTER) return BOT_DIFFICULTIES.MASTER;
  return BOT_DIFFICULTIES.MATCH;
}

/**
 * Calibrates bot decision speed and placement accuracy to match a human player's Elo MMR or explicit tier.
 */
export function calibrateBotProfile(playerMmr = 1000, difficulty = BOT_DIFFICULTIES.MATCH) {
  const tier = normalizeBotDifficulty(difficulty);
  let targetMmr = Number(playerMmr) || 1000;
  if (tier === BOT_DIFFICULTIES.EASY) {
    targetMmr = 800;
  } else if (tier === BOT_DIFFICULTIES.MASTER) {
    targetMmr = 1450;
  }

  const clamped = Math.max(650, Math.min(1800, Math.round(targetMmr)));
  // Normalized skill factor 0.0 (650 MMR) .. 1.0 (1650+ MMR)
  const skill = Math.max(0, Math.min(1, (clamped - 650) / 1000));

  const botMmr = clamped;
  const thinkMs = Math.round(430 - skill * 310); // ~430ms novice -> ~120ms master
  const stepMs = Math.round(230 - skill * 155); // ~230ms novice -> ~75ms master
  const noiseRange = Math.max(0.25, 4.8 - skill * 4.4);
  const hardDropChance = 0.25 + skill * 0.7;

  const displayName =
    tier === BOT_DIFFICULTIES.EASY
      ? `Бот · Лёгкий (${botMmr})`
      : tier === BOT_DIFFICULTIES.MASTER
        ? `Бот · Мастер (${botMmr})`
        : `Бот · ${botMmr} MMR`;

  return {
    botMmr,
    difficulty: tier,
    displayName,
    skill,
    thinkMs,
    stepMs,
    noiseRange,
    hardDropChance
  };
}

function collidesOnGrid(board, matrix, px, py) {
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

function evaluateCandidateBoard(board, matrix, px, py, rules = 'race') {
  const sim = board.map((row) => [...row]);
  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix[y].length; x++) {
      if (!matrix[y][x]) continue;
      const bx = px + x;
      const by = py + y;
      if (by < 0) return -1e6; // top-out placement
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
        coveredWeight += Math.min(4, blocksAbove);
      }
    }
  }

  let aggregateHeight = 0;
  let maxHeight = 0;
  let bumpiness = 0;
  for (let x = 0; x < BOARD_WIDTH; x++) {
    aggregateHeight += heights[x];
    if (heights[x] > maxHeight) maxHeight = heights[x];
    if (x > 0) bumpiness += Math.abs(heights[x] - heights[x - 1]);
  }

  let clearReward = 0;
  if (rules === 'attack') {
    // Reward 2/3/4 line clears that send garbage, plus urgent downstacking when high
    const attackTable = [0, 0.4, 3.6, 6.2, 11.5];
    clearReward = (attackTable[cleared] || 0) + (maxHeight >= 12 ? cleared * 2.2 : 0);
  } else {
    // In score race, strongly reward 3/4-line clears while clearing safely when high
    const raceTable = [0, 0.8, 2.8, 6.0, 13.0];
    clearReward = (raceTable[cleared] || 0) + (maxHeight >= 13 ? cleared * 2.0 : 0);
  }

  const dangerPenalty = maxHeight > 14 ? (maxHeight - 14) * 3.2 : 0;

  return (
    clearReward -
    holes * 7.6 -
    coveredWeight * 1.1 -
    aggregateHeight * 0.46 -
    bumpiness * 0.34 -
    dangerPenalty
  );
}

/**
 * Real-time adaptive AI opponent running on an authentic TetrisEngine instance.
 */
export class TetrisBotPlayer {
  /**
   * @param {{
   *   seed: number,
   *   playerMmr?: number,
   *   rules?: 'race' | 'attack',
   *   speedScale?: number
   * }} options
   */
  constructor(options) {
    this.seed = (options.seed ?? Date.now()) >>> 0;
    this.rules = options.rules === 'attack' ? 'attack' : 'race';
    this.difficulty = normalizeBotDifficulty(options.difficulty);
    this.speedScale = Math.max(0.02, Number(options.speedScale) || 1);
    this.profile = calibrateBotProfile(options.playerMmr ?? 1000, this.difficulty);
    this.botRng = createRng((this.seed ^ 0x9e3779b9) >>> 0);

    this.engine = new TetrisEngine({ seed: this.seed });
    this.plannedPieceSeq = -1;
    this.targetRot = 0;
    this.targetX = 3;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
  }

  reset(seed) {
    this.seed = (seed ?? Date.now()) >>> 0;
    this.botRng = createRng((this.seed ^ 0x9e3779b9) >>> 0);
    this.engine.reset(this.seed);
    this.plannedPieceSeq = -1;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
  }

  receiveGarbage(lines, holeCol = null) {
    return this.engine.enqueueGarbage(lines, holeCol);
  }

  _bestPlacementForType(type, startY = 0) {
    const maxRots = type === 'O' ? 1 : 4;
    let bestScore = -Infinity;
    let bestRot = 0;
    let bestX = 3;

    for (let rot = 0; rot < maxRots; rot++) {
      const matrix = getRotatedShape(type, rot);
      for (let x = -2; x < BOARD_WIDTH + 2; x++) {
        if (collidesOnGrid(this.engine.board, matrix, x, startY)) continue;
        let dropY = startY;
        while (!collidesOnGrid(this.engine.board, matrix, x, dropY + 1)) {
          dropY++;
        }
        const rawScore = evaluateCandidateBoard(
          this.engine.board,
          matrix,
          x,
          dropY,
          this.rules
        );
        const jitter = (this.botRng() - 0.5) * 2 * this.profile.noiseRange;
        const totalScore = rawScore + jitter;
        if (totalScore > bestScore) {
          bestScore = totalScore;
          bestRot = rot;
          bestX = x;
        }
      }
    }
    return { bestScore, bestRot, bestX };
  }

  _planForCurrentPiece() {
    const cur = this.engine.current;
    if (!cur || this.engine.gameOver) return;

    const primary = this._bestPlacementForType(cur.type, cur.y);

    // Skilled bots (MMR >= 1000) consider swapping with Hold if alternative piece fits noticeably better
    if (this.profile.botMmr >= 1000 && this.engine.canHold()) {
      const altEntry = this.engine.getHoldPiece() || this.engine.getNextPiece();
      if (altEntry && altEntry.type !== cur.type) {
        const altPlan = this._bestPlacementForType(altEntry.type, 0);
        if (altPlan.bestScore > primary.bestScore + 2.6) {
          if (this.engine.hold() && this.engine.current && !this.engine.gameOver) {
            this.plannedPieceSeq = this.engine.pieceSeq;
            const postHold = this._bestPlacementForType(
              this.engine.current.type,
              this.engine.current.y
            );
            this.targetRot = postHold.bestRot;
            this.targetX = postHold.bestX;
            this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
            return;
          }
        }
      }
    }

    this.plannedPieceSeq = this.engine.pieceSeq;
    this.targetRot = primary.bestRot;
    this.targetX = primary.bestX;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
  }

  /**
   * Advances the bot by dtMs, returning whether board state changed, piece locked, garbage sent, or topped out.
   */
  step(dtMs) {
    if (this.engine.gameOver || dtMs <= 0) {
      return {
        changed: false,
        locked: false,
        garbageSent: 0,
        gameOver: this.engine.gameOver
      };
    }

    if (this.plannedPieceSeq !== this.engine.pieceSeq) {
      this._planForCurrentPiece();
    }

    let changed = false;
    let locked = false;
    let garbageSent = 0;

    // 1. Natural engine gravity tick
    const tickRes = this.engine.tick(dtMs);
    if (tickRes.moved || tickRes.locked) {
      changed = true;
    }
    if (tickRes.locked) {
      locked = true;
      garbageSent += tickRes.garbageSent || 0;
      if (this.engine.gameOver) {
        return { changed: true, locked: true, garbageSent, gameOver: true };
      }
      this._planForCurrentPiece();
    }

    // 2. Human-cadence bot action step (1 rotation, 1 shift, or drop per stepMs)
    this.actionCooldownMs -= dtMs;
    while (this.actionCooldownMs <= 0 && !this.engine.gameOver && this.engine.current) {
      this.actionCooldownMs += this.profile.stepMs * this.speedScale;
      const cur = this.engine.current;

      if (cur.type !== 'O' && cur.rot !== this.targetRot) {
        const diff = (this.targetRot - cur.rot + 4) % 4;
        const dir = diff === 3 ? -1 : 1;
        if (this.engine.rotate(dir)) {
          changed = true;
          continue;
        }
        // If blocked against wall, nudge toward center or accept current orientation
        this.targetRot = cur.rot;
      }

      if (cur.x !== this.targetX) {
        const dx = this.targetX > cur.x ? 1 : -1;
        if (this.engine.move(dx, 0)) {
          changed = true;
          continue;
        }
        // Wall or stack blocked horizontal shift -> drop here
        this.targetX = cur.x;
      }

      // Aligned with target column & rotation -> Hard Drop (or fast Soft Drop for lower MMR)
      if (this.botRng() <= this.profile.hardDropChance) {
        const hd = this.engine.hardDrop();
        changed = true;
        locked = true;
        garbageSent += hd.garbageSent || 0;
        if (!this.engine.gameOver) {
          this._planForCurrentPiece();
        }
        break;
      } else if (this.engine.softDropStep()) {
        changed = true;
      } else {
        const hd = this.engine.hardDrop();
        changed = true;
        locked = true;
        garbageSent += hd.garbageSent || 0;
        if (!this.engine.gameOver) {
          this._planForCurrentPiece();
        }
        break;
      }
    }

    return {
      changed,
      locked,
      garbageSent,
      gameOver: this.engine.gameOver
    };
  }
}
