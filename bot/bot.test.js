import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  BOARD_HEIGHT,
  BOARD_WIDTH,
  TetrisEngine,
  createEmptyBoard
} from '../shared/tetris-core.js';
import {
  BOT_DIFFICULTIES,
  DEFAULT_HEURISTIC_WEIGHTS,
  PlayerTelemetryTracker,
  TetrisBotPlayer,
  WEIGHT_BOUNDS,
  calibrateBotProfile,
  computeWinrateSkillOffset,
  createBotRepository,
  decodeBoardBinaryRows,
  encodeBoardBinaryRows,
  enumerateLegalPlacements,
  fitWeightsFromMoveSamples,
  computeHumanStepReturn,
  createInitialNeuralModel,
  evaluateNeuralDelta,
  inspectNeuralInsights,
  trainNeuralOnHumanGame,
  resolveMmrBucket
} from './index.js';

test('binary 20-row board encoding round-trips 10x20 grid faithfully in 20 integers', () => {
  const board = createEmptyBoard();
  board[19][0] = 'I';
  board[19][9] = 'L';
  board[18][4] = 'T';
  board[5][7] = 'G';

  const encoded = encodeBoardBinaryRows(board);
  assert.equal(encoded.length, BOARD_HEIGHT);
  assert.equal(encoded[19], (1 << 0) | (1 << 9));
  assert.equal(encoded[18], 1 << 4);
  assert.equal(encoded[0], 0);

  const decoded = decodeBoardBinaryRows(encoded);
  assert.equal(decoded.length, BOARD_HEIGHT);
  assert.equal(decoded[19].length, BOARD_WIDTH);
  assert.notEqual(decoded[19][0], null);
  assert.notEqual(decoded[19][9], null);
  assert.equal(decoded[19][1], null);
  assert.notEqual(decoded[18][4], null);
  assert.notEqual(decoded[5][7], null);
});

test('once-per-piece drop decision eliminates runaway ceiling Hard-Drop inflation at 800-1000 MMR while Master plays sharper', () => {
  const noviceBot = new TetrisBotPlayer({
    seed: 20261230,
    playerMmr: 800,
    difficulty: BOT_DIFFICULTIES.EASY
  });
  const masterBot = new TetrisBotPlayer({
    seed: 20261230,
    playerMmr: 1450,
    difficulty: BOT_DIFFICULTIES.MASTER
  });

  // Simulate 35 seconds of real-time duel clock (80ms ticks, speedScale = 1)
  for (let t = 0; t < 35_000; t += 80) {
    if (!noviceBot.engine.gameOver) noviceBot.step(80);
    if (!masterBot.engine.gameOver) masterBot.step(80);
  }

  // Novice 800 MMR bot places ~12-22 pieces in 35s at human pace (not 40+ ceiling hard-drops!)
  assert.ok(
    noviceBot.engine.pieceSeq >= 8 && noviceBot.engine.pieceSeq <= 28,
    `Expected realistic human piece count in 35s for 800 MMR, got ${noviceBot.engine.pieceSeq}`
  );
  // Master 1450 MMR bot places noticeably more pieces and scores higher than 800 MMR novice
  assert.ok(
    masterBot.engine.pieceSeq > noviceBot.engine.pieceSeq + 8,
    `Expected Master (${masterBot.engine.pieceSeq}) to play faster than Easy (${noviceBot.engine.pieceSeq})`
  );
  assert.ok(
    masterBot.engine.score > noviceBot.engine.score,
    `Expected Master score (${masterBot.engine.score}) > Easy score (${noviceBot.engine.score})`
  );
});

test('live score-gap pacing modifier gently relaxes match bot when far ahead without touching easy/master', () => {
  const matchBot = new TetrisBotPlayer({
    seed: 42,
    playerMmr: 1000,
    difficulty: BOT_DIFFICULTIES.MATCH
  });
  const masterBot = new TetrisBotPlayer({
    seed: 42,
    playerMmr: 1450,
    difficulty: BOT_DIFFICULTIES.MASTER
  });

  matchBot.engine.score = 2200;
  matchBot.notifyHumanScore(400);
  const matchMod = matchBot._getLivePacingModifiers();
  assert.ok(matchMod.delayMult > 1.15);
  assert.ok(matchMod.hardDropMult < 0.75);

  masterBot.engine.score = 2200;
  masterBot.notifyHumanScore(400);
  const masterMod = masterBot._getLivePacingModifiers();
  assert.equal(masterMod.delayMult, 1.0);
  assert.equal(masterMod.hardDropMult, 1.0);
});

test('PlayerTelemetryTracker records human think delay, inputMethod, drop rates, and 20-row placement samples', () => {
  const engine = new TetrisEngine({ seed: 9001 });
  const tracker = new PlayerTelemetryTracker();

  let clock = 1000;
  tracker.startGame({
    mode: 'solo',
    rules: 'race',
    defaultInputMethod: 'touch',
    engine,
    nowMs: clock
  });

  for (let i = 0; i < 10; i++) {
    // Human thinks 480ms before first move and spreads placements across columns
    clock += 480;
    const targetShift = (i % 3) - 1; // -1, 0, +1
    if (targetShift < 0) {
      tracker.recordInput('left', 'touch', clock);
      engine.move(-1, 0);
      engine.move(-1, 0);
    } else if (targetShift > 0) {
      tracker.recordInput('right', 'touch', clock);
      engine.move(1, 0);
      engine.move(1, 0);
    } else {
      tracker.recordInput('rotate', 'touch', clock);
      engine.rotate(1);
    }

    if (i === 2 && engine.canHold()) {
      clock += 160;
      tracker.recordInput('hold', 'touch', clock);
      if (engine.hold()) {
        tracker.onHoldSwapped(engine, clock);
      }
      clock += 400;
      tracker.recordInput('right', 'touch', clock);
      engine.move(1, 0);
    }

    clock += 260;
    if (i % 2 === 0) {
      tracker.recordInput('drop', 'touch', clock);
      const res = engine.hardDrop();
      tracker.onPieceLocked(res, engine, clock);
    } else {
      tracker.recordInput('down', 'touch', clock);
      while (!engine.isGrounded()) {
        engine.softDropStep();
      }
      const res = engine.lockCurrent();
      tracker.onPieceLocked(res, engine, clock);
    }
    if (engine.gameOver) break;
  }

  const payload = tracker.finishGame({
    score: engine.score,
    lines: engine.lines,
    level: engine.level,
    durationMs: clock - 1000
  });

  assert.ok(payload);
  assert.equal(payload.inputMethod, 'touch');
  assert.equal(payload.piecesPlaced, 10);
  assert.ok(payload.avgThinkMs >= 380 && payload.avgThinkMs <= 600);
  assert.equal(payload.hardDropRate, 0.5);
  assert.equal(payload.softDropRate, 0.5);
  assert.ok(payload.holdRate > 0);
  assert.equal(payload.samples.length, 10);
  assert.equal(payload.samples[0].b.length, 20);
});

