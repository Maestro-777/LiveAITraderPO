'use strict';

const fs = require('fs');
const path = require('path');


function isValidPatternFeatures(features) {
  if (!features || typeof features !== 'object') return false;
  const length = Number(features.length);
  if (!Number.isInteger(length) || length < 3) return false;
  if (!Array.isArray(features.normCloses) || features.normCloses.length !== length) return false;
  if (!Array.isArray(features.normTypicals) || features.normTypicals.length !== length) return false;
  if (!Array.isArray(features.anatomy) || features.anatomy.length !== length) return false;
  if (![...features.normCloses, ...features.normTypicals].every(Number.isFinite)) return false;
  return features.anatomy.every((bar) =>
    bar && typeof bar === 'object' &&
    ['body', 'upperWick', 'lowerWick', 'relRange', 'normOpen', 'normHigh', 'normLow', 'normClose']
      .every((key) => Number.isFinite(bar[key]))
  );
}

function mergeImportedPatterns(existingPatterns, importedData, extractPatternFeatures, createId = () => require('crypto').randomUUID()) {
  const imported = Array.isArray(importedData)
    ? importedData
    : importedData && typeof importedData === 'object' && Array.isArray(importedData.patterns)
      ? importedData.patterns
      : null;
  if (!imported) throw new Error('Файл не содержит массив паттернов или поле patterns');

  const merged = Array.isArray(existingPatterns) ? [...existingPatterns] : [];
  const knownIds = new Set(merged.map((pattern) => pattern?.id).filter(Boolean).map(String));
  let added = 0;
  let duplicates = 0;
  let invalid = 0;

  for (const source of imported) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      invalid++;
      continue;
    }

    const pattern = { ...source };
    if (!isValidPatternFeatures(pattern.features)) {
      const candles = Array.isArray(pattern.candles) ? pattern.candles
        : Array.isArray(pattern.previewCandles) ? pattern.previewCandles : null;
      if (candles && candles.length >= 3 && typeof extractPatternFeatures === 'function') {
        try {
          pattern.features = extractPatternFeatures(candles);
        } catch {
          // Invalid legacy candle data is skipped below.
        }
      }
    }

    if (!isValidPatternFeatures(pattern.features)) {
      invalid++;
      continue;
    }

    if (!pattern.id || typeof pattern.id !== 'string') pattern.id = createId();
    const id = String(pattern.id);
    if (knownIds.has(id)) {
      duplicates++;
      continue;
    }

    knownIds.add(id);
    merged.push(pattern);
    added++;
  }

  return { patterns: merged, added, duplicates, invalid, total: imported.length };
}

class AppStorage {
  constructor(baseDir) {
    this.baseDir = baseDir;
    fs.mkdirSync(this.baseDir, { recursive: true });
    this.paths = {
      patterns: path.join(this.baseDir, 'patterns.json'),
      trades: path.join(this.baseDir, 'trades.json'),
      settings: path.join(this.baseDir, 'settings.json'),
      auth: path.join(this.baseDir, 'auth.json')
    };
  }

