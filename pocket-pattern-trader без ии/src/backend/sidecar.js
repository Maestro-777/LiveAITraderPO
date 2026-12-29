'use strict';

const path = require('path');
const crypto = require('crypto');

const http = require('node:http');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const ipcHandlers = new Map();
const sidecarEvents = new EventEmitter();
const ipcMain = { handle: (name, fn) => ipcHandlers.set(name, fn) };
let authCaptureCallback = null;
const pendingDialogs = new Map();
const dialog = {
  showSaveDialog: (options) => requestDialog('save', options),
  showOpenDialog: (options) => requestDialog('open', options)
};
const app = {
  whenReady: () => ({ then: (fn) => Promise.resolve().then(fn) }),
  getPath: (name) => name === 'userData' ? (process.env.PPT_DATA_DIR || process.cwd()) : process.cwd(),
  on: () => {},
  quit: () => {}
};

const { AppStorage } = require('../engine/storage');
const { extractPatternFeatures, findBestPatternMatch } = require('../engine/pattern-matcher');
const { MoneyManager, STRATEGIES } = require('../engine/money-manager');
const { PartnersClient } = require('../main/partners-client');
const { MarketClient } = require('../main/market-client');

function openAuthCaptureWindow({ onCaptured }) {
  authCaptureCallback = onCaptured;
  publish('app:open-auth-capture', {});
  return { close() {} };
}

const { applyLiveTick } = require('../shared/socketio-codec');

let mainWindow = null;
let storage = null;
const partnersClient = new PartnersClient();
const marketClient = new MarketClient();
const moneyManagers = {
  DEMO: new MoneyManager(),
  REAL: new MoneyManager()
};

function syncMoneyManagers(settings) {
  const cfg = {
    strategy: settings.mmStrategy || 'fixed',
    baseBet: settings.amount ?? 1,
    multiplier: settings.mmMultiplier ?? 2.1,
    maxSteps: settings.mmMaxSteps ?? 4,
    repeatOnTie: settings.mmRepeatOnTie !== false
  };
  moneyManagers.DEMO.updateConfig(cfg);
  moneyManagers.REAL.updateConfig(cfg);
}

function getActiveMoneyManager() {
  const mode = String(storage?.getSettings()?.accountMode || 'DEMO').toUpperCase() === 'REAL' ? 'REAL' : 'DEMO';
  return moneyManagers[mode];
}

// symbol -> { symbol, label, payout, bestPattern, bestScore, direction, matched, updatedAt, candlesCount }
const scanResults = new Map();
// symbol -> { lastTradeAtMs, lastBarTime }
const pairCooldowns = new Map();
const activityLog = [];
let tradeInFlight = false;
let simulationTimer = null;
let simulationActive = false;

function pushLog(level, message) {
  const entry = {
    time: new Date().toLocaleTimeString('ru-RU'),
    level,
    message
  };
  activityLog.unshift(entry);
  if (activityLog.length > 200) activityLog.length = 200;
  sendToRenderer('app:log', entry);
}