test('imitation learning shifts heuristic weights toward demonstrated right-well Tetris stacking style within safe bounds', () => {
  // Board with heights [2,2,2,2,2,2,2,0,0,0] where player deliberately stacks cols 7-8 with 'O'
  // to preserve a clean 2-deep right-edge well in col 9 (wellBonus = 2) rather than flattening col 8-9
  const board = createEmptyBoard();
  for (let y = 18; y < 20; y++) {
    for (let x = 0; x < 7; x++) {
      board[y][x] = 'T';
    }
  }
  const encoded = encodeBoardBinaryRows(board);
  const candidates = enumerateLegalPlacements(board, 'O', 0);
  const wellMove = candidates.find((c) => c.features.wellBonus >= 2 && c.features.holes === 0);
  assert.ok(wellMove, 'Expected legal O placement building a clean right-edge well');

  const samples = Array.from({ length: 14 }, () => ({
    b: encoded,
    p: 'O',
    r: wellMove.rot,
    x: wellMove.x
  }));

  // Start from zero well preference and verify imitation learning learns the player's well-building habit
  const startWeights = {
    ...DEFAULT_HEURISTIC_WEIGHTS,
    wellBonus: 0.0
  };
  const { weights: learned, acceptedSamples } = fitWeightsFromMoveSamples(startWeights, samples, {
    rules: 'race',
    lines: 24,
    learningRate: 0.12,
    l2Reg: 0.0
  });

  assert.equal(acceptedSamples, 14);
  assert.ok(
    learned.wellBonus > 0.05,
    `Expected wellBonus weight to increase from 0, got ${learned.wellBonus}`
  );
  for (const [key, [minV, maxV]] of Object.entries(WEIGHT_BOUNDS)) {
    assert.ok(learned[key] >= minV && learned[key] <= maxV, `Weight ${key} out of safe bounds`);
  }
});

test('SQLite bot repository blends player telemetry by MMR bucket & input method and auto-tunes Match winrate', () => {
  const db = new DatabaseSync(':memory:');
  const repo = createBotRepository(db);

  assert.equal(resolveMmrBucket(820), 'novice');
  assert.equal(resolveMmrBucket(1020), 'intermediate');
  assert.equal(resolveMmrBucket(1250), 'advanced');
  assert.equal(resolveMmrBucket(1480), 'master');

  const coldProfile = repo.getCalibratedProfile({
    playerMmr: 1000,
    difficulty: BOT_DIFFICULTIES.MATCH,
    inputMethod: 'touch'
  });
  assert.equal(coldProfile.learnedAlpha, 0);
  assert.equal(coldProfile.winrateOffsetMmr, 0);

  // Feed 20 relaxed mobile touch games (slow thinkMs ~780ms, low hardDropRate ~0.10)
  for (let g = 0; g < 20; g++) {
    const res = repo.ingestTelemetry({
      userMmr: 1010,
      payload: {
        mode: 'solo',
        rules: 'race',
        inputMethod: 'touch',
        piecesPlaced: 25,
        score: 1200,
        lines: 8,
        avgPieceMs: 2200,
        avgThinkMs: 780,
        avgActionsPerPiece: 4.2,
        hardDropRate: 0.1,
        softDropRate: 0.35,
        holdRate: 0.15,
        holesCreatedRate: 0.22,
        tetrisRate: 0.05,
        samples: []
      }
    });
    assert.equal(res.ok, true);
  }

  // Feed 6 fast desktop keyboard games in the same MMR bucket
  for (let g = 0; g < 6; g++) {
    repo.ingestTelemetry({
      userMmr: 1030,
      payload: {
        mode: 'ranked',
        rules: 'attack',
        inputMethod: 'keyboard',
        piecesPlaced: 35,
        score: 3200,
        lines: 18,
        avgPieceMs: 1050,
        avgThinkMs: 290,
        avgActionsPerPiece: 4.5,
        hardDropRate: 0.78,
        softDropRate: 0.4,
        holdRate: 0.55,
        holesCreatedRate: 0.08,
        tetrisRate: 0.3,
        samples: []
      }
    });
  }

  const learnedTouch = repo.getCalibratedProfile({
    playerMmr: 1000,
    difficulty: BOT_DIFFICULTIES.MATCH,
    inputMethod: 'touch'
  });
  const learnedKeyboard = repo.getCalibratedProfile({
    playerMmr: 1000,
    difficulty: BOT_DIFFICULTIES.MATCH,
    rules: 'attack',
    inputMethod: 'keyboard'
  });

  assert.ok(learnedTouch.learnedAlpha > 0.5);
  // Touch bot adapts to slower mobile pace & lower Hard Drop rate than keyboard bot!
  assert.ok(learnedTouch.thinkMs > learnedKeyboard.thinkMs + 80);
  assert.ok(learnedTouch.hardDropRate < learnedKeyboard.hardDropRate);

  // Layer 3: Record 10 bot wins vs 1 human win in 'match' mode -> bot automatically softens its effective MMR!
  for (let i = 0; i < 10; i++) {
    repo.recordBotMatchOutcome({ playerMmr: 1000, difficulty: 'match', botWon: true });
  }
  repo.recordBotMatchOutcome({ playerMmr: 1000, difficulty: 'match', botWon: false });

  assert.ok(computeWinrateSkillOffset(10, 1) < -80);
  const autoSoftened = repo.getCalibratedProfile({
    playerMmr: 1000,
    difficulty: BOT_DIFFICULTIES.MATCH,
    inputMethod: 'touch'
  });
  assert.ok(autoSoftened.winrateOffsetMmr < -80);
  assert.ok(autoSoftened.effectiveMmr < 920);
  // Display name keeps the player's clean MMR label
  assert.equal(autoSoftened.botMmr, 1000);

  const summary = repo.getLearningSummary();
  assert.equal(summary.totalGamesLearned, 26);
  assert.equal(summary.totalBotDuels, 11);

  // Regression check: ingesting move samples without explicit l2Reg preserves finite, uncorrupted weights
  const sampleRes = repo.ingestTelemetry({
    userMmr: 1015,
    payload: {
      mode: 'solo',
      rules: 'race',
      inputMethod: 'touch',
      piecesPlaced: 12,
      score: 640,
      lines: 4,
      avgPieceMs: 2100,
      avgThinkMs: 740,
      avgActionsPerPiece: 3.5,
      hardDropRate: 0.9,
      softDropRate: 0.05,
      holdRate: 0.05,
      holesCreatedRate: 0.16,
      tetrisRate: 0.15,
      samples: [{ b: Array(20).fill(0), p: 'T', r: 0, x: 3 }]
    }
  });
  assert.equal(sampleRes.ok, true);
  const afterMoves = repo.getCalibratedProfile({
    playerMmr: 1015,
    difficulty: BOT_DIFFICULTIES.MATCH,
    inputMethod: 'touch'
  });
  assert.ok(afterMoves.weights.holes < -7.0, `Expected holes weight < -7.0, got ${afterMoves.weights.holes}`);
  assert.ok(afterMoves.weights.tetris > 12.0, `Expected tetris weight > 12.0, got ${afterMoves.weights.tetris}`);

  // Detailed evolution observatory returns timeline events, prior vs calibrated metrics, and supports bucket reset
  const detailed = repo.getDetailedEvolution();
  assert.equal(detailed.totalGamesLearned, 27);
  const inter = detailed.buckets.find((b) => b.id === 'intermediate');
  assert.ok(inter);
  assert.ok(inter.history.length >= 4);
  assert.ok(detailed.recentEvents.length >= 4);

  repo.resetLearning('intermediate');
  const afterReset = repo.getDetailedEvolution();
  assert.equal(afterReset.totalGamesLearned, 0);
  assert.equal(afterReset.recentEvents.length, 0);
});

