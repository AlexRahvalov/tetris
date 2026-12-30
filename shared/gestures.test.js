import test from 'node:test';
import assert from 'node:assert/strict';
import { GestureRecognizer } from './gestures.js';
import { TetrisEngine } from './tetris-core.js';

function createHarness(overrides = {}) {
  const engine = new TetrisEngine({ seed: 42 });
  const log = [];
  let enabled = true;
  let softActive = false;

  const recognizer = new GestureRecognizer({
    isEnabled: () => enabled,
    getPieceId: () => engine.pieceSeq,
    getCellSize: () => ({ width: 30, height: 30 }),
    onMoveHorizontal: (dir) => {
      const ok = engine.move(dir, 0);
      if (ok) log.push(dir > 0 ? 'right' : 'left');
      return ok;
    },
    onRotate: () => {
      engine.rotate(1);
      log.push('rotate');
    },
    onSoftDropStep: () => {
      const ok = engine.softDropStep();
      if (ok) log.push('soft_step');
      return ok;
    },
    onSoftDropActive: (active) => {
      softActive = active;
      log.push(active ? 'soft_on' : 'soft_off');
    },
    onHardDrop: () => {
      engine.hardDrop();
      log.push('hard_drop');
    },
    onHold: () => {
      if (engine.hold()) {
        log.push('hold');
      }
    },
    ...overrides
  });

  return {
    engine,
    recognizer,
    log,
    isSoftActive: () => softActive,
    setEnabled: (val) => {
      enabled = val;
    }
  };
}

test('short or hurried one-handed tap (<= 13dp, <= 235ms) rotates clockwise once', () => {
  const { recognizer, log } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 200, time: 0 });
  recognizer.pointerMove({ pointerId: 1, x: 104, y: 203, time: 50 });
  recognizer.pointerUp({ pointerId: 1, x: 104, y: 203, time: 120 });
  assert.deepEqual(log, ['rotate']);

  // Hurried thumb tap with ~12dp natural one-way roll still rotates instead of falling into a dead zone
  log.length = 0;
  recognizer.pointerDown({ pointerId: 2, x: 100, y: 200, time: 200 });
  recognizer.pointerMove({ pointerId: 2, x: 111, y: 204, time: 280 });
  recognizer.pointerUp({ pointerId: 2, x: 111, y: 204, time: 390 });
  assert.deepEqual(log, ['rotate']);
});

test('long press (> 235ms) or back-and-forth jitter (> 13dp) does NOT trigger false tap rotation', () => {
  const { recognizer, log } = createHarness();
  // Held too long (260ms)
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 200, time: 0 });
  recognizer.pointerUp({ pointerId: 1, x: 101, y: 201, time: 260 });
  assert.deepEqual(log, []);

  // Moved > 13dp and returned back to start (total path 28dp)
  recognizer.pointerDown({ pointerId: 2, x: 100, y: 200, time: 300 });
  recognizer.pointerMove({ pointerId: 2, x: 114, y: 200, time: 340 });
  recognizer.pointerMove({ pointerId: 2, x: 100, y: 200, time: 380 });
  recognizer.pointerUp({ pointerId: 2, x: 100, y: 200, time: 410 });
  assert.equal(log.includes('rotate'), false);
});

test('curved thumb sweep that dips slightly downward first reclassifies cleanly to horizontal move without soft drop', () => {
  const { engine, recognizer, log, isSoftActive } = createHarness();
  const startCol = engine.current.x;
  recognizer.pointerDown({ pointerId: 1, x: 200, y: 300, time: 0 });
  // Initial 14dp dip downward-and-left (dx=-6, dy=+13 -> initially enters pending 'y')
  recognizer.pointerMove({ pointerId: 1, x: 194, y: 313, time: 25 });
  // Thumb continues sweeping left across board (dx=-62, dy=+16)
  recognizer.pointerMove({ pointerId: 1, x: 138, y: 316, time: 75 });
  recognizer.pointerUp({ pointerId: 1, x: 138, y: 316, time: 180 });

  assert.equal(isSoftActive(), false);
  assert.equal(log.includes('soft_step'), false);
  assert.equal(log.includes('hard_drop'), false);
  assert.equal(engine.current.x, startCol - 2);
  assert.deepEqual(log, ['left', 'left']);
});

