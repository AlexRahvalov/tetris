import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_HEIGHT,
  LOCK_DELAY_MS,
  TetrisEngine,
  calculateLineScore,
  createEmptyBoard,
  getDropIntervalMs,
  getRotatedShape
} from './tetris-core.js';
import {
  clearLeaderboard,
  formatRecordDate,
  getLastRecordId,
  loadLeaderboard,
  recordGameScore
} from './leaderboard.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

test('starts at level 0 with 800ms drop interval and speeds up 15% per level down to 50ms', () => {
  const engine = new TetrisEngine({ seed: 100 });
  assert.equal(engine.level, 0);
  assert.equal(getDropIntervalMs(0), 800);
  assert.equal(getDropIntervalMs(1), 680); // 800 * 0.85
  assert.equal(getDropIntervalMs(2), 578); // round(800 * 0.85^2)
  assert.equal(getDropIntervalMs(30), 50); // capped at 50ms
});

test('classic line scoring: 40 / 100 / 300 / 1200 * (level + 1)', () => {
  assert.equal(calculateLineScore(1, 0), 40);
  assert.equal(calculateLineScore(2, 0), 100);
  assert.equal(calculateLineScore(3, 0), 300);
  assert.equal(calculateLineScore(4, 0), 1200);

  assert.equal(calculateLineScore(1, 2), 120);
  assert.equal(calculateLineScore(4, 2), 3600);
});

test('soft drop awards 1 point per cell, hard drop awards 2 points per cell', () => {
  const engine = new TetrisEngine({ seed: 77 });
  assert.equal(engine.softDropStep(), true);
  assert.equal(engine.score, 1);

  const engine2 = new TetrisEngine({ seed: 77 });
  const res = engine2.hardDrop();
  assert.ok(res.dropped > 5);
  assert.equal(res.dropPoints, res.dropped * 2);
  assert.ok(res.trail && res.trail.toY > res.trail.fromY);
  assert.equal(res.linesCleared, 0);
  assert.equal(engine2.score, res.dropped * 2);
});

test('advances level every 10 cleared lines starting from 0', () => {
  const engine = new TetrisEngine({ seed: 7 });
  engine.lines = 9;
  engine.level = 0;
  engine.board[BOARD_HEIGHT - 1] = ['J', 'J', 'J', 'L', null, null, null, null, 'S', 'S'];
  engine.current = {
    type: 'I',
    matrix: [
      [0, 0, 0, 0],
      [1, 1, 1, 1],
      [0, 0, 0, 0],
      [0, 0, 0, 0]
    ],
    x: 4,
    y: 0,
    rot: 0
  };

  const res = engine.hardDrop();
  assert.equal(res.linesCleared, 1);
  assert.equal(res.clearedRows.length, 1);
  assert.equal(res.clearedRows[0].y, BOARD_HEIGHT - 1);
  assert.equal(res.clearedRows[0].cells.length, 10);
  assert.equal(engine.score, 40 + res.dropped * 2);
  assert.equal(engine.lines, 10);
  assert.equal(engine.level, 1);

  // Split line clear (rows 17 and 19 full, row 18 partial) returns exact drop offsets for animation
  const split = new TetrisEngine({ seed: 11 });
  split.board[16][0] = 'T';
  split.board[17] = ['I', 'I', 'I', 'I', 'O', 'O', 'L', 'L', 'J', null];
  split.board[18][2] = 'S';
  split.board[19] = ['Z', 'Z', 'S', 'S', 'T', 'T', 'O', 'O', 'J', null];
  split.current = {
    type: 'I',
    matrix: [
      [0, 0, 1, 0],
      [0, 0, 1, 0],
      [0, 0, 1, 0],
      [0, 0, 1, 0]
    ],
    x: 7,
    y: 0,
    rot: 1
  };
  const splitRes = split.hardDrop();
  assert.equal(splitRes.linesCleared, 2);
  assert.deepEqual(
    splitRes.clearedRows.map((r) => r.y),
    [17, 19]
  );
  // Surviving row 18 moved down 1 cell to 19; surviving row 16 moved down 2 cells to 18
  assert.equal(splitRes.rowDropOffsets[19], 1);
  assert.equal(splitRes.rowDropOffsets[18], 2);
});

