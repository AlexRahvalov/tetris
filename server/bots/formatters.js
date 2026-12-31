/**
 * Shared Top-5 Records & Ranked 1x1 leaderboard text formatter reused by Telegram & Vibe bots.
 */
export function formatBotTopSummaryText(store) {
  const records = store.getRecordsLeaderboard(5)?.top || [];
  const ranked = store.getRankedLeaderboard(5)?.top || [];

  const recLines = records.length
    ? records.map((r) => `${r.rank}. ${r.displayName} — ${r.score} очк. (${r.lines} лин.)`).join('\n')
    : 'Пока нет сыгранных партий';
  const rankLines = ranked.length
    ? ranked.map((r) => `${r.rank}. ${r.displayName} — ${r.mmr} MMR (${r.wins}В/${r.losses}П)`).join('\n')
    : 'Пока нет рейтинговых матчей';

  return `🏆 Рекорды (одиночная):\n${recLines}\n\n⚔️ Рейтинг 1×1:\n${rankLines}`;
}
