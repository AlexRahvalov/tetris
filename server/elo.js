export const INITIAL_MMR = 1000;
export const MIN_MMR = 100;

export const LEAGUES = [
  { id: 'start', name: 'Старт', minMmr: 0, color: '#676154' },
  { id: 'blue', name: 'Синяя лига', minMmr: 950, color: '#1d3fd6' },
  { id: 'green', name: 'Зелёная лига', minMmr: 1150, color: '#178a45' },
  { id: 'yellow', name: 'Жёлтая лига', minMmr: 1350, color: '#f5b800' },
  { id: 'red', name: 'Мастер', minMmr: 1600, color: '#d9291c' }
];

export function getLeagueForMmr(mmr) {
  const val = Number(mmr) || INITIAL_MMR;
  let current = LEAGUES[0];
  for (const league of LEAGUES) {
    if (val >= league.minMmr) current = league;
  }
  return current;
}

/**
 * Calculates new Elo ratings and deltas for two players.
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
 * Expanding MMR search window by queue wait duration (in milliseconds).
 */
export function getAllowedMmrGap(waitMs) {
  const sec = Math.max(0, waitMs) / 1000;
  if (sec < 5) return 75;
  if (sec < 12) return 175;
  if (sec < 20) return 350;
  return Infinity;
}