function sendToRenderer(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

function getUnifiedBalances() {
  const p = partnersClient.getStatus().balances;
  const m = marketClient.getStatus().balances;
  return {
    demo: p.demo ?? m.demo ?? null,
    real: p.real ?? m.real ?? null,
    demoCurrency: p.demoCurrency || 'USD',
    realCurrency: p.realCurrency || 'USD'
  };
}

function getMergedAssets() {
  const bySymbol = new Map();
  for (const a of partnersClient.assets) {
    bySymbol.set(a.symbol, { ...a, source: 'partners' });
  }
  for (const a of marketClient.getAssetList()) {
    const prev = bySymbol.get(a.symbol) || {};
    bySymbol.set(a.symbol, {
      ...prev,
      ...a,
      payout: a.payout || prev.payout || 0
    });
  }
  return [...bySymbol.values()].sort((a, b) => (b.payout || 0) - (a.payout || 0));
}

function getSnapshotState() {
  const settings = storage.getSettings();
  const auth = storage.getAuth();
  return {
    settings,
    authMasked: {
      uid: auth.uid || '',
      hasAccessToken: Boolean(auth.accessToken),
      hasSession: Boolean(auth.session),
      demoSocketUrl: auth.demoSocketUrl,
      realSocketUrl: auth.realSocketUrl,
      capturedAt: auth.capturedAt,
      source: auth.source
    },
    partners: partnersClient.getStatus(),
    market: marketClient.getStatus(),
    balances: getUnifiedBalances(),
    assets: getMergedAssets(),
    patterns: storage.getPatterns(),
    stats: storage.computeStatistics(settings.accountMode),
    allStats: storage.computeStatistics(null),
    moneyManager: getActiveMoneyManager().getState(),
    mmStrategies: STRATEGIES,
    scanResults: [...scanResults.values()].sort((a, b) => (b.bestScore || 0) - (a.bestScore || 0)),
    simulationActive,
    logs: activityLog.slice(0, 80)
  };
}

function emitFullState() {
  sendToRenderer('app:state', getSnapshotState());
}

function refreshScannerSchedule() {
  const settings = storage.getSettings();
  if (!settings.scannerEnabled || !marketClient.authenticated) {
    marketClient.stopScanner();
    return;
  }
  const assets = getMergedAssets().filter((a) => a.active !== false);
  let targetPairs = [];
  if (Array.isArray(settings.selectedPairs) && settings.selectedPairs.length) {
    targetPairs = settings.selectedPairs;
  } else {
    targetPairs = assets
      .filter((a) => (a.payout || 0) >= (settings.minPayout || 0))
      .slice(0, 25)
      .map((a) => a.symbol);
  }
  if (!targetPairs.length && marketClient.activePair) {
    targetPairs = [marketClient.activePair];
  }
  marketClient.startScanner(targetPairs, settings.timeframe || 60, settings.scannerIntervalMs || 600);
}

async function evaluateSymbolPatterns(symbol, candles, isNewCandle = false) {
  if (!symbol || !Array.isArray(candles) || candles.length < 4) return;
  const settings = storage.getSettings();
  const patterns = storage.getPatterns();
  const assetInfo = getMergedAssets().find((a) => a.symbol === symbol);
  const payout = assetInfo?.payout ?? 0;

  const evalRes = findBestPatternMatch(patterns, candles, {
    timeframe: settings.timeframe,
    matchOnClosedOnly: settings.matchOnClosedOnly !== false,
    allowTimeStretch: settings.allowTimeStretch !== false,
    ignoreTimeframe: settings.ignoreTimeframe === true
  });

  const best = evalRes?.bestMatched || evalRes?.bestAny || null;
  const scanItem = {
    symbol,
    label: assetInfo?.label || symbol,
    payout,
    candlesCount: candles.length,
    bestPatternId: best?.patternId || null,
    bestPatternName: best?.patternName || null,
    bestScore: best?.score || 0,
    direction: best?.direction || null,
    matched: Boolean(evalRes?.bestMatched),
    updatedAt: new Date().toLocaleTimeString('ru-RU')
  };
  scanResults.set(symbol, scanItem);
  sendToRenderer('app:scan-update', [...scanResults.values()].sort((a, b) => (b.bestScore || 0) - (a.bestScore || 0)));

  if (!settings.autoTradeEnabled || !evalRes?.bestMatched) return;
  if (settings.matchOnClosedOnly !== false && !isNewCandle && !simulationActive) return;

  await tryExecuteSignal(symbol, payout, evalRes.bestMatched);
}

async function executeTrade({ asset, action, amount, duration, patternId = null, patternName = null, matchScore = null, source = 'manual', barTime = null }) {
  if (tradeInFlight) throw new Error('Предыдущая заявка ещё обрабатывается');
  const settings = storage.getSettings();
  const mode = String(settings.accountMode || 'DEMO').toUpperCase() === 'REAL' ? 'REAL' : 'DEMO';
  const symbol = String(asset || '').trim();
  const direction = action === 'put' ? 'put' : action === 'call' ? 'call' : null;
  const stakeRaw = Number(amount);
  const stake = Math.round((stakeRaw + Number.EPSILON) * 100) / 100;
  const seconds = Math.max(5, Math.floor(Number(duration) || Number(settings.defaultExpiration) || 60));
  if (!symbol) throw new Error('Не выбран торговый актив');
  if (!direction) throw new Error('Направление сделки должно быть call или put');
  if (!Number.isFinite(stakeRaw) || stakeRaw <= 0 || !Number.isFinite(stake) || stake <= 0) throw new Error('Сумма сделки должна быть положительным числом');
  const minStake = Math.max(0.01, Number(settings.minTradeAmount) || 1);
  if (stake < minStake) throw new Error(`Минимальная ставка для этого приложения: ${minStake}; сумма не будет автоматически увеличена`);
  if (mode === 'REAL' && !settings.realTradingConfirmed) throw new Error('Подтвердите разрешение торговли на REAL счёте');

  const stats = storage.computeStatistics(mode);
  const maxOpen = Math.max(1, Math.floor(Number(settings.maxOpenDeals) || 3));
  if (stats.openCount >= maxOpen) throw new Error(`Достигнут лимит открытых сделок: ${maxOpen}`);
  if (settings.dailyStopLoss > 0 && stats.today.netProfit <= -Math.abs(Number(settings.dailyStopLoss))) {
    storage.saveSettings({ autoTradeEnabled: false }); emitFullState();
    throw new Error('Достигнут дневной Stop-Loss; новые сделки заблокированы');
  }
  if (settings.dailyTakeProfit > 0 && stats.today.netProfit >= Math.abs(Number(settings.dailyTakeProfit))) {
    storage.saveSettings({ autoTradeEnabled: false }); emitFullState();
    throw new Error('Достигнут дневной Take-Profit; новые сделки заблокированы');
  }

  const assetInfo = getMergedAssets().find((item) => item.symbol === symbol);
  const payout = Number(assetInfo?.payout) || 0;
  if (Number(settings.minPayout) > 0 && payout < Number(settings.minPayout)) throw new Error(`Payout ${payout}% ниже минимального ${settings.minPayout}%`);

  if (partnersClient.pendingTrades.length || marketClient.pendingOrders.size) {
    throw new Error('Есть заявка с неизвестным результатом; дождитесь ответа брокера или переподключите соответствующий канал');
  }
  const route = settings.executionRoute || 'auto';
  const partnersUsable = partnersClient.authenticated && (mode === 'DEMO' || Boolean(partnersClient.userData?.real?.login));
  const selectedRoute = route === 'auto' ? (partnersUsable ? 'partners' : 'market') : route;
  if (selectedRoute === 'partners' && !partnersClient.authenticated) throw new Error('Выбран Partners WS, но он не подключён; fallback запрещён');
  if (selectedRoute === 'market' && !marketClient.authenticated) throw new Error('Выбран Market WS, но он не подключён');
  if (!['partners', 'market'].includes(selectedRoute)) throw new Error(`Неизвестный маршрут исполнения: ${route}`);

  const knownBalance = selectedRoute === 'partners'
    ? (mode === 'REAL' ? partnersClient.balances.real : partnersClient.balances.demo)
    : (mode === 'REAL' ? marketClient.balances.real : marketClient.balances.demo);
  if (knownBalance != null && Number.isFinite(Number(knownBalance)) && stake > Number(knownBalance)) {
    throw new Error(`Ставка ${stake} превышает доступный баланс ${knownBalance}`);
  }

  const cooldown = pairCooldowns.get(symbol), now = Date.now();
  if (source === 'auto' && cooldown) {
    if (barTime && cooldown.lastBarTime === barTime) throw new Error('Сигнал на этой свече уже обработан');
    if (now - cooldown.lastTradeAtMs < Math.max(0, Number(settings.cooldownSec) || 60) * 1000) throw new Error('Не завершён cooldown для этого актива');
  }
  if (simulationActive && source === 'auto') {
    pairCooldowns.set(symbol, { lastTradeAtMs: now, lastBarTime: barTime });
    pushLog('info', `[SIM] Совпадение паттерна "${patternName}" (${matchScore}%) на ${symbol} → ${direction.toUpperCase()}`);
    return { ok: true, simulated: true };
  }

  tradeInFlight = true;
  try {
    pushLog('info', `Вход ${mode}: ${symbol} ${direction.toUpperCase()} $${stake} (${seconds}с) | ${selectedRoute.toUpperCase()}`);
    const args = { asset: symbol, action: direction, amount: stake, duration: seconds, patternId, patternName, matchScore };
    const res = selectedRoute === 'partners'
      ? await partnersClient.openTrade({ ...args, accountMode: mode })
      : await marketClient.openOrder(args);
    if (res?.deal) {
      storage.upsertOpenDeal(res.deal);
      if (source === 'auto') pairCooldowns.set(symbol, { lastTradeAtMs: now, lastBarTime: barTime });
      emitFullState();
    }
    return res;
  } finally {
    tradeInFlight = false;
  }
}

async function tryExecuteSignal(symbol, payout, match) {
  const settings = storage.getSettings();
  if (!settings.autoTradeEnabled || !match) return;
  try {
    await executeTrade({
      asset: symbol, action: match.direction, amount: getActiveMoneyManager().getNextAmount(),
      duration: match.expiration, patternId: match.patternId, patternName: match.patternName,
      matchScore: match.score, source: 'auto', barTime: match.barTime
    });
  } catch (err) {
    if (!/cooldown|свече уже обработан/i.test(err.message)) pushLog('warn', `Сигнал ${symbol} пропущен: ${err.message}`);
  }
}


function persistMoneyManagerState(mode) {
  const settings = storage.getSettings();
  const states = settings.moneyManagerStates && typeof settings.moneyManagerStates === 'object'
    ? settings.moneyManagerStates : {};
  storage.saveSettings({ moneyManagerStates: { ...states, [mode]: moneyManagers[mode].getPersistentState() } });
}

function handleClosedDeal(deal, source) {
  if (!deal || (!deal.id && !deal.requestId)) {
    pushLog('warn', `Получено закрытие без ID сделки (${source}); результат не применён к Money Manager`);
    return;
  }
  if (storage.hasClosedDeal(deal)) return;
  storage.upsertClosedDeal(deal);

  if (deal.netProfit == null || deal.resultStatus === 'unknown') {
    pushLog('warn', `Закрытие сделки ${deal.id}: брокер не сообщил однозначный финансовый результат; Money Manager не изменён`);
    emitFullState();
    return;
  }
  const modeKey = deal.accountMode === 'REAL' ? 'REAL' : 'DEMO';
  const mmState = moneyManagers[modeKey].onTradeResult(deal.netProfit, deal.amount);
  persistMoneyManagerState(modeKey);
  const sign = deal.netProfit > 0 ? '+' : '';
  const mmNote = mmState.strategy !== 'fixed' ? ` | MM шаг ${mmState.step}: ${mmState.nextAmount}` : '';
  pushLog(deal.netProfit >= 0 ? 'info' : 'warn', `Сделка закрыта (${source}): ${deal.asset} ${sign}${deal.netProfit}${mmNote}`);
  emitFullState();
}

function wireBrokerClients() {
  partnersClient.on('status', () => emitFullState());
  partnersClient.on('balance', () => emitFullState());
  partnersClient.on('assets', () => {
    refreshScannerSchedule();
    emitFullState();
  });
  partnersClient.on('tradeOpened', (deal) => {
    storage.upsertOpenDeal(deal);
    pushLog('info', `Сделка открыта (Partners WS): ${deal.asset} ${deal.action.toUpperCase()} $${deal.amount}`);
    emitFullState();
  });
  partnersClient.on('tradeClosed', (deal) => handleClosedDeal(deal, 'Partners WS'));
  partnersClient.on('tradeError', (info) => {
    pushLog('error', `Partners WS отклонил сделку (${info.accountMode}): ${info.error}`);
  });

  marketClient.on('status', () => emitFullState());
  marketClient.on('balance', () => emitFullState());
  marketClient.on('assets', () => {
    refreshScannerSchedule();
    emitFullState();
  });
  marketClient.on('history', ({ symbol, period, candles }) => {
    if (symbol === marketClient.activePair && period === marketClient.timeframe) {
      sendToRenderer('app:chart-data', { symbol, period, candles });
    }
    void evaluateSymbolPatterns(symbol, candles, false);
  });
  marketClient.on('tick', ({ symbol, period, price, candle, isNewCandle, candles }) => {
    if (symbol === marketClient.activePair && period === marketClient.timeframe) {
      sendToRenderer('app:chart-tick', { symbol, period, price, candle, isNewCandle });
    }
    if (isNewCandle) {
      void evaluateSymbolPatterns(symbol, candles, true);
    }
  });
  marketClient.on('tradeOpened', (deal) => {
    storage.upsertOpenDeal(deal);
    pushLog('info', `Сделка открыта (Market WS): ${deal.asset} ${deal.action.toUpperCase()} $${deal.amount}`);
    emitFullState();
  });
  marketClient.on('tradeClosed', (deal) => handleClosedDeal(deal, 'Market WS'));
  marketClient.on('openDealsSnapshot', (list) => {
    storage.replaceOpenDeals(list, marketClient.accountMode);
    emitFullState();
  });
}

async function connectAllWithSavedAuth() {
  stopSimulation();
  const auth = storage.getAuth();
  const settings = storage.getSettings();
  const results = {};

  if (auth.uid && auth.accessToken) {
    pushLog('info', 'Подключение к ws.partners-po.com...');
    results.partners = await partnersClient.connect({
      uid: auth.uid,
      accessToken: auth.accessToken
    });
    if (results.partners.ok) pushLog('info', 'Partners WS подключён и авторизован');
    else pushLog('warn', `Partners WS: ${results.partners.error}`);
  }

  if (auth.session) {
    pushLog('info', `Подключение к Market WS (${settings.accountMode})...`);
    results.market = await marketClient.connect(auth, settings.accountMode);
    if (results.market.ok) {
      pushLog('info', `Market WS подключён (${settings.accountMode})`);
      refreshScannerSchedule();
    } else {
      pushLog('warn', `Market WS: ${results.market.error}`);
    }
  } else if (!auth.uid || !auth.accessToken) {
    pushLog('warn', 'Нет сохранённых данных авторизации. Нажмите «Войти и подхватить сессию» или введите токены.');
  }

  emitFullState();
  return { ok: true, results };
}

function startSimulation() {
  stopSimulation();
  simulationActive = true;
  const period = storage.getSettings().timeframe || 60;
  const now = Math.floor(Date.now() / 1000);
  const start = period * Math.floor(now / period) - period * 140;
  const simCandles = [];
  let price = 1.0850;
  for (let i = 0; i < 140; i++) {
    const t = start + i * period;
    const wave = Math.sin(i / 7) * 0.00045 + (Math.random() - 0.5) * 0.0005;
    const open = price;
    const close = Number((open + wave).toFixed(5));
    const high = Number((Math.max(open, close) + Math.random() * 0.0003).toFixed(5));
    const low = Number((Math.min(open, close) - Math.random() * 0.0003).toFixed(5));
    simCandles.push({ time: t, open, high, low, close });
    price = close;
  }

  const simSymbol = 'EURUSD_otc [SIM]';
  marketClient.activePair = simSymbol;
  marketClient.timeframe = period;
  marketClient.candles.set(`${simSymbol}:${period}`, simCandles);
  sendToRenderer('app:chart-data', { symbol: simSymbol, period, candles: simCandles });
  pushLog('info', 'Запущен оффлайн-симулятор графика для разметки паттернов');
  emitFullState();

  simulationTimer = setInterval(() => {
    if (!simulationActive) return;
    const arr = marketClient.candles.get(`${simSymbol}:${period}`) || [];
    const last = arr[arr.length - 1];
    if (!last) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const delta = Math.sin(nowSec / 6) * 0.00018 + (Math.random() - 0.5) * 0.0003;
    const nextPrice = Number(Math.max(0.5, last.close + delta).toFixed(5));
    const { isNewCandle, candle } = applyLiveTick(arr, nowSec, nextPrice, period, 500);
    sendToRenderer('app:chart-tick', { symbol: simSymbol, period, price: nextPrice, candle, isNewCandle });
    if (isNewCandle) {
      void evaluateSymbolPatterns(simSymbol, arr, true);
    }
  }, 1000);
}

function stopSimulation() {
  clearInterval(simulationTimer);
  simulationTimer = null;
  simulationActive = false;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    title: 'Pocket Pattern Trader — Windows 11',
    backgroundColor: '#0b0f17',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

function registerIpc() {
  ipcMain.handle('app:get-state', () => getSnapshotState());

  ipcMain.handle('app:save-auth', async (_ev, payload) => {
    const saved = storage.saveAuth({
      uid: String(payload?.uid || '').trim(),
      accessToken: String(payload?.accessToken || '').trim(),
      session: String(payload?.session || '').trim(),
      demoSocketUrl: payload?.demoSocketUrl || storage.getAuth().demoSocketUrl,
      realSocketUrl: payload?.realSocketUrl || storage.getAuth().realSocketUrl,
      source: 'manual',
      capturedAt: new Date().toISOString()
    });
    emitFullState();
    return { ok: true, auth: saved };
  });

  ipcMain.handle('app:clear-auth', async () => {
    partnersClient.disconnect(true);
    marketClient.disconnect(true);
    storage.clearAuth();
    pushLog('info', 'Данные авторизации очищены');
    emitFullState();
    return { ok: true };
  });

  ipcMain.handle('app:open-auth-capture', () => {
    openAuthCaptureWindow({
      onCaptured: (captured) => {
        storage.saveAuth(captured);
        pushLog('info', `Сессия захвачена: UID ${captured.uid} | JWT: ${captured.accessToken ? 'да' : 'нет'} | SSID: ${captured.session ? 'да' : 'нет'}`);
        void connectAllWithSavedAuth();
      }
    });
    return { ok: true };
  });

  ipcMain.handle('app:connect', () => connectAllWithSavedAuth());

  ipcMain.handle('app:disconnect', () => {
    stopSimulation();
    partnersClient.disconnect(true);
    marketClient.disconnect(true);
    pushLog('info', 'Отключено от серверов Pocket Option');
    emitFullState();
    return { ok: true };
  });

  ipcMain.handle('app:update-settings', async (_ev, patch) => {
    const prev = storage.getSettings();
    if (patch?.accountMode && patch.accountMode !== prev.accountMode && (tradeInFlight || partnersClient.pendingTrades.length || marketClient.pendingOrders.size)) {
      throw new Error('Нельзя переключать счёт, пока заявка находится в обработке');
    }
    const next = storage.saveSettings(patch || {});
    syncMoneyManagers(next);
    persistMoneyManagerState('DEMO');
    persistMoneyManagerState('REAL');
    if (prev.accountMode !== next.accountMode) {
      pushLog('info', `Переключение счёта: ${prev.accountMode} → ${next.accountMode}`);
      if (marketClient.authenticated || marketClient.connected) {
        await marketClient.connect(storage.getAuth(), next.accountMode);
      }
    }
    if (prev.timeframe !== next.timeframe) {
      if (simulationActive) startSimulation();
      else if (marketClient.activePair) marketClient.subscribePair(marketClient.activePair, next.timeframe);
    }
    refreshScannerSchedule();
    emitFullState();
    return { ok: true, settings: next };
  });

  ipcMain.handle('app:select-pair', (_ev, { symbol, period }) => {
    stopSimulation();
    const tf = Number(period) || storage.getSettings().timeframe || 60;
    storage.saveSettings({ timeframe: tf });
    marketClient.subscribePair(symbol, tf);
    const existing = marketClient.getCandles(symbol, tf);
    if (existing.length) {
      sendToRenderer('app:chart-data', { symbol, period: tf, candles: existing });
    }
    emitFullState();
    return { ok: true, candles: existing };
  });

  ipcMain.handle('app:get-chart-candles', (_ev, { symbol, period }) => {
    const sym = symbol || marketClient.activePair;
    const tf = Number(period) || marketClient.timeframe || 60;
    return { symbol: sym, period: tf, candles: marketClient.getCandles(sym, tf) };
  });

  ipcMain.handle('app:save-pattern', (_ev, payload) => {
    const candles = Array.isArray(payload?.candles) ? payload.candles : [];
    const features = extractPatternFeatures(candles);
    const pattern = {
      id: crypto.randomUUID(),
      name: String(payload?.name || `Паттерн ${new Date().toLocaleTimeString('ru-RU')}`).trim(),
      direction: payload?.direction === 'put' ? 'put' : 'call',
      expiration: Math.max(5, Number(payload?.expiration) || 60),
      threshold: Math.min(99, Math.max(50, Number(payload?.threshold) || 82)),
      timeframe: Number(payload?.timeframe) || storage.getSettings().timeframe || 60,
      sourceSymbol: String(payload?.sourceSymbol || marketClient.activePair || ''),
      note: String(payload?.note || '').trim(),
      enabled: true,
      candlesCount: candles.length,
      previewCandles: candles.slice(0, 60),
      features,
      createdAt: new Date().toISOString()
    };
    storage.addPattern(pattern);
    pushLog('info', `Сохранён паттерн "${pattern.name}" (${pattern.candlesCount} свечей, ${pattern.direction.toUpperCase()}, порог ${pattern.threshold}%)`);
    emitFullState();
    return { ok: true, pattern };
  });

  ipcMain.handle('app:update-pattern', (_ev, { id, patch }) => {
    const updated = storage.updatePattern(id, patch);
    emitFullState();
    return { ok: Boolean(updated), pattern: updated };
  });

  ipcMain.handle('app:delete-pattern', (_ev, id) => {
    storage.deletePattern(id);
    pushLog('info', 'Паттерн удалён из базы');
    emitFullState();
    return { ok: true };
  });

  ipcMain.handle('app:export-patterns', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Экспорт базы паттернов',
      defaultPath: 'pocket-patterns.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    require('fs').writeFileSync(filePath, JSON.stringify(storage.getPatterns(), null, 2), 'utf8');
    pushLog('info', `База паттернов экспортирована в ${filePath}`);
    return { ok: true, filePath };
  });

  ipcMain.handle('app:import-patterns', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Импорт базы паттернов',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (canceled || !filePaths?.length) return { ok: false, canceled: true };
    const imported = JSON.parse(require('fs').readFileSync(filePaths[0], 'utf8'));
    if (!Array.isArray(imported)) throw new Error('Неверный формат файла паттернов');
    const existing = storage.getPatterns();
    const existingIds = new Set(existing.map((p) => p.id));
    const merged = [...existing];
    let added = 0;
    for (const p of imported) {
      if (!p || !p.features || existingIds.has(p.id)) continue;
      merged.push(p);
      added++;
    }
    storage.savePatterns(merged);
    pushLog('info', `Импортировано паттернов: ${added}`);
    emitFullState();
    return { ok: true, added };
  });

  ipcMain.handle('app:manual-trade', async (_ev, { asset, action, amount, duration }) => {
    const res = await executeTrade({ asset, action, amount, duration, source: 'manual' });
    emitFullState();
    return res;
  });

  ipcMain.handle('app:start-simulation', () => {
    startSimulation();
    return { ok: true };
  });

  ipcMain.handle('app:stop-simulation', () => {
    stopSimulation();
    emitFullState();
    return { ok: true };
  });

  ipcMain.handle('app:clear-trades', () => {
    storage.clearTrades();
    emitFullState();
    return { ok: true };
  });

  ipcMain.handle('app:reset-mm', () => {
    const mm = getActiveMoneyManager();
    mm.reset();
    const mode = String(storage.getSettings().accountMode || 'DEMO').toUpperCase() === 'REAL' ? 'REAL' : 'DEMO';
    persistMoneyManagerState(mode);
    pushLog('info', `Серия Money Management (${mm.getState().shortName}) сброшена к базовой ставке $${mm.baseBet}`);
    emitFullState();
    return { ok: true };
  });
}


