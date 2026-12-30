export const KEY_ACTIONS = [
  { id: 'left', label: 'Сдвиг влево', shortLabel: 'Влево', defaultCode: 'ArrowLeft' },
  { id: 'right', label: 'Сдвиг вправо', shortLabel: 'Вправо', defaultCode: 'ArrowRight' },
  { id: 'down', label: 'Мягкий сброс', shortLabel: 'Мягко', defaultCode: 'ArrowDown' },
  { id: 'drop', label: 'Жёсткий сброс', shortLabel: 'Сброс', defaultCode: 'Space' },
  { id: 'rotate', label: 'Поворот по часовой (↻)', shortLabel: 'Поворот', defaultCode: 'ArrowUp' },
  {
    id: 'rotate_ccw',
    label: 'Поворот против часовой (↺)',
    shortLabel: 'Поворот ↺',
    defaultCode: 'KeyZ'
  },
  { id: 'hold', label: 'Удержание фигуры (Hold)', shortLabel: 'Удерж.', defaultCode: 'KeyC' },
  { id: 'pause', label: 'Пауза', shortLabel: 'Пауза', defaultCode: 'KeyP' }
];

export const DEFAULT_KEY_BINDINGS = Object.freeze(
  Object.fromEntries(KEY_ACTIONS.map((a) => [a.id, a.defaultCode]))
);

const RESERVED_UNBINDABLE_CODES = new Set([
  'Escape',
  'Tab',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
  'ContextMenu',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'PrintScreen',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12'
]);

const DEFAULT_SECONDARY_ALIASES = {
  KeyA: { action: 'left', whenDefault: 'ArrowLeft' },
  KeyD: { action: 'right', whenDefault: 'ArrowRight' },
  KeyS: { action: 'down', whenDefault: 'ArrowDown' },
  KeyW: { action: 'rotate', whenDefault: 'ArrowUp' },
  KeyX: { action: 'rotate', whenDefault: 'ArrowUp' },
  ShiftLeft: { action: 'hold', whenDefault: 'KeyC' },
  ShiftRight: { action: 'hold', whenDefault: 'KeyC' }
};

export function isBindableKeyCode(code) {
  if (!code || typeof code !== 'string') return false;
  if (code === 'Unidentified') return false;
  return !RESERVED_UNBINDABLE_CODES.has(code);
}

export function normalizeKeyBindings(raw) {
  const result = {};
  const usedCodes = new Set();

  if (raw && typeof raw === 'object') {
    for (const act of KEY_ACTIONS) {
      const candidate = raw[act.id];
      if (isBindableKeyCode(candidate) && !usedCodes.has(candidate)) {
        result[act.id] = candidate;
        usedCodes.add(candidate);
      }
    }
  }

  for (const act of KEY_ACTIONS) {
    if (result[act.id]) continue;
    if (!usedCodes.has(act.defaultCode)) {
      result[act.id] = act.defaultCode;
      usedCodes.add(act.defaultCode);
    } else {
      // Find first unused fallback from defaults or digits
      const fallbackPool = [
        ...KEY_ACTIONS.map((a) => a.defaultCode),
        'KeyA',
        'KeyD',
        'KeyS',
        'KeyW',
        'KeyX',
        'ShiftLeft',
        'Enter'
      ];
      const free = fallbackPool.find((c) => !usedCodes.has(c)) || act.defaultCode;
      result[act.id] = free;
      usedCodes.add(free);
    }
  }

  return result;
}

/**
 * Rebinds targetAction to newCode. If another action already uses newCode,
 * swaps their keys cleanly so duplicate conflicts can never happen.
 */
export function assignKeyBinding(currentBindings, targetAction, newCode) {
  const cleanCurrent = normalizeKeyBindings(currentBindings);
  if (!Object.prototype.hasOwnProperty.call(cleanCurrent, targetAction)) {
    return { ok: false, reason: 'unknown_action', bindings: cleanCurrent, swappedWith: null };
  }
  if (!isBindableKeyCode(newCode)) {
    return { ok: false, reason: 'reserved_key', bindings: cleanCurrent, swappedWith: null };
  }

  const prevCode = cleanCurrent[targetAction];
  if (prevCode === newCode) {
    return { ok: true, bindings: cleanCurrent, swappedWith: null };
  }

  const next = { ...cleanCurrent };
  let swappedWith = null;
  for (const act of KEY_ACTIONS) {
    if (act.id !== targetAction && next[act.id] === newCode) {
      next[act.id] = prevCode;
      swappedWith = act.id;
      break;
    }
  }
  next[targetAction] = newCode;
  return { ok: true, bindings: next, swappedWith };
}

export function resolveActionForKeyCode(bindings, code) {
  if (!code || typeof code !== 'string') return null;
  const clean = bindings || DEFAULT_KEY_BINDINGS;

  for (const act of KEY_ACTIONS) {
    if (clean[act.id] === code) {
      return act.id;
    }
  }

  // Secondary ergonomic aliases (WASD / Shift) remain active if unbound AND primary is still default
  const alias = DEFAULT_SECONDARY_ALIASES[code];
  if (alias && clean[alias.action] === alias.whenDefault) {
    return alias.action;
  }
  return null;
}

const SPECIAL_KEY_LABELS = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Space: 'Пробел',
  Enter: 'Enter',
  NumpadEnter: 'Num Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  ShiftLeft: 'L-Shift',
  ShiftRight: 'R-Shift',
  ControlLeft: 'L-Ctrl',
  ControlRight: 'R-Ctrl',
  AltLeft: 'L-Alt',
  AltRight: 'R-Alt',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  NumpadAdd: 'Num +',
  NumpadSubtract: 'Num -',
  NumpadMultiply: 'Num *',
  NumpadDivide: 'Num /',
  NumpadDecimal: 'Num .'
};

