import { computeMaxPlausibleScore } from '../../shared/tetris-core.js';
import { getUserModeMmr, resolveRankTier } from '../../shared/ranks.js';
import { normalizeDuelRules } from '../../shared/utils.js';
import {
  TetrisBotPlayer,
  calibrateBotProfile,
  normalizeBotDifficulty
} from '../../bot/index.js';
import { restoreLockedBotBoardRows, sendJson } from './validation.js';

export function estimateCompactStackHeight(compactRows) {
  if (!Array.isArray(compactRows) || compactRows.length === 0) return 0;
  // Scan bottom-up for contiguous occupied rows so falling active piece at top is ignored
  let height = 0;
  for (let y = compactRows.length - 1; y >= 0; y--) {
    const row = String(compactRows[y] || '');
    let hasBlock = false;
    for (let x = 0; x < row.length; x++) {
      if (row[x] !== '.') {
        hasBlock = true;
        break;
      }
    }
    if (!hasBlock) break;
    height = compactRows.length - y;
  }
  return height;
}

export function resolveCalibratedBotProfile(
  store,
  { playerMmr, difficulty, rules = 'race', inputMethod }
) {
  return store.bot
    ? store.bot.getCalibratedProfile({ playerMmr, difficulty, rules, inputMethod })
    : calibrateBotProfile(playerMmr, difficulty);
}

export function prepareRoomBotForCountdown(room, store, botSpeedScale = 1) {
  const humanSlot = room.players.find((p) => !p.isBot);
  const botSlot = room.players.find((p) => p.isBot);
  if (!humanSlot || !botSlot) return;

  const diff = room.botDifficulty || 'match';
  const playerMmr = humanSlot.mmr || 1000;
  const botProfile = resolveCalibratedBotProfile(store, {
    playerMmr,
    difficulty: diff,
    rules: room.rules,
    inputMethod: room.humanInputMethod
  });
  botSlot.displayName = botProfile.displayName;
  botSlot.mmr = botProfile.botMmr;
  botSlot.effectiveMmr = botProfile.effectiveMmr ?? botProfile.botMmr ?? playerMmr;
  botSlot.rank = resolveRankTier(botProfile.botMmr);
  room.botPlayer = new TetrisBotPlayer({
    seed: room.seed,
    playerMmr,
    difficulty: diff,
    rules: room.rules,
    speedScale: botSpeedScale,
    profile: botProfile
  });
  botSlot.board = room.botPlayer.engine.serializeBoardCompact();
}

export function tickBotInRoom(room, dtMs, finishMatchFn) {
  if (room.status !== 'playing' || !room.botPlayer) {
    clearInterval(room.botTimer);
    room.botTimer = null;
    return;
  }
  const botSlot = room.players.find((p) => p.isBot);
  const humanSlot = room.players.find((p) => !p.isBot);
  if (!botSlot || !humanSlot || botSlot.toppedOut) {
    clearInterval(room.botTimer);
    room.botTimer = null;
    return;
  }

  const isBotChase = room.rules === 'race' && humanSlot.toppedOut;
  const subSteps = isBotChase ? 120 : 1;
  let anyChanged = false;
  let totalGarbage = 0;
  let botEnded = false;

  for (let i = 0; i < subSteps; i++) {
    const res = room.botPlayer.step(dtMs);
    if (isBotChase) {
      room.postTopOutSimMs = (room.postTopOutSimMs || 0) + dtMs;
    }
    if (res.changed) anyChanged = true;
    if (res.garbageSent > 0) totalGarbage += res.garbageSent;
    botSlot.score = room.botPlayer.engine.score;
    botSlot.lines = room.botPlayer.engine.lines;
    botSlot.level = room.botPlayer.engine.level;

    if (room.rules === 'race' && humanSlot.toppedOut && botSlot.score > humanSlot.score) {
      botSlot.board = room.botPlayer.engine.serializeBoardCompact();
      if (humanSlot.client) {
        sendJson(humanSlot.client.ws, {
          type: 'opponent_state',
          board: botSlot.board,
          score: botSlot.score,
          lines: botSlot.lines,
          level: botSlot.level
        });
      }
      finishMatchFn(room, botSlot.userId, 'overtake');
      return;
    }

    if (res.gameOver || (isBotChase && room.postTopOutSimMs >= 600_000)) {
      botEnded = true;
      break;
    }
  }

  if (anyChanged) {
    botSlot.board = room.botPlayer.engine.serializeBoardCompact();
    if (humanSlot.client) {
      sendJson(humanSlot.client.ws, {
        type: 'opponent_state',
        board: botSlot.board,
        score: botSlot.score,
        lines: botSlot.lines,
        level: botSlot.level
      });
    }
  }

  if (room.rules === 'attack' && totalGarbage > 0 && !humanSlot.toppedOut) {
    botSlot.totalGarbageSent += totalGarbage;
    if (humanSlot.client) {
      sendJson(humanSlot.client.ws, {
        type: 'garbage',
        lines: totalGarbage,
        hole: Math.floor(Math.random() * 10)
      });
    }
  }

  if (botEnded && !botSlot.toppedOut) {
    botSlot.toppedOut = true;
    clearInterval(room.botTimer);
    room.botTimer = null;

    if (!humanSlot.toppedOut) {
      if (room.rules === 'attack') {
        finishMatchFn(room, humanSlot.userId, 'knockout');
        return;
      }
      if (humanSlot.score > botSlot.score) {
        finishMatchFn(room, humanSlot.userId, 'ahead_on_topout');
        return;
      }
      if (humanSlot.client) {
        sendJson(humanSlot.client.ws, {
          type: 'opponent_topped_out',
          opponentScore: botSlot.score,
          targetScore: botSlot.score + 1
        });
      }
      return;
    }

    let winnerId = null;
    if (botSlot.score > humanSlot.score) winnerId = botSlot.userId;
    else if (humanSlot.score > botSlot.score) winnerId = humanSlot.userId;
    finishMatchFn(room, winnerId, 'both_topped_out');
  }
}

