/**
 * Shared Top-5 Records & per-mode Ranked 1x1 leaderboard text formatter reused by Telegram & Vibe bots.
 */
export function formatBotTopSummaryText(store) {
  const records = store.getRecordsLeaderboard(5)?.top || [];
  const raceRanked = store.getRankedLeaderboard(5, null, 'race')?.top || [];
  const attackRanked = store.getRankedLeaderboard(5, null, 'attack')?.top || [];

  const recLines = records.length
    ? records.map((r) => `${r.rank}. ${r.displayName} — ${r.score} очк. (${r.lines} лин.)`).join('\n')
    : 'Пока нет сыгранных партий';
  const raceLines = raceRanked.length
    ? raceRanked
        .map(
          (r) =>
            `${r.rank}. ${r.displayName} — ${r.mmr} MMR${r.rankTier ? ` [${r.rankTier.title}]` : ''} (${r.wins}В/${r.losses}П)`
        )
        .join('\n')
    : 'Пока нет рейтинговых матчей';
  const attackLines = attackRanked.length
    ? attackRanked
        .map(
          (r) =>
            `${r.rank}. ${r.displayName} — ${r.mmr} MMR${r.rankTier ? ` [${r.rankTier.title}]` : ''} (${r.wins}В/${r.losses}П)`
        )
        .join('\n')
    : 'Пока нет рейтинговых матчей';

  return `🏆 Рекорды (одиночная):\n${recLines}\n\n🏁 Рейтинг 1×1 · Гонка:\n${raceLines}\n\n⚔️ Рейтинг 1×1 · Атака:\n${attackLines}`;
}
