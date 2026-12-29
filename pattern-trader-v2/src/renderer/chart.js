(function () {
  'use strict';

  /** Свечи Heikin Ashi — только для отображения; паттерны всегда сохраняются из настоящих свечей. */
  function heikinAshi(candles) {
    const out = [];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const close = (c.open + c.high + c.low + c.close) / 4;
      const open = i === 0 ? (c.open + c.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
      out.push({ time: c.time, open, close, high: Math.max(c.high, open, close), low: Math.min(c.low, open, close) });
    }
    return out;
  }

  const DEFAULT_VIEW = { type: 'candles', up: '#22c55e', down: '#ef4444', autoscroll: true, snap: false, timer: true };

  /** График свечей с выделением области и выбором свечи входа. Выделение хранится во времени свечей. */
  class PatternChart {
    constructor(container, overlay, view = {}) {
      this.container = container;
      this.overlay = overlay;
      this.candles = [];
      this.selection = null; // { fromTime, toTime, entryTime }
      this.mode = 'idle'; // idle | drag | entry
      this.onSelected = null;
      this.onEntry = null;
      const LWC = window.LightweightCharts;
      this.chart = LWC.createChart(container, {
        layout: { background: { type: 'solid', color: '#0d131f' }, textColor: '#cbd5e1' },
        grid: { vertLines: { color: 'rgba(36,48,71,.45)' }, horzLines: { color: 'rgba(36,48,71,.45)' } },
        crosshair: { mode: LWC.CrosshairMode.Normal },
        rightPriceScale: { borderColor: '#243047' },
        timeScale: { borderColor: '#243047', timeVisible: true, secondsVisible: true },
        localization: { timeFormatter: (t) => new Date(t * 1000).toLocaleTimeString('ru-RU') }
      });
      this.view = { ...DEFAULT_VIEW, ...view };
      this.series = null;
      this._createSeries();
      new ResizeObserver(() => {
        this.chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
        this.draw();
      }).observe(container);
      this.chart.timeScale().subscribeVisibleLogicalRangeChange(() => this.draw());
      this._bind();
    }

    _createSeries() {
      if (this.series) this.chart.removeSeries(this.series);
      const { type, up, down } = this.view;
      if (type === 'line') this.series = this.chart.addLineSeries({ color: up, lineWidth: 2 });
      else if (type === 'bars') this.series = this.chart.addBarSeries({ upColor: up, downColor: down, thinBars: false });
      else this.series = this.chart.addCandlestickSeries({ upColor: up, downColor: down, borderVisible: false, wickUpColor: up, wickDownColor: down });
      const LWC = window.LightweightCharts;
      this.chart.applyOptions({
        crosshair: { mode: this.view.snap ? LWC.CrosshairMode.Magnet : LWC.CrosshairMode.Normal },
        timeScale: { shiftVisibleRangeOnNewBar: Boolean(this.view.autoscroll) }
      });
    }

    /** Меняет вид графика: тип, цвета свечей, автопрокрутку и привязку курсора. */
    setView(patch) {
      this.view = { ...this.view, ...patch };
      this._createSeries();
      this.series.setData(this._display());
      this._markers();
      if (this.view.autoscroll) this.chart.timeScale().scrollToRealTime();
      this.draw();
    }

    _display() {
      if (this.view.type === 'line') return this.candles.map((c) => ({ time: c.time, value: c.close }));
      if (this.view.type === 'heikin') return heikinAshi(this.candles);
      return this.candles.map((c) => ({ ...c }));
    }

    setData(candles) {
      this.candles = (candles || []).map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
      this.series.setData(this._display());
      this._markers();
      this.draw();
    }

    update(candle) {
      if (!candle) return;
      const last = this.candles[this.candles.length - 1];
      if (last && candle.time < last.time) return;
      const bar = { time: candle.time, open: candle.open, high: candle.high, low: candle.low, close: candle.close };
      if (last && last.time === candle.time) Object.assign(last, bar);
      else this.candles.push(bar);
      if (this.view.type === 'line') this.series.update({ time: bar.time, value: bar.close });
      else if (this.view.type === 'heikin') {
        const tail = heikinAshi(this.candles.slice(-60));
        this.series.update(tail[tail.length - 1]);
      } else this.series.update({ ...bar });
      this.draw();
    }

    _indexOf(time) {
      return this.candles.findIndex((c) => c.time === time);
    }

    _logicalAt(clientX) {
      const rect = this.container.getBoundingClientRect();
      const logical = this.chart.timeScale().coordinateToLogical(clientX - rect.left);
      if (logical == null || !this.candles.length) return null;
      return Math.max(0, Math.min(this.candles.length - 1, Math.round(logical)));
    }

    startSelection() {
      this.clear();
      this.mode = 'drag';
      this.overlay.classList.add('active');
    }

    clear() {
      this.selection = null;
      this.mode = 'idle';
      this.overlay.classList.remove('active');
      this._markers();
      this.draw();
    }

    /** Свечи паттерна: от начала выделения до свечи входа включительно. */
    patternCandles() {
      if (!this.selection) return [];
      const a = this._indexOf(this.selection.fromTime);
      const b = this._indexOf(this.selection.entryTime ?? this.selection.toTime);
      if (a < 0 || b < 0) return [];
      return this.candles.slice(a, b + 1).map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }));
    }

    _bind() {
      let startIdx = null;
      this.overlay.addEventListener('mousedown', (e) => {
        if (this.mode !== 'drag') return;
        startIdx = this._logicalAt(e.clientX);
        if (startIdx == null) return;
        this.selection = { fromTime: this.candles[startIdx].time, toTime: this.candles[startIdx].time, entryTime: null };
        this.draw();
      });
      this.overlay.addEventListener('mousemove', (e) => {
        if (this.mode !== 'drag' || startIdx == null) return;
        const idx = this._logicalAt(e.clientX);
        if (idx == null) return;
        const [a, b] = [Math.min(startIdx, idx), Math.max(startIdx, idx)];
        this.selection = { fromTime: this.candles[a].time, toTime: this.candles[b].time, entryTime: null };
        this.draw();
      });
      this.overlay.addEventListener('mouseup', () => {
        if (this.mode !== 'drag' || startIdx == null) return;
        startIdx = null;
        this.mode = 'entry';
        if (this.onSelected) this.onSelected(this.selection);
      });
      this.overlay.addEventListener('click', (e) => {
        if (this.mode !== 'entry' || !this.selection) return;
        const idx = this._logicalAt(e.clientX);
        if (idx == null) return;
        const a = this._indexOf(this.selection.fromTime);
        const b = this._indexOf(this.selection.toTime);
        if (idx < a || idx > b) return;
        this.selection.entryTime = this.candles[idx].time;
        this.mode = 'idle';
        this.overlay.classList.remove('active');
        this._markers();
        this.draw();
        if (this.onEntry) this.onEntry(this.selection);
      });
    }

    _markers() {
      const t = this.selection?.entryTime;
      this.series.setMarkers(t && this._indexOf(t) >= 0 ? [{ time: t, position: 'aboveBar', color: '#f59e0b', shape: 'arrowDown', text: 'Вход' }] : []);
    }

    draw() {
      this.overlay.querySelectorAll('.sel-rect, .entry-line').forEach((n) => n.remove());
      if (!this.selection) return;
      const ts = this.chart.timeScale();
      const a = this._indexOf(this.selection.fromTime);
      const b = this._indexOf(this.selection.entryTime ?? this.selection.toTime);
      if (a < 0 || b < 0) return;
      const xa = ts.logicalToCoordinate(a);
      const xb = ts.logicalToCoordinate(b);
      if (xa == null || xb == null) return;
      const half = (ts.options().barSpacing || 6) / 2;
      const x1 = xa - half;
      const x2 = xb + half;
      if (x1 == null || x2 == null) return;
      const rect = document.createElement('div');
      rect.className = 'sel-rect';
      rect.style.left = `${Math.min(x1, x2)}px`;
      rect.style.width = `${Math.abs(x2 - x1)}px`;
      this.overlay.appendChild(rect);
      if (this.selection.entryTime) {
        const xe = x2;
        const line = document.createElement('div');
        line.className = 'entry-line';
        line.style.left = `${xe - 1}px`;
        this.overlay.appendChild(line);
      }
    }
  }

  window.PatternChart = PatternChart;
  window.PatternChart.DEFAULT_VIEW = DEFAULT_VIEW;
})();
