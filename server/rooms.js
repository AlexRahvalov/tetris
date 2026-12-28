import crypto from 'node:crypto';
import { recordMatchResult } from './db.js';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode(existingCodes) {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
    if (!existingCodes.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

export class RoomManager {
  constructor() {
    this.rooms = new Map();
    this.queues = {
      classic: [],
      battle: []
    };
  }

  _normalizeMode(mode) {
    return mode === 'battle' ? 'battle' : 'classic';
  }

  leaveQueues(client) {
    for (const mode of ['classic', 'battle']) {
      this.queues[mode] = this.queues[mode].filter((c) => c !== client);
    }
  }

  enqueueQuickMatch(client, rawMode) {
    const mode = this._normalizeMode(rawMode);
    this.leaveRoom(client, true);
    this.leaveQueues(client);

    // Drop stale sockets or duplicate user
    this.queues[mode] = this.queues[mode].filter(
      (c) => c.ws.readyState === 1 && c.user.id !== client.user.id
    );

    const opponent = this.queues[mode].shift();
    if (opponent) {
      const room = this._createRoom(mode, false);
      this._addPlayer(room, opponent);
      this._addPlayer(room, client);
      this._startMatch(room);
      return;
    }

    this.queues[mode].push(client);
    sendJson(client.ws, { type: 'queued', mode });
  }

  createPrivateRoom(client, rawMode) {
    const mode = this._normalizeMode(rawMode);
    this.leaveQueues(client);
    this.leaveRoom(client, true);

    const room = this._createRoom(mode, true);
    this._addPlayer(room, client);
    sendJson(client.ws, {
      type: 'room_created',
      code: room.code,
      mode: room.mode
    });
  }

  joinPrivateRoom(client, rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room) {
      sendJson(client.ws, { type: 'error', message: 'Комната не найдена' });
      return;
    }
    if (room.players.length >= 2) {
      sendJson(client.ws, { type: 'error', message: 'Комната уже заполнена' });
      return;
    }
    if (room.players.some((p) => p.client.user.id === client.user.id)) {
      sendJson(client.ws, { type: 'error', message: 'Вы уже в этой комнате' });
      return;
    }

    this.leaveQueues(client);
    this.leaveRoom(client, true);

    this._addPlayer(room, client);
    this._startMatch(room);
  }

  _createRoom(mode, isPrivate) {
    const code = generateRoomCode(this.rooms);
    const room = {
      code,
      mode,
      isPrivate,
      status: 'waiting', // waiting | playing | finished
      seed: 0,
      players: [],
      startedAt: 0
    };
    this.rooms.set(code, room);
    return room;
  }

  _addPlayer(room, client) {
    client.roomCode = room.code;
    room.players.push({
      client,
      score: 0,
      lines: 0,
      level: 1,
      gameOver: false,
      rematchRequested: false
    });
  }

  _startMatch(room) {
    room.status = 'playing';
    room.seed = (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
    room.startedAt = Date.now();

    for (const p of room.players) {
      p.score = 0;
      p.lines = 0;
      p.level = 1;
      p.gameOver = false;
      p.rematchRequested = false;
    }

    const [p1, p2] = room.players;
    sendJson(p1.client.ws, {
      type: 'match_start',
      code: room.code,
      mode: room.mode,
      seed: room.seed,
      opponent: {
        id: p2.client.user.id,
        displayName: p2.client.user.displayName,
        rating: p2.client.user.rating,
        isTelegram: p2.client.user.isTelegram
      }
    });
    sendJson(p2.client.ws, {
      type: 'match_start',
      code: room.code,
      mode: room.mode,
      seed: room.seed,
      opponent: {
        id: p1.client.user.id,
        displayName: p1.client.user.displayName,
        rating: p1.client.user.rating,
        isTelegram: p1.client.user.isTelegram
      }
    });
  }

  _findPlayerAndOpponent(client) {
    if (!client.roomCode) return null;
    const room = this.rooms.get(client.roomCode);
    if (!room) return null;
    const self = room.players.find((p) => p.client === client);
    const opponent = room.players.find((p) => p.client !== client);
    return { room, self, opponent };
  }

  handleState(client, msg) {
    const found = this._findPlayerAndOpponent(client);
    if (!found || found.room.status !== 'playing' || !found.self) return;

    const { self, opponent } = found;
    self.score = Math.max(0, Number(msg.score) || 0);
    self.lines = Math.max(0, Number(msg.lines) || 0);
    self.level = Math.max(1, Number(msg.level) || 1);

    if (opponent) {
      sendJson(opponent.client.ws, {
        type: 'opponent_state',
        board: Array.isArray(msg.board) ? msg.board.slice(0, 20) : [],
        score: self.score,
        lines: self.lines,
        level: self.level
      });
    }
  }

  handleAttack(client, msg) {
    const found = this._findPlayerAndOpponent(client);
    if (!found || found.room.status !== 'playing' || found.room.mode !== 'battle') return;
    const lines = Math.min(8, Math.max(0, Math.floor(Number(msg.lines) || 0)));
    if (lines <= 0 || !found.opponent) return;

    sendJson(found.opponent.client.ws, {
      type: 'garbage',
      lines
    });
  }

  handleGameOver(client, msg) {
    const found = this._findPlayerAndOpponent(client);
    if (!found || found.room.status !== 'playing' || !found.self) return;
    const { room, self, opponent } = found;

    self.score = Math.max(self.score, Number(msg.score) || 0);
    self.lines = Math.max(self.lines, Number(msg.lines) || 0);
    self.gameOver = true;

    if (!opponent) {
      this._finishMatch(room, null, 'gameover');
      return;
    }

    if (room.mode === 'battle') {
      // In battle mode, topping out loses immediately
      this._finishMatch(room, opponent.client.user.id, 'gameover');
      return;
    }

    // Classic mode: notify opponent that this player finished;
    // match ends when both are out (or if opponent already has a higher score and also finished)
    sendJson(opponent.client.ws, {
      type: 'opponent_finished',
      score: self.score,
      lines: self.lines
    });

    if (opponent.gameOver) {
      let winnerId = null;
      if (self.score > opponent.score) winnerId = self.client.user.id;
      else if (opponent.score > self.score) winnerId = opponent.client.user.id;
      this._finishMatch(room, winnerId, 'both_finished');
    }
  }

  handleRematch(client) {
    const found = this._findPlayerAndOpponent(client);
    if (!found || found.room.status !== 'finished' || !found.self) return;
    const { room, self, opponent } = found;

    self.rematchRequested = true;
    if (opponent && opponent.rematchRequested) {
      this._startMatch(room);
    } else if (opponent) {
      sendJson(opponent.client.ws, { type: 'rematch_requested' });
    }
  }

  _finishMatch(room, winnerUserId, reason) {
    if (room.status === 'finished') return;
    room.status = 'finished';

    if (room.players.length === 2) {
      const [p1, p2] = room.players;
      try {
        recordMatchResult({
          mode: room.mode,
          p1: { userId: p1.client.user.id, score: p1.score, lines: p1.lines },
          p2: { userId: p2.client.user.id, score: p2.score, lines: p2.lines },
          winnerUserId
        });
      } catch (err) {
        console.error('Failed to save match result:', err);
      }

      for (const p of room.players) {
        const opponent = room.players.find((o) => o !== p);
        sendJson(p.client.ws, {
          type: 'match_end',
          mode: room.mode,
          reason,
          winnerId: winnerUserId,
          youWon: winnerUserId === p.client.user.id,
          draw: winnerUserId === null,
          yourScore: p.score,
          opponentScore: opponent ? opponent.score : 0
        });
      }
    }
  }

  leaveRoom(client, silent = false) {
    this.leaveQueues(client);
    if (!client.roomCode) return;
    const room = this.rooms.get(client.roomCode);
    client.roomCode = null;
    if (!room) return;

    const opponent = room.players.find((p) => p.client !== client);
    if (room.status === 'playing' && opponent) {
      this._finishMatch(room, opponent.client.user.id, 'opponent_left');
    } else if (opponent && !silent) {
      sendJson(opponent.client.ws, { type: 'opponent_left' });
    }

    room.players = room.players.filter((p) => p.client !== client);
    if (room.players.length === 0) {
      this.rooms.delete(room.code);
    }
  }
}
