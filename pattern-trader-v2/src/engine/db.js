'use strict';

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const { sanitizeSettings, localDay } = require('./settings');

const MAX_CANDLES_PER_SERIES = 20000;

/** Локальная база SQLite (sql.js, без нативных модулей). Файл сохраняется атомарно. */
class AppDatabase {
  static async open(filePath = null) {
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    const SQL = await initSqlJs({ wasmBinary: fs.readFileSync(wasmPath) });
    let bytes = null;
    if (filePath && fs.existsSync(filePath)) {
      try { bytes = fs.readFileSync(filePath); } catch { bytes = null; }
    }
    let db;
    try {
      db = bytes ? new SQL.Database(bytes) : new SQL.Database();
      db.exec('SELECT 1');
    } catch {
      if (filePath) {
        try { fs.renameSync(filePath, `${filePath}.broken-${Date.now()}`); } catch {}
      }
      db = new SQL.Database();
    }
    return new AppDatabase(db, filePath);
  }

  constructor(db, filePath) {
    this.db = db;
    this.filePath = filePath;
    this.saveTimer = null;
    this._migrate();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS patterns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        pair TEXT NOT NULL,
        timeframe INTEGER NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('call','put')),
        expiration INTEGER NOT NULL,
        candles TEXT NOT NULL,
        threshold REAL,
        enabled INTEGER NOT NULL DEFAULT 1,
        backtest TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        broker_id TEXT,
        pattern_id INTEGER,
        pattern_name TEXT,
        pair TEXT NOT NULL,
        direction TEXT NOT NULL,
        amount REAL NOT NULL,
        expiration INTEGER NOT NULL,
        account_mode TEXT NOT NULL,
        score REAL,
        status TEXT NOT NULL,
        result TEXT,
        profit REAL,
        error TEXT,
        day TEXT NOT NULL,
        opened_at TEXT NOT NULL,
        expires_at_ms INTEGER,
        closed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS trades_day ON trades(day, account_mode);
      CREATE TABLE IF NOT EXISTS candles (
        pair TEXT NOT NULL,
        period INTEGER NOT NULL,
        time INTEGER NOT NULL,
        open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
        PRIMARY KEY (pair, period, time)
      );
    `);
  }

  _all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  _get(sql, params = []) {
    return this._all(sql, params)[0] || null;
  }

  _run(sql, params = []) {
    this.db.run(sql, params);
    this.scheduleSave();
  }

  _lastId() {
    return this._get('SELECT last_insert_rowid() AS id').id;
  }

  scheduleSave(delayMs = 1500) {
    if (!this.filePath) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), delayMs);
  }

  saveNow() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(this.db.export()));
    fs.renameSync(tmp, this.filePath);
  }

  // ---------- Настройки ----------
  getSettings() {
    const row = this._get("SELECT value FROM settings WHERE key = 'app'");
    let parsed = {};
    try { parsed = row ? JSON.parse(row.value) : {}; } catch { parsed = {}; }
    return sanitizeSettings(parsed);
  }

  saveSettings(settings) {
    const clean = sanitizeSettings(settings);
    this._run("INSERT INTO settings(key, value) VALUES('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(clean)]);
    return clean;
  }

  // ---------- Паттерны ----------
  _patternFromRow(row) {
    if (!row) return null;
    let candles = []; let backtest = null;
    try { candles = JSON.parse(row.candles); } catch {}
    try { backtest = row.backtest ? JSON.parse(row.backtest) : null; } catch {}
    return {
      id: row.id,
      name: row.name,
      pair: row.pair,
      timeframe: row.timeframe,
      direction: row.direction,
      expiration: row.expiration,
      candles,
      threshold: row.threshold == null ? null : row.threshold,
      enabled: Boolean(row.enabled),
      backtest,
      createdAt: row.created_at
    };
  }

  listPatterns() {
    return this._all('SELECT * FROM patterns ORDER BY id DESC').map((r) => this._patternFromRow(r));
  }

  getPattern(id) {
    return this._patternFromRow(this._get('SELECT * FROM patterns WHERE id = ?', [id]));
  }

  addPattern(p) {
    this._run(
      'INSERT INTO patterns(name, pair, timeframe, direction, expiration, candles, threshold, enabled, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [p.name, p.pair, p.timeframe, p.direction, p.expiration, JSON.stringify(p.candles), p.threshold ?? null, p.enabled === false ? 0 : 1, new Date().toISOString()]
    );
    return this.getPattern(this._lastId());
  }

  updatePattern(id, patch) {
    const allowed = { name: 'name', enabled: 'enabled', threshold: 'threshold', direction: 'direction', expiration: 'expiration', backtest: 'backtest' };
    const sets = []; const params = [];
    for (const [k, col] of Object.entries(allowed)) {
      if (!(k in patch)) continue;
      let v = patch[k];
      if (k === 'enabled') v = v ? 1 : 0;
      if (k === 'backtest') v = v ? JSON.stringify(v) : null;
      sets.push(`${col} = ?`);
      params.push(v);
    }
    if (sets.length) this._run(`UPDATE patterns SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    return this.getPattern(id);
  }

  deletePattern(id) {
    this._run('DELETE FROM patterns WHERE id = ?', [id]);
  }

  // ---------- Сделки ----------
  addTrade(t) {
    this._run(
      `INSERT INTO trades(broker_id, pattern_id, pattern_name, pair, direction, amount, expiration, account_mode, score, status, day, opened_at, expires_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [t.brokerId ?? null, t.patternId ?? null, t.patternName ?? null, t.pair, t.direction, t.amount, t.expiration, t.accountMode,
        t.score ?? null, t.status || 'pending', localDay(), new Date().toISOString(), t.expiresAtMs ?? null]
    );
    return this.getTrade(this._lastId());
  }

  getTrade(id) {
    return this._get('SELECT * FROM trades WHERE id = ?', [id]);
  }

  findTradeByBrokerId(brokerId) {
    return this._get('SELECT * FROM trades WHERE broker_id = ? ORDER BY id DESC LIMIT 1', [String(brokerId)]);
  }

  updateTrade(id, patch) {
    const cols = ['broker_id', 'status', 'result', 'profit', 'error', 'closed_at', 'expires_at_ms', 'amount'];
    const sets = []; const params = [];
    for (const c of cols) {
      if (c in patch) { sets.push(`${c} = ?`); params.push(patch[c]); }
    }
    if (sets.length) this._run(`UPDATE trades SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    return this.getTrade(id);
  }

  openTrades(accountMode) {
    return this._all("SELECT * FROM trades WHERE status IN ('pending','open') AND account_mode = ?", [accountMode]);
  }

  listTrades(limit = 300) {
    return this._all('SELECT * FROM trades ORDER BY id DESC LIMIT ?', [limit]);
  }

  /** Итоги закрытых сделок за локальный день по счёту. */
  dayStats(accountMode, day = localDay()) {
    const row = this._get(
      `SELECT COUNT(*) AS trades,
              COALESCE(SUM(profit), 0) AS pnl,
              SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS wins,
              SUM(CASE WHEN result = 'loss' THEN 1 ELSE 0 END) AS losses
         FROM trades WHERE day = ? AND account_mode = ? AND status IN ('closed','unknown')`,
      [day, accountMode]
    );
    return { trades: row.trades || 0, pnl: Number(row.pnl) || 0, wins: row.wins || 0, losses: row.losses || 0 };
  }

  patternLiveStats() {
    const rows = this._all(
      `SELECT pattern_id,
              SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) AS wins,
              SUM(CASE WHEN result = 'loss' THEN 1 ELSE 0 END) AS losses,
              COALESCE(SUM(profit), 0) AS pnl
         FROM trades WHERE status = 'closed' AND pattern_id IS NOT NULL GROUP BY pattern_id`
    );
    const out = {};
    for (const r of rows) out[r.pattern_id] = { wins: r.wins || 0, losses: r.losses || 0, pnl: Number(r.pnl) || 0 };
    return out;
  }

  // ---------- История свечей (для бэктеста) ----------
  saveCandles(pair, period, candles) {
    if (!Array.isArray(candles) || !candles.length) return;
    const stmt = this.db.prepare('INSERT OR REPLACE INTO candles(pair, period, time, open, high, low, close) VALUES (?,?,?,?,?,?,?)');
    try {
      this.db.exec('BEGIN');
      for (const c of candles) stmt.run([pair, period, c.time, c.open, c.high, c.low, c.close]);
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    } finally {
      stmt.free();
    }
    this.db.run(
      `DELETE FROM candles WHERE pair = ? AND period = ? AND time < COALESCE(
         (SELECT time FROM candles WHERE pair = ? AND period = ? ORDER BY time DESC LIMIT 1 OFFSET ?), -1)`,
      [pair, period, pair, period, MAX_CANDLES_PER_SERIES]
    );
    this.scheduleSave(5000);
  }

  candleSeries(period) {
    const pairs = this._all('SELECT DISTINCT pair FROM candles WHERE period = ?', [period]).map((r) => r.pair);
    return pairs.map((pair) => ({
      pair,
      candles: this._all('SELECT time, open, high, low, close FROM candles WHERE pair = ? AND period = ? ORDER BY time', [pair, period])
    }));
  }

  candleCounts() {
    return this._all('SELECT period, COUNT(DISTINCT pair) AS pairs, COUNT(*) AS candles FROM candles GROUP BY period');
  }
}

module.exports = { AppDatabase };
