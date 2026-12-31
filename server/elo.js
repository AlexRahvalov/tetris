export const INITIAL_MMR = 1000;
export const MIN_MMR = 100;

/**
 * Calculates new Elo ratings and deltas for two human players in a competitive mode.
 * @param {{ mmrA: number, gamesA?: number, mmrB: number, gamesB?: number, outcomeA: 1 | 0.5 | 0 }} params
 */
export function calculateEloUpdate({ mmrA, gamesA = 0, mmrB, gamesB = 0, outcomeA }) {
  const rA = Number(mmrA) || INITIAL_MMR;
  const rB = Number(mmrB) || INITIAL_MMR;
  const kA = gamesA < 10 ? 32 : 24;
  const kB = gamesB < 10 ? 32 : 24;

  const expectedA = 1 / (1 + Math.pow(10, (rB - rA) / 400));
  const expectedB = 1 - expectedA;
  const outcomeB = 1 - outcomeA;

  const rawNextA = Math.round(rA + kA * (outcomeA - expectedA));
  const rawNextB = Math.round(rB + kB * (outcomeB - expectedB));

  const nextA = Math.max(MIN_MMR, rawNextA);
  const nextB = Math.max(MIN_MMR, rawNextB);

  return {
    nextA,
    nextB,
    deltaA: nextA - rA,
    deltaB: nextB - rB
  };
}

/**
 * Calculates reduced-step Elo rating update for a human player facing the adaptive 'match' («Мой уровень») Bot.
 * Uses ~55% of human K-factor (`K = 18` during first 10 mode games, `K = 14` thereafter -> ~±7..9 MMR)
 * against the bot's actual calibrated `botEffectiveMmr`.
 * Training/benchmark tiers ('easy' and 'master') never change MMR (`delta = 0`), preventing farming.
 */
export function calculateBotDuelEloUpdate({
  playerMmr,
  playerGames = 0,
  botEffectiveMmr,
  difficulty = 'match',
  outcomePlayer
}) {
  const rPlayer = Number(playerMmr) || INITIAL_MMR;
  if (difficulty !== 'match') {
    return {
      nextMmr: rPlayer,
      delta: 0
    };
  }
  const rBot = Number(botEffectiveMmr) || rPlayer;
  const kBot = playerGames < 10 ? 18 : 14;
  const expected = 1 / (1 + Math.pow(10, (rBot - rPlayer) / 400));
  const rawNext = Math.round(rPlayer + kBot * (outcomePlayer - expected));
  const nextMmr = Math.max(MIN_MMR, rawNext);
  return {
    nextMmr,
    delta: nextMmr - rPlayer
  };
}

/**
 * Expanding MMR search window by queue wait duration (in milliseconds).
 */
export function getAllowedMmrGap(waitMs) {
  const sec = Math.max(0, waitMs) / 1000;
  if (sec < 5) return 75;
  if (sec < 12) return 175;
  if (sec < 20) return 350;
  return Infinity;
}