function publish(event, data) {
  sidecarEvents.emit('event', { event, data });
}
function requestDialog(kind, options) {
  const id = randomUUID();
  return new Promise((resolve) => {
    pendingDialogs.set(id, resolve);
    publish('app:dialog-request', { id, kind, options });
    setTimeout(() => {
      if (pendingDialogs.has(id)) {
        pendingDialogs.delete(id);
        resolve(kind === 'save' ? { canceled: true, filePath: null } : { canceled: true, filePaths: [] });
      }
    }, 120000).unref();
  });
}
function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 1024 * 1024) reject(new Error('Request too large')); });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function startSidecar() {
  const secret = process.env.PPT_SIDECAR_TOKEN;
  if (!secret || secret.length < 40) throw new Error('PPT_SIDECAR_TOKEN must be a high-entropy secret');
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health' && req.method === 'GET') return sendJson(res, 200, { ok: true, ready: Boolean(storage) });
    const origin = req.headers.origin || '';
    if (origin === 'http://tauri.localhost' || origin === 'https://tauri.localhost') {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer ' + secret) return sendJson(res, 401, { error: 'Unauthorized' });
    if (req.url === '/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const listener = ({ event, data }) => res.write('data: ' + JSON.stringify({ event, data }) + '\\n\\n');
      sidecarEvents.on('event', listener);
      req.on('close', () => sidecarEvents.off('event', listener));
      return;
    }
    if (req.url === '/rpc' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        const handler = ipcHandlers.get(String(body.channel || ''));
        if (!handler) return sendJson(res, 404, { error: 'Unknown command' });
        const args = Array.isArray(body.args) ? body.args : [];
        const result = await handler({}, ...args);
        return sendJson(res, 200, { result });
      } catch (error) {
        return sendJson(res, 500, { error: String(error && error.message || error) });
      }
    }
    if (req.url === '/auth-captured' && req.method === 'POST') {
      try {
        const payload = await readJson(req);
        if (!authCaptureCallback) return sendJson(res, 409, { error: 'No login capture is pending' });
        authCaptureCallback(payload);
        return sendJson(res, 200, { ok: true });
      } catch (error) { return sendJson(res, 400, { error: String(error.message || error) }); }
    }
    if (req.url === '/dialog-response' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        const resolve = pendingDialogs.get(String(body.id || ''));
        if (!resolve) return sendJson(res, 404, { error: 'Unknown dialog request' });
        pendingDialogs.delete(String(body.id));
        resolve(body.result || {});
        return sendJson(res, 200, { ok: true });
      } catch (error) { return sendJson(res, 400, { error: String(error.message || error) }); }
    }
    return sendJson(res, 404, { error: 'Not found' });
  });
  const port = Number(process.env.PPT_SIDECAR_PORT || 0);
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    process.stdout.write(JSON.stringify({ ready: true, port: address.port }) + '\\n');
  });
  const shutdown = () => {
    stopSimulation();
    partnersClient.disconnect(true);
    marketClient.disconnect(true);
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
app.whenReady().then(() => {
  storage = new AppStorage(path.join(app.getPath('userData'), 'data'));
  syncMoneyManagers(storage.getSettings());
  const savedMmStates = storage.getSettings().moneyManagerStates || {};
  if (savedMmStates.DEMO) moneyManagers.DEMO.restoreState(savedMmStates.DEMO);
  if (savedMmStates.REAL) moneyManagers.REAL.restoreState(savedMmStates.REAL);
  wireBrokerClients();
  registerIpc();
  // Native file dialogs are implemented by the Tauri renderer bridge. Keep
  // filesystem paths out of the webview and pass pattern data over authenticated RPC.
  ipcHandlers.set('app:export-patterns', async () => ({ ok: true, patterns: storage.getPatterns() }));
  ipcHandlers.set('app:import-patterns-data', async (_ev, imported) => {
    if (!Array.isArray(imported)) throw new Error('Неверный формат файла паттернов');
    const existing = storage.getPatterns();
    const existingIds = new Set(existing.map((p) => p.id));
    const merged = [...existing];
    let added = 0;
    for (const p of imported) {
      if (!p || !p.features || existingIds.has(p.id)) continue;
      merged.push(p);
      added++;
    }
    storage.savePatterns(merged);
    pushLog('info', 'Импортировано паттернов: ' + added);
    emitFullState();
    return { ok: true, added };
  });
  createMainWindow();
  const auth = storage.getAuth();
  if ((auth.uid && auth.accessToken) || auth.session) void connectAllWithSavedAuth();
  startSidecar();
});

