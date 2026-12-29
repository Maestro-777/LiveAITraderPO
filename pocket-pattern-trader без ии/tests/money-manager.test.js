'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MoneyManager, fibAt } = require('../src/engine/money-manager');

test('Fixed Amount keeps stake constant regardless of win/loss', () => {
  const mm = new MoneyManager({ strategy: 'fixed', baseBet: 10 });
  assert.equal(mm.getNextAmount(), 10);
  mm.onTradeResult(-10);
  assert.equal(mm.getNextAmount(), 10);
  mm.onTradeResult(8.5);
  assert.equal(mm.getNextAmount(), 10);
});

test('Martingale multiplies on loss up to maxSteps and resets on win', () => {
  const mm = new MoneyManager({ strategy: 'martingale', baseBet: 10, multiplier: 2, maxSteps: 3 });
  assert.equal(mm.getNextAmount(), 10);
  mm.onTradeResult(-10);
  assert.equal(mm.getNextAmount(), 20);
  mm.onTradeResult(-20);
  assert.equal(mm.getNextAmount(), 40);
  mm.onTradeResult(34);
  assert.equal(mm.getNextAmount(), 10);

  // Exceeding maxSteps resets back to 0
  mm.onTradeResult(-10);
  mm.onTradeResult(-20);
  mm.onTradeResult(-40);
  mm.onTradeResult(-80);
  assert.equal(mm.getNextAmount(), 10);
});

test('Anti-Martingale scales up on win streak and resets on loss', () => {
  const mm = new MoneyManager({ strategy: 'anti_martingale', baseBet: 5, multiplier: 2, maxSteps: 2 });
  assert.equal(mm.getNextAmount(), 5);
  mm.onTradeResult(4);
  assert.equal(mm.getNextAmount(), 10);
  mm.onTradeResult(8);
  assert.equal(mm.getNextAmount(), 20);
  mm.onTradeResult(-20);
  assert.equal(mm.getNextAmount(), 5);
});

test('Parlay reinvests stake + profit on wins and resets on loss or maxSteps', () => {
  const mm = new MoneyManager({ strategy: 'parlay', baseBet: 10, maxSteps: 2 });
  assert.equal(mm.getNextAmount(), 10);
  mm.onTradeResult(8, 10); // win +8 -> 18
  assert.equal(mm.getNextAmount(), 18);
  mm.onTradeResult(14.4, 18); // win +14.4 -> 32.4
  assert.equal(mm.getNextAmount(), 32.4);
  mm.onTradeResult(25, 32.4); // step 3 > maxSteps 2 -> reset
  assert.equal(mm.getNextAmount(), 10);

  mm.onTradeResult(8, 10);
  assert.equal(mm.getNextAmount(), 18);
  mm.onTradeResult(-18, 18);
  assert.equal(mm.getNextAmount(), 10);
});

test('Fibonacci advances +1 on loss and steps back -2 on win', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(fibAt), [1, 1, 2, 3, 5, 8]);
  const mm = new MoneyManager({ strategy: 'fibonacci', baseBet: 10, maxSteps: 5 });
  assert.equal(mm.getNextAmount(), 10); // step 0 (1x)
  mm.onTradeResult(-10); // step 1 (1x)
  assert.equal(mm.getNextAmount(), 10);
  mm.onTradeResult(-10); // step 2 (2x)
  assert.equal(mm.getNextAmount(), 20);
  mm.onTradeResult(-20); // step 3 (3x)
  assert.equal(mm.getNextAmount(), 30);
  mm.onTradeResult(-30); // step 4 (5x)
  assert.equal(mm.getNextAmount(), 50);
  mm.onTradeResult(40); // step 4 -> 2 (2x)
  assert.equal(mm.getNextAmount(), 20);
});

test('MoneyManager preserves fractional stakes below one unit', () => {
  const mm = new MoneyManager({ strategy: 'fixed', baseBet: 0.25 });
  assert.equal(mm.getNextAmount(), 0.25);
});

test('MoneyManager rejects zero and negative base stakes', () => {
  assert.throws(() => new MoneyManager({ baseBet: 0 }), /положительной/);
  assert.throws(() => new MoneyManager({ baseBet: -2 }), /положительной/);
});
