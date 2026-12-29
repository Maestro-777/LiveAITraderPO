'use strict';

const EventEmitter = require('events');
const crypto = require('crypto');
const WebSocket = require('ws');
const { SocketIoFrameDecoder, encodeEvent } = require('../shared/socketio-codec');

const PARTNERS_WS_URL = 'wss://ws.partners-po.com/socket.io/?EIO=4&transport=websocket';

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeNetProfit(rawDeal) {
  const amount = num(rawDeal?.amount) ?? 0;
  const rawProfit = num(rawDeal?.profit);
  const outcome = String(rawDeal?.outcome || rawDeal?.status || rawDeal?.result || '').toLowerCase();
  const pct = num(rawDeal?.percentProfit ?? rawDeal?.payout);

  if (outcome === 'draw' || outcome === 'tie') return 0;
  if (outcome === 'loss' || outcome === 'lose') return rawProfit != null && rawProfit < 0 ? rawProfit : -amount;
  if (rawProfit == null) return null;
  if (rawProfit < 0) return rawProfit;
  if (rawProfit === 0) return outcome === 'win' ? 0 : null;
  if (amount > 0 && Math.abs(rawProfit - amount) <= 1e-6) return 0;
  if (amount > 0 && pct != null && pct > 0) {
    const expectedNet = (amount * pct) / 100;
    const expectedReturn = amount + expectedNet;
    return Math.abs(rawProfit - expectedReturn) < Math.abs(rawProfit - expectedNet)
      ? Number((rawProfit - amount).toFixed(4))
      : rawProfit;
  }
  return amount > 0 && rawProfit > amount * 1.01
    ? Number((rawProfit - amount).toFixed(4))
    : rawProfit;
}

/**
 * Official Pocket Partners WebSocket client:
 * wss://ws.partners-po.com/socket.io/?EIO=4&transport=websocket
 */
class PartnersClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.decoder = new SocketIoFrameDecoder();
    this.connected = false;
    this.socketIoReady = false;
    this.authenticated = false;
    this.manualClose = false;
    this.uid = '';
    this.accessToken = '';
    this.userData = null;
    this.balances = { demo: null, real: null, demoCurrency: 'USD', realCurrency: 'USD' };
    this.assets = [];
    this.pendingTrades = [];
    this.lastError = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this._authSent = false;
    this._connectResolver = null;
  }

  getStatus() {
    return {
      connected: this.connected,
      socketIoReady: this.socketIoReady,
      authenticated: this.authenticated,
      uid: this.uid || null,
      realLogin: this.userData?.real?.login ?? null,
      balances: { ...this.balances },
      assetsCount: this.assets.length,
      lastError: this.lastError
    };
  }

  async connect({ uid, accessToken }) {
    this.uid = String(uid || '').trim();
    this.accessToken = String(accessToken || '').replace(/^Bearer\s+/i, '').trim();
    if (!this.uid || !this.accessToken) {
      this.lastError = 'Для Partners WS требуются UID и CLIENT_JWT_ACCESS_TOKEN';
      this.emit('status', this.getStatus());
      return { ok: false, error: this.lastError };
    }

    this.disconnect(false);
    this.manualClose = false;
    this.lastError = null;

    return new Promise((resolve) => {
      let settled = false;
      const settle = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this._connectResolver = null;
        resolve(res);
      };
      const timeout = setTimeout(() => {
        settle({ ok: false, error: this.lastError || 'Таймаут подключения к ws.partners-po.com' });
      }, 15000);

      this._connectResolver = settle;
      this._openSocket();
    });
  }

  _openSocket() {
    this.decoder.reset();
    this._authSent = false;
    this.connected = false;
    this.socketIoReady = false;
    this.authenticated = false;

    const ws = new WebSocket(PARTNERS_WS_URL, {
      headers: {
        Origin: 'https://pocketoption.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36'
      }
    });
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.emit('status', this.getStatus());
    });

    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws) return;
      const msg = this.decoder.feed(data, isBinary);
      if (!msg) return;

      if (msg.control === 'ping') {
        try { ws.send('3'); } catch {}
        return;
      }
      if (msg.control === 'handshake') {
        try { ws.send('40'); } catch {}
        return;
      }
      if (msg.control === 'connected') {
        this.socketIoReady = true;
        if (!this._authSent) {
          this._authSent = true;
          const uidVal = /^\d+$/.test(this.uid) ? Number(this.uid) : this.uid;
          ws.send(encodeEvent('user.auth', { uid: uidVal, token: this.accessToken }));
        }
        this.emit('status', this.getStatus());
        return;
      }

      if (msg.event) {
        this._handleEvent(msg.event, msg.payload);
      }
    });

    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.socketIoReady = false;
      this.authenticated = false;
      this.ws = null;
      const msg = reason ? String(reason) : `Соединение закрыто (${code})`;
      if (!this.manualClose) this.lastError = msg;
      this.emit('status', this.getStatus());

      if (this._connectResolver) {
        this._connectResolver({ ok: false, error: this.lastError || msg });
      }
      if (!this.manualClose && this.uid && this.accessToken) {
        const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(4, this.reconnectAttempt++)));
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          if (!this.manualClose) this._openSocket();
        }, delay);
      }
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.lastError = err?.message || 'Ошибка WebSocket ws.partners-po.com';
      this.emit('status', this.getStatus());
      if (this._connectResolver) {
        this._connectResolver({ ok: false, error: this.lastError });
      }
    });
  }

  disconnect(manual = true) {
    this.manualClose = manual;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    while (this.pendingTrades.length) {
      const p = this.pendingTrades.shift();
      clearTimeout(p.timer);
      p.reject(new Error('Partners WebSocket отключён'));
    }
    if (this.ws) {
      try { this.ws.close(1000, 'disconnect'); } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.socketIoReady = false;
    this.authenticated = false;
    this.emit('status', this.getStatus());
  }

  _handleEvent(eventName, payload) {
    switch (eventName) {
      case 'user.auth.success': {
        this.authenticated = true;
        this.reconnectAttempt = 0;
        this.lastError = null;
        this.emit('status', this.getStatus());
        if (this._connectResolver) this._connectResolver({ ok: true, status: this.getStatus() });
        break;
      }
      case 'user.auth.error':
      case 'user.disconnect_token_expired': {
        this.authenticated = false;
        this.lastError = typeof payload === 'string'
          ? payload
          : (payload?.message || (eventName === 'user.disconnect_token_expired' ? 'Токен Partners API истёк' : 'Ошибка авторизации Partners API'));
        this.emit('status', this.getStatus());
        if (this._connectResolver) this._connectResolver({ ok: false, error: this.lastError });
        break;
      }
      case 'user.initial_data': {
        this.userData = payload || null;
        if (payload?.demo?.balance != null) {
          this.balances.demo = num(payload.demo.balance);
          this.balances.demoCurrency = payload.demo.currency || 'USD';
        }
        if (payload?.real?.balance != null) {
          this.balances.real = num(payload.real.balance);
          this.balances.realCurrency = payload.real.currency || 'USD';
        }
        this.emit('balance', { ...this.balances, source: 'partners_initial' });
        this.emit('status', this.getStatus());
        break;
      }
      case 'common.assets_list': {
        const list = Array.isArray(payload) ? payload : [];
        this.assets = list
          .filter((item) => item && item.symbol)
          .map((item) => ({
            symbol: String(item.symbol),
            label: String(item.label || item.symbol),
            type: String(item.type || ''),
            payout: num(item.payout),
            maxPayout: num(item.max_payout),
            minTimeframe: num(item.min_timeframe),
            maxTimeframe: num(item.max_timeframe),
            active: true
          }));
        this.emit('assets', this.assets);
        this.emit('status', this.getStatus());
        break;
      }
      case 'user.demo.update_balance':
      case 'user.real.update_balance': {
        const isDemo = eventName.includes('.demo.') || Number(payload?.isDemo) === 1;
        const bal = num(payload?.balance);
        if (bal != null) {
          if (isDemo) this.balances.demo = bal;
          else this.balances.real = bal;
          this.emit('balance', { ...this.balances, isDemo, source: 'partners_update' });
          this.emit('status', this.getStatus());
        }
        break;
      }
      case 'user.demo.open_trade.success':
      case 'user.real.open_trade.success': {
        const isDemo = eventName.includes('.demo.');
        const accountMode = isDemo ? 'DEMO' : 'REAL';
        const pending = this._popPending(accountMode, payload?.requestId);
        const deal = {
          id: String(payload?.id || payload?.dealId || payload?.ticket || ''),
          requestId: pending?.requestId || payload?.requestId || null,
          asset: String(payload?.asset || pending?.asset || ''),
          action: payload?.command === 1 || payload?.action === 'put' ? 'put' : 'call',
          amount: num(payload?.amount) ?? pending?.amount ?? 0,
          duration: num(payload?.time ?? payload?.duration) ?? pending?.duration ?? 60,
          payout: num(payload?.percentProfit ?? payload?.payout),
          openPrice: num(payload?.openPrice),
          accountMode,
          isDemo,
          patternId: pending?.patternId || null,
          patternName: pending?.patternName || null,
          matchScore: pending?.matchScore ?? null,
          openedAt: new Date().toISOString(),
          openedAtMs: Date.now(),
          expiresAtMs: Date.now() + (num(payload?.time ?? payload?.duration) ?? pending?.duration ?? 60) * 1000,
          executionSource: 'partners_ws',
          status: 'open'
        };
        this.emit('tradeOpened', deal);
        if (pending) pending.resolve({ ok: true, deal });
        break;
      }
      case 'user.demo.open_trade.fail':
      case 'user.real.open_trade.fail': {
        const isDemo = eventName.includes('.demo.');
        const accountMode = isDemo ? 'DEMO' : 'REAL';
        const pending = this._popPending(accountMode, payload?.requestId);
        const errMsg = String(payload?.message || payload?.error || 'Сделка отклонена Partners API');
        if (pending) pending.reject(new Error(errMsg));
        this.emit('tradeError', { accountMode, error: errMsg, payload });
        break;
      }
      case 'user.demo.close_trade.success':
      case 'user.real.close_trade.success': {
        const isDemo = eventName.includes('.demo.');
        const accountMode = isDemo ? 'DEMO' : 'REAL';
        const items = Array.isArray(payload?.trades)
          ? payload.trades
          : (Array.isArray(payload) ? payload : [payload]);
        for (const item of items) {
          if (!item) continue;
          const netProfit = normalizeNetProfit(item);
          const closed = {
            id: String(item.id || item.dealId || item.ticket || ''),
            requestId: item.requestId || null,
            asset: String(item.asset || ''),
            action: item.command === 1 || item.action === 'put' ? 'put' : 'call',
            amount: num(item.amount) ?? 0,
            netProfit,
            profit: netProfit,
            resultStatus: netProfit == null ? 'unknown' : (netProfit > 0 ? 'win' : netProfit < 0 ? 'loss' : 'draw'),
            payout: num(item.percentProfit ?? item.payout),
            openPrice: num(item.openPrice),
            closePrice: num(item.closePrice),
            accountMode,
            isDemo,
            closedAt: new Date().toISOString(),
            executionSource: 'partners_ws',
            status: 'closed'
          };
          this.emit('tradeClosed', closed);
        }
        break;
      }
      default:
        break;
    }
  }

  _popPending(accountMode, requestId = null) {
    let idx = -1;
    if (requestId) {
      idx = this.pendingTrades.findIndex((p) => p.requestId === String(requestId) && p.accountMode === accountMode);
    } else {
      const candidates = this.pendingTrades
        .map((p, index) => ({ p, index }))
        .filter(({ p }) => p.accountMode === accountMode);
      // Without a broker request ID, only a single outstanding order can be correlated safely.
      if (candidates.length === 1) idx = candidates[0].index;
    }
    if (idx < 0) return null;
    const [item] = this.pendingTrades.splice(idx, 1);
    clearTimeout(item.timer);
    return item;
  }

  async openTrade({ asset, action, amount, duration, accountMode = 'DEMO', patternId = null, patternName = null, matchScore = null }) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) {
      throw new Error('Partners WebSocket не подключён или не авторизован');
    }
    const mode = String(accountMode).toUpperCase() === 'REAL' ? 'REAL' : 'DEMO';
    if (this.pendingTrades.some((p) => p.accountMode === mode)) {
      throw new Error(`Для счёта ${mode} уже есть неподтверждённая заявка; дождитесь ответа или переподключитесь`);
    }
    const stake = Number(amount);
    if (!Number.isFinite(stake) || stake <= 0) throw new Error('Некорректная сумма сделки');
    const body = {
      asset: String(asset),
      amount: Math.round((stake + Number.EPSILON) * 100) / 100,
      action: action === 'put' ? 'put' : 'call',
      time: Math.max(5, Math.floor(Number(duration) || 60))
    };

    if (mode === 'REAL') {
      const login = this.userData?.real?.login;
      if (!login) throw new Error('Partners API не передал login для REAL счёта');
      body.login = String(login);
    }

    const requestId = crypto.randomUUID();
    const eventName = mode === 'REAL' ? 'user.real.open_trade' : 'user.demo.open_trade';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingTrades.find((p) => p.requestId === requestId);
        if (pending) {
          // Keep an unresolved tombstone: a late broker acknowledgement must never be
          // assigned to a later order when the protocol omits requestId.
          pending.timedOut = true;
          pending.timer = null;
        }
        reject(new Error('Таймаут подтверждения сделки Partners API (25с). Результат неизвестен; новая заявка заблокирована до ответа или переподключения.'));
      }, 25000);

      this.pendingTrades.push({
        requestId,
        accountMode: mode,
        asset: body.asset,
        amount: body.amount,
        duration: body.time,
        patternId,
        patternName,
        matchScore,
        timer,
        resolve,
        reject
      });

      try {
        this.ws.send(encodeEvent(eventName, body));
      } catch (err) {
        clearTimeout(timer);
        const idx = this.pendingTrades.findIndex((p) => p.requestId === requestId);
        if (idx >= 0) this.pendingTrades.splice(idx, 1);
        reject(err);
      }
    });
  }
}

module.exports = { PartnersClient };
