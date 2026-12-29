'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { MoneyManager } = require('../src/engine/money-manager');

const cfg = (strategy, extra = {}) => ({ strategy, baseStake: 1, multiplier: 2, maxSteps: 3, maxStake: 100, ...extra });

test('fixed', () => {
  const m = new MoneyManager(cfg('fixed'));
  m.record('loss', 1, -1);
  assert.strictEqual(m.nextStake(), 1);
});

test('martingale: рост после проигрыша, сброс после выигрыша и после maxSteps', () => {
  const m = new MoneyManager(cfg('martingale'));
  const seq = [];
  for (let i = 0; i < 5; i++) { seq.push(m.nextStake()); m.record('loss', seq.at(-1), -seq.at(-1)); }
  assert.deepStrictEqual(seq, [1, 2, 4, 8, 1]);
  m.record('loss', 1, -1);
  m.record('win', 2, 1.6);
  assert.strictEqual(m.nextStake(), 1);
});

test('anti-martingale: рост после выигрыша', () => {
  const m = new MoneyManager(cfg('anti_martingale'));
  m.record('win', 1, 0.8); assert.strictEqual(m.nextStake(), 2);
  m.record('win', 2, 1.6); assert.strictEqual(m.nextStake(), 4);
  m.record('loss', 4, -4); assert.strictEqual(m.nextStake(), 1);
});

test('parlay: реинвест прибыли, сброс после maxSteps побед', () => {
  const m = new MoneyManager(cfg('parlay'));
  m.record('win', 1, 0.9); assert.strictEqual(m.nextStake(), 1.9);
  m.record('win', 1.9, 1.71); assert.strictEqual(m.nextStake(), 3.61);
  m.record('win', 3.61, 3.25); assert.strictEqual(m.nextStake(), 1);
  m.record('win', 1, 0.9); m.record('loss', 1.9, -1.9); assert.strictEqual(m.nextStake(), 1);
});

test('fibonacci: вперёд при проигрыше, два шага назад при выигрыше', () => {
  const m = new MoneyManager(cfg('fibonacci', { maxSteps: 6 }));
  const seq = [];
  for (let i = 0; i < 5; i++) { seq.push(m.nextStake()); m.record('loss', seq.at(-1), -seq.at(-1)); }
  assert.deepStrictEqual(seq, [1, 1, 2, 3, 5]);
  m.record('win', 8, 6.4);
  assert.strictEqual(m.nextStake(), 3);
});

test('ничья не меняет ставку; maxStake ограничивает', () => {
  const m = new MoneyManager(cfg('martingale', { maxStake: 3 }));
  m.record('loss', 1, -1); m.record('draw', 2, 0);
  assert.strictEqual(m.nextStake(), 2);
  m.record('loss', 2, -2);
  assert.strictEqual(m.nextStake(), 3);
});
