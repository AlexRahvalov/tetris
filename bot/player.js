import { TetrisEngine, createRng } from '../shared/tetris-core.js';
import { clamp, normalizeDuelRules } from '../shared/utils.js';
import {
  countBoardHoles,
  encodeBoardBinaryRows,
  enumerateLegalPlacements,
  enumerateLegalPlacementsFromMasks,
  scorePlacementFeatures
} from './features.js';
import {
  BOT_DIFFICULTIES,
  calibrateBotProfile,
  normalizeBotDifficulty
} from './calibration.js';
import {
  NEURAL_INPUT_SIZE,
  encodeNeuralInput,
  evaluateNeuralDelta
} from './neural.js';

const MAX_DUEL_TRAJECTORY_STEPS = 28;

/**
 * Real-time adaptive AI opponent running on an authentic TetrisEngine instance.
 * Features:
 * - Once-per-piece drop style decision (Hard Drop vs Soft Drop)
 * - 9-0 Tetris well awareness + 2-piece lookahead (Current + Next) for 1010+ MMR
 * - Purposeful tactical Hold (saving 'I' for Tetrises, rescuing from forced holes)
 * - Context-dependent human mistakes (low on calm board, higher under speed/height/garbage pressure)
 * - Natural adrenaline hand-speed scaling as gravity levels accelerate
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
    this.rules = normalizeDuelRules(options.rules);
    this.difficulty = normalizeBotDifficulty(options.difficulty);
    this.speedScale = Math.max(0.02, Number(options.speedScale) || 1);
    this.profile =
      options.profile ||
      calibrateBotProfile(
        options.playerMmr ?? 1000,
        this.difficulty,
        options.learnedContext || null
      );
    this.botRng = createRng((this.seed ^ 0x9e3779b9) >>> 0);

    this.engine = new TetrisEngine({ seed: this.seed });
    this.humanScore = 0;
    this.humanToppedOut = false;
    this.humanMaxHeight = 0;
    this.plannedPieceSeq = -1;
    this.targetRot = 0;
    this.targetX = 3;
    this.entryX = 3;
    this.tuckDx = 0;
    this.isTuckPlan = false;
    this.currentWillHardDrop = false;
    this.currentWillSoftDropTail = false;
    this.currentStepMs = this.profile.stepMs;
    this.currentSoftStepMs = 110;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
    this.trajectory = [];
    this._trajSeenCount = 0;
    this._lastCommittedStep = null;
  }

  reset(seed) {
    this.seed = (seed ?? Date.now()) >>> 0;
    this.botRng = createRng((this.seed ^ 0x9e3779b9) >>> 0);
    this.engine.reset(this.seed);
    this.humanScore = 0;
    this.humanToppedOut = false;
    this.humanMaxHeight = 0;
    this.plannedPieceSeq = -1;
    this.isTuckPlan = false;
    this.actionCooldownMs = this.profile.thinkMs * this.speedScale;
    this.trajectory = [];
    this._trajSeenCount = 0;
    this._lastCommittedStep = null;
  }

  getDuelTrajectorySummary() {
    return {
      piecesPlaced: this.engine.pieceSeq,
      finalScore: this.engine.score,
      finalLines: this.engine.lines,
      toppedOut: Boolean(this.engine.gameOver),
      steps: this.trajectory
    };
  }

  _scoreFeatures(
    features,
    pendingGarbageOverride = null,
    comboOverride = null,
    pointsToWinOverride = null
  ) {
    const pendingGarbage =
      pendingGarbageOverride !== null
        ? pendingGarbageOverride
        : this.engine.getPendingGarbageCount();
    const combo = comboOverride !== null ? comboOverride : this.engine.combo || 0;
    const pointsToWin =
      pointsToWinOverride !== null
        ? pointsToWinOverride
        : this.rules === 'race' && this.humanToppedOut
          ? Math.max(0, this.humanScore + 1 - this.engine.score)
          : null;

    const base = scorePlacementFeatures(
      features,
      this.profile.weights,
      this.rules,
      this.profile.wellAwareness,
      {
        pendingGarbage,
        combo,
        level: this.engine.level || 0,
        pointsToWin,
        opponentMaxHeight: this.humanMaxHeight,
        skill: this.profile.skill ?? 0.35
      }
    );
    if (!this.profile.neuralModel || !(this.profile.neuralScale > 0)) {
      return base;
    }
    return (
      base +
      this.profile.neuralScale *
        evaluateNeuralDelta(this.profile.neuralModel, features, {
          rules: this.rules,
          pendingGarbage
        })
    );
  }

  /**
   * Updates live opponent score & board tactical state (Race finish-line target & Attack KO pressure).
   */
  notifyOpponentContext(ctx = {}) {
    if (ctx.score !== undefined && ctx.score !== null) {
      this.humanScore = Math.max(0, Math.floor(Number(ctx.score) || 0));
    }
    if (ctx.toppedOut !== undefined) {
      this.humanToppedOut = Boolean(ctx.toppedOut);
    }
    if (ctx.maxHeight !== undefined && ctx.maxHeight !== null) {
      this.humanMaxHeight = clamp(Math.floor(Number(ctx.maxHeight) || 0), 0, 20);
    }
  }

  /**
   * Updates live opponent score so 'match' («Мой уровень») mode can gently relax/focus (±18%)
   * without cheating physics or affecting fixed 'easy' / 'master' benchmarks.
   */
  notifyHumanScore(score) {
    this.notifyOpponentContext({ score });
  }

  receiveGarbage(lines, holeCol = null) {
    return this.engine.enqueueGarbage(lines, holeCol);
  }

  _getLivePacingModifiers(maxHeight = 0) {
    if (this.difficulty !== BOT_DIFFICULTIES.MATCH) {
      return { delayMult: 1.0, hardDropMult: 1.0 };
    }
    // Never relax tempo in Attack mode when defending incoming garbage or high stack!
    if (
      this.rules === 'attack' &&
      (this.engine.getPendingGarbageCount() > 0 || maxHeight >= 10)
    ) {
      return { delayMult: 1.0, hardDropMult: 1.0 };
    }
    const lead = this.engine.score - this.humanScore;
    if (lead > 400) {
      // Bot is pulling ahead -> gently relax tempo up to +20%
      const t = clamp((lead - 400) / 1500, 0, 1);
      return {
        delayMult: 1 + t * 0.2,
        hardDropMult: 1 - t * 0.34
      };
    }
    if (lead < -500) {
      // Human is pulling ahead -> bot focuses up to -15%
      const t = clamp((-lead - 500) / 1800, 0, 1);
      return {
        delayMult: 1 - t * 0.15,
        hardDropMult: 1 + t * 0.15
      };
    }
    return { delayMult: 1.0, hardDropMult: 1.0 };
  }

  _getLevelSpeedMultipliers() {
    const lvl = Math.min(13, Math.max(0, this.engine.level || 0));
    const skill = clamp(Number(this.profile.skill) || 0.35, 0, 1);
    // Humans accelerate decision & finger speed as gravity speeds up (stronger for higher-MMR players)
    const thinkScale = clamp(1 - lvl * (0.019 + skill * 0.025), 0.46, 1.0);
    const stepScale = clamp(1 - lvl * (0.011 + skill * 0.018), 0.55, 1.0);
    return { thinkScale, stepScale };
  }

  _computeContextualMistakeRate(pieceType, maxHeight) {
    const base = clamp(Number(this.profile.mistakeRate) ?? 0.12, 0.008, 0.48);
    const lvl = this.engine.level || 0;
    const pendingGarbage = this.engine.getPendingGarbageCount();

    let mult = 1.0;
    if (maxHeight <= 6 && lvl <= 2 && pendingGarbage === 0) {
      // Calm low board at slow speed: humans rarely make unforced errors
      mult = 0.42;
    } else if (maxHeight <= 9 && lvl <= 4 && pendingGarbage === 0) {
      mult = 0.78;
    } else {
      if (maxHeight >= 11) {
        mult *= 1.12 + Math.min(0.48, (maxHeight - 10) * 0.08);
      }
      if (lvl >= 5) {
        mult *= 1 + Math.min(0.55, (lvl - 4) * 0.075);
      }
    }

    if (pieceType === 'S' || pieceType === 'Z') {
      mult *= 1.18;
    }
    if (pendingGarbage >= 3) {
      mult *= 1.22;
    }

    return clamp(base * mult, 0.006, 0.52);
  }

  _bestSinglePlyScoreFromMasks(rowMasks, type, pendingGarbage = 0, combo = 0, pointsToWin = null) {
    const nextCandidates = enumerateLegalPlacementsFromMasks(rowMasks, type, 0, {
      allowTucks: Boolean(this.profile.allowTucks)
    });
    if (nextCandidates.length === 0) return -40;
    let best = -Infinity;
    for (const c of nextCandidates) {
      const s = this._scoreFeatures(c.features, pendingGarbage, combo, pointsToWin);
      if (s > best) best = s;
    }
    return best;
  }

  _choosePlacementForType(type, startY = 0, nextType = null, maxHeight = 0) {
    const branches =
      nextType && (this.profile.lookaheadBranches || 0) > 0
        ? this.profile.lookaheadBranches
        : 0;
    const allowTucks = Boolean(this.profile.allowTucks);

    const rowMasks = encodeBoardBinaryRows(this.engine.board);
    const candidates = rowMasks
      ? enumerateLegalPlacementsFromMasks(rowMasks, type, startY, {
          includeMasks: branches > 0,
          allowTucks
        })
      : enumerateLegalPlacements(this.engine.board, type, startY);
    if (candidates.length === 0) {
      return {
        bestScore: -1e6,
        bestRot: 0,
        bestX: 3,
        entryX: 3,
        tuckDx: 0,
        isTuck: false,
        features: null,
        xVec: null,
        altMeanVec: null
      };
    }

    const pendingGarbage = this.engine.getPendingGarbageCount();
    const curCombo = this.engine.combo || 0;
    const curLevel = this.engine.level || 0;
    const curPointsToWin =
      this.rules === 'race' && this.humanToppedOut
        ? Math.max(0, this.humanScore + 1 - this.engine.score)
        : null;
    const LINE_BASE_PTS = [0, 40, 100, 300, 1200];

    const scored = candidates.map((c) => {
      const onePly = this._scoreFeatures(c.features, pendingGarbage, curCombo, curPointsToWin);
      const tieJitter = (this.botRng() - 0.5) * 2 * (this.profile.noiseRange || 0.25) * 0.35;
      return {
        rot: c.rot,
        x: c.x,
        entryX: c.entryX ?? c.x,
        tuckDx: c.tuckDx || 0,
        isTuck: Boolean(c.isTuck),
        features: c.features,
        afterMasks: c.afterMasks,
        onePly,
        rawScore: onePly,
        score: onePly + tieJitter
      };
    });

    // Sort by 1-ply score first so 2-piece lookahead only expands the top K promising branches (< 0.08ms via bitmasks!)
    scored.sort((a, b) => b.onePly - a.onePly);

    if (branches > 0 && nextType) {
      const topCount = Math.min(branches, scored.length);
      for (let i = 0; i < topCount; i++) {
        const item = scored[i];
        if (item.afterMasks) {
          const cleared1 = item.features?.linesCleared || 0;
          const nextGarb = Math.max(0, pendingGarbage - cleared1);
          const nextCombo = cleared1 > 0 ? curCombo + 1 : 0;
          const gainedPts =
            cleared1 > 0
              ? LINE_BASE_PTS[Math.min(4, cleared1)] * (curLevel + 1) +
                (curCombo >= 1 ? 50 * curCombo * (curLevel + 1) : 0)
              : 0;
          const nextPointsToWin =
            curPointsToWin !== null ? Math.max(0, curPointsToWin - gainedPts) : null;
          // If 1st move already wins Race outright, no need to discount or risk 2nd ply!
          const nextBest =
            curPointsToWin !== null && curPointsToWin > 0 && gainedPts >= curPointsToWin
              ? 8.0
              : this._bestSinglePlyScoreFromMasks(
                  item.afterMasks,
                  nextType,
                  nextGarb,
                  nextCombo,
                  nextPointsToWin
                );
          item.rawScore = item.onePly + 0.58 * nextBest;
          const tieJitter = (this.botRng() - 0.5) * 2 * (this.profile.noiseRange || 0.25) * 0.3;
          item.score = item.rawScore + tieJitter;
        }
      }
      // Keep non-expanded branches comparable on the same scale by shifting them by top branch's future baseline
      if (topCount < scored.length && scored[0].afterMasks) {
        const baselineFuture = (scored[0].rawScore - scored[0].onePly) * 0.85;
        for (let i = topCount; i < scored.length; i++) {
          scored[i].rawScore += baselineFuture;
          scored[i].score += baselineFuture;
        }
      }
      scored.sort((a, b) => b.score - a.score);
    }

    // Build baseline alternative feature vector over top candidates for RL policy-gradient learning
    const altPool = scored.slice(0, Math.min(6, scored.length));
    const topRaw = altPool[0].rawScore;
    let altWeightSum = 0;
    const altMeanVec = new Array(NEURAL_INPUT_SIZE).fill(0);
    const nCtx = { rules: this.rules, pendingGarbage };
    for (const item of altPool) {
      const w = Math.exp(clamp((item.rawScore - topRaw) / 2.0, -15, 0));
      altWeightSum += w;
      const v = encodeNeuralInput(item.features, nCtx);
      for (let k = 0; k < NEURAL_INPUT_SIZE; k++) {
        altMeanVec[k] += w * v[k];
      }
    }
    if (altWeightSum > 0) {
      for (let k = 0; k < NEURAL_INPUT_SIZE; k++) {
        altMeanVec[k] = Number((altMeanVec[k] / altWeightSum).toFixed(4));
      }
    }

    let picked = scored[0];

    // Context-dependent human mistake sampling via Softmax over Top-4 candidates
    const mistakeRate = this._computeContextualMistakeRate(type, maxHeight);
    if (scored.length > 1 && this.botRng() < mistakeRate) {
      const pool = scored.slice(0, Math.min(4, scored.length));
      const temp = Math.max(0.55, this.profile.temperature || 2.0);
      const topScore = pool[0].rawScore;
      const weights = pool.map((item) =>
        Math.exp(clamp((item.rawScore - topScore) / temp, -12, 0))
      );
      let totalW = 0;
      for (const w of weights) totalW += w;
      let r = this.botRng() * totalW;
      for (let i = 0; i < pool.length; i++) {
        r -= weights[i];
        if (r <= 0) {
          picked = pool[i];
          break;
        }
      }
    }

    return {
      bestScore: picked.rawScore,
      bestRot: picked.rot,
      bestX: picked.x,
      entryX: picked.entryX ?? picked.x,
      tuckDx: picked.tuckDx || 0,
      isTuck: Boolean(picked.isTuck),
      features: picked.features,
      xVec: encodeNeuralInput(picked.features, nCtx).map((v) => Number(v.toFixed(4))),
      altMeanVec
    };
  }

  _shouldSwapWithHold(cur, primary, boardHoles, maxHeight) {
    if (!this.engine.canHold()) return false;
    const heldEntry = this.engine.getHoldPiece();
    const nextEntry = this.engine.getNextPiece();
    const altEntry = heldEntry || nextEntry;
    if (!altEntry || altEntry.type === cur.type) return false;

    const effMmr = this.profile.effectiveMmr ?? this.profile.botMmr ?? 1000;
    const skill = clamp(Number(this.profile.skill) || 0.35, 0, 1);
    const pendingGarbage = this.engine.getPendingGarbageCount();
    const effectiveHeight = maxHeight + pendingGarbage;

    // 1. Pull saved 'I' out of Hold immediately when a 3/4-line clear or danger/garbage rescue is ready!
    if (heldEntry && heldEntry.type === 'I' && effMmr >= 960) {
      const iPlan = this._choosePlacementForType('I', 0, nextEntry?.type || null, maxHeight);
      if (
        (iPlan.features?.linesCleared >= 3 && iPlan.bestScore > primary.bestScore + 1.5) ||
        (effectiveHeight >= 12 && iPlan.bestScore > primary.bestScore + 2.2)
      ) {
        return true;
      }
      // Keep 'I' safely reserved in Hold until the well or defense is needed!
      return false;
    }

    // 2. Save 'I' into empty/non-I Hold pocket if current board isn't ready for a 3/4-line clear yet (and not under heavy garbage attack!)
    if (
      cur.type === 'I' &&
      effMmr >= 980 &&
      effectiveHeight <= 10 &&
      pendingGarbage <= 2 &&
      (primary.features?.linesCleared || 0) < 3 &&
      this.botRng() < clamp(0.35 + skill * 0.55, 0.35, 0.92)
    ) {
      const futureLook = heldEntry ? nextEntry?.type || null : null;
      const altPlan = this._choosePlacementForType(altEntry.type, 0, futureLook, maxHeight);
      if (altPlan.features && altPlan.features.holes <= boardHoles) {
        return true;
      }
    }

    // 3. Hole-Rescue Hold: active piece forces a new hole -> check Hold pocket purposefully
    const createsNewHole = primary.features && primary.features.holes > boardHoles;
    if (createsNewHole && effMmr >= 880 && this.botRng() < clamp(0.38 + skill * 0.58, 0.38, 0.96)) {
      const futureLook = heldEntry ? nextEntry?.type || null : null;
      const altPlan = this._choosePlacementForType(altEntry.type, 0, futureLook, maxHeight);
      if (altPlan.bestScore > primary.bestScore + 1.6) {
        return true;
      }
    }

    // 4. Opportunistic upgrade at player's natural Hold frequency
    const holdRate = (this.profile.holdRate ?? 0.16) * 0.45;
    if (effMmr >= 950 && this.botRng() < holdRate) {
      const futureLook = heldEntry ? nextEntry?.type || null : null;
      const altPlan = this._choosePlacementForType(altEntry.type, 0, futureLook, maxHeight);
      if (altPlan.bestScore > primary.bestScore + 3.6) {
        return true;
      }
    }

    return false;
  }

  _planForCurrentPiece() {
    const cur = this.engine.current;
    if (!cur || this.engine.gameOver) return;

    const { holes: boardHoles, maxHeight } = countBoardHoles(this.engine.board);
    const nextEntry = this.engine.getNextPiece();
    const primary = this._choosePlacementForType(
      cur.type,
      cur.y,
      nextEntry?.type || null,
      maxHeight
    );

    if (this._shouldSwapWithHold(cur, primary, boardHoles, maxHeight)) {
      if (this.engine.hold() && this.engine.current && !this.engine.gameOver) {
        const postNext = this.engine.getNextPiece();
        const postHold = this._choosePlacementForType(
          this.engine.current.type,
          this.engine.current.y,
          postNext?.type || null,
          maxHeight
        );
        this._commitPiecePlan(this.engine.current.type, postHold, maxHeight);
        return;
      }
    }

    this._commitPiecePlan(cur.type, primary, maxHeight);
  }

  _commitPiecePlan(pieceType, plan, precomputedMaxHeight = null) {
    this.plannedPieceSeq = this.engine.pieceSeq;
    this.targetRot = plan.bestRot;
    this.targetX = plan.bestX;
    this.isTuckPlan = Boolean(plan.isTuck);
    this.entryX = this.isTuckPlan ? plan.entryX : plan.bestX;
    this.tuckDx = this.isTuckPlan ? plan.tuckDx : 0;

    if (plan.xVec) {
      const traceStep = {
        seq: this.engine.pieceSeq,
        xVec: plan.xVec,
        altMeanVec: plan.altMeanVec || null,
        scoreBefore: this.engine.score,
        linesBefore: this.engine.lines,
        garbageSent: 0
      };
      this._lastCommittedStep = traceStep;
      this._trajSeenCount++;
      if (this.trajectory.length < MAX_DUEL_TRAJECTORY_STEPS) {
        this.trajectory.push(traceStep);
      } else {
        // Always keep the last 6 steps (crucial for learning top-out causes) and reservoir-sample earlier steps
        const replaceableSpan = MAX_DUEL_TRAJECTORY_STEPS - 6;
        const rIdx = Math.floor(this.botRng() * this._trajSeenCount);
        if (rIdx < replaceableSpan) {
          this.trajectory[rIdx] = traceStep;
        } else {
          this.trajectory.splice(replaceableSpan, 1);
          this.trajectory.push(traceStep);
        }
      }
    }

    const maxHeight =
      precomputedMaxHeight !== null
        ? precomputedMaxHeight
        : countBoardHoles(this.engine.board).maxHeight;
    const { delayMult, hardDropMult } = this._getLivePacingModifiers(maxHeight);
    const { thinkScale, stepScale } = this._getLevelSpeedMultipliers();

    // Decide drop style ONCE per piece (tuck maneuvers always descend via soft-drop into entryX first!)
    const baseHd = this.profile.hardDropRate ?? this.profile.hardDropChance ?? 0.35;
    const effectiveHdRate = clamp(baseHd * hardDropMult, 0.04, 0.97);
    this.currentWillHardDrop = this.isTuckPlan ? false : this.botRng() < effectiveHdRate;
    this.currentWillSoftDropTail =
      !this.currentWillHardDrop && this.botRng() < (this.profile.softDropRate ?? 0.45);

    // Natural human per-piece timing variance (±22%) + extra pause on S/Z or high danger stack
    const humanJitter = 0.78 + this.botRng() * 0.44;
    const complexityPause =
      (pieceType === 'S' || pieceType === 'Z' ? 1.14 : 1.0) * (maxHeight >= 13 ? 1.1 : 1.0);

    const pieceThinkMs =
      this.profile.thinkMs * thinkScale * humanJitter * complexityPause * delayMult;
    this.currentStepMs = Math.max(
      48,
      this.profile.stepMs * stepScale * (0.86 + this.botRng() * 0.28) * delayMult
    );
    // Human soft-drop drag cadence when guiding a non-hard-dropped piece onto the stack (~65..140ms/row)
    this.currentSoftStepMs = Math.max(
      38,
      Math.round((142 - this.profile.skill * 75) * stepScale * delayMult)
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
      if (this._lastCommittedStep) {
        this._lastCommittedStep.garbageSent += tickRes.garbageSent || 0;
      }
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

      const desiredX = this.isTuckPlan ? this.entryX : this.targetX;
      if (cur.x !== desiredX) {
        const dx = desiredX > cur.x ? 1 : -1;
        if (this.engine.move(dx, 0)) {
          changed = true;
          continue;
        }
        if (this.isTuckPlan) {
          this.isTuckPlan = false;
        }
        this.targetX = cur.x;
      }

      // Piece is now aligned with target column & rotation: execute ONCE-per-piece drop style!
      if (this.currentWillHardDrop && !this.isTuckPlan) {
        const hd = this.engine.hardDrop();
        changed = true;
        locked = true;
        garbageSent += hd.garbageSent || 0;
        if (this._lastCommittedStep) {
          this._lastCommittedStep.garbageSent += hd.garbageSent || 0;
        }
        if (!this.engine.gameOver) {
          this._planForCurrentPiece();
        }
        break;
      }

      // Non-Hard-Drop piece: guide down via human-paced Soft Drop (+1 pt/cell instead of +2 ceiling Hard Drop)
      if (this.engine.softDropStep()) {
        changed = true;
        this.actionCooldownMs += (this.currentSoftStepMs - this.currentStepMs) * this.speedScale;
        if (this.actionCooldownMs < 8 * this.speedScale) {
          this.actionCooldownMs = 8 * this.speedScale;
        }
        continue;
      }

      // Grounded in entryX during an overhang tuck maneuver -> slide horizontally under the roof!
      if (this.isTuckPlan && cur.x !== this.targetX) {
        if (this.engine.move(this.tuckDx, 0)) {
          this.isTuckPlan = false;
          changed = true;
          continue;
        }
        this.isTuckPlan = false;
        this.targetX = cur.x;
      }

      // Grounded on stack: let natural lock delay (or scaled lock tick) finish locking cleanly
      const lockRes = this.engine.tick(Math.max(120, dtMs / this.speedScale));
      if (lockRes.locked) {
        changed = true;
        locked = true;
        garbageSent += lockRes.garbageSent || 0;
        if (this._lastCommittedStep) {
          this._lastCommittedStep.garbageSent += lockRes.garbageSent || 0;
        }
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
