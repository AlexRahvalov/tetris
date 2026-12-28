export const LEADERBOARD_STORAGE_KEY = 'tetris_classic_top10_v1';
export const LAST_RECORD_ID_KEY = 'tetris_classic_last_id_v1';
export const MAX_LEADERBOARD_ENTRIES = 10;

export function formatRecordDate(timestamp) {
  const d = new Date(Number(timestamp) || Date.now());
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear()).slice(-2);
  return `${day}.${month}.${year}`;
}

export function sortEntries(entries) {
  return [...entries]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.lines !== a.lines) return b.lines - a.lines;
      return (b.date || 0) - (a.date || 0);
    })
    .slice(0, MAX_LEADERBOARD_ENTRIES);
}

export function loadLeaderboard(storage = globalThis.localStorage) {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LEADERBOARD_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed
      .filter((item) => item && typeof item.score === 'number')
      .map((item) => ({
        id: String(item.id || `${item.date || 0}_${item.score}`),
        score: Math.max(0, Math.floor(item.score)),
        level: Math.max(0, Math.floor(Number(item.level) || 0)),
        lines: Math.max(0, Math.floor(Number(item.lines) || 0)),
        date: Number(item.date) || Date.now()
      }));
    return sortEntries(valid);
  } catch {
    return [];
  }
}

export function saveLeaderboard(entries, storage = globalThis.localStorage) {
  const sorted = sortEntries(entries);
  if (storage) {
    try {
      storage.setItem(LEADERBOARD_STORAGE_KEY, JSON.stringify(sorted));
    } catch {
      // ignore quota errors
    }
  }
  return sorted;
}

export function getLastRecordId(entries = null, storage = globalThis.localStorage) {
  const list = Array.isArray(entries) ? entries : loadLeaderboard(storage);
  if (list.length === 0) return null;

  if (storage) {
    try {
      const saved = storage.getItem(LAST_RECORD_ID_KEY);
      if (saved === 'none') return null;
      if (saved && list.some((e) => e.id === saved)) {
        return saved;
      }
    } catch {
      // fall through to timestamp fallback
    }
  }

  // Fallback for pre-existing records: pick the entry achieved most recently by timestamp
  let latest = list[0];
  for (const item of list) {
    if ((item.date || 0) > (latest.date || 0)) {
      latest = item;
    }
  }
  return latest ? latest.id : null;
}

/**
 * Adds a finished game result into Top-10 if score > 0 (or board has room),
 * persists to storage, and returns metadata about whether it's a new #1 record or Top-10 entry.
 */
export function recordGameScore({ score, level, lines, date = Date.now() }, storage = globalThis.localStorage) {
  const current = loadLeaderboard(storage);
  const cleanScore = Math.max(0, Math.floor(Number(score) || 0));
  const cleanLevel = Math.max(0, Math.floor(Number(level) || 0));
  const cleanLines = Math.max(0, Math.floor(Number(lines) || 0));

  const prevBest = current.length > 0 ? current[0].score : 0;

  if (cleanScore <= 0 && cleanLines <= 0) {
    return {
      entries: current,
      entryId: null,
      rank: null,
      isNewBest: false,
      inTop10: false,
      bestScore: prevBest
    };
  }

  const id = `${date}_${Math.random().toString(36).slice(2, 8)}`;
  const entry = {
    id,
    score: cleanScore,
    level: cleanLevel,
    lines: cleanLines,
    date
  };

  const updated = saveLeaderboard([...current, entry], storage);
  const idx = updated.findIndex((e) => e.id === id);
  const inTop10 = idx !== -1;
  const rank = inTop10 ? idx + 1 : null;
  const isNewBest = inTop10 && idx === 0 && cleanScore > prevBest;

  if (storage) {
    try {
      storage.setItem(LAST_RECORD_ID_KEY, inTop10 ? id : 'none');
    } catch {
      // ignore
    }
  }

  return {
    entries: updated,
    entryId: inTop10 ? id : null,
    rank,
    isNewBest,
    inTop10,
    bestScore: updated.length > 0 ? updated[0].score : 0
  };
}

export function clearLeaderboard(storage = globalThis.localStorage) {
  if (storage) {
    try {
      storage.removeItem(LEADERBOARD_STORAGE_KEY);
      storage.removeItem(LAST_RECORD_ID_KEY);
    } catch {
      // ignore
    }
  }
  return [];
}