test('9-0 well discipline, 2-piece lookahead, and tactical Hold pull saved I-piece to score 4-line Tetrises', () => {
  const bot = new TetrisBotPlayer({
    seed: 202701,
    playerMmr: 1250,
    difficulty: BOT_DIFFICULTIES.MATCH,
    rules: 'race'
  });

  // Set up a 3-row 9-0 stack (cols 0..8 filled on rows 17..19, col 9 open well)
  bot.engine.board = createEmptyBoard();
  for (let y = 17; y < 20; y++) {
    for (let x = 0; x < 9; x++) {
      bot.engine.board[y][x] = 'J';
    }
  }
  // Give the bot an 'O' piece -> must NOT plug column 9 well!
  const oPlan = bot._choosePlacementForType('O', 0, 'T', 3);
  assert.ok(oPlan.bestX < 8, `Expected O piece to stay out of right well col 9, got x=${oPlan.bestX}`);

  // Now fill 4 rows (16..19 in cols 0..8), put 'I' in Hold and 'T' as active piece -> bot must pull 'I' from Hold!
  for (let x = 0; x < 9; x++) {
    bot.engine.board[16][x] = 'L';
  }
  bot.engine.holdPiece = { type: 'I', rot: 0 };
  bot.engine.holdUsed = false;
  bot.engine.current = {
    type: 'T',
    rot: 0,
    spawnRot: 0,
    x: 3,
    y: 0,
    matrix: [
      [0, 1, 0],
      [1, 1, 1],
      [0, 0, 0]
    ]
  };
  bot._planForCurrentPiece();
  assert.equal(bot.engine.current.type, 'I', 'Expected bot to swap saved I out of Hold for ready 4-line Tetris');
});

