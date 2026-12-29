'use strict';

const { normalizeWindow, similarity, preparePattern, expirationCandles, outcome, MIN_LEN } = require('./matcher');

/**
 * Проверяет паттерн на сохранённой истории.
 * series: [{ pair, candles }] — только закрытые свечи того же таймфрейма.
 * Совпадения не пересекаются: после найденного совпадения поиск продолжается после его экспирации.
 * Исключает само окно, из которого паттерн был создан.
 */
function backtestPattern(pattern, series, { threshold = 85, maxCandlesPerSeries = 5000 } = {}) {
  const prepared = pattern.norm ? pattern : preparePattern(pattern);
  const L = prepared.length;
  const res = { samples: 0, wins: 0, losses: 0, draws: 0, winRate: null, pairs: 0 };
  if (L < MIN_LEN) return res;
  const exp = expirationCandles(prepared.expiration, prepared.timeframe);
  const sourceStart = prepared.candles?.[0]?.time;
  const sourceEnd = prepared.candles?.[L - 1]?.time;

  for (const s of series || []) {
    const candles = (s.candles || []).slice(-maxCandlesPerSeries);
    if (candles.length < L + exp) continue;
    res.pairs += 1;
    // gaps[i] — число пропусков в истории до свечи i; окно с пропуском не проверяется (свечи не достраиваются).
    const period = Number(prepared.timeframe) || 60;
    const gaps = new Array(candles.length).fill(0);
    for (let i = 1; i < candles.length; i++) gaps[i] = gaps[i - 1] + (candles[i].time - candles[i - 1].time !== period ? 1 : 0);
    for (let end = L - 1; end + exp < candles.length; end++) {
      const startTime = candles[end - L + 1].time;
      const endTime = candles[end].time;
      if (gaps[end + exp] - gaps[end - L + 1] !== 0) continue;
      if (s.pair === prepared.pair && endTime >= sourceStart && startTime <= sourceEnd) continue;
      const score = similarity(prepared.norm, normalizeWindow(candles.slice(end - L + 1, end + 1)));
      if (score < threshold) continue;
      const entry = Number(candles[end].close);
      const exit = Number(candles[end + exp].close);
      const r = outcome(prepared.direction, entry, exit);
      res.samples += 1;
      if (r === 'win') res.wins += 1;
      else if (r === 'loss') res.losses += 1;
      else res.draws += 1;
      end += exp;
    }
  }
  const decided = res.wins + res.losses;
  res.winRate = decided ? Math.round((res.wins / decided) * 1000) / 10 : null;
  return res;
}

/** Минимальный процент побед, при котором сделка окупается при данной выплате (например 82% → 54.9%). */
function breakEvenWinRate(payoutPercent) {
  const p = Number(payoutPercent) / 100;
  if (!(p > 0)) return 100;
  return Math.round((1 / (1 + p)) * 1000) / 10;
}

module.exports = { backtestPattern, breakEvenWinRate };
