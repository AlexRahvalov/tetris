import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  LOCK_DELAY_MS,
  MAX_LOCK_RESETS,
  TetrisEngine,
  calculateAttackLines,
  createEmptyBoard
} from './tetris-core.js';

test('deterministic 7-bag sequence for identical seeds', () => {
  const a = new TetrisEngine({ seed: 123456 });
  const b = new TetrisEngine({ seed: 123456 });

  const seqA = [a.current.type, ...a.queue];
  const seqB = [b.current.type, ...b.queue];
  assert.deepEqual(seqA, seqB);
});

test('never spawns two identical pieces consecutively across 7-bag boundaries', () => {
  for (const seed of [1, 7, 42, 99, 12345, 777777, 20261228]) {
    const engine = new TetrisEngine({ seed });
    let prev = engine.current.type;

    for (let i = 0; i < 300; i++) {
      // Clear board so game never tops out during sequence verification
      engine.board = createEmptyBoard();
      engine.hardDrop();
      const cur = engine.current.type;
      assert.notEqual(cur, prev, `Duplicate piece ${cur} at step ${i} for seed ${seed}`);
      prev = cur;
    }
  }
});

test('never drops two identical pieces in a row even when using Hold swaps', () => {
  const engine = new TetrisEngine({ seed: 2026 });
  let lastLocked = null;

  for (let i = 0; i < 200; i++) {
    engine.board = createEmptyBoard();
    if (i % 2 === 0) {
      engine.hold();
    }
    const lockingType = engine.current.type;
    if (lastLocked !== null) {
      assert.notEqual(lockingType, lastLocked, `Two ${lockingType} pieces fell consecutively at step ${i}`);
    }
    engine.hardDrop();
    lastLocked = lockingType;
  }
});

test('lock delay allows moving/rotating on the floor before locking after 500ms', () => {
  const engine = new TetrisEngine({ seed: 55 });
  // Place active piece directly on the bottom floor
  while (!engine.isGrounded()) {
    engine.move(0, 1);
  }
  assert.equal(engine.isGrounded(), true);

  // 300ms on ground -> should NOT lock yet
  let res = engine.tick(300, 800, false);
  assert.equal(res.locked, false);

  // Horizontal move resets the 500ms lock timer
  const moved = engine.move(-1, 0) || engine.move(1, 0);
  assert.equal(moved, true);
  assert.equal(engine.lockTimer, 0);

  // Another 350ms -> still within 500ms of reset
  res = engine.tick(350, 800, false);
  assert.equal(res.locked, false);

  // Remaining 200ms (>= 500ms total) -> locks cleanly
  res = engine.tick(LOCK_DELAY_MS - 300, 800, false);
  assert.equal(res.locked, true);
  assert.equal(MAX_LOCK_RESETS, 15);
});

test('classic mode ignores incoming garbage', () => {
  const engine = new TetrisEngine({ mode: 'classic', seed: 42 });
  engine.queueGarbage(4);
  assert.equal(engine.pendingGarbage, 0);
});

test('battle mode applies garbage lines on non-clearing lock', () => {
  const engine = new TetrisEngine({ mode: 'battle', seed: 42 });
  engine.queueGarbage(3);
  assert.equal(engine.pendingGarbage, 3);

  const result = engine.hardDrop();
  assert.equal(result.garbageReceived, 3);
  assert.equal(engine.pendingGarbage, 0);

  const bottomRow = engine.board[BOARD_HEIGHT - 1];
  const garbageCells = bottomRow.filter((c) => c === 'G').length;
  const emptyCells = bottomRow.filter((c) => c === null).length;
  assert.equal(garbageCells, BOARD_WIDTH - 1);
  assert.equal(emptyCells, 1);
});

test('clearing a full row awards score and sends battle attack', () => {
  const engine = new TetrisEngine({ mode: 'battle', seed: 7 });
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
  engine.queueGarbage(0);

  const res = engine.hardDrop();
  assert.equal(res.linesCleared, 1);
  assert.ok(engine.score >= 100);
  assert.equal(calculateAttackLines(4, 1), 4);
  assert.equal(calculateAttackLines(2, 1), 1);
});

test('hold swaps piece once per drop', () => {
  const engine = new TetrisEngine({ seed: 99 });
  const first = engine.current.type;
  assert.equal(engine.hold(), true);
  assert.equal(engine.holdType, first);
  assert.equal(engine.hold(), false);
});
