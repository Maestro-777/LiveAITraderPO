'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { sanitizeSettings, mergeSettings, DEFAULTS } = require('../src/engine/settings');

test('пустая сумма не превращается в 0', () => {
  const s = sanitizeSettings({ money: { baseStake: '' }, threshold: '' });
  assert.strictEqual(s.money.baseStake, DEFAULTS.money.baseStake);
  assert.strictEqual(s.threshold, DEFAULTS.threshold);
  assert.strictEqual(sanitizeSettings({ money: { baseStake: 0 } }).money.baseStake, 1);
});

test('неизвестная стратегия → fixed, счёт по умолчанию DEMO', () => {
  const s = sanitizeSettings({ money: { strategy: 'magic' }, accountMode: 'x' });
  assert.strictEqual(s.money.strategy, 'fixed');
  assert.strictEqual(s.accountMode, 'DEMO');
});

test('merge сохраняет вложенные поля', () => {
  const s = mergeSettings(DEFAULTS, { money: { strategy: 'fibonacci' } });
  assert.strictEqual(s.money.strategy, 'fibonacci');
  assert.strictEqual(s.money.baseStake, DEFAULTS.money.baseStake);
  assert.ok(!('autoTrade' in s));
});