test('contextual mistakes, adrenaline hand-speed, cross-bucket warm transfer, and per-difficulty duel stats work accurately', () => {
  const bot = new TetrisBotPlayer({
    seed: 88,
    playerMmr: 1050,
    difficulty: BOT_DIFFICULTIES.MATCH,
    rules: 'attack'
  });

  // Calm low board at Level 0 has much lower mistake rate than high stack at Level 8 under garbage pressure
  bot.engine.level = 0;
  const calmErr = bot._computeContextualMistakeRate('O', 3);
  const lv0Speed = bot._getLevelSpeedMultipliers();
  assert.equal(lv0Speed.thinkScale, 1.0);

  bot.engine.level = 8;
  bot.engine.enqueueGarbage(4, 2);
  const pressureErr = bot._computeContextualMistakeRate('Z', 13);
  const lv8Speed = bot._getLevelSpeedMultipliers();
  assert.ok(pressureErr > calmErr * 2.5, `Expected pressureErr (${pressureErr}) > 2.5x calmErr (${calmErr})`);
  assert.ok(lv8Speed.thinkScale < 0.78, `Expected faster hand reaction at Level 8, got ${lv8Speed.thinkScale}`);

  // Cross-bucket warm transfer & unmuted MMR projection
  const db = new DatabaseSync(':memory:');
  const repo = createBotRepository(db);
  for (let i = 0; i < 30; i++) {
    repo.ingestTelemetry({
      userMmr: 1010,
      payload: {
        mode: 'solo',
        rules: 'race',
        inputMethod: 'touch',
        piecesPlaced: 120,
        score: 52000,
        lines: 62,
        avgPieceMs: 2150,
        avgThinkMs: 720,
        avgActionsPerPiece: 4.0,
        hardDropRate: 0.92,
        softDropRate: 0.05,
        holdRate: 0.12,
        holesCreatedRate: 0.16,
        tetrisRate: 0.32,
        samples: [{ b: Array(20).fill(0), p: 'T', r: 0, x: 3 }]
      }
    });
  }

  // MMR 1140 vs MMR 960 within the exact same heavily trained bucket must still differ noticeably in speed!
  const p960 = repo.getCalibratedProfile({ playerMmr: 960, difficulty: 'match', inputMethod: 'touch' });
  const p1140 = repo.getCalibratedProfile({ playerMmr: 1140, difficulty: 'match', inputMethod: 'touch' });
  assert.ok(p960.thinkMs > p1140.thinkMs + 50, `Expected 960 MMR (${p960.thinkMs}ms) slower than 1140 MMR (${p1140.thinkMs}ms)`);

  // Cold 'advanced' bucket (1220 MMR, 0 local games) inherits warm mobile Hard Drop habit + upper-tier move samples
  const p1220 = repo.getCalibratedProfile({ playerMmr: 1220, difficulty: 'match', inputMethod: 'touch' });
  assert.equal(p1220.warmBorrowed, true);
  assert.ok(p1220.hardDropRate > 0.6, `Expected warm-transferred hardDropRate > 0.6, got ${p1220.hardDropRate}`);

  // Record duels across all 3 difficulties ('easy', 'match', 'master') -> easy/master tracked without skewing match winrateOffsetMmr!
  repo.recordBotMatchOutcome({ playerMmr: 1000, difficulty: 'easy', botWon: false, humanScore: 12000, botScore: 5000 });
  repo.recordBotMatchOutcome({ playerMmr: 1000, difficulty: 'master', botWon: true, humanScore: 18000, botScore: 65000 });
  const evo = repo.getDetailedEvolution();
  assert.equal(evo.duelsByDifficulty.easy.games, 1);
  assert.equal(evo.duelsByDifficulty.easy.avgHumanScore, 12000);
  assert.equal(evo.duelsByDifficulty.master.games, 1);
  assert.equal(evo.duelsByDifficulty.master.avgBotScore, 65000);
  assert.equal(evo.duelsByDifficulty.match.games, 0);
  assert.equal(
    repo.getCalibratedProfile({ playerMmr: 1000, difficulty: 'match' }).winrateOffsetMmr,
    0
  );
});

test('data hygiene filters 0-line throwaways, blunder/ceiling moves, smurf novice pollution, Easy HD inflation, and tiny keyboard cliffs', () => {
  const db = new DatabaseSync(':memory:');
  const repo = createBotRepository(db);

  // 1. Fast 0-line Hard-Drop suicide / throwaway run is rejected cleanly
  const skippedThrow = repo.ingestTelemetry({
    userMmr: 920,
    payload: {
      mode: 'bot',
      rules: 'race',
      inputMethod: 'touch',
      piecesPlaced: 22,
      score: 380,
      lines: 0,
      avgPieceMs: 950,
      avgThinkMs: 260,
      avgActionsPerPiece: 1.4,
      hardDropRate: 0.96,
      softDropRate: 0,
      holdRate: 0,
      holesCreatedRate: 0.55,
      tetrisRate: 0,
      samples: [{ b: Array(20).fill(0), p: 'O', r: 0, x: 4 }]
    }
  });
  assert.equal(skippedThrow.ok, false);
  assert.equal(skippedThrow.skipped, true);

  // 2. Veteran player (bestScore 48k) who temporarily dipped to 925 MMR routes telemetry to intermediate, not novice!
  const routed = repo.ingestTelemetry({
    userMmr: 925,
    userBestScore: 48_750,
    userBestLines: 76,
    payload: {
      mode: 'ranked',
      rules: 'race',
      inputMethod: 'touch',
      piecesPlaced: 85,
      score: 9800,
      lines: 25,
      avgPieceMs: 2050,
      avgThinkMs: 690,
      avgActionsPerPiece: 4.1,
      hardDropRate: 0.97,
      softDropRate: 0.02,
      holdRate: 0.1,
      holesCreatedRate: 0.18,
      tetrisRate: 0.25,
      samples: []
    }
  });
  assert.equal(routed.ok, true);
  assert.equal(routed.bucket, 'intermediate');

  // 3. Even when novice / global touch has 97% Hard Drop, 'easy' («Лёгкий · 800 MMR») stays beginner-friendly (hdRate <= 0.26)
  const easyProfile = repo.getCalibratedProfile({
    playerMmr: 1000,
    difficulty: BOT_DIFFICULTIES.EASY,
    inputMethod: 'touch'
  });
  assert.ok(
    easyProfile.hardDropRate <= 0.26,
    `Expected Easy hardDropRate <= 0.26, got ${easyProfile.hardDropRate}`
  );
  assert.ok(easyProfile.thinkMs >= 640);
  assert.equal(easyProfile.lookaheadBranches, 0);

  // 4. Move-level filter rejects ceiling scramble (rows 0..3 occupied) & 2-hole blunders
  const ceilingBoard = Array(20).fill(0);
  ceilingBoard[2] = 0b0011110000; // stack already at row 2 (height 18)
  const cleanBoard = createEmptyBoard();
  for (let x = 0; x < 8; x++) cleanBoard[19][x] = 'J';
  // Placing 'I' horizontally across cols 6..9 over empty cols 8..9 on row 19 creates 2 avoidable holes with 0 lines cleared
  const blunderEncoded = encodeBoardBinaryRows(cleanBoard);
  const fitFiltered = fitWeightsFromMoveSamples(
    DEFAULT_HEURISTIC_WEIGHTS,
    [
      { b: ceilingBoard, p: 'O', r: 0, x: 4 },
      { b: blunderEncoded, p: 'I', r: 0, x: 6 }
    ],
    { rules: 'race', lines: 20 }
  );
  assert.equal(fitFiltered.acceptedSamples, 0);

  // 5. Tiny 3-game beginner keyboard sub-sample blends smoothly with 20-game touch base instead of jumping 100% to 33% error cliff
  for (let i = 0; i < 20; i++) {
    repo.ingestTelemetry({
      userMmr: 1020,
      payload: {
        mode: 'solo',
        rules: 'race',
        inputMethod: 'touch',
        piecesPlaced: 90,
        score: 18000,
        lines: 32,
        avgPieceMs: 2100,
        avgThinkMs: 700,
        avgActionsPerPiece: 4.0,
        hardDropRate: 0.9,
        softDropRate: 0.05,
        holdRate: 0.1,
        holesCreatedRate: 0.15,
        tetrisRate: 0.35,
        samples: []
      }
    });
  }
  for (let i = 0; i < 3; i++) {
    repo.ingestTelemetry({
      userMmr: 1000,
      payload: {
        mode: 'solo',
        rules: 'race',
        inputMethod: 'keyboard',
        piecesPlaced: 35,
        score: 1500,
        lines: 8,
        avgPieceMs: 3400,
        avgThinkMs: 450,
        avgActionsPerPiece: 5.0,
        hardDropRate: 0.6,
        softDropRate: 0.3,
        holdRate: 0,
        holesCreatedRate: 0.42,
        tetrisRate: 0,
        samples: []
      }
    });
  }
  const kbBlended = repo.getCalibratedProfile({
    playerMmr: 1020,
    difficulty: BOT_DIFFICULTIES.MATCH,
    inputMethod: 'keyboard'
  });
  assert.ok(
    kbBlended.mistakeRate < 0.22,
    `Expected smooth blend for 3 keyboard games (mistakeRate < 0.22), got ${kbBlended.mistakeRate}`
  );
});