test('horizontal drag provides wide 1-cell micro-nudge plateau, fast multi-cell sweep, and wall clamping', () => {
  // On a narrow 20dp duel cell width, a 22..42dp nudge moves STRICTLY 1 cell (25dp plateau)
  const duelHarness = createHarness({
    getCellSize: () => ({ width: 20, height: 20 })
  });
  const duelStartCol = duelHarness.engine.current.x;
  duelHarness.recognizer.pointerDown({ pointerId: 1, x: 100, y: 200, time: 0 });
  duelHarness.recognizer.pointerMove({ pointerId: 1, x: 124, y: 202, time: 25 });
  duelHarness.recognizer.pointerMove({ pointerId: 1, x: 141, y: 204, time: 55 });
  duelHarness.recognizer.pointerUp({ pointerId: 1, x: 141, y: 204, time: 75 });
  assert.equal(duelHarness.engine.current.x, duelStartCol + 1);
  assert.deepEqual(duelHarness.log, ['right']);

  // Pausing finger after 1.7 steps and rolling +6dp on thumb lift-off must NOT fire phantom 2nd cell
  duelHarness.log.length = 0;
  const colBeforePause = duelHarness.engine.current.x;
  duelHarness.recognizer.pointerDown({ pointerId: 2, x: 100, y: 200, time: 100 });
  duelHarness.recognizer.pointerMove({ pointerId: 2, x: 139, y: 201, time: 140 }); // 1 step + ~20dp partial
  // Finger rests in place for 85ms (>= 75ms settle)
  duelHarness.recognizer.pointerMove({ pointerId: 2, x: 141, y: 201, time: 225 });
  // Thumb peels off glass with +8dp roll
  duelHarness.recognizer.pointerMove({ pointerId: 2, x: 149, y: 202, time: 240 });
  duelHarness.recognizer.pointerUp({ pointerId: 2, x: 149, y: 202, time: 245 });
  assert.equal(duelHarness.engine.current.x, colBeforePause + 1);
  assert.deepEqual(duelHarness.log, ['right']);

  // Multi-cell sweep (70dp+) moves 2 cells cleanly
  const { engine, recognizer, log } = createHarness();
  const startCol = engine.current.x;
  recognizer.pointerDown({ pointerId: 1, x: 150, y: 200, time: 0 });
  recognizer.pointerMove({ pointerId: 1, x: 182, y: 205, time: 30 });
  recognizer.pointerMove({ pointerId: 1, x: 222, y: 208, time: 60 });
  recognizer.pointerUp({ pointerId: 1, x: 222, y: 208, time: 90 });

  assert.equal(engine.current.x, startCol + 2);
  assert.deepEqual(log, ['right', 'right']);

  // Huge fast sweep far past left wall cannot skip collision checks (flush with board col 0)
  log.length = 0;
  recognizer.pointerDown({ pointerId: 2, x: 250, y: 200, time: 100 });
  recognizer.pointerMove({ pointerId: 2, x: -300, y: 200, time: 130 });
  let minFilledBoardX = 99;
  for (let my = 0; my < engine.current.matrix.length; my++) {
    for (let mx = 0; mx < engine.current.matrix[my].length; mx++) {
      if (engine.current.matrix[my][mx]) {
        minFilledBoardX = Math.min(minFilledBoardX, engine.current.x + mx);
      }
    }
  }
  assert.equal(minFilledBoardX, 0);
  // Immediately moving 1 cell right away from wall responds without dead travel
  const atWallX = engine.current.x;
  recognizer.pointerMove({ pointerId: 2, x: -255, y: 200, time: 160 });
  recognizer.pointerUp({ pointerId: 2, x: -255, y: 200, time: 180 });
  assert.equal(engine.current.x, atWallX + 1);
});

test('hard drop never triggers after horizontal shift in the same touch', () => {
  const { recognizer, log } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  // Shift right 1 cell
  recognizer.pointerMove({ pointerId: 1, x: 135, y: 102, time: 20 });
  // Then fast swipe downward 120dp in 40ms (3000 dp/s!)
  recognizer.pointerMove({ pointerId: 1, x: 138, y: 225, time: 60 });
  recognizer.pointerUp({ pointerId: 1, x: 138, y: 225, time: 65 });

  assert.equal(log.includes('hard_drop'), false);
});

test('fast vertical swipe (>= 40dp, >= 800 dp/s) triggers ONLY hard drop with zero extra actions', () => {
  const { engine, recognizer, log } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  recognizer.pointerMove({ pointerId: 1, x: 102, y: 125, time: 20 });
  recognizer.pointerMove({ pointerId: 1, x: 103, y: 165, time: 50 });
  recognizer.pointerUp({ pointerId: 1, x: 103, y: 165, time: 55 });

  assert.deepEqual(log, ['hard_drop']);
  assert.ok(engine.score > 0 && engine.score % 2 === 0); // Hard drop awards +2 pts/cell, zero stray soft_step!
});

test('natural downward swipe starting with slow initial acceleration triggers hard drop cleanly', () => {
  const { engine, recognizer, log } = createHarness();
  // Thumb touches screen, accelerates gently over first 14px (0..45ms = 311 dp/s),
  // then completes comfortable flick to +52px at 115ms (~452 dp/s overall, ~542 dp/s release)
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  recognizer.pointerMove({ pointerId: 1, x: 101, y: 114, time: 45 });
  recognizer.pointerMove({ pointerId: 1, x: 102, y: 132, time: 80 });
  recognizer.pointerMove({ pointerId: 1, x: 102, y: 152, time: 110 });
  recognizer.pointerUp({ pointerId: 1, x: 102, y: 152, time: 115 });

  assert.deepEqual(log, ['hard_drop']);
  assert.ok(engine.score > 0 && engine.score % 2 === 0);
});

