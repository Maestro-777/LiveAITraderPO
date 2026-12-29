'use strict';

const path = require('path');
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { AppDatabase } = require('../engine/db');
const { mergeSettings } = require('../engine/settings');
const { AutoTrader } = require('../engine/auto-trader');
const { backtestPattern, breakEvenWinRate } = require('../engine/backtest');
const { closedCandles, MIN_LEN, MAX_LEN } = require('../engine/matcher');
const { MarketClient } = require('./market-client');
const { openAuthCaptureWindow } = require('./auth-capture');
const { AuthStore } = require('./auth-store');
const { Updater } = require('./updater');

let win = null;
let db = null;
let auth = null;
let authStore = null;
let trader = null;
const client = new MarketClient();
let updater = null;
const logs = [];

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function log(entry) {
  logs.unshift(entry);
  if (logs.length > 300) logs.length = 300;
  send('log', entry);
}

function info(level, message) {
  log({ level, message, time: new Date().toLocaleTimeString('ru-RU') });
}

async function confirmReal(action) {
  const res = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Отмена', 'Да, реальный счёт'],
    defaultId: 0,
    cancelId: 0,
    title: 'Реальный счёт',
    message: `${action} на РЕАЛЬНОМ счёте?`,
    detail: 'Сделки будут открываться на реальные деньги. Бинарные опционы — высокорискованный инструмент; прибыльность паттернов не гарантирована.'
  });
  return res.response === 1;
}

function patternsWithStats() {
  const live = db.listPatterns();
  const stats = db.patternLiveStats();
  return live.map((p) => ({ ...p, candlesCount: p.candles.length, live: stats[p.id] || null }));
}

function fullState() {
  return {
    auth: auth ? { uid: auth.uid, capturedAt: auth.capturedAt } : null,
    status: client.getStatus(),
    assets: client.getAssetList(),
    settings: db.getSettings(),
    patterns: patternsWithStats(),
    auto: trader.state(),
    logs,
    history: db.candleCounts(),
    limits: { minLen: MIN_LEN, maxLen: MAX_LEN },
    version: app.getVersion(),
    update: updater ? updater.getState() : null
  };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0b0f17',
    title: 'Pattern Trader',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (process.env.PT_SMOKE === '1') runSmokeCheck();
}

/** Проверка сборки в CI: окно загрузилось, график и мост к основному процессу доступны. */
function runSmokeCheck() {
  const fail = (msg) => { console.error(`SMOKE FAIL: ${msg}`); app.exit(1); };
  const timer = setTimeout(() => fail('timeout'), 30000);
  win.webContents.on('preload-error', (_e, _p, err) => fail(`preload: ${err.message}`));
  win.webContents.once('did-finish-load', () => setTimeout(async () => {
    try {
      const r = await win.webContents.executeJavaScript(
        "({ chart: !!window.LightweightCharts, api: !!window.api, tf: document.querySelectorAll('[data-tf]').length, types: document.querySelectorAll('[data-ctype]').length, cats: document.querySelectorAll('[data-cat]').length, update: !!document.getElementById('updateBtn') })"
      );
      clearTimeout(timer);
      if (!r.chart || !r.api || r.tf < 14 || r.types !== 4 || r.cats < 6 || !r.update) return fail(JSON.stringify(r));
      console.log(`SMOKE OK ${JSON.stringify(r)}`);
      app.exit(0);
    } catch (e) { fail(e.message); }
  }, 2000));
}

function wireClient() {
  client.on('status', (s) => send('status', s));
  client.on('balance', (b) => send('balance', b));
  client.on('assets', (a) => send('assets', a));
  client.on('history', ({ symbol, period, candles, real }) => {
    // В базу и в поиск совпадений идут только закрытые свечи из истории брокера — ничего не достраивается.
    const closed = closedCandles(real, period);
    try { db.saveCandles(symbol, period, closed); } catch (e) { info('error', `Не удалось сохранить историю: ${e.message}`); }
    if (symbol === client.activePair && period === client.timeframe) send('candles', { pair: symbol, timeframe: period, candles, full: true });
    trader.onCandles(symbol, period, real);
  });
  client.on('tick', ({ symbol, period, candle, isNewCandle, candles }) => {
    if (symbol === client.activePair && period === client.timeframe) send('candles', { pair: symbol, timeframe: period, candle });
    // Свеча, собранная из живых тиков, может быть неполной: после её закрытия запрашиваем настоящую историю у брокера.
    if (isNewCandle && symbol === client.activePair && period === client.timeframe) setTimeout(() => client.enqueueHistory(symbol, period, true), 1500);
  });
  client.on('tradeClosed', (deal) => trader.onTradeClosed(deal));
  client.on('openDealsSnapshot', () => send('trades'));
}

