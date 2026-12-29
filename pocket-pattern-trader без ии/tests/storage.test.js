'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppStorage } = require('../src/engine/storage');

test('AppStorage persists patterns, deals and computes DEMO/REAL statistics separately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-test-'));
  try {
    const st = new AppStorage(tmpDir);
    st.addPattern({ id: 'p1', name: 'Test', direction: 'call', threshold: 80 });
    assert.equal(st.getPatterns().length, 1);

    const todayIso = new Date().toISOString();
    st.upsertOpenDeal({ id: 'd1', asset: 'EURUSD', accountMode: 'DEMO', amount: 10, openedAt: todayIso, status: 'open' });
    st.upsertClosedDeal({ id: 'd1', asset: 'EURUSD', accountMode: 'DEMO', amount: 10, netProfit: 8.5, closedAt: todayIso });
    st.upsertClosedDeal({ id: 'd2', asset: 'GBPUSD', accountMode: 'DEMO', amount: 10, netProfit: -10, closedAt: todayIso });
    st.upsertClosedDeal({ id: 'r1', asset: 'EURUSD', accountMode: 'REAL', amount: 5, netProfit: 4.2, closedAt: todayIso });

    const demoStats = st.computeStatistics('DEMO');
    assert.equal(demoStats.allTime.total, 2);
    assert.equal(demoStats.allTime.wins, 1);
    assert.equal(demoStats.allTime.losses, 1);
    assert.equal(demoStats.allTime.netProfit, -1.5);
    assert.equal(demoStats.allTime.winRate, 50);

    const realStats = st.computeStatistics('REAL');
    assert.equal(realStats.allTime.total, 1);
    assert.equal(realStats.allTime.netProfit, 4.2);
    assert.equal(realStats.allTime.winRate, 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
