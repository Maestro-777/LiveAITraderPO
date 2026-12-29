'use strict';

/**
 * Pattern extraction & similarity matching engine.
 *
 * When a user selects a region of candlesticks [start..end] on the chart,
 * we extract a scale-invariant representation:
 *  1) Normalized close trajectory & typical-price trajectory in [0, 1]
 *  2) Normalized candle anatomy for each bar:
 *     - signed body ratio: (close - open) / range
 *     - upper wick ratio:  (high - max(open, close)) / range
 *     - lower wick ratio:  (min(open, close) - low) / range
 *     - relative bar size: range / windowRange
 *
 * Matching compares a live candle window against each saved pattern using:
 *  - Pearson correlation of normalized close/typical prices (shape trend)
 *  - Mean L1 agreement of normalized close levels (level shape)
 *  - Candle anatomy similarity (bodies & wicks)
 *  - Optional mild time-stretch check (N-1, N, N+1 candles resampled) so slightly
 *    faster/slower formations still match cleanly.
 */

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function normalizeSeriesMinMax(values) {
  if (!values.length) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (span <= 1e-12) return values.map(() => 0.5);
  return values.map((v) => (v - min) / span);
}

function extractPatternFeatures(candles) {
  if (!Array.isArray(candles) || candles.length < 3) {
    throw new Error('Выберите область минимум из 3 свечей');
  }

  let globalLow = Infinity;
  let globalHigh = -Infinity;
  for (const c of candles) {
    if (c.low < globalLow) globalLow = c.low;
    if (c.high > globalHigh) globalHigh = c.high;
  }
  const globalSpan = Math.max(1e-12, globalHigh - globalLow);

  const closes = candles.map((c) => c.close);
  const typicals = candles.map((c) => (c.open + c.high + c.low + c.close) / 4);
  const normCloses = normalizeSeriesMinMax(closes);
  const normTypicals = normalizeSeriesMinMax(typicals);

  const anatomy = candles.map((c) => {
    const barSpan = Math.max(1e-12, c.high - c.low);
    const body = (c.close - c.open) / barSpan; // [-1, 1]
    const upperWick = (c.high - Math.max(c.open, c.close)) / barSpan; // [0, 1]
    const lowerWick = (Math.min(c.open, c.close) - c.low) / barSpan; // [0, 1]
    const relRange = barSpan / globalSpan; // [0, 1]
    const normOpen = (c.open - globalLow) / globalSpan;
    const normClose = (c.close - globalLow) / globalSpan;
    const normHigh = (c.high - globalLow) / globalSpan;
    const normLow = (c.low - globalLow) / globalSpan;
    return {
      body,
      upperWick,
      lowerWick,
      relRange,
      normOpen,
      normHigh,
      normLow,
      normClose
    };
  });

  return {
    length: candles.length,
    normCloses,
    normTypicals,
    anatomy
  };
}

function pearsonCorrelation(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  if (den <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, num / den));
}

function resampleCandles(candles, targetLen) {
  if (candles.length === targetLen) return candles;
  if (targetLen < 3 || candles.length < 3) return candles;
  const out = [];
  const ratio = (candles.length - 1) / (targetLen - 1);
  for (let i = 0; i < targetLen; i++) {
    const idx = Math.round(i * ratio);
    out.push(candles[Math.min(candles.length - 1, Math.max(0, idx))]);
  }
  return out;
}

