'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { similarity, normalizeWindow, closedCandles, preparePattern, scoreLatest, outcome } = require('../src/engine/matcher');
const { backtestPattern, breakEvenWinRate } = require('../src/engine/backtest');

function randomCandles(n, seed = 1, start = 1.1, period = 60) {
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const out = []; let price = start;
  for (let i = 0; i < n; i++) {
    const open = price; const close = open + (rnd() - 0.5) * 0.002;
    out.push({ time: 1700000000 + i * period, open, close, high: Math.max(open, close) + rnd() * 0.0005, low: Math.min(open, close) - rnd() * 0.0005 });
    price = close;
  }
  return out;
}

test('одинаковая форма в другом ценовом масштабе = 100%', () => {
  const a = randomCandles(8, 3);
  const b = a.map((c) => ({ ...c, open: c.open * 50 + 7, high: c.high * 50 + 7, low: c.low * 50 + 7, close: c.close * 50 + 7 }));
  assert.strictEqual(similarity(normalizeWindow(a), normalizeWindow(b)), 100);
});

test('зеркальная форма даёт низкое сходство', () => {
  const a = randomCandles(8, 5);
  const b = a.map((c) => ({ ...c, open: -c.open, close: -c.close, high: -c.low, low: -c.high }));
  assert.ok(similarity(normalizeWindow(a), normalizeWindow(b)) < 40);
});

test('незакрытая свеча не используется', () => {
  const c = randomCandles(5, 1);
  const now = c[4].time + 30;
  assert.strictEqual(closedCandles(c, 60, now).length, 4);
});

test('scoreLatest и outcome', () => {
  const c = randomCandles(30, 9);
  const p = preparePattern({ candles: c.slice(-6), timeframe: 60, direction: 'call', expiration: 60 });
  assert.strictEqual(scoreLatest(p, c), 100);
  assert.strictEqual(outcome('call', 1, 2), 'win');
  assert.strictEqual(outcome('put', 1, 2), 'loss');
  assert.strictEqual(outcome('put', 1, 1), 'draw');
});

test('бэктест находит повтор и не считает исходное окно', () => {
  const base = randomCandles(400, 11);
  const pattern = { pair: 'A', candles: base.slice(100, 106), timeframe: 60, direction: 'call', expiration: 60 };
  const only = backtestPattern(pattern, [{ pair: 'A', candles: base }], { threshold: 99.9 });
  assert.strictEqual(only.samples, 0);
  const other = backtestPattern(pattern, [{ pair: 'B', candles: base }], { threshold: 99.9 });
  assert.strictEqual(other.samples, 1);
  assert.strictEqual(breakEvenWinRate(82), 54.9);
});
