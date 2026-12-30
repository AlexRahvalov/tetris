import { TetrisEngine, createRng } from '../shared/tetris-core.js';
import {
  countBoardHoles,
  enumerateLegalPlacements,
  scorePlacementFeatures
} from './features.js';
import {
  BOT_DIFFICULTIES,
  calibrateBotProfile,
  normalizeBotDifficulty
} from './calibration.js';

function clamp(v, minV, maxV) {
  return Math.max(minV, Math.min(maxV, v));
}

/**
 * Real-time adaptive AI opponent running on an authentic TetrisEngine instance.
 * Features human-like once-per-piece drop decisions, natural pause variance,
 * skill-calibrated softmax mistakes, and optional live pacing balance in 'match' mode.
 */
export class TetrisBotPlayer {
  /**
   * @param {{
   *   seed: number,
   *   playerMmr?: number,
   *   difficulty?: 'easy' | 'match' | 'master',
   *   rules?: 'race' | 'attack',
   *   speedScale?: number,
   *   learnedContext?: object | null,
   *   profile?: object | null
   * }} options
   */
  constructor(options = {}) {
    this.seed = (options.seed ?? Date.now()) >>> 0;
    this.rules = options.rules === 'attack' ? 'attack' : 'race';
    this.difficulty = normalizeBotDifficulty(options.difficulty);
    this.speedScale = Math.max(0.02, Number(options.speedScale) || 1);
    this.profile =
      options.profile ||
      calibrateBotProfile(options.playerMmr ?? 1000, this.difficulty, options.learnedContext || null);
    this.botRng = createRng((this.seed ^ 0x9e3779b9) >>> 0);

    this.engine = new TetrisEngine({ seed: this.seed });
    this.humanScore = 0;
    this.plannedPieceSeq = -1;
    this.targetRot = 0;
    this.targetX = 3;
    this.currentWillHardDrop = false;
    this.currentWillSoftDropTail = false;
    this.currentStepMs = this.profile.stepMs;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
  }

  reset(seed) {
    this.seed = (seed ?? Date.now()) >>> 0;
    this.botRng = createRng((this.seed ^ 0x9e3779b9) >>> 0);
    this.engine.reset(this.seed);
    this.humanScore = 0;
    this.plannedPieceSeq = -1;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
  }

  /**
   * Updates live opponent score so 'match' («Мой уровень») mode can gently relax/focus (±18%)
   * without cheating physics or affecting fixed 'easy' / 'master' benchmarks.
   */
  notifyHumanScore(score) {
    const clean = Math.max(0, Math.floor(Number(score) || 0));
    this.humanScore = clean;
  }

  receiveGarbage(lines, holeCol = null) {
    return this.engine.enqueueGarbage(lines, holeCol);
  }

  _getLivePacingModifiers() {
    if (this.difficulty !== BOT_DIFFICULTIES.MATCH) {
      return { delayMult: 1.0, hardDropMult: 1.0 };
    }
    const lead = this.engine.score - this.humanScore;
    if (lead > 400) {
      // Bot is pulling ahead -> gently relax tempo up to +20% and Hard Drop less aggressively
      const t = clamp((lead - 400) / 1400, 0, 1);
      return {
        delayMult: 1 + t * 0.2,
        hardDropMult: 1 - t * 0.35
      };
    }
    if (lead < -500) {
      // Human is pulling ahead -> bot focuses slightly up to -12%
      const t = clamp((-lead - 500) / 1600, 0, 1);
      return {
        delayMult: 1 - t * 0.12,
        hardDropMult: 1 + t * 0.15
      };
    }
    return { delayMult: 1.0, hardDropMult: 1.0 };
  }

  _choosePlacementForType(type, startY = 0) {
    const candidates = enumerateLegalPlacements(this.engine.board, type, startY);
    if (candidates.length === 0) {
      return { bestScore: -1e6, bestRot: 0, bestX: 3 };
    }

    const scored = candidates.map((c) => {
      const rawScore = scorePlacementFeatures(
        c.features,
        this.profile.weights,
        this.rules,
        this.profile.wellAwareness
      );
      // Small tie-breaking jitter so equal-value columns look natural
      const tieJitter = (this.botRng() - 0.5) * 2 * (this.profile.noiseRange || 0.25);
      return {
        rot: c.rot,
        x: c.x,
        rawScore,
        score: rawScore + tieJitter
      };
    });

    scored.sort((a, b) => b.score - a.score);

    // Human mistake sampling: occasionally choose from Top-2..5 placements via softmax
    const mistakeRate = this.profile.mistakeRate ?? 0.08;
    if (scored.length > 1 && this.botRng() < mistakeRate) {
      const pool = scored.slice(0, Math.min(5, scored.length));
      const temp = Math.max(0.5, this.profile.temperature || 2.0);
      const topScore = pool[0].rawScore;
      const weights = pool.map((item) => Math.exp(clamp((item.rawScore - topScore) / temp, -12, 0)));
      let totalW = 0;
      for (const w of weights) totalW += w;
      let r = this.botRng() * totalW;
      for (let i = 0; i < pool.length; i++) {
        r -= weights[i];
        if (r <= 0) {
          return { bestScore: pool[i].rawScore, bestRot: pool[i].rot, bestX: pool[i].x };
        }
      }
    }

    return {
      bestScore: scored[0].rawScore,
      bestRot: scored[0].rot,
      bestX: scored[0].x
    };
  }

