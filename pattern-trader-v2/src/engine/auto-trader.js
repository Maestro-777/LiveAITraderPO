'use strict';

const EventEmitter = require('events');
const { preparePattern, closedCandles, scoreLatest } = require('./matcher');
const { MoneyManager } = require('./money-manager');
const { checkRisk, backtestAllows } = require('./risk');
const { localDay } = require('./settings');

const STALE_GRACE_MS = 90 * 1000;

/**
 * Автоторговля: на каждой новой закрытой свече сравнивает последние свечи пары
 * с сохранёнными паттернами того же таймфрейма и открывает сделку по лучшему совпадению.
 */
class AutoTrader extends EventEmitter {
  constructor({ client, db, now = () => Date.now() }) {
    super();
    this.client = client;
    this.db = db;
    this.now = now;
    this.running = false;
    this.placing = false;
    this.patterns = [];
    this.seen = new Map();
    this.scanTimer = null;
    this.watchdogTimer = null;
    this.lastBuckets = new Map();
    this.mm = new MoneyManager(db.getSettings().money);
    this.mmDay = localDay();
    this.mmMode = db.getSettings().accountMode;
  }

  log(level, message) {
    this.emit('log', { level, message, time: new Date(this.now()).toLocaleTimeString('ru-RU') });
  }

  reloadPatterns() {
    this.patterns = this.db.listPatterns().filter((p) => p.enabled).map(preparePattern);
  }

  timeframes() {
    return [...new Set(this.patterns.map((p) => p.timeframe))];
  }

  state() {
    const s = this.db.getSettings();
    return {
      running: this.running,
      accountMode: s.accountMode,
      patterns: this.patterns.length,
      timeframes: this.timeframes(),
      money: this.mm.describe(),
      today: this.db.dayStats(s.accountMode),
      openTrades: this.db.openTrades(s.accountMode).length
    };
  }

  _syncMoney() {
    const s = this.db.getSettings();
    this.mm.setConfig(s.money);
    const day = localDay(this.now());
    if (day !== this.mmDay || s.accountMode !== this.mmMode) {
      this.mm.reset();
      this.mmDay = day;
      this.mmMode = s.accountMode;
    }
    return s;
  }

  start() {
    this.reloadPatterns();
    if (!this.patterns.length) return { ok: false, error: 'Нет включённых паттернов' };
    if (!this.client.authenticated) return { ok: false, error: 'Нет подключения к Pocket Option' };
    const s = this.db.getSettings();
    if (!s.scanPairs.length) return { ok: false, error: 'Выберите пары для анализа в настройках' };
    const stuck = this.db.openTrades(s.accountMode).filter((t) => t.status === 'pending');
    if (stuck.length) return { ok: false, error: 'Есть заявка без ответа брокера. Проверьте её в Pocket Option и переподключитесь.' };
    this.running = true;
    this.seen.clear();
    this.lastBuckets.clear();
    clearInterval(this.scanTimer);
    clearInterval(this.watchdogTimer);
    this.scanTimer = setInterval(() => this._scanTick(), 1000);
    this.watchdogTimer = setInterval(() => this._watchdog(), 5000);
    this._scanTick(true);
    this.log('info', `Автоторговля запущена: ${s.accountMode}, паттернов ${this.patterns.length}, таймфреймы ${this.timeframes().join(', ')} c, пар ${s.scanPairs.length}, сделки при выплате от ${s.minTradePayout}%`);
    this.emit('state', this.state());
    return { ok: true };
  }

  stop(reason = 'остановлено пользователем') {
    const was = this.running;
    this.running = false;
    clearInterval(this.scanTimer);
    clearInterval(this.watchdogTimer);
    this.scanTimer = null;
    this.watchdogTimer = null;
    if (was) this.log('warn', `Автоторговля остановлена: ${reason}`);
    this.emit('state', this.state());
  }

  scanPairs() {
    const s = this.db.getSettings();
    // Анализ идёт по всем выбранным парам, даже при низкой выплате: сделка просто не откроется, пока выплата не поднимется.
    return s.scanPairs.filter((sym) => this.client.assets.get(sym)?.active !== false);
  }

  /** Сразу после закрытия свечи каждого таймфрейма запрашивает историю по всем парам сканера. */
  _scanTick(force = false) {
    if (!this.running) return;
    const nowSec = this.now() / 1000;
    for (const tf of this.timeframes()) {
      const bucket = Math.floor(nowSec / tf);
      const sinceClose = nowSec - bucket * tf;
      if (!force && (this.lastBuckets.get(tf) === bucket || sinceClose < 1)) continue;
      this.lastBuckets.set(tf, bucket);
      for (const pair of this.scanPairs()) this.client.enqueueHistory(pair, tf);
    }
  }

