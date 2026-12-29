'use strict';

const MIN_LEN = 3;
const MAX_LEN = 60;

function isValidCandle(c) {
  return c && [c.open, c.high, c.low, c.close].every((v) => Number.isFinite(Number(v)));
}

/** Оставляет только закрытые свечи: свеча закрыта, когда time + period <= now. */
function closedCandles(candles, periodSec, nowSec = Date.now() / 1000) {
  if (!Array.isArray(candles)) return [];
  const p = Number(periodSec) || 60;
  return candles.filter((c) => isValidCandle(c) && Number(c.time) + p <= nowSec);
}

/** Свечи идут подряд без пропусков (каждая следующая ровно через period секунд). */
function isContiguous(candles, periodSec) {
  const p = Number(periodSec) || 60;
  for (let i = 1; i < candles.length; i++) {
    if (Number(candles[i].time) - Number(candles[i - 1].time) !== p) return false;
  }
  return candles.length > 0;
}

/** Переводит окно свечей в форму 0..1 по диапазону окна, чтобы сравнивать форму независимо от цены. */
function normalizeWindow(candles) {
  let min = Infinity;
  let max = -Infinity;
  for (const c of candles) {
    min = Math.min(min, Number(c.low), Number(c.open), Number(c.close));
    max = Math.max(max, Number(c.high), Number(c.open), Number(c.close));
  }
  const range = max - min || 1e-12;
  return candles.map((c) => ({
    o: (Number(c.open) - min) / range,
    h: (Number(c.high) - min) / range,
    l: (Number(c.low) - min) / range,
    c: (Number(c.close) - min) / range
  }));
}

function pearson(a, b) {
  const n = a.length;
  if (n < 2) return 0;
  let sa = 0; let sb = 0;
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / n; const mb = sb / n;
  let num = 0; let da = 0; let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma; const y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  if (da === 0 || db === 0) return 0;
  return num / Math.sqrt(da * db);
}

function candleColor(n) {
  const body = n.c - n.o;
  if (Math.abs(body) < 0.02) return 0;
  return body > 0 ? 1 : -1;
}

/**
 * Сходство двух нормализованных окон одинаковой длины, 0..100.
 * 50% — совпадение формы OHLC, 30% — корреляция цен закрытия, 20% — совпадение цвета свечей.
 */
function similarity(normA, normB) {
  if (!normA || !normB || normA.length !== normB.length || normA.length < MIN_LEN) return 0;
  const n = normA.length;
  let diff = 0;
  let colorHits = 0;
  const ca = new Array(n);
  const cb = new Array(n);
  for (let i = 0; i < n; i++) {
    const a = normA[i]; const b = normB[i];
    diff += Math.abs(a.o - b.o) + Math.abs(a.h - b.h) + Math.abs(a.l - b.l) + Math.abs(a.c - b.c);
    if (candleColor(a) === candleColor(b)) colorHits += 1;
    ca[i] = a.c; cb[i] = b.c;
  }
  const meanDiff = diff / (n * 4);
  const shape = Math.max(0, 1 - meanDiff * 2.5);
  const corr = Math.max(0, pearson(ca, cb));
  const color = colorHits / n;
  return Math.round((shape * 0.5 + corr * 0.3 + color * 0.2) * 10000) / 100;
}

/** Готовит паттерн к сравнению (кэширует нормализованную форму). */
function preparePattern(pattern) {
  const candles = Array.isArray(pattern.candles) ? pattern.candles.filter(isValidCandle) : [];
  return { ...pattern, length: candles.length, norm: normalizeWindow(candles) };
}

/** Сравнивает последние закрытые свечи с паттерном. Возвращает оценку 0..100. */
function scoreLatest(prepared, closed) {
  if (!prepared || prepared.length < MIN_LEN || closed.length < prepared.length) return 0;
  const window = closed.slice(-prepared.length);
  if (prepared.timeframe && !isContiguous(window, prepared.timeframe)) return 0;
  return similarity(prepared.norm, normalizeWindow(window));
}

/** Время экспирации в свечах таймфрейма (минимум 1). */
function expirationCandles(expirationSec, periodSec) {
  return Math.max(1, Math.round(Number(expirationSec) / Number(periodSec)));
}

function outcome(direction, entryPrice, exitPrice) {
  if (!Number.isFinite(entryPrice) || !Number.isFinite(exitPrice) || exitPrice === entryPrice) return 'draw';
  const up = exitPrice > entryPrice;
  return (direction === 'call') === up ? 'win' : 'loss';
}

module.exports = {
  MIN_LEN,
  MAX_LEN,
  isValidCandle,
  isContiguous,
  closedCandles,
  normalizeWindow,
  similarity,
  preparePattern,
  scoreLatest,
  expirationCandles,
  outcome,
  pearson
};