test('pieces spawn with random rotations and exactly match the Next preview orientation', () => {
  const engine = new TetrisEngine({ seed: 20261229 });
  const seenRotations = new Set();

  for (let i = 0; i < 80; i++) {
    if (engine.current.type !== 'O') {
      seenRotations.add(engine.current.rot);
    }
    // Verify top-most occupied row of newly spawned piece is flush with board row 0
    let minBoardY = BOARD_HEIGHT;
    for (let my = 0; my < engine.current.matrix.length; my++) {
      for (let mx = 0; mx < engine.current.matrix[my].length; mx++) {
        if (engine.current.matrix[my][mx]) {
          minBoardY = Math.min(minBoardY, engine.current.y + my);
        }
      }
    }
    assert.equal(minBoardY, 0);

    const preview = engine.getNextPiece();
    assert.ok(preview && typeof preview.type === 'string' && Number.isInteger(preview.rot));

    engine.board = createEmptyBoard();
    engine.hardDrop();

    // Newly spawned active piece must match both the type AND rotation shown in Next preview
    assert.equal(engine.current.type, preview.type);
    assert.equal(engine.current.rot, preview.rot);
    assert.deepEqual(engine.current.matrix, getRotatedShape(preview.type, preview.rot));
  }

  // Across 80 pieces, all 4 rotation orientations (0, 1, 2, 3) must appear
  assert.deepEqual([...seenRotations].sort(), [0, 1, 2, 3]);
});

test('never spawns two identical pieces consecutively across 7-bag boundaries', () => {
  for (const seed of [1, 7, 42, 99, 12345, 777777]) {
    const engine = new TetrisEngine({ seed });
    let prev = engine.current.type;

    for (let i = 0; i < 250; i++) {
      engine.board = createEmptyBoard();
      engine.hardDrop();
      const cur = engine.current.type;
      assert.notEqual(cur, prev, `Duplicate piece ${cur} at step ${i} for seed ${seed}`);
      prev = cur;
    }
  }
});

test('lock delay (450ms, max 8 resets / 1600ms cap) gives comfortable time to rotate & shift without infinite floor stalling', () => {
  const engine = new TetrisEngine({ seed: 55 });
  while (!engine.isGrounded()) {
    engine.move(0, 1);
  }
  assert.equal(engine.isGrounded(), true);

  let res = engine.tick(300, 800, false);
  assert.equal(res.locked, false);

  const moved = engine.move(-1, 0) || engine.move(1, 0);
  assert.equal(moved, true);
  assert.equal(engine.lockTimer, 0);

  res = engine.tick(300, 800, false);
  assert.equal(res.locked, false);

  res = engine.tick(LOCK_DELAY_MS - 250, 800, false);
  assert.equal(res.locked, true);

  // Verify total grounded cap (1600ms) prevents infinite wiggling on the floor
  const engine2 = new TetrisEngine({ seed: 55 });
  while (!engine2.isGrounded()) {
    engine2.move(0, 1);
  }
  let lockedByCap = false;
  for (let i = 0; i < 12; i++) {
    engine2.move(i % 2 === 0 ? -1 : 1, 0);
    const step = engine2.tick(180, 800, false);
    if (step.locked) {
      lockedByCap = true;
      break;
    }
  }
  assert.equal(lockedByCap, true);
});

test('game ends when new piece has no space to spawn', () => {
  const engine = new TetrisEngine({ seed: 12 });
  // Fill rows 0 and 1 across the middle spawn columns
  for (let x = 0; x < 10; x++) {
    engine.board[0][x] = 'T';
    engine.board[1][x] = 'T';
  }
  const ok = engine.spawnNext();
  assert.equal(ok, false);
  assert.equal(engine.gameOver, true);
});

test('Top-10 leaderboard sorts by score, caps at 10, highlights new record, and persists', () => {
  const storage = createMemoryStorage();
  clearLeaderboard(storage);

  for (let i = 1; i <= 12; i++) {
    recordGameScore({ score: i * 100, level: Math.floor(i / 2), lines: i * 3, date: 1700000000000 + i }, storage);
  }

  const loaded = loadLeaderboard(storage);
  assert.equal(loaded.length, 10);
  assert.equal(loaded[0].score, 1200);
  assert.equal(loaded[9].score, 300);

  const beat = recordGameScore({ score: 2500, level: 4, lines: 42, date: 1798500000000 }, storage);
  assert.equal(beat.isNewBest, true);
  assert.equal(beat.rank, 1);
  assert.equal(beat.entries[0].id, beat.entryId);
  assert.equal(getLastRecordId(null, storage), beat.entryId);

  // Subsequent lower Top-10 score gets the 'НОВЫЙ' lastRecordId while 2500 remains #1
  const latestGame = recordGameScore({ score: 950, level: 2, lines: 18, date: 1798600000000 }, storage);
  assert.equal(latestGame.isNewBest, false);
  assert.equal(latestGame.inTop10, true);
  assert.equal(latestGame.entries[0].score, 2500);
  assert.equal(getLastRecordId(null, storage), latestGame.entryId);
  assert.match(formatRecordDate(1798500000000), /^\d{2}\.\d{2}\.\d{2}$/);
});