test('calm downward drag activates soft drop while moving or holding and never hard-drops on release', () => {
  const { recognizer, log, isSoftActive } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  // Held/dragged slowly past softDropHoldMs (160ms, 24dp = 150 dp/s) -> calm downward drag
  recognizer.pointerMove({ pointerId: 1, x: 101, y: 112, time: 80 });
  recognizer.pointerMove({ pointerId: 1, x: 101, y: 124, time: 160 });
  assert.equal(isSoftActive(), true);
  assert.equal(log.includes('soft_step'), true);

  recognizer.pointerUp({ pointerId: 1, x: 101, y: 160, time: 260 });
  assert.equal(isSoftActive(), false);
  assert.equal(log.includes('hard_drop'), false);
});

test('only first finger is tracked; second finger is completely ignored', () => {
  const { recognizer, log } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  // Second finger tries to tap / swipe
  assert.equal(recognizer.pointerDown({ pointerId: 2, x: 200, y: 200, time: 10 }), false);
  recognizer.pointerMove({ pointerId: 2, x: 200, y: 300, time: 30 });
  recognizer.pointerUp({ pointerId: 2, x: 200, y: 300, time: 40 });
  assert.deepEqual(log, []);

  recognizer.pointerUp({ pointerId: 1, x: 100, y: 100, time: 80 });
  assert.deepEqual(log, ['rotate']);
});

test('new piece ignores touch started for the previous piece', () => {
  const { engine, recognizer, log, isSoftActive } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  recognizer.pointerMove({ pointerId: 1, x: 100, y: 120, time: 160 });
  assert.equal(isSoftActive(), true);

  // Previous piece locks and new piece spawns while finger 1 is still on screen
  engine.lockCurrent();
  const newPieceStartX = engine.current.x;
  log.length = 0;

  // Finger 1 keeps dragging horizontally and releases -> new piece must NOT move or drop
  recognizer.pointerMove({ pointerId: 1, x: 220, y: 120, time: 140 });
  recognizer.pointerUp({ pointerId: 1, x: 220, y: 250, time: 170 });

  assert.equal(isSoftActive(), false);
  assert.equal(engine.current.x, newPieceStartX);
  assert.deepEqual(log, ['soft_off']);
});

test('gestures are completely ignored while paused', () => {
  const { recognizer, log, setEnabled } = createHarness();
  setEnabled(false);
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  recognizer.pointerUp({ pointerId: 1, x: 100, y: 100, time: 50 });
  assert.deepEqual(log, []);
});

test('explicit 90-degree turn from horizontal to downward switches to soft drop and still forbids hard drop', () => {
  const { recognizer, log, isSoftActive } = createHarness();
  recognizer.pointerDown({ pointerId: 1, x: 100, y: 100, time: 0 });
  // Move right 1 cell
  recognizer.pointerMove({ pointerId: 1, x: 132, y: 102, time: 30 });
  assert.deepEqual(log, ['right']);

  // Turn straight down >= 28dp
  recognizer.pointerMove({ pointerId: 1, x: 133, y: 140, time: 60 });
  assert.equal(isSoftActive(), true);
  assert.equal(log.includes('soft_step'), true);

  // Release quickly after steep downward travel -> still NO hard drop
  recognizer.pointerUp({ pointerId: 1, x: 133, y: 200, time: 90 });
  assert.equal(log.includes('hard_drop'), false);
});

test('upward vertical swipe (>= 34dp) triggers Hold once and respects holdSwipeUpEnabled toggle', () => {
  const { engine, recognizer, log } = createHarness();
  const initialType = engine.current.type;

  recognizer.pointerDown({ pointerId: 1, x: 150, y: 260, time: 0 });
  recognizer.pointerMove({ pointerId: 1, x: 151, y: 240, time: 25 });
  recognizer.pointerMove({ pointerId: 1, x: 152, y: 218, time: 50 }); // -42dp upward
  recognizer.pointerUp({ pointerId: 1, x: 152, y: 205, time: 70 });

  assert.deepEqual(log, ['hold']);
  assert.equal(engine.getHoldPiece()?.type, initialType);

  // Lock piece so Hold is available again, then disable holdSwipeUpEnabled -> swipe up must do nothing
  engine.hardDrop();
  log.length = 0;
  recognizer.updateConfig({ holdSwipeUpEnabled: false });
  recognizer.pointerDown({ pointerId: 2, x: 150, y: 260, time: 100 });
  recognizer.pointerMove({ pointerId: 2, x: 150, y: 210, time: 140 });
  recognizer.pointerUp({ pointerId: 2, x: 150, y: 200, time: 160 });
  assert.deepEqual(log, []);
});