function scoreExactLength(patternFeatures, candidateCandles) {
  const feat = extractPatternFeatures(candidateCandles);
  const n = patternFeatures.length;
  if (feat.length !== n) return 0;

  // 1. Trend shape correlation on closes + typical prices
  const corrClose = pearsonCorrelation(patternFeatures.normCloses, feat.normCloses);
  const corrTyp = pearsonCorrelation(patternFeatures.normTypicals, feat.normTypicals);
  const corrScore = clamp01(((corrClose * 0.6 + corrTyp * 0.4) + 1) / 2);
  // Strongly penalize negative correlation (opposite trend direction)
  const rawCorr = corrClose * 0.6 + corrTyp * 0.4;
  if (rawCorr <= 0.15) return Math.round(corrScore * 35);

  // 2. Normalized price level distance (L1)
  let levelDiff = 0;
  for (let i = 0; i < n; i++) {
    levelDiff += Math.abs(patternFeatures.normCloses[i] - feat.normCloses[i]);
  }
  const levelScore = clamp01(1 - (levelDiff / n) * 1.45);

  // 3. Candle structure similarity (direction, body size, wicks, relative range)
  let structSum = 0;
  for (let i = 0; i < n; i++) {
    const p = patternFeatures.anatomy[i];
    const c = feat.anatomy[i];
    const dirSame = (p.body >= 0 && c.body >= 0) || (p.body < 0 && c.body < 0) ? 1 : 0;
    const bodyDiff = Math.abs(p.body - c.body) / 2; // [0, 1]
    const wickDiff = (Math.abs(p.upperWick - c.upperWick) + Math.abs(p.lowerWick - c.lowerWick)) / 2;
    const rangeDiff = Math.abs(p.relRange - c.relRange);
    const barSim = clamp01(
      dirSame * 0.35 +
      (1 - bodyDiff) * 0.30 +
      (1 - wickDiff) * 0.20 +
      (1 - rangeDiff) * 0.15
    );
    structSum += barSim;
  }
  const structScore = structSum / n;

  const combined =
    corrScore * 0.40 +
    levelScore * 0.30 +
    structScore * 0.30;

  return Math.round(clamp01(combined) * 1000) / 10; // e.g., 87.4%
}

/**
 * Computes best similarity percentage (0..100) between a saved pattern
 * and the latest slice of live candles.
 */
function matchPattern(pattern, liveCandles, options = {}) {
  if (!pattern || !pattern.features || !Array.isArray(liveCandles)) return null;
  const targetLen = pattern.features.length;
  if (liveCandles.length < targetLen) return null;

  // Exclude the very last forming candle if matchOnClosedOnly is enabled
  const source = options.matchOnClosedOnly && liveCandles.length > targetLen
    ? liveCandles.slice(0, -1)
    : liveCandles;

  if (source.length < targetLen) return null;

  const candidates = [source.slice(-targetLen)];
  if (options.allowTimeStretch !== false && targetLen >= 5) {
    if (source.length >= targetLen - 1) {
      candidates.push(resampleCandles(source.slice(-(targetLen - 1)), targetLen));
    }
    if (source.length >= targetLen + 1) {
      candidates.push(resampleCandles(source.slice(-(targetLen + 1)), targetLen));
    }
  }

  let bestScore = 0;
  let bestWindow = candidates[0];
  for (const win of candidates) {
    const score = scoreExactLength(pattern.features, win);
    if (score > bestScore) {
      bestScore = score;
      bestWindow = win;
    }
  }

  const lastBar = bestWindow[bestWindow.length - 1];
  return {
    patternId: pattern.id,
    patternName: pattern.name,
    direction: pattern.direction, // 'call' | 'put'
    expiration: pattern.expiration,
    threshold: pattern.threshold ?? 82,
    score: bestScore,
    matched: bestScore >= (pattern.threshold ?? 82),
    windowLength: bestWindow.length,
    barTime: lastBar ? lastBar.time : null
  };
}

function findBestPatternMatch(patterns, liveCandles, options = {}) {
  if (!Array.isArray(patterns) || !patterns.length) return null;
  let bestAny = null;
  let bestMatched = null;

  for (const pattern of patterns) {
    if (pattern.enabled === false) continue;
    if (options.timeframe && pattern.timeframe && Number(pattern.timeframe) !== Number(options.timeframe)) {
      if (!options.ignoreTimeframe) continue;
    }
    const res = matchPattern(pattern, liveCandles, options);
    if (!res) continue;
    if (!bestAny || res.score > bestAny.score) bestAny = res;
    if (res.matched && (!bestMatched || res.score > bestMatched.score)) bestMatched = res;
  }

  return {
    bestAny,
    bestMatched
  };
}

module.exports = {
  extractPatternFeatures,
  matchPattern,
  findBestPatternMatch,
  normalizeSeriesMinMax,
  pearsonCorrelation
};
