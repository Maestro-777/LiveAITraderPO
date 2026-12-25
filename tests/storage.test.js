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


const { mergeImportedPatterns } = require('../src/engine/storage');
const { extractPatternFeatures } = require('../src/engine/pattern-matcher');

function makeCandles(count = 4) {
  return Array.from({ length: count }, (_, i) => ({
    time: i + 1,
    open: 10 + i,
    high: 12 + i,
    low: 9 + i,
    close: 11 + i
  }));
}

test('mergeImportedPatterns imports exported array and skips duplicate IDs including duplicates in file', () => {
  const features = extractPatternFeatures(makeCandles());
  const existing = [{ id: 'existing', name: 'Already here', features }];
  const imported = [
    { id: 'existing', name: 'Duplicate', features },
    { id: 'new', name: 'New', features },
    { id: 'new', name: 'Duplicate inside import', features }
  ];
  const result = mergeImportedPatterns(existing, imported, extractPatternFeatures, () => 'generated');
  assert.equal(result.added, 1);
  assert.equal(result.duplicates, 2);
  assert.equal(result.patterns.length, 2);
});

test('mergeImportedPatterns accepts wrapped JSON and reconstructs features from legacy candles', () => {
  const legacy = { name: 'Legacy', candles: makeCandles() };
  const result = mergeImportedPatterns([], { version: 1, patterns: [legacy] }, extractPatternFeatures, () => 'legacy-id');
  assert.equal(result.added, 1);
  assert.equal(result.patterns[0].id, 'legacy-id');
  assert.equal(result.patterns[0].features.length, 4);
});

test('mergeImportedPatterns rejects unsupported root structure and skips malformed records', () => {
  assert.throws(() => mergeImportedPatterns([], { data: [] }, extractPatternFeatures), /массив паттернов/);
  const result = mergeImportedPatterns([], [null, { id: 'broken', features: {} }], extractPatternFeatures);
  assert.equal(result.added, 0);
  assert.equal(result.invalid, 2);
});
