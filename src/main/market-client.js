'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');
const {
  SocketIoFrameDecoder,
  encodeEvent,
  buildCandlesFromHistory,
  applyLiveTick
} = require('../shared/socketio-codec');

const DEFAULT_DEMO_WS = 'wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket';
const DEFAULT_REAL_WS = 'wss://api-eu.po.market/socket.io/?EIO=4&transport=websocket';

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Direct Market WebSocket client (*.po.market) for:
 *  - Live price ticks (updateStream / quotes/stream)
 *  - Historical OHLC candles (loadHistoryPeriod / updateHistoryNewFast / changeSymbol)
 *  - Assets catalog & live payouts (updateAssets / chafor)
 *  - Sequential multi-pair history scanner (MAX_IN_FLIGHT = 1, inspired by 2.0.50_0)
 *  - Fallback/direct session execution (openOrder / successopenOrder / successcloseOrder)
 */
class MarketClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.decoder = new SocketIoFrameDecoder();
    this.connected = false;
    this.authenticated = false;
    this.manualClose = false;
    this.lastError = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;

    this.authConfig = null;
    this.accountMode = 'DEMO';
    this.activePair = null;
    this.timeframe = 60;
    this.balances = { demo: null, real: null };

    // symbol -> { symbol, label, payout, active, type }
    this.assets = new Map();
    // `${symbol}:${period}` -> Array<{ time, open, high, low, close }>
    this.candles = new Map();
    // Sequential history queue (MAX_IN_FLIGHT = 1)
    this.historyQueue = [];
    this.pendingHistory = null;
    this.historyIndex = Math.floor(Date.now() / 1000);
    this.historyTimer = null;
    this.scannerTimer = null;
    this.scannerCursor = 0;
    this.scannerPairs = [];

    this.requestIdCounter = Math.floor(Math.random() * 1e6) + 100000;
    this.pendingOrders = new Map();
    this._authSent = false;
    this._connectResolver = null;
  }

  getStatus() {
    return {
      connected: this.connected,
      authenticated: this.authenticated,
      accountMode: this.accountMode,
      activePair: this.activePair,
      timeframe: this.timeframe,
      assetsCount: this.assets.size,
      balances: { ...this.balances },
      lastError: this.lastError
    };
  }

  _key(symbol, period = this.timeframe) {
    return `${symbol}:${Number(period) || 60}`;
  }

  getCandles(symbol, period = this.timeframe) {
    return this.candles.get(this._key(symbol, period)) || [];
  }

  getAssetList() {
    return [...this.assets.values()].sort((a, b) => (b.payout || 0) - (a.payout || 0));
  }

  async connect(authConfig, accountMode = 'DEMO') {
    this.authConfig = authConfig || {};
    this.accountMode = String(accountMode).toUpperCase() === 'REAL' ? 'REAL' : 'DEMO';
    this.disconnect(false);
    this.manualClose = false;
    this.lastError = null;

    const url = this._resolveSocketUrl();
    if (!url) {
      this.lastError = 'Не указан URL сокета Pocket Option';
      return { ok: false, error: this.lastError };
    }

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
        settle({ ok: false, error: this.lastError || 'Таймаут подключения к рыночному WebSocket' });
      }, 15000);

      this._connectResolver = settle;
      this._openSocket(url);
    });
  }

  _resolveSocketUrl() {
    const cfg = this.authConfig || {};
    if (this.accountMode === 'DEMO') {
      return cfg.demoSocketUrl || (cfg.socketUrl && cfg.socketUrl.includes('demo') ? cfg.socketUrl : DEFAULT_DEMO_WS);
    }
    return cfg.realSocketUrl || (cfg.socketUrl && !cfg.socketUrl.includes('demo') ? cfg.socketUrl : DEFAULT_REAL_WS);
  }

  _openSocket(url) {
    this.decoder.reset();
    this._authSent = false;
    this.connected = false;
    this.authenticated = false;
    this.pendingHistory = null;

    const ws = new WebSocket(url, {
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
        if (!this._authSent) {
          this._authSent = true;
          const payload = this._buildAuthPayload();
          ws.send(encodeEvent('auth', payload));
        }
        return;
      }
      if (msg.event) {
        this._handleEvent(msg.event, msg.payload);
      }
    });

    ws.on('close', (code, reason) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.authenticated = false;
      this.ws = null;
      this.pendingHistory = null;
      if (!this.manualClose) {
        this.lastError = reason ? String(reason) : `Market WS закрыт (${code})`;
      }
      this.emit('status', this.getStatus());
      if (this._connectResolver) {
        this._connectResolver({ ok: false, error: this.lastError || `Market WS закрыт (${code})` });
      }
      if (!this.manualClose && this.authConfig?.session) {
        const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(4, this.reconnectAttempt++)));
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          if (!this.manualClose) this._openSocket(this._resolveSocketUrl());
        }, delay);
      }
    });

    ws.on('error', (err) => {
      if (this.ws !== ws) return;
      this.lastError = err?.message || 'Ошибка Market WebSocket';
      this.emit('status', this.getStatus());
      if (this._connectResolver) {
        this._connectResolver({ ok: false, error: this.lastError });
      }
    });
  }

  _buildAuthPayload() {
    const cfg = this.authConfig || {};
    const payload = {
      session: cfg.session || '',
      isDemo: this.accountMode === 'DEMO' ? 1 : 0,
      uid: /^\d+$/.test(String(cfg.uid || '')) ? Number(cfg.uid) : (cfg.uid || 0),
      platform: Number(cfg.platform) || 2
    };
    if (cfg.isFastHistory !== false) payload.isFastHistory = true;
    return payload;
  }

  disconnect(manual = true) {
    this.manualClose = manual;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.historyTimer);
    clearInterval(this.scannerTimer);
    this.reconnectTimer = null;
    this.historyTimer = null;
    this.scannerTimer = null;
    this.pendingHistory = null;
    this.historyQueue = [];
    for (const [, p] of this.pendingOrders) {
      clearTimeout(p.timer);
      p.reject(new Error('Market WebSocket отключён'));
    }
    this.pendingOrders.clear();
    if (this.ws) {
      try { this.ws.close(1000, 'disconnect'); } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.authenticated = false;
    this.emit('status', this.getStatus());
  }

  _handleEvent(eventName, payload) {
    if (eventName === 'successauth' || eventName === 'user_ready' || eventName === 'auth/success') {
      this.authenticated = true;
      this.reconnectAttempt = 0;
      this.lastError = null;
      const src = Array.isArray(payload) ? payload[0] : payload;
      if (src && src.balance != null) {
        const bal = num(src.balance);
        if (bal != null) {
          if (this.accountMode === 'DEMO') this.balances.demo = bal;
          else this.balances.real = bal;
          this.emit('balance', { ...this.balances, source: 'market_auth' });
        }
      }
      this.emit('status', this.getStatus());
      if (this._connectResolver) this._connectResolver({ ok: true, status: this.getStatus() });

      if (this.activePair) {
        this.subscribePair(this.activePair, this.timeframe);
      }
      return;
    }

    if (eventName === 'successupdateBalance' || eventName === 'updateBalance') {
      const bal = num(payload?.balance);
      if (bal != null) {
        const isDemo = payload?.isDemo != null ? Boolean(Number(payload.isDemo)) : this.accountMode === 'DEMO';
        if (isDemo) this.balances.demo = bal;
        else this.balances.real = bal;
        this.emit('balance', { ...this.balances, isDemo, source: 'market_update' });
      }
      return;
    }

    if (eventName === 'updateAssets') {
      const rows = Array.isArray(payload) ? payload : [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const symbol = String(row[1] || '');
        if (!symbol) continue;
        const prev = this.assets.get(symbol) || {};
        this.assets.set(symbol, {
          ...prev,
          symbol,
          label: String(row[2] || prev.label || symbol),
          type: String(row[3] || prev.type || ''),
          payout: num(row[5]) ?? prev.payout ?? 0,
          active: row[14] != null ? Boolean(row[14]) : true
        });
      }
      const list = this.getAssetList();
      if (!this.activePair && list.length) {
        const firstActive = list.find((a) => a.active) || list[0];
        this.activePair = firstActive.symbol;
        this.subscribePair(this.activePair, this.timeframe);
      }
      this.emit('assets', list);
      this.emit('status', this.getStatus());
      return;
    }

    if (eventName === 'chafor') {
      const rows = Array.isArray(payload) ? payload : [];
      let changed = false;
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 2) continue;
        const symbol = String(row[0] || '');
        const payout = num(row[1]);
        if (!symbol || payout == null) continue;
        const existing = this.assets.get(symbol);
        if (existing && existing.payout !== payout) {
          existing.payout = payout;
          changed = true;
        }
      }
      if (changed) this.emit('assets', this.getAssetList());
      return;
    }

    if (eventName === 'updateStream' || eventName === 'quotes/stream') {
      const rows = Array.isArray(payload)
        ? (Array.isArray(payload[0]) ? payload : [payload])
        : [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 3) continue;
        const symbol = String(row[0] || '');
        const ts = row[1];
        const price = num(row[2]);
        if (!symbol || price == null || price <= 0) continue;

        const key = this._key(symbol, this.timeframe);
        let arr = this.candles.get(key);
        if (!arr) {
          arr = [];
          this.candles.set(key, arr);
        }
        const { isNewCandle, candle } = applyLiveTick(arr, ts, price, this.timeframe, 800);
        this.emit('tick', {
          symbol,
          period: this.timeframe,
          price,
          candle,
          isNewCandle,
          candles: arr
        });
      }
      return;
    }

    if (
      eventName === 'updateHistoryNewFast' ||
      eventName === 'updateHistoryNew' ||
      eventName === 'loadHistoryPeriod' ||
      eventName === 'loadHistoryPeriodFast' ||
      eventName === 'history/list/v2'
    ) {
      // PO may send a direct rows array, a one-element wrapper, or
      // an object containing candles/history/data plus asset/index metadata.
      const candidate = Array.isArray(payload) && payload.length === 1 ? payload[0] : null;
      const wrapped = candidate && (
        (!Array.isArray(candidate) && typeof candidate === 'object') ||
        (Array.isArray(candidate) && Array.isArray(candidate[0]))
      ) ? candidate : payload;
      const data = wrapped && !Array.isArray(wrapped) && typeof wrapped === 'object' ? wrapped : null;
      const rawRows = Array.isArray(wrapped)
        ? wrapped
        : (data?.candles || data?.history || data?.data || null);

      const explicitSymbol = data?.asset ?? data?.symbol ?? null;
      const explicitIndex = num(data?.index);
      const pending = this.pendingHistory;
      const pendingMatches = Boolean(
        pending &&
        (explicitSymbol == null || String(explicitSymbol) === pending.symbol) &&
        (explicitIndex == null || explicitIndex === pending.index)
      );
      const symbol = explicitSymbol != null
        ? String(explicitSymbol)
        : (pendingMatches ? pending.symbol : String(this.activePair || ''));
      const period = Number(data?.period ?? (pendingMatches ? pending.period : this.timeframe) ?? 60);

      if (symbol && Array.isArray(rawRows) && rawRows.length) {
        const built = buildCandlesFromHistory(rawRows, period);
        if (built.length) {
          const key = this._key(symbol, period);
          const existing = this.candles.get(key) || [];
          const mergedMap = new Map();
          for (const c of existing) mergedMap.set(c.time, c);
          for (const c of built) mergedMap.set(c.time, c);
          const merged = [...mergedMap.values()].sort((a, b) => a.time - b.time).slice(-800);
          this.candles.set(key, merged);
          this.emit('history', {
            symbol,
            period,
            candles: merged,
            sourceEvent: eventName,
            receivedRows: rawRows.length,
            receivedCandles: built.length,
            requestIndex: pendingMatches ? pending.index : (explicitIndex ?? null),
            requestedOffsetSeconds: pendingMatches ? pending.offsetSeconds : null,
            firstCandleTime: built[0].time,
            lastCandleTime: built[built.length - 1].time
          });

          // Do not let a response for another asset/index release this request.
          if (pendingMatches) {
            this.pendingHistory = null;
            this._scheduleHistoryPump(40);
          }
        }
      }
      return;
    }

    if (eventName === 'successopenOrder') {
      const reqId = payload?.requestId != null ? String(payload.requestId) : null;
      const pending = reqId ? this.pendingOrders.get(reqId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOrders.delete(reqId);
      }
      const deal = {
        id: String(payload?.id || ''),
        requestId: reqId,
        asset: String(payload?.asset || pending?.asset || ''),
        action: payload?.command === 1 || payload?.action === 'put' ? 'put' : 'call',
        amount: num(payload?.amount) ?? pending?.amount ?? 0,
        duration: num(payload?.time) ?? pending?.duration ?? 60,
        openPrice: num(payload?.openPrice),
        payout: num(payload?.percentProfit),
        accountMode: this.accountMode,
        isDemo: this.accountMode === 'DEMO',
        patternId: pending?.patternId || null,
        patternName: pending?.patternName || null,
        matchScore: pending?.matchScore ?? null,
        openedAt: new Date().toISOString(),
        openedAtMs: Date.now(),
        expiresAtMs: Date.now() + (num(payload?.time) ?? pending?.duration ?? 60) * 1000,
        executionSource: 'market_ws',
        status: 'open'
      };
      this.emit('tradeOpened', deal);
      if (pending) pending.resolve({ ok: true, deal });
      return;
    }

    if (eventName === 'failopenOrder') {
      const reqId = payload?.requestId != null ? String(payload.requestId) : null;
      const pending = reqId ? this.pendingOrders.get(reqId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingOrders.delete(reqId);
        pending.reject(new Error(String(payload?.error || payload?.message || 'failopenOrder')));
      }
      return;
    }

    if (eventName === 'successcloseOrder') {
      const deals = Array.isArray(payload?.deals) ? payload.deals : (Array.isArray(payload) ? payload : [payload]);
      for (const d of deals) {
        if (!d) continue;
        const amt = num(d.amount) ?? 0;
        const rawProfit = num(d.profit) ?? 0;
        const netProfit = rawProfit > 0 ? rawProfit : (rawProfit < 0 ? rawProfit : -amt);
        this.emit('tradeClosed', {
          id: String(d.id || ''),
          asset: String(d.asset || ''),
          action: d.command === 1 ? 'put' : 'call',
          amount: amt,
          netProfit,
          profit: netProfit,
          payout: num(d.percentProfit),
          openPrice: num(d.openPrice),
          closePrice: num(d.closePrice),
          accountMode: this.accountMode,
          isDemo: this.accountMode === 'DEMO',
          closedAt: new Date().toISOString(),
          executionSource: 'market_ws',
          status: 'closed'
        });
      }
      return;
    }

    if (eventName === 'updateOpenedDeals') {
      const deals = Array.isArray(payload) ? payload : [];
      const openList = [];
      for (const d of deals) {
        if (!d) continue;
        if (d.closeTimestamp != null) {
          const amt = num(d.amount) ?? 0;
          const rawProfit = num(d.profit) ?? 0;
          const netProfit = rawProfit > 0 ? rawProfit : (rawProfit < 0 ? rawProfit : -amt);
          this.emit('tradeClosed', {
            id: String(d.id || ''),
            asset: String(d.asset || ''),
            action: d.command === 1 ? 'put' : 'call',
            amount: amt,
            netProfit,
            profit: netProfit,
            accountMode: this.accountMode,
            isDemo: this.accountMode === 'DEMO',
            closedAt: new Date().toISOString(),
            status: 'closed'
          });
        } else {
          openList.push({
            id: String(d.id || ''),
            asset: String(d.asset || ''),
            action: d.command === 1 ? 'put' : 'call',
            amount: num(d.amount) ?? 0,
            accountMode: this.accountMode,
            isDemo: this.accountMode === 'DEMO',
            status: 'open'
          });
        }
      }
      this.emit('openDealsSnapshot', openList);
    }
  }

  subscribePair(symbol, period = this.timeframe) {
    if (!symbol) return;
    this.activePair = symbol;
    this.timeframe = Math.max(5, Number(period) || 60);
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.ws.send(encodeEvent('subfor', symbol));
    this.ws.send(encodeEvent('changeSymbol', { asset: symbol, period: this.timeframe }));
    this.enqueueHistory(symbol, this.timeframe, true);
  }

  enqueueHistory(symbol, period = this.timeframe, front = false) {
    if (!symbol) return;
    const p = Math.max(5, Number(period) || 60);
    if (this.pendingHistory && this.pendingHistory.symbol === symbol && this.pendingHistory.period === p) return;
    if (this.historyQueue.some((t) => t.symbol === symbol && t.period === p)) return;
    const task = { symbol, period: p };
    if (front) this.historyQueue.unshift(task);
    else this.historyQueue.push(task);
    this._scheduleHistoryPump(0);
  }

  _scheduleHistoryPump(delayMs = 0) {
    clearTimeout(this.historyTimer);
    this.historyTimer = setTimeout(() => this._pumpHistoryQueue(), delayMs);
  }

  _pumpHistoryQueue() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) return;
    if (this.pendingHistory) {
      if (Date.now() - this.pendingHistory.sentAt > 10000) {
        const expired = this.pendingHistory;
        this.pendingHistory = null;
        this.emit('historyError', {
          symbol: expired.symbol,
          period: expired.period,
          requestIndex: expired.index,
          error: 'Таймаут ожидания ответа Pocket Option на запрос истории'
        });
      } else {
        this._scheduleHistoryPump(200);
        return;
      }
    }
    const next = this.historyQueue.shift();
    if (!next) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const index = ++this.historyIndex;
    const offset = Math.max(next.period * 180, 10800);
    this.pendingHistory = {
      ...next,
      index,
      offsetSeconds: offset,
      sentAt: Date.now()
    };
    try {
      this.ws.send(encodeEvent('changeSymbol', { asset: next.symbol, period: next.period }));
      this.ws.send(encodeEvent('loadHistoryPeriod', {
        asset: next.symbol,
        index,
        time: nowSec,
        offset,
        period: next.period
      }));
    } catch (err) {
      const failed = this.pendingHistory;
      this.pendingHistory = null;
      this.emit('historyError', {
        symbol: failed?.symbol || next.symbol,
        period: failed?.period || next.period,
        requestIndex: failed?.index ?? index,
        error: err?.message || 'Не удалось отправить запрос истории'
      });
      this._scheduleHistoryPump(0);
    }
  }

  startScanner(pairs, period = this.timeframe, intervalMs = 800) {
    clearInterval(this.scannerTimer);
    this.scannerPairs = Array.isArray(pairs) ? [...pairs] : [];
    this.scannerCursor = 0;
    if (!this.scannerPairs.length) return;

    this.scannerTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) return;
      if (!this.scannerPairs.length) return;
      const symbol = this.scannerPairs[this.scannerCursor % this.scannerPairs.length];
      this.scannerCursor += 1;
      this.enqueueHistory(symbol, period, false);
    }, Math.max(350, Number(intervalMs) || 800));
  }

  stopScanner() {
    clearInterval(this.scannerTimer);
    this.scannerTimer = null;
  }

  async openOrder({ asset, action, amount, duration, patternId = null, patternName = null, matchScore = null }) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) {
      throw new Error('Market WebSocket не подключён или не авторизован');
    }
    const requestId = ++this.requestIdCounter;
    const payload = {
      asset: String(asset),
      amount: Number(amount),
      action: action === 'put' ? 'put' : 'call',
      isDemo: this.accountMode === 'DEMO' ? 1 : 0,
      requestId,
      optionType: 100,
      time: Math.max(5, Math.floor(Number(duration) || 60))
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOrders.delete(String(requestId));
        reject(new Error('Таймаут подтверждения openOrder (15с)'));
      }, 15000);

      this.pendingOrders.set(String(requestId), {
        requestId: String(requestId),
        asset: payload.asset,
        amount: payload.amount,
        duration: payload.time,
        patternId,
        patternName,
        matchScore,
        timer,
        resolve,
        reject
      });

      try {
        this.ws.send(encodeEvent('openOrder', payload));
      } catch (err) {
        clearTimeout(timer);
        this.pendingOrders.delete(String(requestId));
        reject(err);
      }
    });
  }
}

module.exports = { MarketClient, DEFAULT_DEMO_WS, DEFAULT_REAL_WS };