  /** Вызывается при каждом обновлении свечей пары (история или новая свеча из тиков). */
  async onCandles(pair, period, candles) {
    if (!this.running || this.placing) return;
    const s = this._syncMoney();
    if (!s.scanPairs.includes(pair)) return;
    const nowSec = this.now() / 1000;
    const closed = closedCandles(candles, period, nowSec);
    const last = closed[closed.length - 1];
    if (!last) return;
    const age = nowSec - (last.time + period);
    if (age > s.maxSignalDelaySec) return;

    const key = `${pair}:${period}`;
    if (this.seen.get(key) === last.time) return;
    this.seen.set(key, last.time);

    const asset = this.client.assets.get(pair);
    if (!asset || !asset.active) return;

    let best = null;
    for (const p of this.patterns) {
      if (p.timeframe !== period) continue;
      const threshold = p.threshold ?? s.threshold;
      const score = scoreLatest(p, closed);
      if (score < threshold) continue;
      const bt = backtestAllows(p, s);
      if (!bt.ok) {
        this.log('info', `${pair}: «${p.name}» совпал на ${score}%, но пропущен — ${bt.reason}`);
        continue;
      }
      if (!best || score > best.score) best = { pattern: p, score };
    }
    if (!best) return;

    const payout = asset.payout || 0;
    if (payout < s.minTradePayout) {
      this.log('info', `${pair}: «${best.pattern.name}» совпал на ${best.score}%, но выплата ${payout}% ниже ${s.minTradePayout}% — сделка не открыта, анализ продолжается`);
      return;
    }

    const open = this.db.openTrades(s.accountMode);
    if (open.some((t) => t.pair === pair)) {
      this.log('info', `${pair}: совпадение «${best.pattern.name}» ${best.score}% пропущено — по паре уже есть сделка`);
      return;
    }
    const stake = this.mm.nextStake();
    const risk = checkRisk({ settings: s, today: this.db.dayStats(s.accountMode), openTrades: open, nextStake: stake, strategy: s.money.strategy });
    if (!risk.ok) {
      this.log('warn', `${pair}: совпадение «${best.pattern.name}» ${best.score}% пропущено — ${risk.reason}`);
      return;
    }
    await this._place({ pair, pattern: best.pattern, score: best.score, stake, settings: s });
  }

  async _place({ pair, pattern, score, stake, settings }) {
    this.placing = true;
    const trade = this.db.addTrade({
      patternId: pattern.id,
      patternName: pattern.name,
      pair,
      direction: pattern.direction,
      amount: stake,
      expiration: pattern.expiration,
      accountMode: settings.accountMode,
      score,
      status: 'pending'
    });
    this.log('info', `${pair}: «${pattern.name}» ${score}% → ${pattern.direction.toUpperCase()} ${stake} на ${pattern.expiration} c (${settings.accountMode})`);
    try {
      const res = await this.client.openOrder({
        asset: pair,
        action: pattern.direction,
        amount: stake,
        duration: pattern.expiration,
        patternId: pattern.id,
        patternName: pattern.name,
        matchScore: score
      });
      const deal = res.deal || {};
      this.db.updateTrade(trade.id, {
        broker_id: deal.id ? String(deal.id) : null,
        status: 'open',
        amount: deal.amount || stake,
        expires_at_ms: deal.expiresAtMs || this.now() + pattern.expiration * 1000
      });
      this.emit('trades');
    } catch (err) {
      const msg = err?.message || String(err);
      if (/Таймаут/i.test(msg)) {
        this.db.updateTrade(trade.id, { status: 'unknown', error: msg });
        this.stop('брокер не подтвердил заявку — проверьте её в Pocket Option');
      } else {
        this.db.updateTrade(trade.id, { status: 'failed', error: msg });
        this.log('error', `${pair}: заявка отклонена — ${msg}`);
      }
      this.emit('trades');
    } finally {
      this.placing = false;
      this.emit('state', this.state());
    }
  }

  /** Событие закрытия сделки от брокера. */
  onTradeClosed(deal) {
    if (!deal?.id) return;
    const t = this.db.findTradeByBrokerId(deal.id);
    if (!t || t.status === 'closed') return;
    const result = deal.resultStatus;
    if (result === 'unknown' || deal.netProfit == null) {
      this.db.updateTrade(t.id, { status: 'unknown', closed_at: new Date(this.now()).toISOString(), error: 'брокер не сообщил результат' });
      this.stop('результат сделки неизвестен — проверьте её в Pocket Option');
    } else {
      this.db.updateTrade(t.id, { status: 'closed', result, profit: deal.netProfit, closed_at: new Date(this.now()).toISOString() });
      this._syncMoney();
      this.mm.record(result, t.amount, deal.netProfit);
      this.log(result === 'win' ? 'success' : 'info', `${t.pair}: сделка закрыта — ${result === 'win' ? 'выигрыш' : result === 'loss' ? 'проигрыш' : 'возврат'} ${deal.netProfit.toFixed(2)}`);
    }
    this.emit('trades');
    this.emit('state', this.state());
  }

  /** Сделки без события закрытия помечаются как неизвестные, чтобы не блокировать торговлю навсегда. */
  _watchdog() {
    const s = this.db.getSettings();
    for (const t of this.db.openTrades(s.accountMode)) {
      if (t.status === 'open' && t.expires_at_ms && this.now() > t.expires_at_ms + STALE_GRACE_MS) {
        this.db.updateTrade(t.id, { status: 'unknown', error: 'нет события закрытия от брокера' });
        this.log('warn', `${t.pair}: брокер не прислал закрытие сделки #${t.id}; помечена как «неизвестно»`);
        this.stop('результат сделки неизвестен — проверьте её в Pocket Option');
        this.emit('trades');
      }
    }
  }
}

module.exports = { AutoTrader };
