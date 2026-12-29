'use strict';

const MAX_SCAN_PAIRS = 50;
const STRATEGIES = ['fixed', 'martingale', 'anti_martingale', 'parlay', 'fibonacci'];

const DEFAULTS = Object.freeze({
  accountMode: 'DEMO',
  threshold: 85,
  // Пары, выбранные вручную для анализа. Торговля — только когда выплата пары не ниже minTradePayout.
  scanPairs: [],
  minTradePayout: 85,
  maxSignalDelaySec: 15,
  money: {
    strategy: 'fixed',
    baseStake: 1,
    multiplier: 2,
    maxSteps: 3,
    maxStake: 50
  },
  risk: {
    dailyStopLoss: 20,
    dailyTakeProfit: 0,
    maxTradesPerDay: 50,
    maxConcurrent: 1,
    minBacktestWinRate: 0,
    minBacktestSamples: 20
  }
});

function numberIn(value, fallback, min, max) {
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Всегда возвращает полный и корректный объект настроек. Пустые и неверные значения заменяются значениями по умолчанию. */
function sanitizeSettings(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const m = src.money || {};
  const r = src.risk || {};
  return {
    accountMode: String(src.accountMode).toUpperCase() === 'REAL' ? 'REAL' : 'DEMO',
    threshold: numberIn(src.threshold, DEFAULTS.threshold, 50, 100),
    scanPairs: Array.isArray(src.scanPairs)
      ? [...new Set(src.scanPairs.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, MAX_SCAN_PAIRS)
      : [],
    minTradePayout: numberIn(src.minTradePayout, DEFAULTS.minTradePayout, 0, 100),
    maxSignalDelaySec: numberIn(src.maxSignalDelaySec, DEFAULTS.maxSignalDelaySec, 1, 120),
    money: {
      strategy: STRATEGIES.includes(m.strategy) ? m.strategy : DEFAULTS.money.strategy,
      baseStake: numberIn(m.baseStake, DEFAULTS.money.baseStake, 1, 100000),
      multiplier: numberIn(m.multiplier, DEFAULTS.money.multiplier, 1.01, 10),
      maxSteps: Math.round(numberIn(m.maxSteps, DEFAULTS.money.maxSteps, 1, 15)),
      maxStake: numberIn(m.maxStake, DEFAULTS.money.maxStake, 1, 1000000)
    },
    risk: {
      dailyStopLoss: numberIn(r.dailyStopLoss, DEFAULTS.risk.dailyStopLoss, 0, 1e9),
      dailyTakeProfit: numberIn(r.dailyTakeProfit, DEFAULTS.risk.dailyTakeProfit, 0, 1e9),
      maxTradesPerDay: Math.round(numberIn(r.maxTradesPerDay, DEFAULTS.risk.maxTradesPerDay, 0, 10000)),
      maxConcurrent: Math.round(numberIn(r.maxConcurrent, DEFAULTS.risk.maxConcurrent, 1, 20)),
      minBacktestWinRate: numberIn(r.minBacktestWinRate, DEFAULTS.risk.minBacktestWinRate, 0, 100),
      minBacktestSamples: Math.round(numberIn(r.minBacktestSamples, DEFAULTS.risk.minBacktestSamples, 1, 100000))
    }
  };
}

function mergeSettings(current, patch) {
  const c = sanitizeSettings(current);
  const p = patch || {};
  return sanitizeSettings({
    ...c,
    ...p,
    money: { ...c.money, ...(p.money || {}) },
    risk: { ...c.risk, ...(p.risk || {}) }
  });
}

/** Дата в локальном часовом поясе пользователя, YYYY-MM-DD. */
function localDay(date = new Date()) {
  const d = new Date(date);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

module.exports = { MAX_SCAN_PAIRS, DEFAULTS, STRATEGIES, sanitizeSettings, mergeSettings, localDay };