test('self-learning Residual Value Neural Network learns survival value from human trajectories and RL from bot duels', () => {
  // 1. Cold-start residual output is near zero so untrained net never disrupts baseline play
  let model = createInitialNeuralModel(20261231);
  const cleanTetrisFeat = {
    single: 0,
    double: 0,
    triple: 0,
    tetris: 1,
    highClearUrgency: 0,
    holes: 0,
    coveredWeight: 0,
    aggregateHeight: 32,
    maxHeight: 5,
    bumpiness: 3,
    wellBonus: 2.5,
    wellViolation: 0
  };
  const doomedTowerFeat = {
    single: 0,
    double: 0,
    triple: 0,
    tetris: 0,
    highClearUrgency: 0,
    holes: 6,
    coveredWeight: 16,
    aggregateHeight: 132,
    maxHeight: 17,
    bumpiness: 18,
    wellBonus: 0,
    wellViolation: 1.0
  };
  assert.ok(Math.abs(evaluateNeuralDelta(model, cleanTetrisFeat, { rules: 'race' })) < 0.35);

  // 2. Train on real human trajectories: clean 9-0 setup surviving 90 more pieces vs buried-hole stack collapsing in 3 pieces
  const goodBoard = createEmptyBoard();
  for (let y = 17; y < 20; y++) {
    for (let x = 0; x < 7; x++) goodBoard[y][x] = 'J';
  }
  const goodEnc = encodeBoardBinaryRows(goodBoard);

  const badBoard = createEmptyBoard();
  for (let y = 6; y < 20; y++) {
    for (let x = 0; x < 9; x++) {
      if ((x + y) % 3 !== 0) badBoard[y][x] = 'Z';
    }
  }
  const badEnc = encodeBoardBinaryRows(badBoard);

  for (let ep = 0; ep < 10; ep++) {
    const goodRes = trainNeuralOnHumanGame(model, {
      rules: 'race',
      piecesPlaced: 120,
      lines: 56,
      score: 48000,
      samples: Array.from({ length: 8 }, (_, k) => ({
        b: goodEnc,
        p: 'O',
        r: 0,
        x: 7,
        seq: 10 + k * 2,
        ln: 4 + k,
        sc: 2000 + k * 500,
        gb: 0
      }))
    });
    model = goodRes.model;

    const badRes = trainNeuralOnHumanGame(model, {
      rules: 'race',
      piecesPlaced: 40,
      lines: 6,
      score: 1400,
      samples: Array.from({ length: 8 }, (_, k) => ({
        b: badEnc,
        p: 'O',
        r: 0,
        x: 0,
        seq: 35 + Math.min(4, k),
        ln: 6,
        sc: 1350,
        gb: 0
      }))
    });
    model = badRes.model;
  }

  const goodVal = evaluateNeuralDelta(model, cleanTetrisFeat, { rules: 'race' });
  const badVal = evaluateNeuralDelta(model, doomedTowerFeat, { rules: 'race' });
  assert.ok(
    goodVal > badVal + 1.5,
    `Expected Value Net to prefer high-survival setup (${goodVal}) over doomed tower (${badVal})`
  );

  // 3. Full SQLite repository + live bot duel RL loop
  const db = new DatabaseSync(':memory:');
  const repo = createBotRepository(db);

  // Ingest human trajectory through repository -> updates both bucket profile and neural model
  const ing = repo.ingestTelemetry({
    userMmr: 1040,
    payload: {
      mode: 'solo',
      rules: 'race',
      inputMethod: 'touch',
      piecesPlaced: 95,
      score: 28000,
      lines: 42,
      avgPieceMs: 2100,
      avgThinkMs: 700,
      avgActionsPerPiece: 4.0,
      hardDropRate: 0.85,
      softDropRate: 0.1,
      holdRate: 0.1,
      holesCreatedRate: 0.15,
      tetrisRate: 0.35,
      samples: [{ b: goodEnc, p: 'O', r: 0, x: 7, seq: 15, ln: 6, sc: 3200, gb: 0 }]
    }
  });
  assert.equal(ing.ok, true);
  assert.ok(ing.neuralTrainedSteps > 0);

  // Run an actual bot duel episode for 25 seconds to collect its own decision trajectory
  const duelProfile = repo.getCalibratedProfile({
    playerMmr: 1050,
    difficulty: BOT_DIFFICULTIES.MASTER,
    inputMethod: 'touch'
  });
  const bot = new TetrisBotPlayer({
    seed: 777,
    difficulty: BOT_DIFFICULTIES.MASTER,
    rules: 'attack',
    profile: duelProfile
  });
  for (let t = 0; t < 25_000 && !bot.engine.gameOver; t += 80) {
    bot.step(80);
  }
  const traj = bot.getDuelTrajectorySummary();
  assert.ok(traj.piecesPlaced >= 10);
  assert.ok(traj.steps.length >= 8);

  const rlOut = repo.recordBotMatchOutcome({
    playerMmr: 1050,
    difficulty: 'master',
    botWon: true,
    botScore: bot.engine.score,
    botLines: bot.engine.lines,
    humanScore: 4200,
    rules: 'attack',
    botTrajectory: traj
  });
  assert.ok(rlOut.rlTrainedSteps > 0, 'Expected RL backpropagation steps on bot duel trajectory');

  // Verify tier scaling: Master gets strongest neural influence, Easy stays gently capped <= 0.15
  const easyCal = repo.getCalibratedProfile({ playerMmr: 1000, difficulty: 'easy' });
  const matchCal = repo.getCalibratedProfile({ playerMmr: 1050, difficulty: 'match' });
  const masterCal = repo.getCalibratedProfile({ playerMmr: 1050, difficulty: 'master' });
  assert.ok(masterCal.neuralScale > matchCal.neuralScale);
  assert.ok(matchCal.neuralScale > easyCal.neuralScale);
  assert.ok(easyCal.neuralScale <= 0.15);

  // Verify Admin observatory insights & isolated neural reset
  const evo = repo.getDetailedEvolution();
  assert.equal(evo.neural.humanEpisodes, 1);
  assert.equal(evo.neural.botDuelEpisodes, 1);
  assert.equal(evo.neural.probes.length, 5);

  repo.resetLearning('neural');
  const afterNeuralReset = repo.getDetailedEvolution();
  assert.equal(afterNeuralReset.neural.totalEpisodes, 0);
  assert.equal(afterNeuralReset.totalGamesLearned, 1, 'Resetting neural net must preserve bucket games');
});

