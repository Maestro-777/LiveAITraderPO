'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MarketClient } = require('../src/main/market-client');
const { PartnersClient } = require('../src/main/partners-client');

test('MarketClient sends indexed history requests with an explicit offset', () => {
  const client = new MarketClient();
  const frames = [];
  client.ws = {
    readyState: 1,
    send(frame) {
      frames.push(JSON.parse(String(frame).slice(2)));
    }
  };
  client.authenticated = true;
  client.historyQueue.push({ symbol: 'EURUSD_otc', period: 60 });

  client._pumpHistoryQueue();

  assert.equal(frames.length, 2);
  assert.equal(frames[0][0], 'changeSymbol');
  assert.deepEqual(frames[0][1], { asset: 'EURUSD_otc', period: 60 });
  assert.equal(frames[1][0], 'loadHistoryPeriod');
  assert.equal(frames[1][1].asset, 'EURUSD_otc');
  assert.equal(frames[1][1].period, 60);
  assert.equal(frames[1][1].offset, 10800);
  assert.equal(frames[1][1].index, client.pendingHistory.index);
  assert.equal(client.pendingHistory.offsetSeconds, 10800);
  client.disconnect(true);
});

test('MarketClient does not complete a pending history request with a mismatched asset/index', () => {
  const client = new MarketClient();
  client.activePair = 'EURUSD_otc';
  client.timeframe = 60;
  client.pendingHistory = {
    symbol: 'EURUSD_otc',
    period: 60,
    index: 1002,
    offsetSeconds: 10800,
    sentAt: Date.now()
  };
  client._scheduleHistoryPump = () => {};

  const rows = [[1700000040, 1.1, 1.11, 1.12, 1.09]];
  client._handleEvent('loadHistoryPeriod', {
    asset: 'GBPUSD_otc',
    period: 60,
    index: 1001,
    candles: rows
  });

  assert.ok(client.pendingHistory, 'unrelated response must not release the active request');
  assert.equal(client.getCandles('GBPUSD_otc', 60).length, 1);

  client._handleEvent('loadHistoryPeriod', {
    asset: 'EURUSD_otc',
    period: 60,
    index: 1002,
    candles: rows
  });

  assert.equal(client.pendingHistory, null);
  assert.equal(client.getCandles('EURUSD_otc', 60).length, 1);
  client.disconnect(true);
});

test('MarketClient accepts a one-element object wrapper used by history events', () => {
  const client = new MarketClient();
  client.activePair = 'EURUSD_otc';
  client.timeframe = 60;
  client.pendingHistory = {
    symbol: 'EURUSD_otc',
    period: 60,
    index: 2001,
    offsetSeconds: 10800,
    sentAt: Date.now()
  };
  client._scheduleHistoryPump = () => {};

  client._handleEvent('updateHistoryNewFast', [{
    asset: 'EURUSD_otc',
    period: 60,
    index: 2001,
    history: [
      [1700000040, 1.1, 1.11, 1.12, 1.09],
      [1700000100, 1.11, 1.12, 1.13, 1.10]
    ]
  }]);

  const candles = client.getCandles('EURUSD_otc', 60);
  assert.equal(candles.length, 2);
  assert.equal(client.pendingHistory, null);
  client.disconnect(true);
});

test('PartnersClient accepts an assets_list object wrapper and auth success event', () => {
  const client = new PartnersClient();
  client._handleEvent('common.assets_list', {
    assets: [
      { symbol: 'EURUSD_otc', label: 'EUR/USD', payout: 92, type: 'currency' }
    ]
  });

  assert.equal(client.assets.length, 1);
  assert.equal(client.assets[0].symbol, 'EURUSD_otc');
  assert.equal(client.assets[0].payout, 92);

  client._handleEvent('user.auth.success', {});
  assert.equal(client.authenticated, true);
  client.disconnect(true);
});
