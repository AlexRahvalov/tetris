import { PIECE_TYPES } from '../shared/tetris-core.js';
import { normalizeDuelRules } from '../shared/utils.js';
import { countBoardHoles, encodeBoardBinaryRows } from './features.js';

export const MAX_TELEMETRY_SAMPLES = 24;
export const MIN_TELEMETRY_PIECES = 6;

/**
 * Lightweight client-side recorder of human gameplay cadence, drop preferences, and sampled board placements.
 * Produces < 2 KB anonymized JSON at game end for training the adaptive Bot module.
 */
export class PlayerTelemetryTracker {
  constructor() {
    this.reset();
  }

  reset({ mode = 'solo', rules = 'race', defaultInputMethod = 'touch', nowMs = 0 } = {}) {
    this.active = false;
    this.mode = mode;
    this.rules = normalizeDuelRules(rules);
    this.touchInputs = 0;
    this.keyboardInputs = 0;
    this.defaultInputMethod = defaultInputMethod === 'keyboard' ? 'keyboard' : 'touch';

    this.piecesPlaced = 0;
    this.totalPieceMs = 0;
    this.totalThinkMs = 0;
    this.totalActions = 0;
    this.hardDrops = 0;
    this.softDrops = 0;
    this.holdsUsed = 0;
    this.holesCreated = 0;
    this.clearEvents = 0;
    this.tetrisEvents = 0;

    this.samples = [];
    this._sampleSeenCount = 0;
    this._rngState = ((Math.floor(nowMs || Date.now()) ^ 0x517cc1b7) >>> 0) || 1;
    this._currentTurn = null;
  }