  _readJson(filePath, fallback) {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  _writeJson(filePath, data) {
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  // ── Patterns ───────────────────────────────────────────────────────
  getPatterns() {
    const list = this._readJson(this.paths.patterns, []);
    return Array.isArray(list) ? list : [];
  }

  savePatterns(list) {
    this._writeJson(this.paths.patterns, list);
    return list;
  }

  addPattern(pattern) {
    const list = this.getPatterns();
    list.unshift(pattern);
    this.savePatterns(list);
    return pattern;
  }

  updatePattern(id, patch) {
    const list = this.getPatterns();
    const idx = list.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    list[idx] = { ...list[idx], ...patch, updatedAt: new Date().toISOString() };
    this.savePatterns(list);
    return list[idx];
  }

  deletePattern(id) {
    const list = this.getPatterns().filter((p) => p.id !== id);
    this.savePatterns(list);
    return list;
  }

  // ── Settings ───────────────────────────────────────────────────────
  getSettings() {
    const defaults = {
      accountMode: 'DEMO', // 'DEMO' | 'REAL'
      realTradingConfirmed: false,
      autoTradeEnabled: false,
      amount: 1,
      defaultExpiration: 60,
      mmStrategy: 'fixed',
      mmMultiplier: 2.1,
      mmMaxSteps: 4,
      mmRepeatOnTie: true,
      minPayout: 75,
      maxOpenDeals: 3,
      cooldownSec: 60,
      dailyStopLoss: 20,
      dailyTakeProfit: 50,
      matchOnClosedOnly: true,
      allowTimeStretch: true,
      ignoreTimeframe: false,
      scannerEnabled: true,
      scannerIntervalMs: 600,
      selectedPairs: [],
      timeframe: 60,
      chartType: 'candles', // 'candles' | 'line' | 'bars' | 'heikin_ashi'
      executionRoute: 'auto' // 'auto' | 'partners' | 'market'
    };
    const stored = this._readJson(this.paths.settings, {});
    return { ...defaults, ...(stored && typeof stored === 'object' ? stored : {}) };
  }

  saveSettings(patch) {
    const next = { ...this.getSettings(), ...patch };
    this._writeJson(this.paths.settings, next);
    return next;
  }

  // ── Auth ───────────────────────────────────────────────────────────
  getAuth() {
    const defaults = {
      uid: '',
      accessToken: '',
      session: '',
      socketUrl: '',
      demoSocketUrl: 'wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket',
      realSocketUrl: 'wss://api-eu.po.market/socket.io/?EIO=4&transport=websocket',
      platform: 2,
      capturedAt: null,
      source: 'manual'
    };
    const stored = this._readJson(this.paths.auth, {});
    return { ...defaults, ...(stored && typeof stored === 'object' ? stored : {}) };
  }

  saveAuth(patch) {
    const next = { ...this.getAuth(), ...patch };
    this._writeJson(this.paths.auth, next);
    return next;
  }

  clearAuth() {
    const empty = {
      uid: '',
      accessToken: '',
      session: '',
      socketUrl: '',
      demoSocketUrl: 'wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket',
      realSocketUrl: 'wss://api-eu.po.market/socket.io/?EIO=4&transport=websocket',
      platform: 2,
      capturedAt: null,
      source: 'manual'
    };
    this._writeJson(this.paths.auth, empty);
    return empty;
  }

  // ── Trades & Statistics ────────────────────────────────────────────
  getTradeLedger() {
    const stored = this._readJson(this.paths.trades, {});
    return {
      openDeals: Array.isArray(stored.openDeals) ? stored.openDeals : [],
      closedDeals: Array.isArray(stored.closedDeals) ? stored.closedDeals : []
    };
  }

  _saveTradeLedger(ledger) {
    this._writeJson(this.paths.trades, {
      openDeals: (ledger.openDeals || []).slice(-200),
      closedDeals: (ledger.closedDeals || []).slice(-2000)
    });
  }

  upsertOpenDeal(deal) {
    if (!deal || (!deal.id && !deal.requestId)) return this.getTradeLedger();
    const ledger = this.getTradeLedger();
    const key = String(deal.id || deal.requestId);
    const closedMatch = ledger.closedDeals.some((d) => String(d.id || d.requestId) === key);
    if (closedMatch) return ledger;

    const idx = ledger.openDeals.findIndex(
      (d) => (deal.id && d.id && String(d.id) === String(deal.id)) ||
             (deal.requestId && d.requestId && String(d.requestId) === String(deal.requestId))
    );
    if (idx >= 0) {
      ledger.openDeals[idx] = { ...ledger.openDeals[idx], ...deal };
    } else {
      ledger.openDeals.push(deal);
    }
    this._saveTradeLedger(ledger);
    return ledger;
  }

  upsertClosedDeal(deal) {
    if (!deal || (!deal.id && !deal.requestId)) return this.getTradeLedger();
    const ledger = this.getTradeLedger();
    const matchFn = (d) =>
      (deal.id && d.id && String(d.id) === String(deal.id)) ||
      (deal.requestId && d.requestId && String(d.requestId) === String(deal.requestId));

    const openMatch = ledger.openDeals.find(matchFn) || {};
    ledger.openDeals = ledger.openDeals.filter((d) => !matchFn(d));

    const merged = {
      ...openMatch,
      ...deal,
      status: 'closed',
      closedAt: deal.closedAt || new Date().toISOString()
    };

    const existingIdx = ledger.closedDeals.findIndex(matchFn);
    if (existingIdx >= 0) {
      ledger.closedDeals[existingIdx] = { ...ledger.closedDeals[existingIdx], ...merged };
    } else {
      ledger.closedDeals.push(merged);
    }
    this._saveTradeLedger(ledger);
    return ledger;
  }

  replaceOpenDeals(deals, modeFilter = null) {
    const ledger = this.getTradeLedger();
    const preserved = modeFilter
      ? ledger.openDeals.filter((d) => d.accountMode && d.accountMode !== modeFilter)
      : [];
    const byId = new Map();
    for (const d of preserved) byId.set(String(d.id || d.requestId), d);
    for (const d of deals) {
      const id = String(d.id || d.requestId || '');
      if (!id) continue;
      const existing = ledger.openDeals.find((o) => String(o.id || o.requestId) === id) || {};
      byId.set(id, { ...existing, ...d });
    }
    ledger.openDeals = [...byId.values()];
    this._saveTradeLedger(ledger);
    return ledger;
  }

  clearTrades() {
    this._saveTradeLedger({ openDeals: [], closedDeals: [] });
    return this.getTradeLedger();
  }

  computeStatistics(accountMode = null) {
    const ledger = this.getTradeLedger();
    const todayPrefix = new Date().toISOString().slice(0, 10);

    const filterMode = (list) =>
      accountMode ? list.filter((d) => !d.accountMode || d.accountMode === accountMode) : list;

    const closed = filterMode(ledger.closedDeals);
    const open = filterMode(ledger.openDeals);

    const summarize = (items) => {
      let wins = 0;
      let losses = 0;
      let draws = 0;
      let netProfit = 0;
      let invested = 0;
      for (const d of items) {
        const amt = Number(d.amount) || 0;
        const profit = Number(d.netProfit ?? d.profit ?? 0);
        invested += amt;
        netProfit += profit;
        if (profit > 0) wins += 1;
        else if (profit < 0) losses += 1;
        else draws += 1;
      }
      const decided = wins + losses;
      return {
        total: items.length,
        wins,
        losses,
        draws,
        invested: Number(invested.toFixed(2)),
        netProfit: Number(netProfit.toFixed(2)),
        winRate: decided > 0 ? Number(((wins / decided) * 100).toFixed(1)) : 0
      };
    };

    const todayClosed = closed.filter((d) => String(d.closedAt || d.openedAt || '').startsWith(todayPrefix));
    return {
      openCount: open.length,
      allTime: summarize(closed),
      today: summarize(todayClosed),
      openDeals: open.slice(-50).reverse(),
      recentClosed: closed.slice(-100).reverse()
    };
  }
}

module.exports = { AppStorage, mergeImportedPatterns, isValidPatternFeatures };
