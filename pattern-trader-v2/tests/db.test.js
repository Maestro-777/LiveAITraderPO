'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AppDatabase } = require('../src/engine/db');

test('паттерны, сделки и свечи сохраняются в файл и читаются обратно', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pt-')), 'db.sqlite');
  const db = await AppDatabase.open(file);
  const p = db.addPattern({ name: 'p1', pair: 'EURUSD_otc', timeframe: 60, direction: 'put', expiration: 120, candles: [{ time: 1, open: 1, high: 2, low: 0.5, close: 1.5 }] });
  const t = db.addTrade({ patternId: p.id, pair: 'EURUSD_otc', direction: 'put', amount: 2, expiration: 120, accountMode: 'DEMO', status: 'pending' });
  db.updateTrade(t.id, { broker_id: 'abc', status: 'closed', result: 'win', profit: 1.7 });
  db.saveCandles('EURUSD_otc', 60, [{ time: 60, open: 1, high: 1, low: 1, close: 1 }, { time: 120, open: 1, high: 1, low: 1, close: 1 }]);
  db.saveSettings({ money: { strategy: 'parlay', baseStake: 3 } });
  db.saveNow();

  const again = await AppDatabase.open(file);
  assert.strictEqual(again.listPatterns()[0].direction, 'put');
  assert.strictEqual(again.findTradeByBrokerId('abc').result, 'win');
  assert.strictEqual(again.dayStats('DEMO').pnl, 1.7);
  assert.strictEqual(again.dayStats('REAL').trades, 0);
  assert.strictEqual(again.candleSeries(60)[0].candles.length, 2);
  assert.strictEqual(again.getSettings().money.strategy, 'parlay');
  assert.strictEqual(again.getSettings().money.baseStake, 3);
});