export function formatKeyCodeLabel(code) {
  if (!code || typeof code !== 'string') return '—';
  if (SPECIAL_KEY_LABELS[code]) return SPECIAL_KEY_LABELS[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `Num ${code.slice(6)}`;
  return code;
}

/**
 * Responsive DAS / ARR physical keyboard controller.
 * Ignores sluggish OS key-repeat and ensures rotating or holding mid-move never interrupts movement.
 */
export class KeyboardController {
  /**
   * @param {{
   *   dasMs?: number,
   *   arrMs?: number,
   *   softDelayMs?: number,
   *   softArrMs?: number,
   *   isEnabled: () => boolean,
   *   onAction: (action: string) => void,
   *   setTimer?: (fn: () => void, ms: number) => any,
   *   clearTimer?: (id: any) => void,
   *   setIntervalFn?: (fn: () => void, ms: number) => any,
   *   clearIntervalFn?: (id: any) => void
   * }} options
   */
  constructor(options) {
    this.dasMs = options.dasMs ?? 145;
    this.arrMs = options.arrMs ?? 38;
    this.softDelayMs = options.softDelayMs ?? 110;
    this.softArrMs = options.softArrMs ?? 36;
    this.isEnabled = options.isEnabled;
    this.onAction = options.onAction;

    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));
    this.setIntervalFn = options.setIntervalFn || ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = options.clearIntervalFn || ((id) => clearInterval(id));

    this.heldCodes = new Map(); // code -> action
    this.horizStack = []; // ordered list of held 'left' | 'right' actions
    this.activeHorizDir = null;
    this.horizDasTimer = null;
    this.horizArrTimer = null;

    this.downHeld = false;
    this.downDasTimer = null;
    this.downArrTimer = null;
  }

  _stopHorizTimers() {
    if (this.horizDasTimer !== null) {
      this.clearTimer(this.horizDasTimer);
      this.horizDasTimer = null;
    }
    if (this.horizArrTimer !== null) {
      this.clearIntervalFn(this.horizArrTimer);
      this.horizArrTimer = null;
    }
    this.activeHorizDir = null;
  }

  _stopDownTimers() {
    if (this.downDasTimer !== null) {
      this.clearTimer(this.downDasTimer);
      this.downDasTimer = null;
    }
    if (this.downArrTimer !== null) {
      this.clearIntervalFn(this.downArrTimer);
      this.downArrTimer = null;
    }
  }

  _startHorizDirection(dir, fireInitialStep) {
    this._stopHorizTimers();
    this.activeHorizDir = dir;
    if (fireInitialStep && this.isEnabled()) {
      this.onAction(dir);
    }
    this.horizDasTimer = this.setTimer(() => {
      this.horizDasTimer = null;
      if (this.activeHorizDir !== dir) return;
      if (this.isEnabled()) this.onAction(dir);
      this.horizArrTimer = this.setIntervalFn(() => {
        if (this.activeHorizDir !== dir) return;
        if (this.isEnabled()) {
          this.onAction(dir);
        }
      }, this.arrMs);
    }, this.dasMs);
  }

  _startDownRepeat(fireInitialStep) {
    this._stopDownTimers();
    if (fireInitialStep && this.isEnabled()) {
      this.onAction('down');
    }
    this.downDasTimer = this.setTimer(() => {
      this.downDasTimer = null;
      if (!this.downHeld) return;
      if (this.isEnabled()) this.onAction('down');
      this.downArrTimer = this.setIntervalFn(() => {
        if (!this.downHeld) return;
        if (this.isEnabled()) {
          this.onAction('down');
        }
      }, this.softArrMs);
    }, this.softDelayMs);
  }

  reset() {
    this._stopHorizTimers();
    this._stopDownTimers();
    this.heldCodes.clear();
    this.horizStack = [];
    this.downHeld = false;
  }

  handleKeyDown(code, action, isRepeat = false) {
    if (!action) return false;
    // Ignore OS key repeat completely (and duplicate keydown for an already-held physical key)
    if (isRepeat || this.heldCodes.has(code)) {
      return true;
    }
    if (!this.isEnabled()) return false;

    this.heldCodes.set(code, action);

    if (action === 'left' || action === 'right') {
      this.horizStack = this.horizStack.filter((d) => d !== action);
      this.horizStack.push(action);
      this._startHorizDirection(action, true);
      return true;
    }

    if (action === 'down') {
      const wasHeld = this.downHeld;
      this.downHeld = true;
      if (!wasHeld) {
        this._startDownRepeat(true);
      }
      return true;
    }

    // One-shot actions (rotate, rotate_ccw, drop, hold) never interrupt active horizontal/down DAS!
    this.onAction(action);
    return true;
  }

  handleKeyUp(code) {
    const action = this.heldCodes.get(code);
    if (!action) return false;
    this.heldCodes.delete(code);

    // Check if another physical key for the same action is still held (e.g. ArrowLeft + KeyA)
    const stillHeldSameAction = Array.from(this.heldCodes.values()).includes(action);

    if ((action === 'left' || action === 'right') && !stillHeldSameAction) {
      this.horizStack = this.horizStack.filter((d) => d !== action);
      const fallbackDir = this.horizStack[this.horizStack.length - 1] || null;
      if (fallbackDir) {
        if (this.activeHorizDir !== fallbackDir) {
          this._startHorizDirection(fallbackDir, true);
        }
      } else {
        this._stopHorizTimers();
      }
    } else if (action === 'down' && !stillHeldSameAction) {
      this.downHeld = false;
      this._stopDownTimers();
    }
    return true;
  }
}
