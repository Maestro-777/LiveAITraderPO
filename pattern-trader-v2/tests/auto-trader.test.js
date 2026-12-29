'use strict';
const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const { AppDatabase } = require('../src/engine/db');
const { AutoTrader } = require('../src/engine/auto-trader');

function candles(n, period = 60, t0 = 1700000000) {
  const out = []; let p = 1;
  for (let i = 0; i < n; i++) {
    const o = p; const c = o + (i % 3 === 0 ? -0.01 : 0.007) * ((i % 5) + 1);
    out.push({ time: t0 + i * period, open: o, close: c, high: Math.max(o, c) + 0.002, low: Math.min(o, c) - 0.002 });
    p = c;
  }
  return out;
}

class FakeClient extends EventEmitter {
  constructor() {
    super();
    this.authenticated = true;
    this.assets = new Map([['AAA', { symbol: 'AAA', payout: 85, active: true }], ['BBB', { symbol: 'BBB', payout: 85, active: true }]]);
    this.orders = [];
  }
  getAssetList() { return [...this.assets.values()]; }
  enqueueHistory() {}
  async openOrder(o) { this.orders.push(o); return { ok: true, deal: { id: `d${this.orders.length}`, amount: o.amount } }; }
}

async function setup(settings = {}) {
  const db = await AppDatabase.open(null);
  db.saveSettings({ threshold: 95, scanPairs: ['AAA', 'BBB'], ...settings });
  const cs = candles(40);
  db.addPattern({ name: 'P', pair: 'AAA', timeframe: 60, direction: 'call', expiration: 60, candles: cs.slice(20, 26) });
  const client = new FakeClient();
  let now = (cs[25].time + 60 + 2) * 1000;
  const trader = new AutoTrader({ client, db, now: () => now });
  return { db, client, trader, cs, setNow: (v) => { now = v; } };
}

test('открывает сделку при совпадении и один раз на свечу', async () => {
  const { client, trader, cs } = await setup();
  assert.ok(trader.start().ok);
  const window = cs.slice(0, 26);
  await trader.onCandles('BBB', 60, window);
  await trader.onCandles('BBB', 60, window);
  trader.stop();
  assert.strictEqual(client.orders.length, 1);
  assert.strictEqual(client.orders[0].action, 'call');
  assert.strictEqual(client.orders[0].asset, 'BBB');
});

test('не торгует по устаревшему сигналу и без запуска', async () => {
  const { client, trader, cs, setNow } = await setup();
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  assert.strictEqual(client.orders.length, 0);
  trader.start();
  setNow((cs[25].time + 60 + 60) * 1000);
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  trader.stop();
  assert.strictEqual(client.orders.length, 0);
});

test('стоп-лосс учитывает открытую ставку; мартингейл — только одна сделка за раз', async () => {
  const { client, trader, cs } = await setup({ money: { strategy: 'martingale', baseStake: 5 }, risk: { dailyStopLoss: 8, maxConcurrent: 5 } });
  trader.start();
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  await trader.onCandles('AAA', 60, cs.slice(0, 26));
  trader.stop();
  assert.strictEqual(client.orders.length, 1);
});

test('закрытие сделки обновляет базу и ставку', async () => {
  const { db, client, trader, cs } = await setup({ money: { strategy: 'martingale', baseStake: 1 } });
  trader.start();
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  trader.onTradeClosed({ id: 'd1', resultStatus: 'loss', netProfit: -1 });
  trader.stop();
  assert.strictEqual(db.dayStats('DEMO').pnl, -1);
  assert.strictEqual(trader.mm.nextStake(), 2);
  assert.strictEqual(client.orders.length, 1);
});

test('неизвестный результат останавливает автоторговлю', async () => {
  const { trader, cs } = await setup();
  trader.start();
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  trader.onTradeClosed({ id: 'd1', resultStatus: 'unknown', netProfit: null });
  assert.strictEqual(trader.running, false);
});

test('при низкой выплате только анализирует, торгует после роста выплаты', async () => {
  const { client, trader, cs, setNow } = await setup({ minTradePayout: 90 });
  trader.start();
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  assert.strictEqual(client.orders.length, 0);
  client.assets.get('BBB').payout = 92;
  // та же форма на следующей свече
  const shift = cs[26].time - cs[25].time;
  const shifted = cs.slice(0, 26).map((c) => ({ ...c, time: c.time + shift }));
  setNow((shifted[25].time + 60 + 2) * 1000);
  await trader.onCandles('BBB', 60, shifted);
  trader.stop();
  assert.strictEqual(client.orders.length, 1);
});

test('не анализирует пары, которые не выбраны', async () => {
  const { client, trader, cs } = await setup({ scanPairs: ['AAA'] });
  trader.start();
  await trader.onCandles('BBB', 60, cs.slice(0, 26));
  trader.stop();
  assert.strictEqual(client.orders.length, 0);
});

test('без выбранных пар автоторговля не запускается', async () => {
  const { trader } = await setup({ scanPairs: [] });
  assert.strictEqual(trader.start().ok, false);
});

test('окно с пропуском свечи не считается совпадением', async () => {
  const { client, trader, cs } = await setup();
  trader.start();
  const gapped = cs.slice(0, 26).map((c, i) => (i < 22 ? { ...c, time: c.time - 60 } : c));
  await trader.onCandles('BBB', 60, gapped);
  trader.stop();
  assert.strictEqual(client.orders.length, 0);
});