  _nextRand() {
    this._rngState = (this._rngState + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this._rngState ^ (this._rngState >>> 15), 1 | this._rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  startGame({ mode = 'solo', rules = 'race', defaultInputMethod = 'touch', engine, nowMs = Date.now() } = {}) {
    this.reset({ mode, rules, defaultInputMethod, nowMs });
    this.active = true;
    if (engine && engine.current && !engine.gameOver) {
      this.onPieceSpawn(engine, nowMs);
    }
  }

  onPieceSpawn(engine, nowMs = Date.now()) {
    if (!this.active || !engine || !engine.current || engine.gameOver) return;
    const { holes } = countBoardHoles(engine.board);
    this._currentTurn = {
      pieceSeq: engine.pieceSeq,
      pieceType: engine.current.type,
      boardRows: encodeBoardBinaryRows(engine.board),
      holesBefore: holes,
      pendingGarbage:
        typeof engine.getPendingGarbageCount === 'function'
          ? engine.getPendingGarbageCount()
          : 0,
      spawnAt: nowMs,
      firstInputAt: 0,
      actions: 0,
      usedSoftDrop: false,
      usedHardDrop: false
    };
  }

  recordInput(action, source = this.defaultInputMethod, nowMs = Date.now()) {
    if (!this.active) return;
    if (source === 'keyboard') this.keyboardInputs++;
    else if (source === 'touch') this.touchInputs++;

    if (!this._currentTurn) return;
    if (this._currentTurn.firstInputAt === 0) {
      this._currentTurn.firstInputAt = nowMs;
    }
    this._currentTurn.actions++;

    if (action === 'drop') {
      this._currentTurn.usedHardDrop = true;
    } else if (action === 'down' || action === 'soft_hold') {
      this._currentTurn.usedSoftDrop = true;
    } else if (action === 'hold') {
      this.holdsUsed++;
    }
  }

  onHoldSwapped(engine, nowMs = Date.now()) {
    if (!this.active || !engine || engine.gameOver) return;
    // Re-snapshot turn for the newly swapped active piece
    this.onPieceSpawn(engine, nowMs);
  }

  onPieceLocked(lockResult, engine, nowMs = Date.now()) {
    if (!this.active || !lockResult || !this._currentTurn) return;
    const turn = this._currentTurn;
    this._currentTurn = null;

    const pieceMs = Math.max(80, Math.min(15000, nowMs - turn.spawnAt));
    const thinkMs =
      turn.firstInputAt > turn.spawnAt
        ? Math.max(40, Math.min(4000, turn.firstInputAt - turn.spawnAt))
        : Math.min(2000, pieceMs * 0.65);

    this.piecesPlaced++;
    this.totalPieceMs += pieceMs;
    this.totalThinkMs += thinkMs;
    this.totalActions += Math.max(1, turn.actions);

    if (turn.usedHardDrop) {
      this.hardDrops++;
    } else if (turn.usedSoftDrop) {
      this.softDrops++;
    }

    if (lockResult.linesCleared > 0) {
      this.clearEvents++;
      if (lockResult.linesCleared >= 4) {
        this.tetrisEvents++;
      }
    }

    if (engine && Array.isArray(engine.board)) {
      const { holes: holesAfter } = countBoardHoles(engine.board);
      const deltaHoles = Math.max(0, holesAfter - turn.holesBefore);
      this.holesCreated += deltaHoles;
    }

    // Reservoir-sample up to MAX_TELEMETRY_SAMPLES clean placement examples across the full match
    const locked = lockResult.lockedPiece;
    if (
      !lockResult.gameOver &&
      locked &&
      PIECE_TYPES.includes(locked.type) &&
      Array.isArray(turn.boardRows)
    ) {
      const sample = {
        b: turn.boardRows,
        p: locked.type,
        r: locked.type === 'O' ? 0 : ((Math.floor(Number(locked.rot) || 0) % 4) + 4) % 4,
        x: Math.floor(Number(locked.x) || 0),
        seq: this.piecesPlaced,
        sc: engine ? Math.max(0, Math.floor(Number(engine.score) || 0)) : 0,
        ln: engine ? Math.max(0, Math.floor(Number(engine.lines) || 0)) : 0,
        gb: turn.pendingGarbage || 0
      };
      this._sampleSeenCount++;
      if (this.samples.length < MAX_TELEMETRY_SAMPLES) {
        this.samples.push(sample);
      } else {
        const replaceIdx = Math.floor(this._nextRand() * this._sampleSeenCount);
        if (replaceIdx < MAX_TELEMETRY_SAMPLES) {
          this.samples[replaceIdx] = sample;
        }
      }
    }

    if (engine && !engine.gameOver && engine.current) {
      this.onPieceSpawn(engine, nowMs);
    }
  }

  finishGame({
    score = 0,
    lines = 0,
    level = 0,
    durationMs = 0,
    toppedOut = true,
    won = null
  } = {}) {
    if (!this.active) return null;
    this.active = false;
    this._currentTurn = null;

    if (this.piecesPlaced < MIN_TELEMETRY_PIECES) {
      return null;
    }

    const inputMethod =
      this.keyboardInputs > this.touchInputs
        ? 'keyboard'
        : this.touchInputs > 0
          ? 'touch'
          : this.defaultInputMethod;

    const n = this.piecesPlaced;
    return {
      mode: this.mode,
      rules: this.rules,
      inputMethod,
      toppedOut: Boolean(toppedOut),
      won: won === null || won === undefined ? null : Boolean(won),
      durationMs: Math.max(1000, Math.round(Number(durationMs) || this.totalPieceMs)),
      score: Math.max(0, Math.floor(Number(score) || 0)),
      lines: Math.max(0, Math.floor(Number(lines) || 0)),
      level: Math.max(0, Math.floor(Number(level) || 0)),
      piecesPlaced: n,
      avgPieceMs: Math.round(this.totalPieceMs / n),
      avgThinkMs: Math.round(this.totalThinkMs / n),
      avgActionsPerPiece: Number((this.totalActions / n).toFixed(2)),
      hardDropRate: Number((this.hardDrops / n).toFixed(4)),
      softDropRate: Number((this.softDrops / n).toFixed(4)),
      holdRate: Number(Math.min(1, this.holdsUsed / n).toFixed(4)),
      holesCreatedRate: Number((this.holesCreated / n).toFixed(4)),
      tetrisRate: Number((this.clearEvents > 0 ? this.tetrisEvents / this.clearEvents : 0).toFixed(4)),
      samples: this.samples
    };
  }
}
