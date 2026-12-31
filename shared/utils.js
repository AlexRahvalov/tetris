/**
 * Shared pure utility helpers reused across `shared/`, `bot/`, `server/`, and `client/`.
 */

export function clamp(v, minV, maxV) {
  return Math.max(minV, Math.min(maxV, v));
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function safeJsonParse(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizeDuelRules(raw) {
  return raw === 'attack' ? 'attack' : 'race';
}

export function formatDuelRulesLabel(rules, { short = false } = {}) {
  const clean = normalizeDuelRules(rules);
  if (short) {
    return clean === 'attack' ? 'АТАКА' : 'ГОНКА';
  }
  return clean === 'attack' ? 'Атака · мусорные ряды' : 'Гонка на очки';
}

export function formatBotDifficultyLabel(difficulty) {
  if (difficulty === 'easy') return 'Лёгкий';
  if (difficulty === 'master') return 'Мастер';
  return 'Мой уровень';
}
