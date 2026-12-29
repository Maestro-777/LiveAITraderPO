'use strict';

/**
 * Engine.IO / Socket.IO v4 codec tailored for Pocket Option & Pocket Partners.
 * Handles:
 * - "0{...}" handshake
 * - "2" / "3" ping-pong
 * - "40" namespace connect
 * - "42[event, payload]" JSON frames
 * - "45<count>-[event, ...]" frames with binary UTF-8 JSON attachments (_placeholder)
 */

function countAttachmentPlaceholders(value, depth = 0) {
  if (depth > 12 || value == null) return 0;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += countAttachmentPlaceholders(item, depth + 1);
    return sum;
  }
  if (typeof value === 'object') {
    if (value._placeholder === true && Number.isInteger(Number(value.num))) return 1;
    let sum = 0;
    for (const item of Object.values(value)) sum += countAttachmentPlaceholders(item, depth + 1);
    return sum;
  }
  return 0;
}

function replaceAttachmentPlaceholders(value, attachments, depth = 0) {
  if (depth > 12 || value == null) return value;
  if (Array.isArray(value)) {
    return value.map((item) => replaceAttachmentPlaceholders(item, attachments, depth + 1));
  }
  if (typeof value === 'object') {
    if (value._placeholder === true) {
      const idx = Number(value.num);
      return Number.isInteger(idx) && idx >= 0 && idx < attachments.length ? attachments[idx] : value;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = replaceAttachmentPlaceholders(v, attachments, depth + 1);
    }
    return out;
  }
  return value;
}

function decodeBinaryPayload(raw) {
  if (raw == null) return null;
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (Buffer.isBuffer(raw)) {
    text = raw.toString('utf8');
  } else if (raw instanceof ArrayBuffer) {
    text = Buffer.from(raw).toString('utf8');
  } else if (ArrayBuffer.isView(raw)) {
    text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  } else {
    return raw;
  }

  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

class SocketIoFrameDecoder {
  constructor() {
    this.pending = null;
  }

  reset() {
    this.pending = null;
  }

  /**
   * Feeds a raw WebSocket message (string or Buffer/ArrayBuffer).
   * Returns null, { control: 'ping' | 'handshake' | 'connected', data? },
   * or { event, payload, packet }.
   */
  feed(raw, isBinary = false) {
    if (isBinary || (typeof raw !== 'string' && !Buffer.isBuffer(raw)) || Buffer.isBuffer(raw)) {
      // In ws library, incoming text frames may arrive as Buffer if isBinary=false;
      // only treat as binary attachment when isBinary === true or pending attachment exists and raw is binary.
      if (isBinary || (this.pending && typeof raw !== 'string')) {
        if (!this.pending) return null;
        const decoded = decodeBinaryPayload(raw);
        this.pending.attachments.push(decoded);
        if (this.pending.attachments.length >= this.pending.expected) {
          const finished = replaceAttachmentPlaceholders(this.pending.packet, this.pending.attachments);
          this.pending = null;
          if (Array.isArray(finished) && typeof finished[0] === 'string') {
            return { event: finished[0], payload: finished[1], packet: finished };
          }
        }
        return null;
      }
    }

    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    if (text === '2') return { control: 'ping' };
    if (text === '3') return { control: 'pong' };
    if (text.startsWith('0')) {
      let openData = null;
      try { openData = JSON.parse(text.slice(1)); } catch {}
      return { control: 'handshake', data: openData };
    }
    if (text === '40' || text.startsWith('40{')) {
      let nsData = null;
      if (text.length > 2) {
        try { nsData = JSON.parse(text.slice(2)); } catch {}
      }
      return { control: 'connected', data: nsData };
    }

    const jsonIdx = text.indexOf('[');
    if (jsonIdx < 0) return null;
    const prefix = text.slice(0, jsonIdx);
    let parsed;
    try {
      parsed = JSON.parse(text.slice(jsonIdx));
    } catch {
      return null;
    }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return null;

    const attachMatch = prefix.match(/^45(\d+)-$/);
    const placeholderCount = countAttachmentPlaceholders(parsed);
    const expected = attachMatch ? Math.max(Number(attachMatch[1]) || 0, placeholderCount) : placeholderCount;

    if (expected > 0) {
      this.pending = {
        expected,
        packet: parsed,
        attachments: []
      };
      return null;
    }

    return { event: parsed[0], payload: parsed[1], packet: parsed };
  }
}

function encodeEvent(eventName, payload) {
  if (payload === undefined) return `42${JSON.stringify([eventName])}`;
  return `42${JSON.stringify([eventName, payload])}`;
}

function normalizeTimestampSec(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n > 1e15) return Math.floor(n / 1e6);
  if (n > 1e11) return Math.floor(n / 1000);
  return Math.floor(n);
}

