import { normalizeDuelRules } from './utils.js';

/**
 * Competitive rank divisions for 1x1 modes («Гонка» and «Атака»).
 * Uses classic metal/skill divisions so rank badges never collide with Blue/Red duel board colors.
 */
export const RANK_TIERS = Object.freeze([
  {
    id: 'rookie',
    title: 'Новичок',
    short: 'НОВ',
    minMmr: 0,
    maxMmr: 899,
    nextMmr: 900
  },
  {
    id: 'bronze',
    title: 'Бронза',
    short: 'БРН',
    minMmr: 900,
    maxMmr: 1049,
    nextMmr: 1050
  },
  {
    id: 'silver',
    title: 'Серебро',
    short: 'СРБ',
    minMmr: 1050,
    maxMmr: 1199,
    nextMmr: 1200
  },
  {
    id: 'gold',
    title: 'Золото',
    short: 'ЗЛТ',
    minMmr: 1200,
    maxMmr: 1349,
    nextMmr: 1350
  },
  {
    id: 'master',
    title: 'Мастер',
    short: 'МСТ',
    minMmr: 1350,
    maxMmr: Infinity,
    nextMmr: null
  }
]);

export function resolveRankTier(mmr = 1000) {
  const clean = Math.max(100, Math.round(Number(mmr) || 1000));
  let matched = RANK_TIERS[1];
  for (const tier of RANK_TIERS) {
    if (clean >= tier.minMmr && clean <= tier.maxMmr) {
      matched = tier;
      break;
    }
  }
  let progressPct = 100;
  if (matched.nextMmr !== null) {
    const span = Math.max(1, matched.nextMmr - matched.minMmr);
    progressPct = Math.max(0, Math.min(100, Math.round(((clean - matched.minMmr) / span) * 100)));
  }
  return {
    id: matched.id,
    title: matched.title,
    short: matched.short,
    minMmr: matched.minMmr,
    nextMmr: matched.nextMmr,
    progressPct
  };
}

export function getUserModeMmr(user, rules = 'race') {
  const cleanRules = normalizeDuelRules(rules);
  if (!user) return 1000;
  if (cleanRules === 'attack') {
    return Number(user.attackMmr ?? user.attack_mmr ?? user.mmr) || 1000;
  }
  return Number(user.raceMmr ?? user.race_mmr ?? user.mmr) || 1000;
}

export function getUserModeStats(user, rules = 'race') {
  const cleanRules = normalizeDuelRules(rules);
  const mmr = getUserModeMmr(user, cleanRules);
  const games =
    cleanRules === 'attack'
      ? Number(user?.attackGames ?? user?.attack_games) || 0
      : Number(user?.raceGames ?? user?.race_games ?? user?.rankedGames) || 0;
  const wins =
    cleanRules === 'attack'
      ? Number(user?.attackWins ?? user?.attack_wins) || 0
      : Number(user?.raceWins ?? user?.race_wins ?? user?.rankedWins) || 0;
  const losses =
    cleanRules === 'attack'
      ? Number(user?.attackLosses ?? user?.attack_losses) || 0
      : Number(user?.raceLosses ?? user?.race_losses ?? user?.rankedLosses) || 0;
  return {
    rules: cleanRules,
    mmr,
    games,
    wins,
    losses,
    winRate: games > 0 ? Math.round((wins / games) * 100) : 0,
    rank: resolveRankTier(mmr)
  };
}
