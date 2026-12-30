class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
  }

  _ensureContext() {
    if (this.muted) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  _beep(freq, duration, type = 'triangle', gainValue = 0.06, endFreq = null) {
    const ctx = this._ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
    }

    gain.gain.setValueAtTime(gainValue, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration);
  }

  move() {
    this._beep(210, 0.04, 'sine', 0.03);
  }

  rotate() {
    this._beep(360, 0.06, 'triangle', 0.045, 480);
  }

  hold() {
    this._beep(300, 0.055, 'sine', 0.04, 440);
  }

  drop() {
    this._beep(140, 0.09, 'square', 0.04, 65);
  }

  clear(lines) {
    const base = lines >= 4 ? 520 : 340 + lines * 55;
    this._beep(base, 0.14, 'triangle', 0.07, base * 1.45);
    if (lines >= 4) {
      setTimeout(() => this._beep(780, 0.22, 'sine', 0.07, 1040), 70);
    }
  }

  garbage() {
    this._beep(110, 0.18, 'sawtooth', 0.05, 70);
  }

  gameOver() {
    this._beep(260, 0.22, 'sawtooth', 0.06, 120);
    setTimeout(() => this._beep(140, 0.35, 'sawtooth', 0.05, 65), 140);
  }
}

export const sfx = new SoundEngine();
