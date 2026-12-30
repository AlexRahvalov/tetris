import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_KEY_BINDINGS,
  KeyboardController,
  assignKeyBinding,
  formatKeyCodeLabel,
  normalizeKeyBindings,
  resolveActionForKeyCode
} from './keybindings.js';

test('keybindings normalize defaults, format readable labels, swap conflicting keys, and reject Escape', () => {
  const clean = normalizeKeyBindings(null);
  assert.deepEqual(clean, DEFAULT_KEY_BINDINGS);
  assert.equal(formatKeyCodeLabel('ArrowLeft'), '←');
  assert.equal(formatKeyCodeLabel('Space'), 'Пробел');
  assert.equal(formatKeyCodeLabel('KeyC'), 'C');
  assert.equal(formatKeyCodeLabel('ShiftLeft'), 'L-Shift');

  // Escape must never be bindable so menus/pause always work
  const escAttempt = assignKeyBinding(clean, 'drop', 'Escape');
  assert.equal(escAttempt.ok, false);
  assert.equal(escAttempt.bindings.drop, 'Space');

  // Assigning ArrowUp (currently 'rotate') to 'drop' swaps 'drop' and 'rotate' cleanly with zero duplicates
  const swapped = assignKeyBinding(clean, 'drop', 'ArrowUp');
  assert.equal(swapped.ok, true);
  assert.equal(swapped.swappedWith, 'rotate');
  assert.equal(swapped.bindings.drop, 'ArrowUp');
  assert.equal(swapped.bindings.rotate, 'Space');

  const uniqueValues = new Set(Object.values(swapped.bindings));
  assert.equal(uniqueValues.size, Object.keys(swapped.bindings).length);

  // Secondary ergonomic alias (KeyA -> left) works while left is default, and yields if KeyA is bound explicitly
  assert.equal(resolveActionForKeyCode(clean, 'KeyA'), 'left');
  const reboundA = assignKeyBinding(clean, 'hold', 'KeyA').bindings;
  assert.equal(resolveActionForKeyCode(reboundA, 'KeyA'), 'hold');
});

test('KeyboardController drives smooth DAS/ARR without dropping movement during rotation or opposite-key tap', async () => {
  const actions = [];
  const kb = new KeyboardController({
    dasMs: 40,
    arrMs: 18,
    softDelayMs: 35,
    softArrMs: 18,
    isEnabled: () => true,
    onAction: (act) => actions.push(act)
  });

  try {
    // Press Left -> immediate 1st step; OS repeat ignored
    kb.handleKeyDown('ArrowLeft', 'left', false);
    kb.handleKeyDown('ArrowLeft', 'left', true);
    assert.deepEqual(actions, ['left']);

    // Wait for DAS + ARR ticks while rotating mid-hold -> movement continues uninterrupted!
    await new Promise((r) => setTimeout(r, 52));
    kb.handleKeyDown('ArrowUp', 'rotate', false);
    kb.handleKeyUp('ArrowUp');
    await new Promise((r) => setTimeout(r, 42));

    const leftCount = actions.filter((a) => a === 'left').length;
    assert.ok(leftCount >= 3, `expected >= 3 left steps, got ${leftCount}`);
    assert.equal(actions.includes('rotate'), true);

    // Press Right while still holding Left -> switches to Right; release Right -> resumes Left!
    const beforeRightLen = actions.length;
    kb.handleKeyDown('ArrowRight', 'right', false);
    assert.equal(actions[beforeRightLen], 'right');
    kb.handleKeyUp('ArrowRight');
    assert.equal(actions[actions.length - 1], 'left');
  } finally {
    kb.reset();
  }
});