  _planForCurrentPiece() {
    const cur = this.engine.current;
    if (!cur || this.engine.gameOver) return;

    const primary = this._choosePlacementForType(cur.type, cur.y);

    // Tactical Hold check scaled by learned/calibrated holdRate
    const holdRate = this.profile.holdRate ?? 0.35;
    if (this.engine.canHold() && this.botRng() < holdRate) {
      const altEntry = this.engine.getHoldPiece() || this.engine.getNextPiece();
      if (altEntry && altEntry.type !== cur.type) {
        const altPlan = this._choosePlacementForType(altEntry.type, 0);
        if (altPlan.bestScore > primary.bestScore + 2.8) {
          if (this.engine.hold() && this.engine.current && !this.engine.gameOver) {
            const postHold = this._choosePlacementForType(
              this.engine.current.type,
              this.engine.current.y
            );
            this._commitPiecePlan(this.engine.current.type, postHold);
            return;
          }
        }
      }
    }

    this._commitPiecePlan(cur.type, primary);
  }

  _commitPiecePlan(pieceType, plan) {
    this.plannedPieceSeq = this.engine.pieceSeq;
    this.targetRot = plan.bestRot;
    this.targetX = plan.bestX;

    const { maxHeight } = countBoardHoles(this.engine.board);
    const { delayMult, hardDropMult } = this._getLivePacingModifiers();

    // Decide drop style ONCE per piece (fixes per-tick Hard Drop score inflation!)
    const baseHd = this.profile.hardDropRate ?? this.profile.hardDropChance ?? 0.35;
    const effectiveHdRate = clamp(baseHd * hardDropMult, 0.04, 0.96);
    this.currentWillHardDrop = this.botRng() < effectiveHdRate;
    this.currentWillSoftDropTail =
      !this.currentWillHardDrop && this.botRng() < (this.profile.softDropRate ?? 0.45);

    // Natural human per-piece timing variance (±22%) + extra pause on S/Z or high danger stack
    const humanJitter = 0.78 + this.botRng() * 0.44;
    const complexityPause =
      (pieceType === 'S' || pieceType === 'Z' ? 1.14 : 1.0) * (maxHeight >= 13 ? 1.12 : 1.0);

    const pieceThinkMs = this.profile.thinkMs * humanJitter * complexityPause * delayMult;
    this.currentStepMs = Math.max(55, this.profile.stepMs * (0.86 + this.botRng() * 0.28) * delayMult);
    // Human soft-drop drag cadence when guiding a non-hard-dropped piece onto the stack (~75..145ms/row)
    this.currentSoftStepMs = Math.max(
      42,
      Math.round((145 - this.profile.skill * 75) * delayMult)
    );
    this.actionCooldownMs = pieceThinkMs * this.speedScale;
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

    // 2. Human-cadence bot action step (1 rotation, 1 shift, or planned drop per currentStepMs)
    this.actionCooldownMs -= dtMs;
    while (this.actionCooldownMs <= 0 && !this.engine.gameOver && this.engine.current) {
      this.actionCooldownMs += this.currentStepMs * this.speedScale;
      const cur = this.engine.current;

      if (cur.type !== 'O' && cur.rot !== this.targetRot) {
        const diff = (this.targetRot - cur.rot + 4) % 4;
        const dir = diff === 3 ? -1 : 1;
        if (this.engine.rotate(dir)) {
          changed = true;
          continue;
        }
        this.targetRot = cur.rot;
      }

      if (cur.x !== this.targetX) {
        const dx = this.targetX > cur.x ? 1 : -1;
        if (this.engine.move(dx, 0)) {
          changed = true;
          continue;
        }
        this.targetX = cur.x;
      }

      // Piece is now aligned with target column & rotation: execute ONCE-per-piece drop style!
      if (this.currentWillHardDrop) {
        const hd = this.engine.hardDrop();
        changed = true;
        locked = true;
        garbageSent += hd.garbageSent || 0;
        if (!this.engine.gameOver) {
          this._planForCurrentPiece();
        }
        break;
      }

      // Non-Hard-Drop piece: guide down via human-paced Soft Drop (+1 pt/cell instead of +2 ceiling Hard Drop)
      if (this.engine.softDropStep()) {
        changed = true;
        // Replace step cooldown with smooth soft-drop drag interval
        this.actionCooldownMs += (this.currentSoftStepMs - this.currentStepMs) * this.speedScale;
        if (this.actionCooldownMs < 8 * this.speedScale) {
          this.actionCooldownMs = 8 * this.speedScale;
        }
        continue;
      }

      // Grounded on stack: let natural lock delay (or Scaled lock tick) finish locking cleanly
      const lockRes = this.engine.tick(Math.max(120, dtMs / this.speedScale));
      if (lockRes.locked) {
        changed = true;
        locked = true;
        garbageSent += lockRes.garbageSent || 0;
        if (!this.engine.gameOver) {
          this._planForCurrentPiece();
        }
      }
      break;
    }

    return {
      changed,
      locked,
      garbageSent,
      gameOver: this.engine.gameOver
    };
  }
}
