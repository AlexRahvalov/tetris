import { Capacitor } from '@capacitor/core';

export const DEFAULT_SERVER_URL = 'https://tetris.rahvalov.by';
export const DEFAULT_BOT_USERNAME = 'my_supper_tetriss_bot';

const AUTH_TOKEN_KEY = 'tetris_auth_token_v1';
const CACHED_USER_KEY = 'tetris_cached_user_v1';
const PENDING_BEST_SYNC_KEY = 'tetris_pending_best_sync_v1';

export function resolveServerOrigin() {
  if (Capacitor.isNativePlatform()) {
    return DEFAULT_SERVER_URL;
  }
  if (typeof window !== 'undefined' && window.location) {
    const { protocol, hostname, port, origin } = window.location;
    if (
      (protocol === 'http:' || protocol === 'https:') &&
      (hostname === 'tetris.rahvalov.by' || port === '25120' || port === '5173')
    ) {
      return origin;
    }
  }
  return DEFAULT_SERVER_URL;
}

export class NetworkClient {
  constructor() {
    this.baseOrigin = resolveServerOrigin();
    this.token = this._readStorage(AUTH_TOKEN_KEY) || null;
    this.user = this._readJson(CACHED_USER_KEY) || null;

    this.ws = null;
    this.wsConnected = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.pingTimer = null;
    this.shouldMaintainWs = false;

    this.listeners = new Set();
    this.authListeners = new Set();

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        if (this.hasSession()) {
          this.flushPendingBestRecord().catch(() => {});
          this.connectWs();
        }
      });
    }
  }

  _readStorage(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  _writeStorage(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch {
      // ignore storage errors
    }
  }

  _readJson(key) {
    const raw = this._readStorage(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  _writeJson(key, obj) {
    try {
      if (obj === null || obj === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(obj));
    } catch {
      // ignore
    }
  }

  hasSession() {
    return Boolean(this.token && this.user);
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onAuthChange(fn) {
    this.authListeners.add(fn);
    return () => this.authListeners.delete(fn);
  }

  _emit(event) {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // ignore listener error
      }
    }
  }

  _emitAuth() {
    for (const fn of this.authListeners) {
      try {
        fn(this.user);
      } catch {
        // ignore
      }
    }
  }

  setSession(token, user) {
    this.token = token;
    this.user = user;
    this._writeStorage(AUTH_TOKEN_KEY, token);
    this._writeJson(CACHED_USER_KEY, user);
    this._emitAuth();
  }

  updateCachedUser(user) {
    if (!user) return;
    this.user = user;
    this._writeJson(CACHED_USER_KEY, user);
    this._emitAuth();
  }

  logout() {
    this.shouldMaintainWs = false;
    this.disconnectWs();
    this.token = null;
    this.user = null;
    this._writeStorage(AUTH_TOKEN_KEY, null);
    this._writeJson(CACHED_USER_KEY, null);
    this._writeJson(PENDING_BEST_SYNC_KEY, null);
    this._emitAuth();
  }

  async requestJson(path, { method = 'GET', body, auth = true } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (auth && this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const resp = await fetch(`${this.baseOrigin}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      throw new Error('Сервер недоступен или вернул некорректный ответ');
    }

    const data = await resp.json();
    if (!resp.ok) {
      if (resp.status === 401 && auth && this.token) {
        this.logout();
      }
      throw new Error(data?.error || `Ошибка сервера (${resp.status})`);
    }
    return data;
  }

  async fetchHealth() {
    return this.requestJson('/api/health', { auth: false });
  }

  async refreshMe() {
    if (!this.token) return null;
    const data = await this.requestJson('/api/me');
    if (data?.user) {
      this.updateCachedUser(data.user);
    }
    return data?.user || null;
  }

  async updateNickname(nickname) {
    const data = await this.requestJson('/api/profile/nickname', {
      method: 'POST',
      body: { nickname }
    });
    if (data?.user) {
      this.updateCachedUser(data.user);
    }
    return data?.user || null;
  }

  async startTelegramBotAuth() {
    const data = await this.requestJson('/api/auth/telegram/start', {
      method: 'POST',
      auth: false
    });
    if (!data?.code || !data?.tgLink || !data?.deepLink) {
      throw new Error('Сервер не вернул ссылку авторизации Telegram');
    }
    return data;
  }

  async pollTelegramBotAuth(code) {
    return this.requestJson(`/api/auth/telegram/poll?code=${encodeURIComponent(code)}`, {
      auth: false
    });
  }

  async loginWithTelegramWidget(widgetUser) {
    const data = await this.requestJson('/api/auth/telegram/widget', {
      method: 'POST',
      body: widgetUser,
      auth: false
    });
    if (!data?.token || !data?.user) {
      throw new Error('Не удалось завершить вход через Telegram');
    }
    this.setSession(data.token, data.user);
    return data.user;
  }

  async loginWithTelegramWebApp(initData) {
    const data = await this.requestJson('/api/auth/telegram/webapp', {
      method: 'POST',
      body: { initData },
      auth: false
    });
    if (!data?.token || !data?.user) {
      throw new Error('Не удалось войти через Telegram Mini App');
    }
    this.setSession(data.token, data.user);
    return data.user;
  }

  async loginWithVibeWebApp(initData) {
    const data = await this.requestJson('/api/auth/vibe/webapp', {
      method: 'POST',
      body: { initData },
      auth: false
    });
    if (!data?.token || !data?.user) {
      throw new Error('Не удалось войти через Vibe Mini App');
    }
    this.setSession(data.token, data.user);
    return data.user;
  }

  async startVibeBotAuth() {
    const data = await this.requestJson('/api/auth/vibe/start', {
      method: 'POST',
      auth: false
    });
    if (!data?.code || !data?.profileUrl) {
      throw new Error('Сервер не вернул код авторизации Vibe');
    }
    return data;
  }

  async pollVibeBotAuth(code) {
    return this.requestJson(`/api/auth/vibe/poll?code=${encodeURIComponent(code)}`, {
      auth: false
    });
  }

  async approveVibeLoginFromWebApp(initData, code) {
    const data = await this.requestJson('/api/auth/vibe/approve-webapp', {
      method: 'POST',
      body: { initData, code },
      auth: false
    });
    if (data?.token && data?.user) {
      this.setSession(data.token, data.user);
    }
    return data;
  }

  queueBestRecordSync({ score, level = 0, lines = 0, durationMs = null }) {
    const cleanScore = Math.max(0, Math.floor(Number(score) || 0));
    if (cleanScore <= 0) return;

    const existing = this._readJson(PENDING_BEST_SYNC_KEY);
    if (!existing || cleanScore > (existing.score || 0)) {
      this._writeJson(PENDING_BEST_SYNC_KEY, {
        score: cleanScore,
        level: Math.max(0, Math.floor(Number(level) || 0)),
        lines: Math.max(0, Math.floor(Number(lines) || 0)),
        durationMs: durationMs ? Math.floor(Number(durationMs)) : null
      });
    }
    if (this.hasSession()) {
      this.flushPendingBestRecord().catch(() => {});
    }
  }

  async flushPendingBestRecord() {
    if (!this.hasSession()) return null;
    const pending = this._readJson(PENDING_BEST_SYNC_KEY);
    if (!pending || !pending.score) return null;

    const data = await this.requestJson('/api/leaderboard/records', {
      method: 'POST',
      body: pending
    });
    this._writeJson(PENDING_BEST_SYNC_KEY, null);
    if (data?.user) {
      this.updateCachedUser(data.user);
    }
    return data;
  }

  async fetchRecordsLeaderboard() {
    return this.requestJson('/api/leaderboard/records');
  }

  async fetchRankedLeaderboard(rules = 'race') {
    const clean = rules === 'attack' ? 'attack' : 'race';
    return this.requestJson(`/api/leaderboard/ranked?rules=${encodeURIComponent(clean)}`);
  }

  async fetchUserProfile(userId) {
    return this.requestJson(`/api/users/${encodeURIComponent(userId)}/profile`);
  }

  async fetchBotStatus() {
    return this.requestJson('/api/bot/status', { auth: false });
  }

  async submitBotTelemetry(payload) {
    if (!this.hasSession() || !payload) return null;
    return this.requestJson('/api/bot/telemetry', {
      method: 'POST',
      body: payload
    });
  }

  // --- Web Admin Panel Endpoints ---
  async fetchAdminOverview() {
    return this.requestJson('/api/admin/overview');
  }

  async adminUpdateUser(userId, patch) {
    return this.requestJson(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: patch
    });
  }

  async adminResetUserCompetitive(userId) {
    return this.requestJson(`/api/admin/users/${encodeURIComponent(userId)}/reset-competitive`, {
      method: 'POST'
    });
  }

  async adminResetUserRecord(userId) {
    return this.requestJson(`/api/admin/users/${encodeURIComponent(userId)}/reset-record`, {
      method: 'POST'
    });
  }

  async adminDeleteUser(userId) {
    return this.requestJson(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE'
    });
  }

  async adminResetAllCompetitive() {
    return this.requestJson('/api/admin/reset-all-competitive', {
      method: 'POST'
    });
  }

  async adminResetBotLearning(bucket = null) {
    return this.requestJson('/api/admin/bot/reset', {
      method: 'POST',
      body: { bucket }
    });
  }

  // --- Real-Time WebSocket ---
  getWsUrl() {
    const wsOrigin = this.baseOrigin.replace(/^http/i, 'ws');
    return `${wsOrigin}/ws?token=${encodeURIComponent(this.token || '')}`;
  }

  connectWs() {
    if (!this.token) return;
    this.shouldMaintainWs = true;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    clearTimeout(this.reconnectTimer);
    let socket;
    try {
      socket = new WebSocket(this.getWsUrl());
    } catch {
      this._scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.ws !== socket) return;
      this.wsConnected = true;
      this.reconnectAttempts = 0;
      this._emit({ type: 'ws_open' });
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        this.sendWs({ type: 'ping', t: Date.now() });
      }, 20000);
    });

    socket.addEventListener('message', (ev) => {
      if (this.ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === 'connected' && msg.user) {
        this.updateCachedUser(msg.user);
      } else if (msg.type === 'match_end' && msg.user) {
        this.updateCachedUser(msg.user);
      }
      this._emit(msg);
    });

    socket.addEventListener('close', (ev) => {
      if (this.ws !== socket) return;
      this.wsConnected = false;
      this.ws = null;
      clearInterval(this.pingTimer);
      this._emit({ type: 'ws_close', code: ev.code });
      if (ev.code === 4001) {
        this.logout();
        return;
      }
      if (this.shouldMaintainWs) {
        this._scheduleReconnect();
      }
    });

    socket.addEventListener('error', () => {
      // close handler will manage reconnect
    });
  }

  _scheduleReconnect() {
    if (!this.shouldMaintainWs || !this.token) return;
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(5000, 900 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.connectWs();
    }, delay);
  }

  disconnectWs() {
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      this.wsConnected = false;
      try {
        sock.close(1000, 'Client disconnect');
      } catch {
        // ignore
      }
    }
  }

  sendWs(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }
}

export const net = new NetworkClient();