test('right-censored duel wins, zero-centered negative tower probes, and Attack-mode garbage defense work accurately', () => {
  // 1. A short 18-piece Attack duel victory (toppedOut: false, won: true, 712 pts) is rewarded, NOT penalized as collapse!
  const winRet = computeHumanStepReturn(
    { seq: 16, ln: 4, sc: 712, gb: 2 },
    { piecesPlaced: 18, lines: 4, score: 712, mode: 'bot', rules: 'attack', toppedOut: false, won: true }
  );
  const collapseRet = computeHumanStepReturn(
    { seq: 16, ln: 1, sc: 280, gb: 4 },
    { piecesPlaced: 18, lines: 1, score: 280, mode: 'bot', rules: 'attack', toppedOut: true, won: false }
  );
  assert.ok(winRet > 0.2, `Expected positive return for 18-piece Attack knockout win, got ${winRet}`);
  assert.ok(collapseRet < -0.3, `Expected negative return for 18-piece top-out loss, got ${collapseRet}`);

  // 2. Contrastive & structural neural training keeps clean Tetris positive AND buried-hole/garbage towers strictly negative!
  let model = createInitialNeuralModel(20261231);
  const wellBoard = createEmptyBoard();
  for (let y = 17; y < 20; y++) {
    for (let x = 0; x < 7; x++) wellBoard[y][x] = 'L';
  }
  const wellEnc = encodeBoardBinaryRows(wellBoard);
  const tetrisReadyBoard = createEmptyBoard();
  for (let y = 16; y < 20; y++) {
    for (let x = 0; x < 9; x++) tetrisReadyBoard[y][x] = 'J';
  }
  const tetrisReadyEnc = encodeBoardBinaryRows(tetrisReadyBoard);

  for (let i = 0; i < 16; i++) {
    model = trainNeuralOnHumanGame(model, {
      mode: 'solo',
      rules: 'race',
      toppedOut: false,
      piecesPlaced: 110,
      lines: 48,
      score: 42000,
      samples: [
        { b: wellEnc, p: 'O', r: 0, x: 7, seq: 20, ln: 10, sc: 6000, gb: 0 },
        { b: tetrisReadyEnc, p: 'I', r: 1, x: 7, seq: 24, ln: 14, sc: 8400, gb: 0 }
      ]
    }).model;
  }
  const insights = inspectNeuralInsights(model);
  const tetrisProbe = insights.probes.find((p) => p.id === 'clean_tetris_race');
  const wellProbe = insights.probes.find((p) => p.id === 'flat_well_setup');
  const towerProbe = insights.probes.find((p) => p.id === 'buried_holes_tower');
  assert.ok(tetrisProbe.deltaV > 1.0, `Expected positive DeltaV on clean Tetris, got ${tetrisProbe.deltaV}`);
  assert.ok(wellProbe.deltaV > 0.5, `Expected positive DeltaV on flat 9-0 well, got ${wellProbe.deltaV}`);
  assert.ok(towerProbe.deltaV < -0.8, `Expected strictly negative DeltaV on buried-holes tower, got ${towerProbe.deltaV}`);

  // 3. In Attack mode with incoming garbage (+5), match bot does NOT slow down tempo even when ahead on score,
  // and willingly clears right-well rows to cancel imminent garbage push!
  const attackBot = new TetrisBotPlayer({
    seed: 515,
    playerMmr: 1080,
    difficulty: BOT_DIFFICULTIES.MATCH,
    rules: 'attack'
  });
  attackBot.engine.score = 2400;
  attackBot.notifyHumanScore(900);
  attackBot.receiveGarbage(5, 3);
  const pacingUnderGarbage = attackBot._getLivePacingModifiers(9);
  assert.equal(pacingUnderGarbage.delayMult, 1.0, 'Attack bot must not relax tempo while pending garbage > 0');

  // Set up 9-row stack where col 9 has a 2-row clear opportunity with 'I' / 'L' under +5 incoming garbage
  attackBot.engine.board = createEmptyBoard();
  for (let y = 11; y < 20; y++) {
    for (let x = 0; x < 9; x++) {
      if (y >= 18 || x !== 4) attackBot.engine.board[y][x] = 'T';
    }
  }
  const rescuePlan = attackBot._choosePlacementForType('I', 0, 'O', 9);
  assert.ok(
    (rescuePlan.features?.linesCleared || 0) >= 2,
    `Expected Attack bot under +5 garbage to clear lines immediately, got ${rescuePlan.features?.linesCleared}`
  );
});

