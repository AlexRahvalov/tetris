import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOARD_WIDTH,
  BOARD_HEIGHT,
  TetrisEngine,
  calculateAttackLines
} from './tetris-core.js';

test('deterministic 7-bag sequence for identical seeds', () => {
  const a = new TetrisEngine({ seed: 123456 });
  const b = new TetrisEngine({ seed: 123456 });

  const seqA = [a.current.type, ...a.queue];
  const seqB = [b.current.type, ...b.queue];
  assert.deepEqual(seqA, seqB);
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
  // Fill bottom row except columns 4..7 and force an I piece horizontally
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
