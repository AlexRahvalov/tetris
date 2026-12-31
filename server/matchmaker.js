import { getAllowedMmrGap } from './elo.js';
import { getUserModeMmr, resolveRankTier } from '../shared/ranks.js';
import { normalizeDuelRules } from '../shared/utils.js';
import { normalizeBotDifficulty } from '../bot/index.js';
import {
  applyValidatedProgress,
  deliverValidatedGarbage,
  handleOrphanGameOverFallback,
  sendJson
} from './matchmaker/validation.js';
import {
  estimateCompactStackHeight,
  hydrateOrphanBotDuelRoom,
  prepareRoomBotForCountdown,
  resolveCalibratedBotProfile,
  tickBotInRoom
} from './matchmaker/bot-runner.js';

export { normalizeDuelRules };

export class Matchmaker {
  constructor(options) {
    this.store = options.store;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 15000;
    this.waitingRoomTtlMs = options.waitingRoomTtlMs ?? 5 * 60 * 1000;
    this.finishedRoomTtlMs = options.finishedRoomTtlMs ?? 2 * 60 * 1000;
    this.countdownMs = options.countdownMs ?? 3000;
    this.botSpeedScale = options.botSpeedScale ?? 1;
    this.now = options.now || (() => Date.now());

    this.rooms = new Map();
    this.userRoom = new Map();
    this.rankedQueue = [];
    this.clients = new Set();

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

  _refreshClientUser(client) {
    const fresh = this.store.publicUser(this.store.getUserById(client.user.id));
    if (fresh) client.user = fresh;
    return fresh;
  }

  onClientConnected(client) {
    this.clients.add(client);
    this._refreshClientUser(client);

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

    if (room.status === 'waiting') {
      if (room.expiresAt > 0 && this.now() >= room.expiresAt) {
        this._expireWaitingRoom(room);
        return false;
      }
      if (room.players.length === 2 && room.players.every((p) => !p.disconnected && p.client)) {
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
    this._refreshClientUser(client);
    const rules = normalizeDuelRules(rawRules);
    this.leaveRoom(client, true);
    this.leaveRankedQueue(client);

    this.rankedQueue.push({ client, rules, enqueuedAt: this.now() });

    const modeMmr = getUserModeMmr(client.user, rules);
    sendJson(client.ws, {
      type: 'queued',
      mmr: modeMmr,
      rank: resolveRankTier(modeMmr),
      league: client.user.league,
      rules
    });

    this.tryMatchRankedQueue();
  }

  tryMatchRankedQueue() {
    const now = this.now();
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

        const candidateRules = waitA >= waitB ? a.rules : b.rules;
        const allowedGap = getAllowedMmrGap(maxWait);
        const diff = Math.abs(
          getUserModeMmr(a.client.user, candidateRules) -
            getUserModeMmr(b.client.user, candidateRules)
        );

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
    this._refreshClientUser(client);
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

    const playerMmr = getUserModeMmr(client.user, rules);
    const botProfile = resolveCalibratedBotProfile(this.store, {
      playerMmr,
      difficulty: botDifficulty,
      rules,
      inputMethod
    });
    const botId = -1;
    room.seriesWins.set(botId, 0);
    room.players.push({
      userId: botId,
      isBot: true,
      displayName: botProfile.displayName,
      mmr: botProfile.botMmr,
      effectiveMmr: botProfile.effectiveMmr ?? botProfile.botMmr ?? playerMmr,
      rank: resolveRankTier(botProfile.botMmr),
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
    this._refreshClientUser(client);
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

    this._refreshClientUser(client);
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
      kind,
      rules: normalizeDuelRules(rules),
      status: 'waiting',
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
    const modeMmr = getUserModeMmr(client.user, room.rules);
    room.players.push({
      userId: client.user.id,
      isBot: false,
      displayName: client.user.displayName,
      mmr: modeMmr,
      rank: resolveRankTier(modeMmr),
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
          const modeMmr = getUserModeMmr(fresh, room.rules);
          p.displayName = fresh.displayName;
          p.mmr = modeMmr;
          p.rank = resolveRankTier(modeMmr);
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
      prepareRoomBotForCountdown(room, this.store, this.botSpeedScale);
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
        botDifficulty: room.kind === 'bot' ? room.botDifficulty || 'match' : null,
        seed: room.seed,
        countdownMs: this.countdownMs,
        series: this._serializeSeries(room, self, opp),
        opponent: {
          id: opp.userId,
          isBot: Boolean(opp.isBot),
          displayName: opp.displayName,
          mmr: opp.mmr,
          rank: opp.rank || resolveRankTier(opp.mmr),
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
      tickBotInRoom(room, 80, (r, winnerId, reason) => this._finishMatch(r, winnerId, reason));
    }, 80);
    room.botTimer.unref?.();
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

  handleAttack(client, msg) {
    const found = this._findSlots(client);
    if (!found) return false;
    const { room, self, opponent } = found;
    if (room.status !== 'playing' && room.status !== 'countdown') return false;
    if (self.toppedOut) return false;
    return deliverValidatedGarbage(room, self, opponent, msg.lines);
  }

  handleState(client, msg) {
    const found = this._findSlots(client);
    if (!found) return false;
    const { room, self, opponent } = found;
    if (room.status !== 'playing' && room.status !== 'countdown') return false;
    if (self.toppedOut) return false;

    if (!applyValidatedProgress(self, msg)) {
      return false;
    }

    if (room.kind === 'bot' && room.botPlayer) {
      room.botPlayer.notifyOpponentContext({
        score: self.score,
        toppedOut: self.toppedOut,
        maxHeight: estimateCompactStackHeight(self.board)
      });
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
      deliverValidatedGarbage(room, self, opponent, msg.attack);
    }

    if (room.rules === 'race' && opponent && opponent.toppedOut && self.score > opponent.score) {
      this._finishMatch(room, self.userId, 'overtake');
    }
    return true;
  }

  resumeOrphanBotDuel(client, msg = {}) {
    if (this._findSlots(client)) return true;
    this._refreshClientUser(client);

    const room = this._createRoom('bot', normalizeDuelRules(msg.rules));
    this._addPlayer(room, client);

    hydrateOrphanBotDuelRoom({
      room,
      client,
      msg,
      store: this.store,
      botSpeedScale: this.botSpeedScale,
      serializeSeriesFn: (r, s, o) => this._serializeSeries(r, s, o)
    });

    this._startBotLoopIfNeeded(room);
    return true;
  }

  handleGameOver(client, msg) {
    const found = this._findSlots(client);
    if (!found) {
      handleOrphanGameOverFallback(this.store, client, msg);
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

    applyValidatedProgress(self, msg);
    self.level = Math.floor(self.lines / 10);
    self.toppedOut = true;

    if (room.kind === 'bot' && room.botPlayer) {
      room.botPlayer.notifyOpponentContext({
        score: self.score,
        toppedOut: true,
        maxHeight: estimateCompactStackHeight(self.board)
      });
    }

    if (!opponent) {
      this._finishMatch(room, null, 'solo_end');
      return;
    }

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
      if (room.rules === 'attack') {
        this._finishMatch(room, opponent.userId, 'knockout');
        return;
      }
      if (opponent.score > self.score) {
        this._finishMatch(room, opponent.userId, 'ahead_on_topout');
        return;
      }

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

      const diff = room.botDifficulty || 'match';
      const humanWon = winnerUserId === humanSlot.userId;
      const draw = winnerUserId === null;
      const isZeroPointAbort =
        reason === 'forfeit' && humanSlot.score === 0 && (botSlot.score === 0 || diff !== 'match');

      if (this.store.bot && reason !== 'forfeit') {
        try {
          this.store.bot.recordBotMatchOutcome({
            playerMmr: humanSlot.mmr || 1000,
            difficulty: diff,
            botWon: winnerUserId === botSlot.userId,
            draw,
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

      let mmrDelta = 0;
      let updatedHuman = this.store.publicUser(this.store.getUserById(humanSlot.userId));
      if (typeof this.store.recordBotDuelMatch === 'function') {
        try {
          const botMatchRes = this.store.recordBotDuelMatch({
            userId: humanSlot.userId,
            rules: room.rules,
            difficulty: isZeroPointAbort ? 'abort' : diff,
            botEffectiveMmr: botSlot.effectiveMmr || botSlot.mmr || humanSlot.mmr || 1000,
            botDisplayName: botSlot.displayName || 'Бот',
            humanScore: humanSlot.score,
            humanLines: humanSlot.lines,
            humanLevel: humanSlot.level || 0,
            botScore: botSlot.score,
            botLines: botSlot.lines,
            humanWon,
            draw,
            reason,
            persistHistory: !isZeroPointAbort
          });
          mmrDelta = botMatchRes.delta || 0;
          if (botMatchRes.user) updatedHuman = botMatchRes.user;
        } catch {
          // ignore
        }
      } else if (humanSlot.score > (updatedHuman?.bestScore || 0)) {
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

      const nextModeMmr = getUserModeMmr(updatedHuman, room.rules);
      const botEndPayload = {
        type: 'match_end',
        code: room.code,
        kind: room.kind,
        rules: room.rules,
        botDifficulty: diff,
        reason,
        winnerId: winnerUserId,
        youWon: humanWon,
        draw,
        yourScore: humanSlot.score,
        yourLines: humanSlot.lines,
        yourLevel: humanSlot.level,
        opponentScore: botSlot.score,
        opponentLines: botSlot.lines,
        opponentLevel: botSlot.level,
        mmrDelta,
        modeMmr: nextModeMmr,
        modeRank: resolveRankTier(nextModeMmr),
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
      const nextModeMmr = getUserModeMmr(updatedUser, room.rules);
      if (updatedUser) {
        self.mmr = nextModeMmr;
        self.rank = resolveRankTier(nextModeMmr);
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
        modeMmr: nextModeMmr,
        modeRank: resolveRankTier(nextModeMmr),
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
    if (self.client !== client) return;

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