test('active-feature L2 regularization, novice warm-start protection, Attack counter-anchor, opponent tactical closure, and overhang tucks work accurately', async () => {
  const { estimateCompactStackHeight } = await import('../server/matchmaker/bot-runner.js');

  // 1. Active-feature L2 decay: rare 4-line Tetris preference (16.5 vs default 14.2) suffers zero L2 erasure
  // across 24 calm non-Tetris moves while active well-building moves shift wellBonus upward!
  const calmBoard = createEmptyBoard();
  for (let y = 18; y < 20; y++) {
    for (let x = 0; x < 7; x++) calmBoard[y][x] = 'L';
  }
  const calmEnc = encodeBoardBinaryRows(calmBoard);
  const tetrisBoard = createEmptyBoard();
  for (let y = 16; y < 20; y++) {
    for (let x = 0; x < 9; x++) tetrisBoard[y][x] = 'J';
  }
  const tetrisEnc = encodeBoardBinaryRows(tetrisBoard);

  const calmWellMove = enumerateLegalPlacements(calmBoard, 'O', 0).find(
    (c) => c.features.wellBonus >= 2 && c.features.holes === 0
  );
  const calmSamples = Array.from({ length: 24 }, () => ({
    b: calmEnc,
    p: 'O',
    r: calmWellMove.rot,
    x: calmWellMove.x
  }));
  const startW = { ...DEFAULT_HEURISTIC_WEIGHTS, tetris: 16.5 };
  const afterRareFit = fitWeightsFromMoveSamples(startW, calmSamples, {
    rules: 'race',
    lines: 28,
    learningRate: 0.1
  });
  assert.equal(
    afterRareFit.weights.tetris,
    16.5,
    `Expected rare Tetris weight (16.5) to suffer zero L2 erasure across 24 non-Tetris turns, got ${afterRareFit.weights.tetris}`
  );
  assert.ok(
    afterRareFit.weights.wellBonus > DEFAULT_HEURISTIC_WEIGHTS.wellBonus + 0.04,
    `Expected active wellBonus weight to shift upward from default ${DEFAULT_HEURISTIC_WEIGHTS.wellBonus}, got ${afterRareFit.weights.wellBonus}`
  );

  // 2. Novice warm-start protection in 'match' («Мой уровень»): < 940 MMR doesn't inherit 95% Hard Drop spam
  const db = new DatabaseSync(':memory:');
  const repo = createBotRepository(db);
  for (let i = 0; i < 25; i++) {
    repo.ingestTelemetry({
      userMmr: 1020,
      payload: {
        mode: 'solo',
        rules: 'race',
        inputMethod: 'touch',
        piecesPlaced: 110,
        score: 36000,
        lines: 48,
        avgPieceMs: 2100,
        avgThinkMs: 700,
        avgActionsPerPiece: 4.0,
        hardDropRate: 0.95,
        softDropRate: 0.03,
        holdRate: 0.1,
        holesCreatedRate: 0.15,
        tetrisRate: 0.35,
        samples: []
      }
    });
  }
  const novice760 = repo.getCalibratedProfile({
    playerMmr: 760,
    difficulty: BOT_DIFFICULTIES.MATCH,
    inputMethod: 'touch'
  });
  assert.ok(
    novice760.hardDropRate <= 0.28,
    `Expected 760 MMR Match bot hardDropRate <= 0.28 despite warm touch 95%, got ${novice760.hardDropRate}`
  );
  assert.ok(novice760.thinkMs >= 680);

  // 3. Contrastive Attack counter-clear anchor keeps `attack_counter_pressure` positive even on Race-only training
  let model = createInitialNeuralModel(20261231);
  for (let ep = 0; ep < 18; ep++) {
    model = trainNeuralOnHumanGame(model, {
      mode: 'solo',
      rules: 'race',
      toppedOut: false,
      piecesPlaced: 100,
      lines: 44,
      score: 38000,
      samples: Array.from({ length: 10 }, (_, k) =>
        k % 3 === 0
          ? { b: tetrisEnc, p: 'I', r: 1, x: 7, seq: 10 + k * 2, ln: 4 + k, sc: 2400 + k * 500, gb: 0 }
          : { b: calmEnc, p: 'O', r: 0, x: 7, seq: 10 + k * 2, ln: 4 + k, sc: 2400 + k * 500, gb: 0 }
      )
    }).model;
  }
  const attackInsights = inspectNeuralInsights(model);
  const counterProbe = attackInsights.probes.find((p) => p.id === 'attack_counter_pressure');
  const tallGarbageProbe = attackInsights.probes.find((p) => p.id === 'tall_well_under_garbage');
  assert.ok(
    counterProbe.deltaV > 0.35,
    `Expected positive DeltaV for counter-clearing garbage in Attack, got ${counterProbe.deltaV}`
  );
  assert.ok(
    tallGarbageProbe.deltaV < -0.5,
    `Expected strictly negative DeltaV for un-cleared high stack under garbage, got ${tallGarbageProbe.deltaV}`
  );
  assert.ok(
    counterProbe.deltaV - tallGarbageProbe.deltaV > 1.0,
    `Expected clear separation between Attack counter-clear and passive garbage danger`
  );

  // 4. Opponent Tactical Awareness:
  // (a) estimateCompactStackHeight ignores falling active piece at rows 0..1 above empty rows
  const sampleCompact = Array.from({ length: 20 }, (_, y) =>
    y === 1 || y === 2 ? '...TT.....' : y >= 15 ? 'JJJJ.LLLLL' : '..........'
  );
  assert.equal(estimateCompactStackHeight(sampleCompact), 5);

  // (b) Race targetScore closure: when opponent topped out 30 pts ahead, bot closes out immediately with a 1-line clear
  const closerBot = new TetrisBotPlayer({
    seed: 919,
    playerMmr: 1250,
    difficulty: BOT_DIFFICULTIES.MASTER,
    rules: 'race'
  });
  closerBot.engine.board = createEmptyBoard();
  for (let y = 17; y < 20; y++) {
    for (let x = 0; x < 9; x++) closerBot.engine.board[y][x] = 'J';
  }
  closerBot.engine.score = 1000;
  // While opponent is still alive, Master guards col 9 well (does NOT burn 1 line with 'L' / 'O')
  closerBot.notifyOpponentContext({ score: 1030, toppedOut: false });
  const whileAlivePlan = closerBot._choosePlacementForType('O', 0, 'T', 3);
  assert.equal(whileAlivePlan.features?.linesCleared || 0, 0);

  // Now opponent tops out at 1030 (only 31 pts needed, 2-line clear = 100 pts seals instant victory!)
  closerBot.notifyOpponentContext({ score: 1030, toppedOut: true });
  const winningPlan = closerBot._choosePlacementForType('O', 0, 'T', 3);
  // Wait: O in cols 8..9 sits on row 16 (cols 8) and overhangs col 9? No, with J piece (or L piece) dipping into col 9:
  const winningLPlan = closerBot._choosePlacementForType('L', 0, 'T', 3);
  assert.ok(
    (winningLPlan.features?.linesCleared || 0) >= 1,
    `Expected Race bot to take guaranteed match-winning line clear when opponent topped out 30pts ahead, got ${winningLPlan.features?.linesCleared}`
  );

  // 5. Overhang Tuck Maneuver: Master discovers & physically executes a 1-cell horizontal tuck under a roof on TetrisEngine
  const tuckBot = new TetrisBotPlayer({
    seed: 303,
    playerMmr: 1450,
    difficulty: BOT_DIFFICULTIES.MASTER,
    rules: 'race'
  });
  tuckBot.engine.board = createEmptyBoard();
  // Row 19 has cols 2..9 filled (cols 0..1 empty -> needs 'O' at cols 0..1 on rows 18..19 to clear 2 lines!)
  // Row 18 has cols 2..9 filled (cols 0..1 empty)
  // Row 15 has an overhanging roof block at col 0 (`board[15][0] = 'Z'`), blocking direct vertical drop into x = 0,
  // while `entryX = 1` lands at y = 16 (below row 15!), slides left into x = 0, and drops to y = 18 to clear 2 lines!
  for (let x = 2; x < 10; x++) {
    tuckBot.engine.board[19][x] = 'J';
    tuckBot.engine.board[18][x] = 'L';
  }
  tuckBot.engine.board[15][0] = 'Z';

  tuckBot.engine.current = {
    type: 'O',
    rot: 0,
    spawnRot: 0,
    x: 4,
    y: 0,
    matrix: [
      [1, 1],
      [1, 1]
    ]
  };
  // Verify Easy bot does NOT enumerate tucks, while Master discovers `isTuck: true` (entryX=1 -> targetX=0, clearing 2 lines!)
  const easyNoTuck = new TetrisBotPlayer({
    seed: 303,
    playerMmr: 800,
    difficulty: BOT_DIFFICULTIES.EASY
  });
  easyNoTuck.engine.board = tuckBot.engine.board.map((r) => r.slice());
  const easyOPlan = easyNoTuck._choosePlacementForType('O', 0, null, 4);
  assert.equal(easyOPlan.isTuck, false);
  assert.equal(easyOPlan.features?.linesCleared || 0, 0);

  const masterTuckPlan = tuckBot._choosePlacementForType('O', 0, null, 4);
  assert.equal(masterTuckPlan.isTuck, true, 'Expected Master bot to discover overhang tuck into x=0');
  assert.equal(masterTuckPlan.bestX, 0);
  assert.equal(masterTuckPlan.features?.linesCleared, 2);

  // Execute physically through `tuckBot.step()` ticks and confirm the 2 lines actually clear on TetrisEngine!
  for (let step = 0; step < 80 && tuckBot.engine.lines === 0 && !tuckBot.engine.gameOver; step++) {
    tuckBot.step(60);
  }
  assert.equal(
    tuckBot.engine.lines,
    2,
    `Expected Master bot to physically soft-drop and tuck O under col-0 overhang to clear 2 lines, got ${tuckBot.engine.lines}`
  );

  // 6. Mode-isolated Bot learning: Race telemetry & winrate offset never pollute Attack mode buckets
  const modeDb = new DatabaseSync(':memory:');
  const modeRepo = createBotRepository(modeDb);
  for (let i = 0; i < 12; i++) {
    modeRepo.ingestTelemetry({
      userMmr: 1020,
      payload: {
        mode: 'bot',
        rules: 'race',
        inputMethod: 'touch',
        piecesPlaced: 60,
        score: 14000,
        lines: 24,
        avgPieceMs: 2200,
        avgThinkMs: 780,
        avgActionsPerPiece: 4.0,
        hardDropRate: 0.9,
        softDropRate: 0.05,
        holdRate: 0.1,
        holesCreatedRate: 0.14,
        tetrisRate: 0.35,
        samples: []
      }
    });
    modeRepo.recordBotMatchOutcome({
      playerMmr: 1020,
      difficulty: 'match',
      rules: 'race',
      botWon: true
    });
  }
  for (let i = 0; i < 12; i++) {
    modeRepo.ingestTelemetry({
      userMmr: 1020,
      payload: {
        mode: 'bot',
        rules: 'attack',
        inputMethod: 'touch',
        piecesPlaced: 45,
        score: 6500,
        lines: 18,
        avgPieceMs: 1350,
        avgThinkMs: 390,
        avgActionsPerPiece: 4.2,
        hardDropRate: 0.45,
        softDropRate: 0.25,
        holdRate: 0.35,
        holesCreatedRate: 0.18,
        tetrisRate: 0.1,
        samples: []
      }
    });
    modeRepo.recordBotMatchOutcome({
      playerMmr: 1020,
      difficulty: 'match',
      rules: 'attack',
      botWon: false
    });
  }

  const raceCal = modeRepo.getCalibratedProfile({
    playerMmr: 1020,
    difficulty: 'match',
    rules: 'race',
    inputMethod: 'touch'
  });
  const attackCal = modeRepo.getCalibratedProfile({
    playerMmr: 1020,
    difficulty: 'match',
    rules: 'attack',
    inputMethod: 'touch'
  });
  assert.ok(raceCal.winrateOffsetMmr < -80, 'Race bot won 12:0 -> negative offset in Race');
  assert.ok(attackCal.winrateOffsetMmr > 80, 'Attack bot lost 0:12 -> positive offset in Attack');
  assert.ok(attackCal.thinkMs < raceCal.thinkMs - 120, 'Attack mode learned faster human reaction');
});