test('serializeSession and restoreSession preserve full active game state', () => {
  const a = new TetrisEngine({ seed: 2026 });
  a.move(-2, 0);
  a.rotate(1);
  a.softDropStep();
  a.softDropStep();
  a.board[BOARD_HEIGHT - 1][0] = 'J';
  a.score = 480;
  a.lines = 12;
  a.level = 1;

  const snap = a.serializeSession();
  assert.ok(snap);

  const b = new TetrisEngine({ seed: 1 });
  assert.equal(b.restoreSession(snap), true);
  assert.equal(b.score, 480);
  assert.equal(b.lines, 12);
  assert.equal(b.level, 1);
  assert.equal(b.board[BOARD_HEIGHT - 1][0], 'J');
  assert.equal(b.current.type, a.current.type);
  assert.equal(b.current.x, a.current.x);
  assert.equal(b.current.y, a.current.y);
  assert.equal(b.current.rot, a.current.rot);
  assert.deepEqual(b.getNextPiece(), a.getNextPiece());
});

test('Attack mode garbage lines: 2/3/4 line clears send 1/2/4 rows, cancel incoming garbage, and inject 1-hole rows', async () => {
  const { GARBAGE_CELL, calculateGarbageSent } = await import('./tetris-core.js');
  const { TetrisBotPlayer } = await import('./bot-ai.js');

  assert.equal(calculateGarbageSent(1), 0);
  assert.equal(calculateGarbageSent(2), 1);
  assert.equal(calculateGarbageSent(3), 2);
  assert.equal(calculateGarbageSent(4), 4);

  const engine = new TetrisEngine({ seed: 777 });
  assert.equal(engine.enqueueGarbage(3, 4), 3);
  assert.equal(engine.getPendingGarbageCount(), 3);

  // Set up a 4-line Tetris clear -> 4 attack power cancels 3 pending garbage and sends 1 remaining!
  engine.board = Array.from({ length: BOARD_HEIGHT }, () => Array(10).fill(null));
  for (let y = BOARD_HEIGHT - 4; y < BOARD_HEIGHT; y++) {
    for (let x = 0; x < 9; x++) {
      engine.board[y][x] = 'J';
    }
  }
  // Place vertical I piece in column 9
  engine.current = {
    type: 'I',
    rot: 1,
    x: 7,
    y: BOARD_HEIGHT - 4,
    matrix: [
      [0, 0, 1, 0],
      [0, 0, 1, 0],
      [0, 0, 1, 0],
      [0, 0, 1, 0]
    ]
  };
  const clearRes = engine.lockCurrent();
  assert.equal(clearRes.linesCleared, 4);
  assert.equal(clearRes.garbageCancelled, 3);
  assert.equal(clearRes.garbageSent, 1);
  assert.equal(clearRes.garbageInserted, 0);
  assert.equal(engine.getPendingGarbageCount(), 0);

  // Now enqueue 2 garbage lines with hole at col 6 and lock a piece without clearing lines -> 2 gray rows rise!
  engine.enqueueGarbage(2, 6);
  const dropRes = engine.hardDrop();
  assert.equal(dropRes.linesCleared, 0);
  assert.equal(dropRes.garbageInserted, 2);
  assert.equal(engine.getPendingGarbageCount(), 0);
  for (const row of [engine.board[BOARD_HEIGHT - 2], engine.board[BOARD_HEIGHT - 1]]) {
    assert.equal(row[6], null);
    assert.equal(row.filter((c) => c === GARBAGE_CELL).length, 9);
  }

  // Adaptive Bot AI clears lines and scores points smoothly without crashing
  const bot = new TetrisBotPlayer({ seed: 1234, playerMmr: 1150, rules: 'attack', speedScale: 0.05 });
  for (let i = 0; i < 120 && !bot.engine.gameOver; i++) {
    bot.step(40);
  }
  assert.ok(bot.engine.score > 0);
});

