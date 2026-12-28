const STORAGE_TOKEN = 'tetris_token';
const STORAGE_SERVER = 'tetris_server_url';

export class NetworkClient {
  constructor() {
    this.token = localStorage.getItem(STORAGE_TOKEN) || null;
    this.serverUrl = (localStorage.getItem(STORAGE_SERVER) || '').replace(/\/+$/, '');
    this.ws = null;
    this.handlers = new Map();
  }

  on(event, fn) {
    this.handlers.set(event, fn);
  }

  emit(event, payload) {
    const fn = this.handlers.get(event);
    if (fn) fn(payload);
  }

  setServerUrl(url) {
    this.serverUrl = String(url || '').trim().replace(/\/+$/, '');
    if (this.serverUrl) {
      localStorage.setItem(STORAGE_SERVER, this.serverUrl);
    } else {
      localStorage.removeItem(STORAGE_SERVER);
    }
  }

  getHttpBase() {
    if (this.serverUrl) return this.serverUrl;
    if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
      return window.location.origin;
    }
    return 'http://localhost:3001';
  }

  getWsUrl() {
    const base = this.getHttpBase();
    const wsBase = base.replace(/^http/i, 'ws');
    return `${wsBase}/ws?token=${encodeURIComponent(this.token || '')}`;
  }

  setToken(token) {
    this.token = token;
    if (token) localStorage.setItem(STORAGE_TOKEN, token);
    else localStorage.removeItem(STORAGE_TOKEN);
  }

  async request(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;

    const resp = await fetch(`${this.getHttpBase()}${path}`, {
      ...options,
      headers
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  async getMe() {
    return this.request('/api/me');
  }

  async loginGuest(displayName) {
    const data = await this.request('/api/auth/guest', {
      method: 'POST',
      body: JSON.stringify({ displayName })
    });
    this.setToken(data.token);
    return data.user;
  }

  async startTelegramAuth() {
    return this.request('/api/auth/telegram/start', { method: 'POST' });
  }

  async pollTelegramAuth(code) {
    return this.request(`/api/auth/telegram/poll?code=${encodeURIComponent(code)}`);
  }

  async loginTelegramWebApp(initData) {
    const data = await this.request('/api/auth/telegram/webapp', {
      method: 'POST',
      body: JSON.stringify({ initData })
    });
    this.setToken(data.token);
    return data.user;
  }

  async submitSoloScore(score) {
    if (!this.token) return null;
    try {
      const data = await this.request('/api/score/solo', {
        method: 'POST',
        body: JSON.stringify({ score })
      });
      return data.user;
    } catch {
      return null;
    }
  }

  async getLeaderboard() {
    const data = await this.request('/api/leaderboard');
    return data.leaderboard || [];
  }

  connectWs() {
    if (!this.token) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const ws = new WebSocket(this.getWsUrl());
    this.ws = ws;

    ws.onopen = () => this.emit('ws_open');
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.emit('ws_close');
    };
    ws.onerror = () => this.emit('ws_error');
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        this.emit('ws_message', msg);
      } catch {
        // ignore invalid frame
      }
    };
  }

  disconnectWs() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}
