'use strict';

/**
 * Проверка перед открытием сделки.
 * today: { pnl, trades } — закрытые сделки за текущий локальный день.
 * openTrades: сделки, которые ещё не закрыты (их ставки считаются возможным убытком).
 */
function checkRisk({ settings, today, openTrades, nextStake, strategy }) {
  const r = settings.risk;
  const open = Array.isArray(openTrades) ? openTrades : [];
  const maxConcurrent = strategy && strategy !== 'fixed' ? 1 : r.maxConcurrent;
  if (open.length >= maxConcurrent) {
    return { ok: false, reason: `Уже открыто сделок: ${open.length} (лимит ${maxConcurrent})` };
  }
  if (r.maxTradesPerDay > 0 && today.trades + open.length >= r.maxTradesPerDay) {
    return { ok: false, reason: `Достигнут лимит сделок за день (${r.maxTradesPerDay})` };
  }
  if (r.dailyTakeProfit > 0 && today.pnl >= r.dailyTakeProfit) {
    return { ok: false, reason: `Дневная цель прибыли достигнута (${today.pnl.toFixed(2)})` };
  }
  if (r.dailyStopLoss > 0) {
    const openRisk = open.reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const worst = today.pnl - openRisk - nextStake;
    if (worst < -r.dailyStopLoss) {
      return { ok: false, reason: `Сделка может превысить дневной стоп-лосс ${r.dailyStopLoss} (худший итог ${worst.toFixed(2)})` };
    }
  }
  return { ok: true };
}

/** Разрешает ли бэктест торговать по паттерну. */
function backtestAllows(pattern, settings) {
  const minRate = settings.risk.minBacktestWinRate;
  if (!minRate) return { ok: true };
  const bt = pattern.backtest;
  if (!bt || bt.winRate == null) return { ok: false, reason: 'нет результата бэктеста' };
  if (bt.samples < settings.risk.minBacktestSamples) return { ok: false, reason: `мало совпадений в бэктесте (${bt.samples})` };
  if (bt.winRate < minRate) return { ok: false, reason: `винрейт бэктеста ${bt.winRate}% ниже ${minRate}%` };
  return { ok: true };
}

module.exports = { checkRisk, backtestAllows };
