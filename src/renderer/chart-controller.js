(function () {
  'use strict';

  function toHeikinAshi(candles) {
    if (!Array.isArray(candles) || !candles.length) return [];
    const out = [];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const haClose = (c.open + c.high + c.low + c.close) / 4;
      const haOpen = i === 0
        ? (c.open + c.close) / 2
        : (out[i - 1].open + out[i - 1].close) / 2;
      const haHigh = Math.max(c.high, haOpen, haClose);
      const haLow = Math.min(c.low, haOpen, haClose);
      out.push({
        time: c.time,
        open: haOpen,
        high: haHigh,
        low: haLow,
        close: haClose
      });
    }
    return out;
  }

  class ChartController {
    constructor({ container, overlay, onRegionSelected, onAutoScrollChange }) {
      this.container = container;
      this.overlay = overlay;
      this.onRegionSelected = onRegionSelected;
      this.onAutoScrollChange = onAutoScrollChange;
      this.autoScroll = true;
      this._pointerStart = null;
      this.candles = [];
      this.haCandles = [];
      this.chartType = 'candles'; // 'candles' | 'heikin_ashi' | 'bars' | 'line'
      this.selectionMode = false;
      this.dragStart = null;
      this.dragCurrent = null;
      this.chart = null;
      this.series = null;
      this.resizeObserver = null;
      this._resizeFrame = 0;
      this.minBarSpacing = 3;
      this.maxBarSpacing = 14;
      this.defaultBarSpacing = 7;

      this._initChart();
      this._bindOverlayEvents();
    }

    _initChart() {
      const LWC = window.LightweightCharts;
      this.chart = LWC.createChart(this.container, {
        layout: {
          background: { type: 'solid', color: '#0d131f' },
          textColor: '#cbd5e1'
        },
        grid: {
          vertLines: { color: 'rgba(36, 48, 71, 0.45)' },
          horzLines: { color: 'rgba(36, 48, 71, 0.45)' }
        },
        crosshair: {
          mode: LWC.CrosshairMode.Normal
        },
        rightPriceScale: {
          borderColor: '#243047',
          autoScale: true,
          scaleMargins: { top: 0.12, bottom: 0.12 }
        },
        timeScale: {
          borderColor: '#243047',
          timeVisible: true,
          secondsVisible: true,
          rightOffset: 4,
          barSpacing: this.defaultBarSpacing,
          minBarSpacing: this.minBarSpacing,
          fixLeftEdge: false,
          fixRightEdge: false,
          lockVisibleTimeRangeOnResize: true
        },
        // Allow horizontal history navigation by dragging the chart or using the wheel.
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: false
        },
        handleScale: {
          axisPressedMouseMove: false,
          mouseWheel: false,
          pinch: true
        }
      });

      this._createSeriesForType(this.chartType);

      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.container);
      this.resize();
    }

    _createSeriesForType(type) {
      if (this.series) {
        try { this.chart.removeSeries(this.series); } catch {}
        this.series = null;
      }

      if (type === 'line') {
        this.series = this.chart.addLineSeries({
          color: '#3b82f6',
          lineWidth: 2,
          priceLineVisible: true,
          lastValueVisible: true
        });
      } else if (type === 'bars') {
        this.series = this.chart.addBarSeries({
          upColor: '#10b981',
          downColor: '#ef4444',
          thinBars: false
        });
      } else {
        this.series = this.chart.addCandlestickSeries({
          upColor: '#10b981',
          downColor: '#ef4444',
          borderUpColor: '#10b981',
          borderDownColor: '#ef4444',
          wickUpColor: '#10b981',
          wickDownColor: '#ef4444'
        });
      }
    }

    _renderAllData() {
      if (!this.series) return;
      if (this.chartType === 'line') {
        this.series.setData(this.candles.map((c) => ({ time: c.time, value: c.close })));
      } else if (this.chartType === 'heikin_ashi') {
        this.haCandles = toHeikinAshi(this.candles);
        this.series.setData(this.haCandles);
      } else {
        this.series.setData(this.candles);
      }
      if (this.candles.length) {
        this.fitToViewport();
      }
    }

    setChartType(type) {
      const normalized = ['candles', 'heikin_ashi', 'bars', 'line'].includes(type) ? type : 'candles';
      if (this.chartType === normalized && this.series) return;
      this.chartType = normalized;
      this._createSeriesForType(normalized);
      this._renderAllData();
    }

    setAutoScroll(enabled, notify = true) {
      this.autoScroll = Boolean(enabled);
      if (this.autoScroll && this.chart) {
        this.chart.timeScale().scrollToRealTime();
      }
      if (notify && this.onAutoScrollChange) this.onAutoScrollChange(this.autoScroll);
    }

    _handleManualNavigation() {
      if (this.selectionMode || !this.autoScroll) return;
      this.setAutoScroll(false);
    }

    resize() {
      const w = this.container.clientWidth;
      const h = this.container.clientHeight;
      if (w > 0 && h > 0) {
        this.chart.applyOptions({ width: w, height: h });
        this.overlay.width = w;
        this.overlay.height = h;
        if (this._resizeFrame) cancelAnimationFrame(this._resizeFrame);
        this._resizeFrame = requestAnimationFrame(() => {
          this._resizeFrame = 0;
          this.fitToViewport();
        });
      }
    }

    fitToViewport(force = false) {
      if (!this.chart || !this.candles.length) return;
      const timeScale = this.chart.timeScale();
      const currentRange = timeScale.getVisibleLogicalRange();
      if (!force && !this.autoScroll && currentRange) {
        if (this.series) this.series.priceScale().applyOptions({ autoScale: true });
        return;
      }
      const width = Math.max(0, this.container.clientWidth - 76);
      if (!width) return;

      // Aim for a readable candle density and recalculate it whenever the chart
      // area changes size. The right edge remains anchored to the newest candle.
      const targetBars = Math.max(30, Math.min(180, Math.floor(width / this.defaultBarSpacing)));
      const lastIndex = this.candles.length - 1;
      const from = Math.max(0, lastIndex - targetBars + 1);
      const to = lastIndex + 4;

      timeScale.applyOptions({
        barSpacing: Math.max(this.minBarSpacing, Math.min(this.maxBarSpacing, width / targetBars)),
        rightOffset: 4,
        fixLeftEdge: false,
        fixRightEdge: false,
        lockVisibleTimeRangeOnResize: true
      });
      timeScale.setVisibleLogicalRange({ from, to });
      if (this.series) {
        this.series.priceScale().applyOptions({ autoScale: true });
      }
    }

    setCandles(candles) {
      this.candles = Array.isArray(candles) ? candles.map((c) => ({ ...c })) : [];
      this._renderAllData();
    }

    updateTick(candle, isNewCandle) {
      if (!candle || !this.series) return;
      const appended = isNewCandle || !this.candles.length || this.candles[this.candles.length - 1].time < candle.time;
      if (appended) {
        this.candles.push({ ...candle });
        if (this.candles.length > 800) this.candles.shift();
      } else {
        const last = this.candles[this.candles.length - 1];
        if (last && last.time === candle.time) {
          this.candles[this.candles.length - 1] = { ...candle };
        }
      }

      if (this.chartType === 'line') {
        this.series.update({ time: candle.time, value: candle.close });
      } else if (this.chartType === 'heikin_ashi') {
        const n = this.candles.length;
        const c = this.candles[n - 1];
        const prevHa = n >= 2 ? this.haCandles[n - 2] : null;
        const haClose = (c.open + c.high + c.low + c.close) / 4;
        const haOpen = prevHa ? (prevHa.open + prevHa.close) / 2 : (c.open + c.close) / 2;
        const haBar = {
          time: c.time,
          open: haOpen,
          high: Math.max(c.high, haOpen, haClose),
          low: Math.min(c.low, haOpen, haClose),
          close: haClose
        };
        if (this.haCandles.length === n) {
          this.haCandles[n - 1] = haBar;
        } else {
          this.haCandles = toHeikinAshi(this.candles);
        }
        this.series.update(haBar);
      } else {
        this.series.update(candle);
      }
      if (appended && this.autoScroll) this.chart.timeScale().scrollToRealTime();
    }

    setSelectionMode(enabled) {
      this.selectionMode = Boolean(enabled);
      this.dragStart = null;
      this.dragCurrent = null;
      this.overlay.classList.toggle('selecting', this.selectionMode);
      this._clearOverlay();
    }

    _clearOverlay() {
      const ctx = this.overlay.getContext('2d');
      ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    }

    _drawSelectionRect() {
      this._clearOverlay();
      if (!this.dragStart || !this.dragCurrent) return;
      const ctx = this.overlay.getContext('2d');
      const x1 = Math.min(this.dragStart.x, this.dragCurrent.x);
      const x2 = Math.max(this.dragStart.x, this.dragCurrent.x);
      const h = this.overlay.height;

      ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
      ctx.fillRect(x1, 0, x2 - x1, h);

      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(x1, 1, Math.max(1, x2 - x1), h - 2);
      ctx.setLineDash([]);

      const selected = this._extractCandlesInRange(x1, x2);
      ctx.fillStyle = '#fde68a';
      ctx.font = '600 12px Segoe UI, sans-serif';
      ctx.fillText(`Выбрано свечей: ${selected.length}`, x1 + 8, 20);
    }

    _extractCandlesInRange(x1, x2) {
      if (!this.candles.length) return [];
      const ts = this.chart.timeScale();
      const t1 = ts.coordinateToTime(Math.min(x1, x2));
      const t2 = ts.coordinateToTime(Math.max(x1, x2));

      if (t1 != null && t2 != null) {
        const minT = Math.min(Number(t1), Number(t2));
        const maxT = Math.max(Number(t1), Number(t2));
        return this.candles.filter((c) => c.time >= minT && c.time <= maxT);
      }

      const l1 = ts.coordinateToLogical(Math.min(x1, x2));
      const l2 = ts.coordinateToLogical(Math.max(x1, x2));
      if (l1 == null || l2 == null) return [];
      const startIdx = Math.max(0, Math.floor(Math.min(l1, l2)));
      const endIdx = Math.min(this.candles.length - 1, Math.ceil(Math.max(l1, l2)));
      if (endIdx < startIdx) return [];
      return this.candles.slice(startIdx, endIdx + 1);
    }

    _bindOverlayEvents() {
      this.container.addEventListener('pointerdown', (e) => {
        if (!this.selectionMode && e.button === 0) {
          this._pointerStart = { x: e.clientX, y: e.clientY };
        }
      });
      this.container.addEventListener('pointermove', (e) => {
        if (!this._pointerStart || this.selectionMode) return;
        const dx = Math.abs(e.clientX - this._pointerStart.x);
        const dy = Math.abs(e.clientY - this._pointerStart.y);
        if (dx > 4 || dy > 4) {
          this._pointerStart = null;
          this._handleManualNavigation();
        }
      });
      window.addEventListener('pointerup', () => { this._pointerStart = null; });
      this.container.addEventListener('wheel', () => this._handleManualNavigation(), { passive: true });

      const getPos = (e) => {
        const rect = this.overlay.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
      };

      this.overlay.addEventListener('mousedown', (e) => {
        if (!this.selectionMode || e.button !== 0) return;
        this.dragStart = getPos(e);
        this.dragCurrent = this.dragStart;
        this._drawSelectionRect();
      });

      this.overlay.addEventListener('mousemove', (e) => {
        if (!this.selectionMode || !this.dragStart) return;
        this.dragCurrent = getPos(e);
        this._drawSelectionRect();
      });

      window.addEventListener('mouseup', () => {
        if (!this.selectionMode || !this.dragStart || !this.dragCurrent) return;
        const x1 = Math.min(this.dragStart.x, this.dragCurrent.x);
        const x2 = Math.max(this.dragStart.x, this.dragCurrent.x);
        this.dragStart = null;
        this.dragCurrent = null;
        this._clearOverlay();

        if (x2 - x1 < 8) return;
        const selected = this._extractCandlesInRange(x1, x2);
        if (this.onRegionSelected) {
          this.onRegionSelected(selected);
        }
      });
    }
  }

  window.ChartController = ChartController;
})();