/**
 * Normalizes OHLC candles or raw ticks into sorted OHLC bars [{ time, open, high, low, close }].
 * Pocket Option returns candles in several formats:
 * - [timestamp, open, close, high, low] (PO updateHistory)
 * - [timestamp, price] or [timestamp, price, dir] (PO history ticks)
 * - { time, open, high, low, close }
 */
function buildCandlesFromHistory(rows, periodSec = 60) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const p = Math.max(1, Number(periodSec) || 60);
  const buckets = new Map();

  for (const row of rows) {
    if (!row) continue;
    if (Array.isArray(row)) {
      const ts = normalizeTimestampSec(row[0]);
      if (!ts) continue;
      const bucket = p * Math.floor(ts / p);

      if (row.length >= 5 && [row[1], row[2], row[3], row[4]].every((v) => Number.isFinite(Number(v)))) {
        const o = Number(row[1]);
        const v2 = Number(row[2]);
        const v3 = Number(row[3]);
        const v4 = Number(row[4]);
        // PO often encodes [ts, open, close, high, low], so detect actual high/low safely
        const high = Math.max(o, v2, v3, v4);
        const low = Math.min(o, v2, v3, v4);
        const close = v2 === high || v2 === low ? (v3 !== high && v3 !== low ? v3 : v2) : v2;
        // Standard PO history array is [ts, open, close, high, low]
        const poClose = Number(row[2]);
        const existing = buckets.get(bucket);
        if (!existing) {
          buckets.set(bucket, { time: bucket, open: o, high, low, close: Number.isFinite(poClose) ? poClose : close });
        } else {
          existing.high = Math.max(existing.high, high);
          existing.low = Math.min(existing.low, low);
          existing.close = Number.isFinite(poClose) ? poClose : close;
        }
      } else {
        const price = Number(row[1]);
        if (!Number.isFinite(price) || price <= 0) continue;
        const existing = buckets.get(bucket);
        if (!existing) {
          buckets.set(bucket, { time: bucket, open: price, high: price, low: price, close: price });
        } else {
          existing.high = Math.max(existing.high, price);
          existing.low = Math.min(existing.low, price);
          existing.close = price;
        }
      }
    } else if (typeof row === 'object') {
      const ts = normalizeTimestampSec(row.time ?? row.timestamp ?? row.t);
      if (!ts) continue;
      const bucket = p * Math.floor(ts / p);
      const price = Number(row.price ?? row.close ?? row.c);
      const open = Number(row.open ?? row.o ?? price);
      const high = Number(row.high ?? row.h ?? Math.max(open, price));
      const low = Number(row.low ?? row.l ?? Math.min(open, price));
      const close = Number(row.close ?? row.c ?? price);
      if (!Number.isFinite(close) || close <= 0) continue;
      const existing = buckets.get(bucket);
      if (!existing) {
        buckets.set(bucket, { time: bucket, open, high: Math.max(open, high, close), low: Math.min(open, low, close), close });
      } else {
        existing.high = Math.max(existing.high, high, close);
        existing.low = Math.min(existing.low, low, close);
        existing.close = close;
      }
    }
  }

  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

function applyLiveTick(candles, timestampSec, price, periodSec = 60, maxCandles = 800) {
  const ts = normalizeTimestampSec(timestampSec) || Math.floor(Date.now() / 1000);
  const p = Math.max(1, Number(periodSec) || 60);
  const val = Number(price);
  if (!Number.isFinite(val) || val <= 0) return { isNewCandle: false, candle: null };
  const bucket = p * Math.floor(ts / p);
  const last = candles[candles.length - 1];

  if (last && last.time === bucket) {
    last.high = Math.max(last.high, val);
    last.low = Math.min(last.low, val);
    last.close = val;
    return { isNewCandle: false, candle: last };
  }

  if (last && bucket < last.time) {
    // Out-of-order old tick: ignore or update matching bar
    const match = candles.find((c) => c.time === bucket);
    if (match) {
      match.high = Math.max(match.high, val);
      match.low = Math.min(match.low, val);
      match.close = val;
    }
    return { isNewCandle: false, candle: match || last };
  }

  const created = { time: bucket, open: val, high: val, low: val, close: val };
  candles.push(created);
  if (candles.length > maxCandles) {
    candles.splice(0, candles.length - maxCandles);
  }
  return { isNewCandle: true, candle: created };
}

module.exports = {
  SocketIoFrameDecoder,
  encodeEvent,
  decodeBinaryPayload,
  normalizeTimestampSec,
  buildCandlesFromHistory,
  applyLiveTick,
  countAttachmentPlaceholders,
  replaceAttachmentPlaceholders
};
