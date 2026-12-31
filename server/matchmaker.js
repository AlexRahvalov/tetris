import { getAllowedMmrGap } from './elo.js';
import {
  BOARD_HEIGHT,
  BOARD_WIDTH,
  GARBAGE_CELL,
  PIECE_TYPES,
  computeMaxPlausibleScore
} from '../shared/tetris-core.js';
import {
  TetrisBotPlayer,
  calibrateBotProfile,
  normalizeBotDifficulty
} from '../bot/index.js';

const MAX_LINES_STEP_PER_PACKET = 24;

export function normalizeDuelRules(raw) {
  return raw === 'attack' ? 'attack' : 'race';
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export class Matchmaker {
  /**
   * @param {{
   *   store: ReturnType<import('./db.js').createDatabase>,
   *   reconnectGraceMs?: number,
   *   waitingRoomTtlMs?: number,
   *   countdownMs?: number,
   *   now?: () => number
   * }} options
   */
  constructor(options) {
    this.store = options.store;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 15000;
    this.waitingRoomTtlMs = options.waitingRoomTtlMs ?? 5 * 60 * 1000; // 5 minutes
    this.finishedRoomTtlMs = options.finishedRoomTtlMs ?? 2 * 60 * 1000; // 2 minutes
    this.countdownMs = options.countdownMs ?? 3000;
    this.botSpeedScale = options.botSpeedScale ?? 1;
    this.now = options.now || (() => Date.now());

    this.rooms = new Map(); // code -> Room
    this.userRoom = new Map(); // userId -> roomCode
    this.rankedQueue = []; // [{ client, enqueuedAt }]
    this.clients = new Set(); // active WS clients

    this.queueTimer = setInterval(() => this.tryMatchRankedQueue(), 1000);
    this.queueTimer.unref?.();
  }

  destroy() {
    clearInterval(this.queueTimer);
    for (const room of this.rooms.values()) {
      for (const p of room.players) {
        clearTimeout(p.disconnectTimer);
      }
      clearTimeout(room.countdownTimer);
      clearTimeout(room.waitingTimer);
      clearTimeout(room.finishedTimer);
      clearInterval(room.botTimer);
    }
  }

  _generatePinCode() {
    for (let i = 0; i < 200; i++) {
      const code = String(Math.floor(1000 + Math.random() * 9000));
      if (!this.rooms.has(code)) return code;
    }
    return String(Math.floor(10000 + Math.random() * 90000));
  }

  onClientConnected(client) {
    this.clients.add(client);
    // Refresh latest user snapshot from DB
    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;

    // Check if player has an active match to resume within the 15s reconnect grace window
    const activeCode = this.userRoom.get(client.user.id);
    if (!activeCode) return false;
    const room = this.rooms.get(activeCode);
    if (!room) {
      this.userRoom.delete(client.user.id);
      return false;
    }

    const slot = room.players.find((p) => p.userId === client.user.id);
    if (!slot) return false;

    clearTimeout(slot.disconnectTimer);
    slot.disconnectTimer = null;
    slot.disconnected = false;
    slot.client = client;
    client.roomCode = room.code;

    const opp = room.players.find((p) => p.userId !== client.user.id);

    // Resume waiting private room (5-minute TTL) after host/guest switches back from Telegram
    if (room.status === 'waiting') {
      if (room.expiresAt > 0 && this.now() >= room.expiresAt) {
        this._expireWaitingRoom(room);
        return false;
      }
      if (
        room.players.length === 2 &&
        room.players.every((p) => !p.disconnected && p.client)
      ) {
        clearTimeout(room.waitingTimer);
        room.waitingTimer = null;
        this._beginMatchCountdown(room);
        return true;
      }
      sendJson(client.ws, {
        type: 'room_resume',
        code: room.code,
        rules: room.rules,
        expiresAt: room.expiresAt,
        ttlMs: this.waitingRoomTtlMs,
        peerName: opp ? opp.displayName : null
      });
      return true;
    }

    if (room.status === 'finished') {
      const savedEnd = room.lastEndPayloads?.get(client.user.id);
      if (savedEnd) {
        sendJson(client.ws, savedEnd);
        return true;
      }
      return false;
    }

    if (room.status !== 'playing' && room.status !== 'countdown') {
      return false;
    }

    if (room.kind === 'bot' && room.status === 'playing') {
      this._startBotLoopIfNeeded(room);
    }

    if (opp && opp.client) {
      sendJson(opp.client.ws, { type: 'opponent_reconnected' });
    }

    sendJson(client.ws, {
      type: 'match_resume',
      code: room.code,
      kind: room.kind,
      rules: room.rules,
      status: room.status,
      seed: room.seed,
      series: this._serializeSeries(room, slot, opp),
      you: {
        score: slot.score,
        lines: slot.lines,
        level: slot.level,
        toppedOut: slot.toppedOut
      },
      opponent: opp
        ? {
            id: opp.userId,
            displayName: opp.displayName,
            mmr: opp.mmr,
            league: opp.league,
            score: opp.score,
            lines: opp.lines,
            level: opp.level,
            toppedOut: opp.toppedOut,
            board: opp.board
          }
        : null
    });
    return true;
  }

  leaveRankedQueue(client) {
    this.rankedQueue = this.rankedQueue.filter(
      (entry) => entry.client !== client && entry.client.user.id !== client.user.id
    );
  }

  enqueueRanked(client, rawRules = 'race') {
    // Refresh latest MMR from DB
    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;

    const rules = normalizeDuelRules(rawRules);
    this.leaveRoom(client, true);
    this.leaveRankedQueue(client);

    this.rankedQueue.push({
      client,
      rules,
      enqueuedAt: this.now()
    });

    sendJson(client.ws, {
      type: 'queued',
      mmr: client.user.mmr,
      league: client.user.league,
      rules
    });

    this.tryMatchRankedQueue();
  }

  tryMatchRankedQueue() {
    const now = this.now();
    // Prune closed sockets
    this.rankedQueue = this.rankedQueue.filter((e) => e.client.ws?.readyState === 1);
    if (this.rankedQueue.length < 2) return;

    const matchedIndices = new Set();

    for (let i = 0; i < this.rankedQueue.length; i++) {
      if (matchedIndices.has(i)) continue;
      const a = this.rankedQueue[i];
      const waitA = now - a.enqueuedAt;

      let bestJ = -1;
      let bestDiff = Infinity;

      for (let j = i + 1; j < this.rankedQueue.length; j++) {
        if (matchedIndices.has(j)) continue;
        const b = this.rankedQueue[j];
        if (a.client.user.id === b.client.user.id) continue;

        const waitB = now - b.enqueuedAt;
        const maxWait = Math.max(waitA, waitB);
        if (a.rules !== b.rules && maxWait < 12000) continue;

        const allowedGap = getAllowedMmrGap(maxWait);
        const diff = Math.abs((a.client.user.mmr || 1000) - (b.client.user.mmr || 1000));

        if (diff <= allowedGap && diff < bestDiff) {
          bestDiff = diff;
          bestJ = j;
        }
      }

      if (bestJ !== -1) {
        matchedIndices.add(i);
        matchedIndices.add(bestJ);
        const b = this.rankedQueue[bestJ];
        const waitB = now - b.enqueuedAt;
        const chosenRules = waitA >= waitB ? a.rules : b.rules;
        const room = this._createRoom('ranked', chosenRules);
        this._addPlayer(room, a.client);
        this._addPlayer(room, b.client);
        this._beginMatchCountdown(room);
      }
    }

    if (matchedIndices.size > 0) {
      this.rankedQueue = this.rankedQueue.filter((_, idx) => !matchedIndices.has(idx));
    }
  }

  startBotDuel(client, rawRules = 'race', rawDifficulty = 'match', rawInputMethod = null) {
    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;

    const rules = normalizeDuelRules(rawRules);
    const botDifficulty = normalizeBotDifficulty(rawDifficulty);
    const inputMethod =
      rawInputMethod === 'keyboard' ? 'keyboard' : rawInputMethod === 'touch' ? 'touch' : null;
    this.leaveRankedQueue(client);
    this.leaveRoom(client, true);

    const room = this._createRoom('bot', rules);
    room.botDifficulty = botDifficulty;
    room.humanInputMethod = inputMethod;
    this._addPlayer(room, client);

    const playerMmr = client.user.mmr || 1000;
    const botProfile = this.store.bot
      ? this.store.bot.getCalibratedProfile({
          playerMmr,
          difficulty: botDifficulty,
          inputMethod
        })
      : calibrateBotProfile(playerMmr, botDifficulty);
    const botId = -1;
    room.seriesWins.set(botId, 0);
    room.players.push({
      userId: botId,
      isBot: true,
      displayName: botProfile.displayName,
      mmr: botProfile.botMmr,
      league: null,
      client: null,
      score: 0,
      lines: 0,
      level: 0,
      totalGarbageSent: 0,
      board: [],
      toppedOut: false,
      rematchRequested: true,
      disconnected: false,
      disconnectTimer: null
    });

    this._beginMatchCountdown(room);
  }

  createPrivateRoom(client, rawRules = 'race') {
    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;

    const rules = normalizeDuelRules(rawRules);
    this.leaveRankedQueue(client);
    this.leaveRoom(client, true);

    const room = this._createRoom('room', rules);
    room.expiresAt = this.now() + this.waitingRoomTtlMs;
    room.waitingTimer = setTimeout(() => {
      this._expireWaitingRoom(room);
    }, this.waitingRoomTtlMs);
    room.waitingTimer.unref?.();

    this._addPlayer(room, client);

    sendJson(client.ws, {
      type: 'room_created',
      code: room.code,
      rules: room.rules,
      expiresAt: room.expiresAt,
      ttlMs: this.waitingRoomTtlMs
    });
  }

  setPrivateRoomRules(client, rawRules) {
    const found = this._findSlots(client);
    if (!found) return;
    const { room } = found;
    if (room.kind !== 'room' || room.status !== 'waiting') return;
    room.rules = normalizeDuelRules(rawRules);
    for (const p of room.players) {
      if (p.client) {
        sendJson(p.client.ws, {
          type: 'room_rules_updated',
          code: room.code,
          rules: room.rules
        });
      }
    }
  }

  _expireWaitingRoom(room) {
    if (!room || room.status !== 'waiting') return;
    for (const p of room.players) {
      if (p.client) {
        sendJson(p.client.ws, {
          type: 'room_expired',
          code: room.code,
          message: 'Время жизни комнаты (5 минут) истекло'
        });
      }
    }
    this._destroyRoom(room);
  }

  joinPrivateRoom(client, rawCode) {
    const code = String(rawCode || '').trim();
    if (!/^\d{4,5}$/.test(code)) {
      sendJson(client.ws, { type: 'error', message: 'Введите 4-значный цифровой код комнаты' });
      return;
    }

    const room = this.rooms.get(code);
    if (!room || room.kind !== 'room') {
      sendJson(client.ws, { type: 'error', message: 'Комната с таким кодом не найдена' });
      return;
    }
    if (room.status === 'waiting' && room.expiresAt > 0 && this.now() >= room.expiresAt) {
      this._expireWaitingRoom(room);
      sendJson(client.ws, { type: 'error', message: 'Срок действия кода комнаты (5 минут) истёк' });
      return;
    }
    if (room.players.length >= 2) {
      sendJson(client.ws, { type: 'error', message: 'В комнате уже два игрока' });
      return;
    }
    if (room.players.some((p) => p.userId === client.user.id)) {
      sendJson(client.ws, { type: 'error', message: 'Вы уже находитесь в этой комнате' });
      return;
    }

    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;

    this.leaveRankedQueue(client);
    this.leaveRoom(client, true);

    this._addPlayer(room, client);

    if (room.players.every((p) => !p.disconnected && p.client)) {
      clearTimeout(room.waitingTimer);
      room.waitingTimer = null;
      this._beginMatchCountdown(room);
    } else {
      const hostSlot = room.players.find((p) => p.userId !== client.user.id);
      sendJson(client.ws, {
        type: 'room_waiting_peer',
        code: room.code,
        rules: room.rules,
        expiresAt: room.expiresAt,
        peerName: hostSlot ? hostSlot.displayName : 'Соперник'
      });
    }
  }

  _createRoom(kind, rules = 'race') {
    const code = this._generatePinCode();
    const room = {
      code,
      kind, // 'ranked' | 'room' | 'bot'
      rules: normalizeDuelRules(rules), // 'race' | 'attack'
      status: 'waiting', // 'waiting' | 'countdown' | 'playing' | 'finished'
      seed: 0,
      expiresAt: 0,
      players: [],
      seriesWins: new Map(),
      countdownTimer: null,
      waitingTimer: null,
      finishedTimer: null,
      lastEndPayloads: new Map(),
      botDifficulty: 'match',
      humanInputMethod: null,
      botPlayer: null,
      botTimer: null
    };
    this.rooms.set(code, room);
    return room;
  }

  _addPlayer(room, client) {
    client.roomCode = room.code;
    this.userRoom.set(client.user.id, room.code);
    if (!room.seriesWins.has(client.user.id)) {
      room.seriesWins.set(client.user.id, 0);
    }
    room.players.push({
      userId: client.user.id,
      isBot: false,
      displayName: client.user.displayName,
      mmr: client.user.mmr,
      league: client.user.league,
      client,
      score: 0,
      lines: 0,
      level: 0,
      totalGarbageSent: 0,
      board: [],
      toppedOut: false,
      rematchRequested: false,
      disconnected: false,
      disconnectTimer: null
    });
  }

  _serializeSeries(room, selfSlot, oppSlot) {
    return {
      you: room.seriesWins.get(selfSlot.userId) || 0,
      opponent: oppSlot ? room.seriesWins.get(oppSlot.userId) || 0 : 0
    };
  }

  _beginMatchCountdown(room) {
    clearTimeout(room.countdownTimer);
    clearTimeout(room.waitingTimer);
    clearTimeout(room.finishedTimer);
    clearInterval(room.botTimer);
    room.waitingTimer = null;
    room.finishedTimer = null;
    room.botTimer = null;
    room.botPlayer = null;
    room.postTopOutSimMs = 0;
    room.lastEndPayloads = new Map();
    room.status = 'countdown';
    room.seed = (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;

    for (const p of room.players) {
      if (!p.isBot) {
        const fresh = this.store.publicUser(this.store.getUserById(p.userId));
        if (fresh) {
          p.displayName = fresh.displayName;
          p.mmr = fresh.mmr;
          p.league = fresh.league;
        }
      }
      p.score = 0;
      p.lines = 0;
      p.level = 0;
      p.totalGarbageSent = 0;
      p.board = [];
      p.toppedOut = false;
      p.rematchRequested = Boolean(p.isBot);
    }

    if (room.kind === 'bot') {
      const humanSlot = room.players.find((p) => !p.isBot);
      const botSlot = room.players.find((p) => p.isBot);
      if (humanSlot && botSlot) {
        const diff = room.botDifficulty || 'match';
        const playerMmr = humanSlot.mmr || 1000;
        const botProfile = this.store.bot
          ? this.store.bot.getCalibratedProfile({
              playerMmr,
              difficulty: diff,
              inputMethod: room.humanInputMethod
            })
          : calibrateBotProfile(playerMmr, diff);
        botSlot.displayName = botProfile.displayName;
        botSlot.mmr = botProfile.botMmr;
        room.botPlayer = new TetrisBotPlayer({
          seed: room.seed,
          playerMmr,
          difficulty: diff,
          rules: room.rules,
          speedScale: this.botSpeedScale,
          profile: botProfile
        });
        botSlot.board = room.botPlayer.engine.serializeBoardCompact();
      }
    }

    const [p1, p2] = room.players;
    for (const [self, opp] of [
      [p1, p2],
      [p2, p1]
    ]) {
      if (self.isBot) continue;
      sendJson(self.client?.ws, {
        type: 'match_start',
        code: room.code,
        kind: room.kind,
        rules: room.rules,
        seed: room.seed,
        countdownMs: this.countdownMs,
        series: this._serializeSeries(room, self, opp),
        opponent: {
          id: opp.userId,
          isBot: Boolean(opp.isBot),
          displayName: opp.displayName,
          mmr: opp.mmr,
          league: opp.league,
          board: opp.board
        }
      });
    }

    if (this.countdownMs <= 0) {
      room.status = 'playing';
      this._startBotLoopIfNeeded(room);
    } else {
      room.countdownTimer = setTimeout(() => {
        if (room.status === 'countdown') {
          room.status = 'playing';
          this._startBotLoopIfNeeded(room);
        }
      }, this.countdownMs);
      room.countdownTimer.unref?.();
    }
  }

  _startBotLoopIfNeeded(room) {
    if (room.kind !== 'bot' || !room.botPlayer || room.status !== 'playing') return;
    clearInterval(room.botTimer);
    room.botTimer = setInterval(() => {
      this._tickBot(room, 80);
    }, 80);
    room.botTimer.unref?.();
  }

  _tickBot(room, dtMs) {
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

    // Fast-forward bot 120x when human has already topped out in Score Race so result menu opens in ~1-2s!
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
        this._finishMatch(room, botSlot.userId, 'overtake');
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
          this._finishMatch(room, humanSlot.userId, 'knockout');
          return;
        }
        if (humanSlot.score > botSlot.score) {
          this._finishMatch(room, humanSlot.userId, 'ahead_on_topout');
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
      this._finishMatch(room, winnerId, 'both_topped_out');
    }
  }

  _findSlots(client) {
    const code = client.roomCode || this.userRoom.get(client.user.id);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;
    const self = room.players.find((p) => p.userId === client.user.id);
    const opponent = room.players.find((p) => p.userId !== client.user.id);
    if (!self) return null;
    return { room, self, opponent };
  }

  _applyValidatedProgress(self, msg) {
    const rawScore = Number(msg.score);
    const rawLines = Number(msg.lines);
    if (!Number.isFinite(rawScore) || !Number.isFinite(rawLines)) {
      return false;
    }

    const nextScore = Math.max(0, Math.floor(rawScore));
    const nextLines = Math.max(0, Math.floor(rawLines));

    // Score and cleared lines in Tetris are strictly monotonic within a single match
    if (nextScore < self.score || nextLines < self.lines) {
      return false;
    }

    // Cap single-packet line jump (allows up to 6 Tetrises batched over a brief mobile reconnect)
    const deltaLines = nextLines - self.lines;
    if (deltaLines > MAX_LINES_STEP_PER_PACKET) {
      return false;
    }

    // Verify both cumulative and incremental score ceilings against cleared lines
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

  _deliverValidatedGarbage(room, self, opponent, rawCount) {
    if (room.rules !== 'attack' || !opponent || opponent.toppedOut) return false;
    const count = Math.floor(Number(rawCount) || 0);
    // Max single-lock attack: 4 (Tetris) + 4 (max combo streak) = 8 rows
    if (count < 1 || count > 8) return false;
    // Mathematical anti-cheat invariant: with combo bonuses, cumulative garbage sent never exceeds 2x cleared lines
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

  handleAttack(client, msg) {
    const found = this._findSlots(client);
    if (!found) return false;
    const { room, self, opponent } = found;
    if (room.status !== 'playing' && room.status !== 'countdown') return false;
    if (self.toppedOut) return false;
    return this._deliverValidatedGarbage(room, self, opponent, msg.lines);
  }

  handleState(client, msg) {
    const found = this._findSlots(client);
    if (!found) return false;
    const { room, self, opponent } = found;
    if (room.status !== 'playing' && room.status !== 'countdown') return false;
    if (self.toppedOut) return false;

    if (!this._applyValidatedProgress(self, msg)) {
      return false;
    }

    if (room.kind === 'bot' && room.botPlayer) {
      room.botPlayer.notifyHumanScore(self.score);
    }

    if (opponent && opponent.client) {
      sendJson(opponent.client.ws, {
        type: 'opponent_state',
        board: self.board,
        score: self.score,
        lines: self.lines,
        level: self.level
      });
    }

    if (msg.attack) {
      this._deliverValidatedGarbage(room, self, opponent, msg.attack);
    }

    // "Гонка до обгона" (only in score race mode): if opponent already topped out and we just surpassed their score -> immediate win!
    if (room.rules === 'race' && opponent && opponent.toppedOut && self.score > opponent.score) {
      this._finishMatch(room, self.userId, 'overtake');
    }
    return true;
  }

  /**
   * Seamlessly reconstructs an in-progress Bot Duel if the server process restarted mid-match.
   */
  resumeOrphanBotDuel(client, msg = {}) {
    if (this._findSlots(client)) return true;

    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;

    const rules = normalizeDuelRules(msg.rules);
    const botDifficulty = normalizeBotDifficulty(msg.difficulty);
    const inputMethod =
      msg.inputMethod === 'keyboard' ? 'keyboard' : msg.inputMethod === 'touch' ? 'touch' : null;

    const room = this._createRoom('bot', rules);
    room.status = 'playing';
    room.seed = (Number(msg.seed) >>> 0) || (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
    room.botDifficulty = botDifficulty;
    room.humanInputMethod = inputMethod;
    this._addPlayer(room, client);

    const humanSlot = room.players[0];
    const cleanHumanLines = Math.max(0, Math.min(20_000, Math.floor(Number(msg.yourLines) || 0)));
    const rawHumanScore = Math.max(0, Math.floor(Number(msg.yourScore) || 0));
    humanSlot.lines = cleanHumanLines;
    humanSlot.level = Math.floor(cleanHumanLines / 10);
    humanSlot.score = Math.min(rawHumanScore, computeMaxPlausibleScore(cleanHumanLines));

    const playerMmr = client.user.mmr || 1000;
    const botProfile = this.store.bot
      ? this.store.bot.getCalibratedProfile({
          playerMmr,
          difficulty: botDifficulty,
          inputMethod
        })
      : calibrateBotProfile(playerMmr, botDifficulty);

    const botId = -1;
    const sYou = Math.max(0, Math.min(99, Math.floor(Number(msg.series?.you) || 0)));
    const sOpp = Math.max(0, Math.min(99, Math.floor(Number(msg.series?.opponent) || 0)));
    room.seriesWins.set(client.user.id, sYou);
    room.seriesWins.set(botId, sOpp);

    room.botPlayer = new TetrisBotPlayer({
      seed: room.seed,
      playerMmr,
      difficulty: botDifficulty,
      rules: room.rules,
      speedScale: this.botSpeedScale,
      profile: botProfile
    });

    const cleanBotLines = Math.max(0, Math.min(20_000, Math.floor(Number(msg.botLines) || 0)));
    const rawBotScore = Math.max(0, Math.floor(Number(msg.botScore) || 0));
    room.botPlayer.engine.lines = cleanBotLines;
    room.botPlayer.engine.level = Math.floor(cleanBotLines / 10);
    room.botPlayer.engine.score = Math.min(rawBotScore, computeMaxPlausibleScore(cleanBotLines));
    room.botPlayer.notifyHumanScore(humanSlot.score);

    // Restore locked bottom stack rows (skipping top 4 spawn rows so active piece never collides on spawn)
    if (Array.isArray(msg.botBoard) && msg.botBoard.length === BOARD_HEIGHT) {
      const validCells = new Set([...PIECE_TYPES, GARBAGE_CELL]);
      for (let y = 4; y < BOARD_HEIGHT; y++) {
        const rowStr = String(msg.botBoard[y] || '');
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
          room.botPlayer.engine.board[y] = restoredRow;
        }
      }
    }

    const botBoard = room.botPlayer.engine.serializeBoardCompact();
    room.players.push({
      userId: botId,
      isBot: true,
      displayName: botProfile.displayName,
      mmr: botProfile.botMmr,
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
      series: this._serializeSeries(room, humanSlot, room.players[1]),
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

    this._startBotLoopIfNeeded(room);
    return true;
  }

  handleGameOver(client, msg) {
    const found = this._findSlots(client);
    if (!found) {
      // Room vanished (e.g. server restarted while client was playing): never drop game_over silently!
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

      let updatedUser = this.store.publicUser(this.store.getUserById(client.user.id));
      if (yourScore > (updatedUser?.bestScore || 0)) {
        try {
          const saved = this.store.submitBestRecord(client.user.id, {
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
      return;
    }

    const { room, self, opponent } = found;
    if (room.status === 'finished') {
      const savedEnd = room.lastEndPayloads?.get(self.userId);
      if (savedEnd) sendJson(client.ws, savedEnd);
      return;
    }
    if (room.status !== 'playing' && room.status !== 'countdown') return;
    if (self.toppedOut) return;

    // Apply final score/lines only if plausible; otherwise end game with last verified state
    this._applyValidatedProgress(self, msg);
    self.level = Math.floor(self.lines / 10);
    self.toppedOut = true;

    if (!opponent) {
      this._finishMatch(room, null, 'solo_end');
      return;
    }

    // Sync final board/score to opponent
    if (opponent.client) {
      sendJson(opponent.client.ws, {
        type: 'opponent_state',
        board: self.board,
        score: self.score,
        lines: self.lines,
        level: self.level
      });
    }

    if (!opponent.toppedOut) {
      // In Attack mode, topping out while opponent is still alive is an immediate knockout loss!
      if (room.rules === 'attack') {
        this._finishMatch(room, opponent.userId, 'knockout');
        return;
      }

      // In Score Race mode: if opponent ALREADY has strictly higher score -> opponent wins immediately!
      if (opponent.score > self.score) {
        this._finishMatch(room, opponent.userId, 'ahead_on_topout');
        return;
      }

      // Otherwise opponent plays on to overtake self.score + 1
      sendJson(self.client?.ws, {
        type: 'waiting_for_opponent',
        yourScore: self.score,
        opponentScore: opponent.score
      });
      if (opponent.client) {
        sendJson(opponent.client.ws, {
          type: 'opponent_topped_out',
          opponentScore: self.score,
          targetScore: self.score + 1
        });
      }
      return;
    }

    // Both players have now topped out -> compare final scores
    let winnerId = null;
    if (self.score > opponent.score) winnerId = self.userId;
    else if (opponent.score > self.score) winnerId = opponent.userId;
    this._finishMatch(room, winnerId, 'both_topped_out');
  }

  handleRematch(client, msg = {}) {
    const found = this._findSlots(client);
    if (!found) {
      if (msg?.kind === 'bot') {
        this.startBotDuel(client, msg.rules, msg.difficulty, msg.inputMethod);
      }
      return;
    }
    const { room, self, opponent } = found;
    if (room.status !== 'finished' || !opponent || opponent.disconnected) {
      if (room.kind === 'bot') {
        this.startBotDuel(client, room.rules, room.botDifficulty, room.humanInputMethod);
      }
      return;
    }

    self.rematchRequested = true;
    if (opponent.rematchRequested) {
      this._beginMatchCountdown(room);
    } else {
      sendJson(opponent.client?.ws, { type: 'rematch_requested' });
    }
  }

  _finishMatch(room, winnerUserId, reason) {
    if (room.status === 'finished') return;
    room.status = 'finished';
    clearTimeout(room.countdownTimer);
    clearTimeout(room.finishedTimer);
    clearInterval(room.botTimer);
    room.botTimer = null;
    for (const p of room.players) {
      clearTimeout(p.disconnectTimer);
      p.disconnectTimer = null;
    }

    if (this.finishedRoomTtlMs > 0) {
      room.finishedTimer = setTimeout(() => {
        if (room.status === 'finished') {
          this._destroyRoom(room);
        }
      }, this.finishedRoomTtlMs);
      room.finishedTimer.unref?.();
    }

    if (room.players.length < 2) return;
    const [p1, p2] = room.players;

    if (winnerUserId !== null && winnerUserId !== undefined) {
      room.seriesWins.set(winnerUserId, (room.seriesWins.get(winnerUserId) || 0) + 1);
    }

    if (room.kind === 'bot') {
      const humanSlot = room.players.find((p) => !p.isBot);
      const botSlot = room.players.find((p) => p.isBot);
      if (!humanSlot || !botSlot) return;

      if (this.store.bot && reason !== 'forfeit') {
        try {
          this.store.bot.recordBotMatchOutcome({
            playerMmr: humanSlot.mmr || 1000,
            difficulty: room.botDifficulty || 'match',
            botWon: winnerUserId === botSlot.userId,
            draw: winnerUserId === null,
            botScore: botSlot.score,
            botLines: botSlot.lines,
            humanScore: humanSlot.score,
            rules: room.rules,
            botTrajectory: room.botPlayer ? room.botPlayer.getDuelTrajectorySummary() : null
          });
        } catch {
          // ignore learning store error
        }
      }

      let updatedHuman = this.store.publicUser(this.store.getUserById(humanSlot.userId));
      if (humanSlot.score > (updatedHuman?.bestScore || 0)) {
        try {
          const saved = this.store.submitBestRecord(humanSlot.userId, {
            score: humanSlot.score,
            level: humanSlot.level || 0,
            lines: humanSlot.lines || 0
          });
          if (saved?.user) updatedHuman = saved.user;
        } catch {
          // ignore
        }
      }
      if (updatedHuman && humanSlot.client) {
        humanSlot.client.user = updatedHuman;
      }

      const botEndPayload = {
        type: 'match_end',
        code: room.code,
        kind: room.kind,
        rules: room.rules,
        reason,
        winnerId: winnerUserId,
        youWon: winnerUserId === humanSlot.userId,
        draw: winnerUserId === null,
        yourScore: humanSlot.score,
        yourLines: humanSlot.lines,
        yourLevel: humanSlot.level,
        opponentScore: botSlot.score,
        opponentLines: botSlot.lines,
        opponentLevel: botSlot.level,
        mmrDelta: 0,
        user: updatedHuman,
        series: this._serializeSeries(room, humanSlot, botSlot)
      };
      room.lastEndPayloads?.set(humanSlot.userId, botEndPayload);
      sendJson(humanSlot.client?.ws, botEndPayload);
      return;
    }

    const result = this.store.recordDuelMatch({
      kind: room.kind,
      rules: room.rules,
      roomCode: room.code,
      p1: { userId: p1.userId, score: p1.score, lines: p1.lines, level: p1.level },
      p2: { userId: p2.userId, score: p2.score, lines: p2.lines, level: p2.level },
      winnerUserId,
      reason
    });

    const pairs = [
      { self: p1, opp: p2, mmrDelta: result.delta1, updatedUser: result.u1 },
      { self: p2, opp: p1, mmrDelta: result.delta2, updatedUser: result.u2 }
    ];

    for (const { self, opp, mmrDelta, updatedUser } of pairs) {
      if (updatedUser) {
        self.mmr = updatedUser.mmr;
        self.league = updatedUser.league;
        if (self.client) self.client.user = updatedUser;
      }
      const endPayload = {
        type: 'match_end',
        code: room.code,
        kind: room.kind,
        rules: room.rules,
        reason,
        winnerId: winnerUserId,
        youWon: winnerUserId === self.userId,
        draw: winnerUserId === null,
        yourScore: self.score,
        yourLines: self.lines,
        yourLevel: self.level,
        opponentScore: opp.score,
        opponentLines: opp.lines,
        opponentLevel: opp.level,
        mmrDelta,
        user: updatedUser,
        series: this._serializeSeries(room, self, opp)
      };
      room.lastEndPayloads?.set(self.userId, endPayload);
      sendJson(self.client?.ws, endPayload);
    }
  }

  onClientDisconnected(client) {
    this.clients.delete(client);
    this.leaveRankedQueue(client);
    const found = this._findSlots(client);
    if (!found) return;
    const { room, self, opponent } = found;
    if (self.client !== client) return; // superseded by newer reconnected socket

    // Keep waiting private room alive for its 5-minute TTL even when host switches to Telegram
    if (room.status === 'waiting' && room.kind === 'room') {
      self.disconnected = true;
      self.client = null;
      if (opponent && opponent.client) {
        sendJson(opponent.client.ws, {
          type: 'room_waiting_peer',
          code: room.code,
          expiresAt: room.expiresAt,
          peerName: self.displayName
        });
      }
      return;
    }

    // In solo Bot Duels, pause bot timer during transient network drops and hold room for up to 5 minutes
    if (room.kind === 'bot' && (room.status === 'playing' || room.status === 'countdown')) {
      self.disconnected = true;
      self.client = null;
      clearInterval(room.botTimer);
      room.botTimer = null;
      const botGraceMs = Math.max(this.reconnectGraceMs, this.waitingRoomTtlMs);
      clearTimeout(self.disconnectTimer);
      self.disconnectTimer = setTimeout(() => {
        if (self.disconnected) {
          this._destroyRoom(room);
        }
      }, botGraceMs);
      self.disconnectTimer.unref?.();
      return;
    }

    // During active duel, hold slot open for reconnectGraceMs (15s) instead of instant forfeit
    if ((room.status === 'playing' || room.status === 'countdown') && this.reconnectGraceMs > 0) {
      self.disconnected = true;
      self.client = null;
      if (opponent && opponent.client) {
        sendJson(opponent.client.ws, {
          type: 'opponent_reconnecting',
          graceSeconds: Math.round(this.reconnectGraceMs / 1000)
        });
      }
      clearTimeout(self.disconnectTimer);
      self.disconnectTimer = setTimeout(() => {
        if (self.disconnected && (room.status === 'playing' || room.status === 'countdown')) {
          if (opponent && !opponent.disconnected) {
            this._finishMatch(room, opponent.userId, 'forfeit');
          } else {
            this._destroyRoom(room);
          }
        }
      }, this.reconnectGraceMs);
      self.disconnectTimer.unref?.();
      return;
    }

    this.leaveRoom(client, false);
  }

  leaveRoom(client, silent = false) {
    this.leaveRankedQueue(client);
    const found = this._findSlots(client);
    client.roomCode = null;
    if (!found) return;
    const { room, self, opponent } = found;

    clearTimeout(self.disconnectTimer);
    this.userRoom.delete(self.userId);

    if ((room.status === 'playing' || room.status === 'countdown') && opponent) {
      this._finishMatch(room, opponent.userId, 'forfeit');
    } else if (opponent && opponent.client && !silent) {
      sendJson(opponent.client.ws, { type: 'opponent_left' });
    }

    room.players = room.players.filter((p) => p.userId !== self.userId);
    if (room.players.length === 0 || room.players.every((p) => p.isBot)) {
      this._destroyRoom(room);
    }
  }

  getLiveSnapshot() {
    const onlineUsersMap = new Map();
    for (const c of this.clients) {
      if (c.ws?.readyState === 1 && c.user?.id) {
        onlineUsersMap.set(c.user.id, {
          id: c.user.id,
          displayName: c.user.displayName,
          mmr: c.user.mmr,
          roomCode: c.roomCode || this.userRoom.get(c.user.id) || null
        });
      }
    }

    const activeRooms = [];
    for (const room of this.rooms.values()) {
      activeRooms.push({
        code: room.code,
        kind: room.kind,
        rules: room.rules,
        status: room.status,
        botDifficulty: room.kind === 'bot' ? room.botDifficulty : null,
        players: room.players.map((p) => ({
          userId: p.userId,
          isBot: Boolean(p.isBot),
          displayName: p.displayName,
          mmr: p.mmr,
          score: p.score,
          lines: p.lines,
          toppedOut: Boolean(p.toppedOut),
          disconnected: Boolean(p.disconnected)
        }))
      });
    }

    return {
      onlineCount: onlineUsersMap.size,
      onlineUserIds: [...onlineUsersMap.keys()],
      onlineUsers: [...onlineUsersMap.values()],
      queuedCount: this.rankedQueue.length,
      queuedUsers: this.rankedQueue.map((q) => ({
        id: q.client.user.id,
        displayName: q.client.user.displayName,
        mmr: q.client.user.mmr,
        rules: q.rules,
        waitSec: Math.max(0, Math.round((this.now() - q.enqueuedAt) / 1000))
      })),
      activeRooms
    };
  }

  kickUser(targetUserId, reason = 'Аккаунт отключён администратором') {
    const uid = Number(targetUserId);
    let kicked = 0;
    for (const c of [...this.clients]) {
      if (c.user?.id === uid) {
        this.leaveRankedQueue(c);
        this.leaveRoom(c, false);
        this.clients.delete(c);
        sendJson(c.ws, { type: 'error', message: reason });
        try {
          c.ws.close(4003, 'Blocked');
        } catch {
          // ignore
        }
        kicked++;
      }
    }
    return kicked;
  }

  _destroyRoom(room) {
    clearTimeout(room.countdownTimer);
    clearTimeout(room.waitingTimer);
    clearTimeout(room.finishedTimer);
    clearInterval(room.botTimer);
    room.botTimer = null;
    room.botPlayer = null;
    for (const p of room.players) {
      clearTimeout(p.disconnectTimer);
      if (!p.isBot) {
        this.userRoom.delete(p.userId);
      }
    }
    this.rooms.delete(room.code);
  }
}