function registerIpc() {
  ipcMain.handle('app:state', () => fullState());

  ipcMain.handle('auth:login', () => {
    openAuthCaptureWindow({
      onCaptured: (captured) => {
        if (!captured.session || !captured.uid) return;
        auth = captured;
        try { authStore.save(auth); } catch (e) { info('warn', e.message); }
        info('success', `Сессия Pocket Option получена (UID ${auth.uid})`);
        send('auth', { uid: auth.uid, capturedAt: auth.capturedAt });
      }
    });
    return { ok: true };
  });

  ipcMain.handle('auth:logout', () => {
    trader.stop('выход из аккаунта');
    client.disconnect(true);
    auth = null;
    authStore.clear();
    send('auth', null);
    return { ok: true };
  });

  ipcMain.handle('market:connect', async (_e, accountMode) => {
    if (!auth) return { ok: false, error: 'Сначала войдите в Pocket Option' };
    const mode = accountMode === 'REAL' ? 'REAL' : 'DEMO';
    if (mode === 'REAL' && !(await confirmReal('Подключиться'))) return { ok: false, error: 'Отменено' };
    trader.stop('переподключение');
    db.saveSettings(mergeSettings(db.getSettings(), { accountMode: mode }));
    const res = await client.connect(auth, mode);
    info(res.ok ? 'success' : 'error', res.ok ? `Подключено: ${mode}` : `Ошибка подключения: ${res.error}`);
    return res;
  });

  ipcMain.handle('market:disconnect', () => {
    trader.stop('отключение');
    client.disconnect(true);
    return { ok: true };
  });

  ipcMain.handle('market:select', (_e, { pair, timeframe }) => {
    client.subscribePair(pair, Number(timeframe) || 60);
    return { ok: true, candles: client.getCandles(pair, Number(timeframe) || 60) };
  });

  ipcMain.handle('market:candles', (_e, { pair, timeframe }) => client.getCandles(pair, Number(timeframe) || 60));

  ipcMain.handle('patterns:add', (_e, p) => {
    const tf = Number(p?.timeframe);
    // Паттерн сохраняется только из настоящих закрытых свечей брокера: берём их по времени из истории, а не с экрана.
    const realByTime = new Map(closedCandles(client.getRealCandles(String(p?.pair), tf), tf).map((c) => [c.time, c]));
    const times = (p?.candles || []).map((c) => Number(c.time));
    const missing = times.filter((t) => !realByTime.has(t));
    if (missing.length) {
      client.enqueueHistory(String(p?.pair), tf, true);
      return { ok: false, error: `В выделении ${missing.length} свеч. ещё не подтверждены историей брокера (например, текущая незакрытая). Подождите несколько секунд или выделите только закрытые свечи.` };
    }
    for (let i = 1; i < times.length; i++) {
      if (times[i] - times[i - 1] !== tf) return { ok: false, error: 'В выделении есть пропуск свечи — выберите участок без пропусков.' };
    }
    const candles = times.map((t) => ({ ...realByTime.get(t) }));
    if (candles.length < MIN_LEN || candles.length > MAX_LEN) return { ok: false, error: `Паттерн должен содержать от ${MIN_LEN} до ${MAX_LEN} свечей` };
    if (!['call', 'put'].includes(p.direction)) return { ok: false, error: 'Выберите направление' };
    const expiration = Math.round(Number(p.expiration));
    if (!(expiration >= 5 && expiration <= 86400)) return { ok: false, error: 'Неверное время экспирации' };
    const pattern = db.addPattern({
      name: String(p.name || '').trim() || `${p.pair} ${p.direction.toUpperCase()} ${new Date().toLocaleString('ru-RU')}`,
      pair: String(p.pair),
      timeframe: Number(p.timeframe),
      direction: p.direction,
      expiration,
      candles,
      threshold: p.threshold === '' || p.threshold == null ? null : Math.min(100, Math.max(50, Number(p.threshold)))
    });
    trader.reloadPatterns();
    info('success', `Паттерн «${pattern.name}» сохранён (${candles.length} свечей)`);
    return { ok: true, pattern, patterns: patternsWithStats() };
  });

  ipcMain.handle('patterns:update', (_e, { id, patch }) => {
    db.updatePattern(id, patch || {});
    trader.reloadPatterns();
    return { ok: true, patterns: patternsWithStats() };
  });

  ipcMain.handle('patterns:delete', (_e, id) => {
    db.deletePattern(id);
    trader.reloadPatterns();
    return { ok: true, patterns: patternsWithStats() };
  });

  ipcMain.handle('patterns:backtest', (_e, id) => {
    const settings = db.getSettings();
    const list = id ? [db.getPattern(id)].filter(Boolean) : db.listPatterns();
    const cache = new Map();
    for (const p of list) {
      if (!cache.has(p.timeframe)) cache.set(p.timeframe, db.candleSeries(p.timeframe));
      const bt = backtestPattern(p, cache.get(p.timeframe), { threshold: p.threshold ?? settings.threshold });
      const payouts = client.getAssetList().map((a) => a.payout).filter((v) => v > 0);
      const avgPayout = payouts.length ? payouts.reduce((a, b) => a + b, 0) / payouts.length : 80;
      db.updatePattern(p.id, { backtest: { ...bt, breakEven: breakEvenWinRate(avgPayout), at: new Date().toISOString() } });
    }
    trader.reloadPatterns();
    return { ok: true, patterns: patternsWithStats() };
  });

  ipcMain.handle('settings:save', (_e, patch) => {
    const current = db.getSettings();
    const next = mergeSettings(current, { ...patch, accountMode: current.accountMode });
    db.saveSettings(next);
    trader._syncMoney();
    send('auto', trader.state());
    return { ok: true, settings: next };
  });

  ipcMain.handle('auto:start', async () => {
    const s = db.getSettings();
    if (s.accountMode === 'REAL' && !(await confirmReal('Запустить автоторговлю'))) return { ok: false, error: 'Отменено' };
    return trader.start();
  });

  ipcMain.handle('auto:stop', () => {
    trader.stop();
    return { ok: true };
  });

  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:download', () => updater.download());
  ipcMain.handle('update:install', () => {
    trader.stop('установка обновления');
    try { db.saveNow(); } catch {}
    return { ok: updater.install() };
  });

  ipcMain.handle('trades:list', () => ({ trades: db.listTrades(), auto: trader.state() }));
}

if (process.env.PT_SMOKE === '1') app.setPath('userData', path.join(app.getPath('temp'), `pattern-trader-smoke-${process.pid}`));

app.whenReady().then(async () => {
  const dataDir = path.join(app.getPath('userData'), 'data');
  db = await AppDatabase.open(path.join(dataDir, 'pattern-trader.sqlite'));
  authStore = new AuthStore(dataDir);
  auth = authStore.load();
  // Аккаунт всегда стартует в DEMO; автоторговля никогда не запускается сама.
  db.saveSettings(mergeSettings(db.getSettings(), { accountMode: 'DEMO' }));

  trader = new AutoTrader({ client, db });
  trader.on('log', log);
  trader.on('state', (s) => send('auto', s));
  trader.on('trades', () => send('trades'));
  trader.reloadPatterns();

  updater = new Updater();
  updater.on('state', (st) => send('update', st));

  wireClient();
  registerIpc();
  createWindow();
  if (process.env.PT_SMOKE !== '1') setTimeout(() => updater.check(), 8000);
});

app.on('before-quit', () => {
  try { trader?.stop('закрытие программы'); } catch {}
  try { client.disconnect(true); } catch {}
  try { db?.saveNow(); } catch {}
});

app.on('window-all-closed', () => app.quit());
