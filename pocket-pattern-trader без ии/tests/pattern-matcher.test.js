'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractPatternFeatures,
  matchPattern,
  findBestPatternMatch
} = require('../src/engine/pattern-matcher');

function makeCandles(closes, baseTime = 1700000000) {
  return closes.map((c, idx) => {
    const prev = idx > 0 ? closes[idx - 1] : c - 0.0002;
    const open = prev;
    const high = Math.max(open, c) + 0.00015;
    const low = Math.min(open, c) - 0.00015;
    return { time: baseTime + idx * 60, open, high, low, close: c };
  });
}

test('matchPattern detects scaled identical shape at >95% similarity', () => {
  const templateCandles = makeCandles([1.0800, 1.0810, 1.0825, 1.0815, 1.0835, 1.0850]);
  const pattern = {
    id: 'p1',
    name: 'Bullish Pullback',
    direction: 'call',
    expiration: 60,
    threshold: 85,
    timeframe: 60,
    enabled: true,
    features: extractPatternFeatures(templateCandles)
  };

  // Same relative pattern on a completely different asset price scale (e.g. 150.00+)
  const liveCandles = makeCandles([
    150.00, 149.80, // preceding noise
    150.00, 150.20, 150.50, 150.30, 150.70, 151.00
  ]);

  const res = matchPattern(pattern, liveCandles, { matchOnClosedOnly: false });
  assert.ok(res);
  assert.ok(res.score >= 95, `Expected >=95%, got ${res.score}%`);
  assert.equal(res.matched, true);
});

test('matchPattern rejects opposite trend formation', () => {
  const templateCandles = makeCandles([1.0800, 1.0815, 1.0830, 1.0845, 1.0860]);
  const pattern = {
    id: 'p2',
    name: 'Up Impulse',
    direction: 'call',
    expiration: 60,
    threshold: 80,
    timeframe: 60,
    enabled: true,
    features: extractPatternFeatures(templateCandles)
  };

  const oppositeCandles = makeCandles([1.0900, 1.0885, 1.0870, 1.0855, 1.0840]);
  const res = matchPattern(pattern, oppositeCandles, { matchOnClosedOnly: false });
  assert.ok(res);
  assert.equal(res.matched, false);
  assert.ok(res.score < 50, `Expected low score for opposite trend, got ${res.score}`);
});

test('findBestPatternMatch respects timeframe and enabled flag', () => {
  const candles = makeCandles([1.100, 1.102, 1.104, 1.103, 1.106]);
  const features = extractPatternFeatures(candles);
  const patterns = [
    { id: 'disabled', name: 'Off', direction: 'call', threshold: 70, timeframe: 60, enabled: false, features },
    { id: 'wrongTf', name: 'M5', direction: 'put', threshold: 70, timeframe: 300, enabled: true, features },
    { id: 'good', name: 'M1 Match', direction: 'call', threshold: 80, timeframe: 60, enabled: true, features }
  ];

  const found = findBestPatternMatch(patterns, candles, { timeframe: 60, matchOnClosedOnly: false });
  assert.equal(found.bestMatched.patternId, 'good');
  assert.equal(found.bestMatched.direction, 'call');
});

test('matchOnClosedOnly excludes the last candle even when window length is exact', () => {
  const candles = makeCandles([1.100, 1.101, 1.102]);
  const pattern = {
    id: 'closed-only', name: 'Closed only', direction: 'call',
    threshold: 80, timeframe: 60, enabled: true,
    features: extractPatternFeatures(candles)
  };
  assert.equal(matchPattern(pattern, candles, { matchOnClosedOnly: true }), null);
});
