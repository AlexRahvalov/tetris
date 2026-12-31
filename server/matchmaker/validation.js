import {
  BOARD_HEIGHT,
  BOARD_WIDTH,
  GARBAGE_CELL,
  PIECE_TYPES,
  computeMaxPlausibleScore
} from '../../shared/tetris-core.js';
import { normalizeDuelRules } from '../../shared/utils.js';

export const MAX_LINES_STEP_PER_PACKET = 24;

export function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export function applyValidatedProgress(self, msg) {
  const rawScore = Number(msg.score);
  const rawLines = Number(msg.lines);
  if (!Number.isFinite(rawScore) || !Number.isFinite(rawLines)) {
    return false;
  }

  const nextScore = Math.max(0, Math.floor(rawScore));
  const nextLines = Math.max(0, Math.floor(rawLines));

  if (nextScore < self.score || nextLines < self.lines) {
    return false;
  }

  const deltaLines = nextLines - self.lines;
  if (deltaLines > MAX_LINES_STEP_PER_PACKET) {
    return false;
  }

  const maxTotalScore = computeMaxPlausibleScore(nextLines);
  if (nextScore > maxTotalScore) {
    return false;
  }
  const maxStepGain = maxTotalScore - computeMaxPlausibleScore(self.lines) + 2400;
  if (nextScore - self.score > maxStepGain) {
    return false;
  }

  self.score = nextScore;
  self.lines = nextLines;
  self.level = Math.floor(nextLines / 10);
  if (Array.isArray(msg.board)) {
    self.board = msg.board
      .slice(0, 20)
      .map((row) => String(row || '').slice(0, 10));
  }
  return true;
}

export function deliverValidatedGarbage(room, self, opponent, rawCount) {
  if (room.rules !== 'attack' || !opponent || opponent.toppedOut) return false;
  const count = Math.floor(Number(rawCount) || 0);
  if (count < 1 || count > 8) return false;
  if (self.totalGarbageSent + count > self.lines * 2) {
    return false;
  }
  self.totalGarbageSent += count;
  const hole = Math.floor(Math.random() * 10);
  if (opponent.isBot && room.botPlayer) {
    room.botPlayer.receiveGarbage(count, hole);
  } else if (opponent.client) {
    sendJson(opponent.client.ws, {
      type: 'garbage',
      lines: count,
      hole
    });
  }
  return true;
}

export function restoreLockedBotBoardRows(botEngineBoard, compactRows) {
  if (!Array.isArray(compactRows) || compactRows.length !== BOARD_HEIGHT) return;
  const validCells = new Set([...PIECE_TYPES, GARBAGE_CELL]);
  for (let y = 4; y < BOARD_HEIGHT; y++) {
    const rowStr = String(compactRows[y] || '');
    const restoredRow = new Array(BOARD_WIDTH).fill(null);
    let filled = 0;
    for (let x = 0; x < BOARD_WIDTH; x++) {
      const ch = rowStr[x];
      if (validCells.has(ch)) {
        restoredRow[x] = ch;
        filled++;
      }
    }
    if (filled < BOARD_WIDTH) {
      botEngineBoard[y] = restoredRow;
    }
  }
}

export function handleOrphanGameOverFallback(store, client, msg) {
  const cleanLines = Math.max(0, Math.min(20_000, Math.floor(Number(msg?.lines) || 0)));
  const rawScore = Math.max(0, Math.floor(Number(msg?.score) || 0));
  const yourScore = Math.min(rawScore, computeMaxPlausibleScore(cleanLines));
  const yourLevel = Math.floor(cleanLines / 10);
  const oppLines = Math.max(0, Math.min(20_000, Math.floor(Number(msg?.opponentLines) || 0)));
  const oppScore = Math.min(
    Math.max(0, Math.floor(Number(msg?.opponentScore) || 0)),
    computeMaxPlausibleScore(oppLines)
  );
  const oppLevel = Math.floor(oppLines / 10);

  let updatedUser = store.publicUser(store.getUserById(client.user.id));
  if (yourScore > (updatedUser?.bestScore || 0)) {
    try {
      const saved = store.submitBestRecord(client.user.id, {
        score: yourScore,
        level: yourLevel,
        lines: cleanLines
      });
      if (saved?.user) updatedUser = saved.user;
    } catch {
      // ignore
    }
  }
  if (updatedUser) client.user = updatedUser;

  const kind = msg?.kind === 'bot' ? 'bot' : msg?.kind === 'room' ? 'room' : 'ranked';
  const rules = normalizeDuelRules(msg?.rules);
  const isKnockoutLoss = rules === 'attack';
  const youWon = isKnockoutLoss ? false : yourScore > oppScore;
  const draw = !isKnockoutLoss && yourScore === oppScore;

  sendJson(client.ws, {
    type: 'match_end',
    code: null,
    kind,
    rules,
    reason: isKnockoutLoss ? 'knockout' : 'both_topped_out',
    winnerId: draw ? null : youWon ? client.user.id : -1,
    youWon,
    draw,
    yourScore,
    yourLines: cleanLines,
    yourLevel,
    opponentScore: oppScore,
    opponentLines: oppLines,
    opponentLevel: oppLevel,
    mmrDelta: 0,
    user: updatedUser,
    series: { you: youWon ? 1 : 0, opponent: !draw && !youWon ? 1 : 0 }
  });
}