export function hydrateOrphanBotDuelRoom({
  room,
  client,
  msg,
  store,
  botSpeedScale,
  serializeSeriesFn
}) {
  room.status = 'playing';
  room.seed = (Number(msg.seed) >>> 0) || (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
  room.botDifficulty = normalizeBotDifficulty(msg.difficulty);
  room.humanInputMethod =
    msg.inputMethod === 'keyboard' ? 'keyboard' : msg.inputMethod === 'touch' ? 'touch' : null;
  room.rules = normalizeDuelRules(msg.rules);

  const humanSlot = room.players[0];
  const cleanHumanLines = Math.max(0, Math.min(20_000, Math.floor(Number(msg.yourLines) || 0)));
  const rawHumanScore = Math.max(0, Math.floor(Number(msg.yourScore) || 0));
  humanSlot.lines = cleanHumanLines;
  humanSlot.level = Math.floor(cleanHumanLines / 10);
  humanSlot.score = Math.min(rawHumanScore, computeMaxPlausibleScore(cleanHumanLines));

  const playerMmr = getUserModeMmr(client.user, room.rules);
  const botProfile = resolveCalibratedBotProfile(store, {
    playerMmr,
    difficulty: room.botDifficulty,
    rules: room.rules,
    inputMethod: room.humanInputMethod
  });

  const botId = -1;
  const sYou = Math.max(0, Math.min(99, Math.floor(Number(msg.series?.you) || 0)));
  const sOpp = Math.max(0, Math.min(99, Math.floor(Number(msg.series?.opponent) || 0)));
  room.seriesWins.set(client.user.id, sYou);
  room.seriesWins.set(botId, sOpp);

  room.botPlayer = new TetrisBotPlayer({
    seed: room.seed,
    playerMmr,
    difficulty: room.botDifficulty,
    rules: room.rules,
    speedScale: botSpeedScale,
    profile: botProfile
  });

  const cleanBotLines = Math.max(0, Math.min(20_000, Math.floor(Number(msg.botLines) || 0)));
  const rawBotScore = Math.max(0, Math.floor(Number(msg.botScore) || 0));
  room.botPlayer.engine.lines = cleanBotLines;
  room.botPlayer.engine.level = Math.floor(cleanBotLines / 10);
  room.botPlayer.engine.score = Math.min(rawBotScore, computeMaxPlausibleScore(cleanBotLines));
  room.botPlayer.notifyHumanScore(humanSlot.score);

  restoreLockedBotBoardRows(room.botPlayer.engine.board, msg.botBoard);

  const botBoard = room.botPlayer.engine.serializeBoardCompact();
  room.players.push({
    userId: botId,
    isBot: true,
    displayName: botProfile.displayName,
    mmr: botProfile.botMmr,
    effectiveMmr: botProfile.effectiveMmr ?? botProfile.botMmr ?? playerMmr,
    rank: resolveRankTier(botProfile.botMmr),
    league: null,
    client: null,
    score: room.botPlayer.engine.score,
    lines: room.botPlayer.engine.lines,
    level: room.botPlayer.engine.level,
    totalGarbageSent: 0,
    board: botBoard,
    toppedOut: false,
    rematchRequested: true,
    disconnected: false,
    disconnectTimer: null
  });

  sendJson(client.ws, {
    type: 'match_resume',
    code: room.code,
    kind: room.kind,
    rules: room.rules,
    status: 'playing',
    seed: room.seed,
    series: serializeSeriesFn(room, humanSlot, room.players[1]),
    you: {
      score: humanSlot.score,
      lines: humanSlot.lines,
      level: humanSlot.level,
      toppedOut: false
    },
    opponent: {
      id: botId,
      isBot: true,
      displayName: botProfile.displayName,
      mmr: botProfile.botMmr,
      league: null,
      score: room.botPlayer.engine.score,
      lines: room.botPlayer.engine.lines,
      level: room.botPlayer.engine.level,
      toppedOut: false,
      board: botBoard
    }
  });
}