test('Hold piece pocket (TetrisEngine.hold): 1 swap per lock, pulls Next on first hold, swaps on second, and persists in session', () => {
  const engine = new TetrisEngine({ seed: 2027 });
  const firstType = engine.current.type;
  const firstSpawnRot = engine.current.spawnRot;
  const previewNext = engine.getNextPiece();
  assert.ok(previewNext);
  assert.equal(engine.getHoldPiece(), null);
  assert.equal(engine.canHold(), true);

  // Rotate active piece before holding -> held pocket must preserve original spawnRot
  if (firstType !== 'O') {
    engine.rotate(1);
  }

  // First hold moves active piece to pocket and spawns exact Next piece
  assert.equal(engine.hold(), true);
  assert.deepEqual(engine.getHoldPiece(), { type: firstType, rot: firstSpawnRot });
  assert.equal(engine.current.type, previewNext.type);
  assert.equal(engine.current.rot, previewNext.rot);

  // Second hold during the same turn must be blocked
  assert.equal(engine.canHold(), false);
  assert.equal(engine.hold(), false);

  // Serialize & restore mid-turn must preserve holdPiece and holdUsed=true
  const snap = engine.serializeSession();
  const restored = new TetrisEngine({ seed: 1 });
  assert.equal(restored.restoreSession(snap), true);
  assert.deepEqual(restored.getHoldPiece(), { type: firstType, rot: firstSpawnRot });
  assert.equal(restored.canHold(), false);

  // Lock current piece -> Hold becomes available again on the next piece!
  engine.hardDrop();
  assert.equal(engine.canHold(), true);
  const thirdType = engine.current.type;
  const thirdSpawnRot = engine.current.spawnRot;

  // Holding again swaps active piece with the previously held firstType
  assert.equal(engine.hold(), true);
  assert.equal(engine.current.type, firstType);
  assert.equal(engine.current.rot, firstSpawnRot);
  assert.deepEqual(engine.getHoldPiece(), { type: thirdType, rot: thirdSpawnRot });
  assert.equal(engine.canHold(), false);
});

test('Combo streak awards 50 * combo * (level + 1) bonus points and sends extra garbage rows on consecutive clears', () => {
  const engine = new TetrisEngine({ seed: 555 });
  engine.board = Array.from({ length: BOARD_HEIGHT }, () => Array(10).fill(null));

  const clearOneLineWithI = () => {
    for (let x = 0; x < 6; x++) {
      engine.board[BOARD_HEIGHT - 1][x] = 'L';
    }
    engine.current = {
      type: 'I',
      rot: 0,
      spawnRot: 0,
      x: 6,
      y: BOARD_HEIGHT - 2,
      matrix: [
        [0, 0, 0, 0],
        [1, 1, 1, 1],
        [0, 0, 0, 0],
        [0, 0, 0, 0]
      ]
    };
    return engine.lockCurrent();
  };

  // 1st single line clear -> combo = 0 (no combo bonus yet: 40 pts, 0 garbage)
  const c0 = clearOneLineWithI();
  assert.equal(c0.linesCleared, 1);
  assert.equal(c0.combo, 0);
  assert.equal(c0.pointsGained, 40);
  assert.equal(c0.garbageSent, 0);

  // 2nd consecutive single line clear -> combo = 1 (КОМБО x2: 40 + 50 = 90 pts, +1 combo garbage row!)
  const c1 = clearOneLineWithI();
  assert.equal(c1.combo, 1);
  assert.equal(c1.pointsGained, 90);
  assert.equal(c1.garbageSent, 1);

  // 3rd consecutive single line clear -> combo = 2 (КОМБО x3: 40 + 100 = 140 pts, +1 combo garbage row!)
  const c2 = clearOneLineWithI();
  assert.equal(c2.combo, 2);
  assert.equal(c2.pointsGained, 140);
  assert.equal(c2.garbageSent, 1);

  // 4th consecutive single line clear -> combo = 3 (КОМБО x4: 40 + 150 = 190 pts, +2 combo garbage rows!)
  const c3 = clearOneLineWithI();
  assert.equal(c3.combo, 3);
  assert.equal(c3.pointsGained, 190);
  assert.equal(c3.garbageSent, 2);

  // Locking a piece with 0 cleared lines resets combo back to -1
  const nonClear = engine.hardDrop();
  assert.equal(nonClear.linesCleared, 0);
  assert.equal(engine.combo, -1);
});
