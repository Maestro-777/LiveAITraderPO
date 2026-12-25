'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SocketIoFrameDecoder,
  encodeEvent,
  buildCandlesFromHistory,
  applyLiveTick
} = require('../src/shared/socketio-codec');

test('SocketIoFrameDecoder decodes control frames and 42 JSON events', () => {
  const dec = new SocketIoFrameDecoder();
  assert.deepEqual(dec.feed('2'), { control: 'ping' });
  assert.deepEqual(dec.feed('40'), { control: 'connected', data: null });

  const hs = dec.feed('0{"sid":"abc","pingInterval":25000}');
  assert.equal(hs.control, 'handshake');
  assert.equal(hs.data.sid, 'abc');

  const ev = dec.feed(encodeEvent('user.auth', { uid: 123, token: 'jwt' }));
  assert.equal(ev.event, 'user.auth');
  assert.deepEqual(ev.payload, { uid: 123, token: 'jwt' });
});

test('SocketIoFrameDecoder reassembles 451- binary attachments', () => {
  const dec = new SocketIoFrameDecoder();
  const header = dec.feed('451-["updateStream",{"_placeholder":true,"num":0}]', false);
  assert.equal(header, null);

  const binary = Buffer.from(JSON.stringify([['EURUSD_otc', 1700000000, 1.0852]]), 'utf8');
  const decoded = dec.feed(binary, true);
  assert.equal(decoded.event, 'updateStream');
  assert.deepEqual(decoded.payload, [['EURUSD_otc', 1700000000, 1.0852]]);
});

test('buildCandlesFromHistory & applyLiveTick aggregate PO ticks into OHLC bars', () => {
  const base = 1700000040; // exact multiple of 60
  const bars = buildCandlesFromHistory([
    [base + 5, 1.1000],
    [base + 20, 1.1050],
    [base + 40, 1.0980],
    [base + 55, 1.1020],
    [base + 65, 1.1030]
  ], 60);

  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], {
    time: base,
    open: 1.1,
    high: 1.105,
    low: 1.098,
    close: 1.102
  });

  const tickRes = applyLiveTick(bars, base + 90, 1.1060, 60);
  assert.equal(tickRes.isNewCandle, false);
  assert.equal(bars[1].high, 1.106);
  assert.equal(bars[1].close, 1.106);

  const nextBar = applyLiveTick(bars, base + 125, 1.1070, 60);
  assert.equal(nextBar.isNewCandle, true);
  assert.equal(bars.length, 3);
});
