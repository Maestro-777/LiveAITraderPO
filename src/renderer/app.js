(function () {
  'use strict';

  const api = window.pocketApp;
  let appState = null;
  let pendingSelectedCandles = [];

  const el = (id) => document.getElementById(id);

  const workspace = document.querySelector('.workspace');
  const layoutButtons = { left: el('btn-toggle-left'), right: el('btn-toggle-right') };

  function setPanelVisibility(side, visible) {
    const className = side === 'left' ? 'hide-left' : 'hide-right';
    workspace.classList.toggle(className, !visible);
    const button = layoutButtons[side];
    if (button) {
      button.setAttribute('aria-pressed', String(!visible));
      button.textContent = side === 'left'
        ? (visible ? '☰ Пары' : '☰ Показать пары')
        : (visible ? '⚙ Настройки' : '⚙ Показать настройки');
    }
    try { localStorage.setItem('ppt-panel-' + side, visible ? '1' : '0'); } catch {}
    window.requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  for (const side of ['left', 'right']) {
    let visible = true;
    try { visible = localStorage.getItem('ppt-panel-' + side) !== '0'; } catch {}
    setPanelVisibility(side, visible);
    layoutButtons[side]?.addEventListener('click', () => {
      setPanelVisibility(side, workspace.classList.contains(side === 'left' ? 'hide-left' : 'hide-right'));
    });
  }


  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderCandlesSvg(svgEl, candles, width, height) {
    if (!svgEl) return;
    svgEl.innerHTML = '';
    if (!Array.isArray(candles) || !candles.length) return;

    let min = Infinity;
    let max = -Infinity;
    for (const c of candles) {
      if (c.low < min) min = c.low;
      if (c.high > max) max = c.high;
    }
    const span = Math.max(1e-9, max - min);
    const padX = 8;
    const padY = 6;
    const innerW = width - padX * 2;
    const innerH = height - padY * 2;
    const step = innerW / candles.length;
    const bodyW = Math.max(2, step * 0.62);

    const yOf = (p) => padY + (1 - (p - min) / span) * innerH;

    let html = '';
    candles.forEach((c, i) => {
      const cx = padX + i * step + step / 2;
      const color = c.close >= c.open ? '#10b981' : '#ef4444';
      const yHigh = yOf(c.high);
      const yLow = yOf(c.low);
      const yOpen = yOf(c.open);
      const yClose = yOf(c.close);
      const top = Math.min(yOpen, yClose);
      const h = Math.max(1.5, Math.abs(yClose - yOpen));
      html += `<line x1="${cx.toFixed(1)}" y1="${yHigh.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yLow.toFixed(1)}" stroke="${color}" stroke-width="1.2"/>`;
      html += `<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${h.toFixed(1)}" fill="${color}" rx="1"/>`;
    });
    svgEl.innerHTML = html;
  }

  function formatMoney(v) {
    if (v == null || Number.isNaN(Number(v))) return '—';
    return `$${Number(v).toFixed(2)}`;
  }

  function formatMm(secTotal) {
    const s = Math.max(0, Math.floor(Number(secTotal) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function formatSignedMoney(v) {
    const n = Number(v || 0);
    const sign = n > 0 ? '+' : n < 0 ? '-' : '';
    return `${sign}$${Math.abs(n).toFixed(2)}`;
  }

  const chartCtrl = new window.ChartController({
    container: el('chart-container'),
    overlay: el('selection-overlay'),
    onAutoScrollChange: (enabled) => {
      const control = el('chk-chart-autoscroll');
      if (control) control.checked = enabled;
      try { localStorage.setItem('ppt-chart-autoscroll', enabled ? '1' : '0'); } catch {}
    },
    onRegionSelected: (candles) => {
      chartCtrl.setSelectionMode(false);
      el('btn-select-region').classList.remove('active');
      el('selection-banner').classList.add('hidden');
      if (!candles || candles.length < 3) {
        alert('Выделите область минимум из 3 свечей.');
        return;
      }
      pendingSelectedCandles = candles;
      openPatternModal(candles);
    }
  });

  function openPatternModal(candles) {
    const defaultExp = appState?.settings?.defaultExpiration || appState?.settings?.timeframe || 60;
    el('pat-name').value = '';
    el('pat-direction').value = 'call';
    el('pat-expiration').value = defaultExp;
    el('pat-threshold').value = 82;
    el('pat-timeframe').value = appState?.settings?.timeframe || 60;
    el('pat-note').value = '';
    el('pattern-preview-meta').textContent = `${candles.length} свечей • ${appState?.market?.activePair || ''}`;
    renderCandlesSvg(el('pattern-preview-svg'), candles, 320, 110);
    el('modal-pattern').classList.remove('hidden');
  }

  function closePatternModal() {
    el('modal-pattern').classList.add('hidden');
    pendingSelectedCandles = [];
  }

  function openAuthModal() {
    const a = appState?.authMasked || {};
    el('auth-uid').value = a.uid || '';
    el('auth-jwt').value = '';
    el('auth-session').value = '';
    el('auth-demo-ws').value = a.demoSocketUrl || 'wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket';
    el('auth-real-ws').value = a.realSocketUrl || 'wss://api-eu.po.market/socket.io/?EIO=4&transport=websocket';
    el('modal-auth').classList.remove('hidden');
  }

  function closeAuthModal() {
    el('modal-auth').classList.add('hidden');
  }

  function classifyAssetCategory(asset) {
    const rawType = String(asset.type || asset.category || '').toLowerCase();
    const symbol = String(asset.symbol || '').toUpperCase().replace(/\\s+/g, '');
    const label = String(asset.label || '').toLowerCase();
    const typeText = rawType + ' ' + label;

    if (/crypto|cryptocurrency|крипт|digital.?asset|coin|token/.test(typeText)) return 'crypto';
    if (/stock|share|equity|акци|shares/.test(typeText)) return 'stocks';
    if (/commodit|metal|energy|сырь|металл|oil|gas/.test(typeText)) return 'commodities';
    if (/index|indices|индекс/.test(typeText)) return 'indices';
    if (/forex|currency|currencies|валют|fx/.test(typeText)) return 'forex';

    if (/^(BTC|ETH|LTC|XRP|BCH|ADA|SOL|DOGE|DOT|BNB|TRX|AVAX|LINK|MATIC|TON|SHIB|XLM|ETC|EOS|NEAR|APT|ARB|OP|ATOM|FIL|UNI|AAVE|SUI|PEPE)(USD|USDT|EUR|GBP|JPY)?(_OTC)?$/.test(symbol)) return 'crypto';
    if (/^(XAU|XAG|GOLD|SILVER|OIL|BRENT|WTI|NGAS|NATGAS)(USD)?(_OTC)?$/.test(symbol)) return 'commodities';
    if (/^(US30|US100|US500|NAS100|SPX500|DJI|DAX|GER40|UK100|FRA40|JP225|HK50|AUS200|EU50|STOXX50)((_OTC)?)$/.test(symbol)) return 'indices';
    if (/^[A-Z]{6}(_OTC)?$/.test(symbol)) return 'forex';
    return 'other';
  }

  function assetCategoryLabel(category) {
    return ({
      forex: 'Валюты',
      crypto: 'Крипто',
      stocks: 'Акции',
      commodities: 'Сырьё',
      indices: 'Индексы',
      other: 'Другое'
    })[category] || 'Другое';
  }

  let payoutSortDescending = true;

  function renderScanner(scanList) {
    const container = el('scanner-list');
    const query = (el('input-pair-search').value || '').trim().toLowerCase();
    const category = el('select-asset-category')?.value || 'all';
    const assets = appState?.assets || [];
    const scanBySym = new Map((scanList || []).map((s) => [s.symbol, s]));
    const activePair = appState?.market?.activePair;

    const merged = assets.map((a) => {
      const scan = scanBySym.get(a.symbol);
      return {
        symbol: a.symbol,
        label: a.label || a.symbol,
        type: a.type || a.category || '',
        category: classifyAssetCategory(a),
        payout: Number(a.payout ?? scan?.payout) || 0,
        active: a.active !== false,
        bestScore: scan?.bestScore || 0,
        bestPatternName: scan?.bestPatternName || null,
        direction: scan?.direction || null,
        matched: scan?.matched || false
      };
    });

    for (const s of (scanList || [])) {
      if (!merged.some((m) => m.symbol === s.symbol)) {
        merged.push({
          symbol: s.symbol,
          label: s.label || s.symbol,
          type: s.type || '',
          category: classifyAssetCategory(s),
          payout: Number(s.payout) || 0,
          active: true,
          bestScore: s.bestScore || 0,
          bestPatternName: s.bestPatternName,
          direction: s.direction,
          matched: s.matched
        });
      }
    }

    const filtered = merged.filter((m) =>
      (category === 'all' || m.category === category) &&
      (!query || m.symbol.toLowerCase().includes(query) || m.label.toLowerCase().includes(query))
    );
    filtered.sort((a, b) => {
      const diff = (Number(b.payout) || 0) - (Number(a.payout) || 0);
      if (diff !== 0) return payoutSortDescending ? diff : -diff;
      return a.label.localeCompare(b.label, 'ru');
    });

    el('lbl-assets-count').textContent = filtered.length;
    if (!filtered.length) {
      container.innerHTML = '<div class="empty-hint">По выбранным фильтрам инструменты не найдены.</div>';
      return;
    }

    container.innerHTML = filtered.slice(0, 250).map((item) => {
      const isAct = item.symbol === activePair ? 'active' : '';
      const scoreClass = item.matched || item.bestScore >= 75 ? 'hot' : '';
      const matchText = item.bestPatternName
        ? `${item.bestPatternName} (${item.direction?.toUpperCase() || ''})`
        : 'Нет совпадений';
      const scoreText = item.bestScore ? `${item.bestScore}%` : '—';
      const payoutText = item.payout > 0 ? `${item.payout}%` : '—';
      return `
        <div class="pair-row ${isAct}" data-symbol="${escapeHtml(item.symbol)}" title="${escapeHtml(item.label)}">
          <div class="pair-name"><span class="pair-category">${assetCategoryLabel(item.category)}</span>${escapeHtml(item.label)}</div>
          <div class="pair-payout">${payoutText}</div>
          <div class="pair-match">${escapeHtml(matchText)}</div>
          <div class="pair-score ${scoreClass}">${scoreText}</div>
        </div>
      `;
    }).join('');
  }
  function renderPatterns(patterns) {
    const container = el('patterns-list');
    el('lbl-patterns-count').textContent = patterns.length;
    if (!patterns.length) {
      container.innerHTML = '<div class="empty-hint">Выделите область на графике кнопкой «Выделить область графика», чтобы сохранить первый паттерн.</div>';
      return;
    }

    container.innerHTML = patterns.map((p) => {
      const dirCls = p.direction === 'put' ? 'dir-put' : 'dir-call';
      const dirLbl = p.direction === 'put' ? 'PUT ▼' : 'CALL ▲';
      return `
        <div class="pattern-card" data-id="${escapeHtml(p.id)}">
          <div class="pattern-top">
            <span class="pattern-title">${escapeHtml(p.name)}</span>
            <span class="dir-badge ${dirCls}">${dirLbl}</span>
          </div>
          <svg class="pattern-mini-svg" id="pat-svg-${escapeHtml(p.id)}" viewBox="0 0 260 44"></svg>
          <div class="pattern-meta">
            <span>${p.candlesCount} свечей • Порог ${p.threshold}% • Exp ${p.expiration}с</span>
            <span>${escapeHtml(p.sourceSymbol || '')}</span>
          </div>
          <div class="pattern-top">
            <label class="checkbox-label">
              <input type="checkbox" class="pat-toggle" data-id="${escapeHtml(p.id)}" ${p.enabled !== false ? 'checked' : ''} />
              <span>Активен</span>
            </label>
            <button class="btn btn-danger-ghost btn-xs pat-del" data-id="${escapeHtml(p.id)}">Удалить</button>
          </div>
        </div>
      `;
    }).join('');

    for (const p of patterns) {
      renderCandlesSvg(el(`pat-svg-${p.id}`), p.previewCandles || [], 260, 44);
    }
  }

  function renderDeals(stats) {
    const open = stats?.openDeals || [];
    const closed = stats?.recentClosed || [];
    const all = [...open, ...closed];
    el('lbl-deals-count').textContent = all.length;

    const tbody = el('deals-tbody');
    if (!all.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-hint">Сделок пока нет</td></tr>';
      return;
    }

    tbody.innerHTML = all.slice(0, 60).map((d) => {
      const t = (d.closedAt || d.openedAt || '').slice(11, 19) || '—';
      const dir = d.action === 'put' ? '<span class="neg">PUT ▼</span>' : '<span class="pos">CALL ▲</span>';
      let statusHtml = '<span style="color:#93c5fd">Открыта</span>';
      if (d.status === 'open' && d.expiresAtMs) {
        const remSec = Math.max(0, Math.ceil((d.expiresAtMs - Date.now()) / 1000));
        statusHtml = `<span style="color:#fcd34d" data-deal-exp="${d.expiresAtMs}">⏱ ${formatMm(remSec)}</span>`;
      }
      if (d.status === 'closed') {
        const pnl = Number(d.netProfit ?? d.profit ?? 0);
        const cls = pnl > 0 ? 'pos' : pnl < 0 ? 'neg' : '';
        statusHtml = `<span class="${cls}">${formatSignedMoney(pnl)}</span>`;
      }
      return `
        <tr>
          <td>${escapeHtml(t)}</td>
          <td>${escapeHtml(d.asset || '—')}</td>
          <td>${escapeHtml(d.accountMode || 'DEMO')}</td>
          <td>${dir}</td>
          <td>$${Number(d.amount || 0).toFixed(2)}</td>
          <td>${d.patternName ? `${escapeHtml(d.patternName)} (${d.matchScore || ''}%)` : 'Ручная'}</td>
          <td>${statusHtml}</td>
        </tr>
      `;
    }).join('');
  }

  function renderLogs(logs) {
    const list = el('log-list');
    list.innerHTML = (logs || []).map((l) => `
      <div class="log-item ${escapeHtml(l.level || 'info')}">[${escapeHtml(l.time)}] ${escapeHtml(l.message)}</div>
    `).join('');
  }

  function applyState(state) {
    appState = state;
    const s = state.settings || {};

    // Connection pills
    el('pill-partners').classList.toggle('online', Boolean(state.partners?.authenticated));
    el('pill-market').classList.toggle('online', Boolean(state.market?.authenticated));

    // Mode & Balances
    const mode = s.accountMode || 'DEMO';
    el('btn-mode-demo').classList.toggle('active', mode === 'DEMO');
    el('btn-mode-real').classList.toggle('active', mode === 'REAL');
    el('lbl-active-mode').textContent = mode;

    const demoBal = state.balances?.demo;
    const realBal = state.balances?.real;
    el('lbl-bal-demo').textContent = formatMoney(demoBal);
    el('lbl-bal-real').textContent = formatMoney(realBal);
    el('lbl-balance').textContent = formatMoney(mode === 'REAL' ? realBal : demoBal);

    // Statistics
    const today = state.stats?.today || {};
    const all = state.stats?.allTime || {};
    const tPnl = el('stat-today-pnl');
    tPnl.textContent = formatSignedMoney(today.netProfit || 0);
    tPnl.className = `stat-v ${(today.netProfit || 0) >= 0 ? 'pos' : 'neg'}`;
    el('stat-today-wl').textContent = `${today.wins || 0} / ${today.losses || 0}`;
    el('stat-all-wr').textContent = `${all.winRate || 0}%`;
    const aPnl = el('stat-all-pnl');
    aPnl.textContent = formatSignedMoney(all.netProfit || 0);
    aPnl.className = `stat-v ${(all.netProfit || 0) >= 0 ? 'pos' : 'neg'}`;

    // Active pair & payout
    const activeSym = state.market?.activePair || '—';
    el('lbl-active-pair').textContent = activeSym;
    const activeInfo = (state.assets || []).find((a) => a.symbol === activeSym);
    el('lbl-active-payout').textContent = activeInfo?.payout ? `${activeInfo.payout}%` : '—';
    el('select-timeframe').value = String(s.timeframe || 60);
    el('select-chart-type').value = s.chartType || 'candles';
    chartCtrl.setChartType(s.chartType || 'candles');
    el('select-expiration').value = String(s.defaultExpiration || 60);

    // Money Management UI
    const mm = state.moneyManager || {};
    const mmStrat = s.mmStrategy || mm.strategy || 'fixed';
    el('select-mm-strategy').value = mmStrat;
    if (document.activeElement !== el('inp-mm-mult')) el('inp-mm-mult').value = s.mmMultiplier ?? mm.multiplier ?? 2.1;
    if (document.activeElement !== el('inp-mm-steps')) el('inp-mm-steps').value = s.mmMaxSteps ?? mm.maxSteps ?? 4;

    const showMult = mmStrat === 'martingale' || mmStrat === 'anti_martingale';
    const showSteps = mmStrat !== 'fixed';
    el('mm-mult-wrap').classList.toggle('hidden', !showMult);
    el('mm-steps-wrap').classList.toggle('hidden', !showSteps);
    el('mm-params-grid').classList.toggle('hidden', !showMult && !showSteps);

    el('lbl-mm-step').textContent = mmStrat === 'fixed' ? 'Фикс.' : `${mm.step ?? 0} / ${mm.maxSteps ?? s.mmMaxSteps ?? 4}`;
    el('lbl-mm-next').textContent = formatMoney(mm.nextAmount ?? s.amount ?? 1);
    el('lbl-mm-desc').textContent = mm.description || '';
    const seq = Array.isArray(mm.previewSequence) ? mm.previewSequence : [];
    el('lbl-mm-seq').textContent = seq.length > 1
      ? `Цепочка: ${seq.map((v) => '$' + v).join(' → ')}`
      : `Ставка на каждую сделку: $${seq[0] ?? s.amount ?? 1}`;

    // Autotrade controls
    const running = Boolean(s.autoTradeEnabled);
    const btnAuto = el('btn-autotrade-toggle');
    btnAuto.textContent = running ? 'ОСТАНОВИТЬ' : 'ЗАПУСТИТЬ';
    btnAuto.classList.toggle('running', running);
    el('lbl-autotrade-status').textContent = running ? `Активна (${mode})` : 'Остановлена';

    el('real-confirm-row').classList.toggle('hidden', mode !== 'REAL');
    el('chk-real-confirm').checked = Boolean(s.realTradingConfirmed);

    if (document.activeElement !== el('inp-amount')) el('inp-amount').value = s.amount ?? 1;
    if (document.activeElement !== el('inp-min-payout')) el('inp-min-payout').value = s.minPayout ?? 75;
    if (document.activeElement !== el('inp-max-open')) el('inp-max-open').value = s.maxOpenDeals ?? 3;
    if (document.activeElement !== el('inp-cooldown')) el('inp-cooldown').value = s.cooldownSec ?? 60;
    if (document.activeElement !== el('inp-stop-loss')) el('inp-stop-loss').value = s.dailyStopLoss ?? 20;
    if (document.activeElement !== el('inp-take-profit')) el('inp-take-profit').value = s.dailyTakeProfit ?? 50;

    el('chk-closed-only').checked = s.matchOnClosedOnly !== false;
    el('chk-time-stretch').checked = s.allowTimeStretch !== false;
    el('chk-scanner').checked = s.scannerEnabled !== false;
    el('select-route').value = s.executionRoute || 'auto';

    el('btn-sim-toggle').textContent = state.simulationActive ? 'Стоп симуляции' : 'Тестовый график';

    renderScanner(state.scanResults);
    renderPatterns(state.patterns || []);
    renderDeals(state.stats);
    renderLogs(state.logs);
  }

  // Event bindings
  el('btn-auth-modal').addEventListener('click', openAuthModal);
  el('btn-close-auth-modal').addEventListener('click', closeAuthModal);
  el('btn-capture-login').addEventListener('click', () => api.openAuthCapture());
  el('btn-modal-capture-login').addEventListener('click', () => {
    closeAuthModal();
    api.openAuthCapture();
  });

  el('btn-save-and-connect').addEventListener('click', async () => {
    await api.saveAuth({
      uid: el('auth-uid').value,
      accessToken: el('auth-jwt').value,
      session: el('auth-session').value,
      demoSocketUrl: el('auth-demo-ws').value,
      realSocketUrl: el('auth-real-ws').value
    });
    closeAuthModal();
    await api.connect();
  });

  el('btn-disconnect').addEventListener('click', async () => {
    await api.disconnect();
    closeAuthModal();
  });

  el('btn-clear-auth').addEventListener('click', async () => {
    await api.clearAuth();
    closeAuthModal();
  });

  el('btn-mode-demo').addEventListener('click', () => api.updateSettings({ accountMode: 'DEMO', autoTradeEnabled: false }));
  el('btn-mode-real').addEventListener('click', () => api.updateSettings({ accountMode: 'REAL', autoTradeEnabled: false }));
  el('chk-real-confirm').addEventListener('change', (e) => api.updateSettings({ realTradingConfirmed: e.target.checked }));

  el('select-timeframe').addEventListener('change', async (e) => {
    const tf = Number(e.target.value);
    await api.updateSettings({ timeframe: tf });
    updateTimers();
  });

  el('select-chart-type').addEventListener('change', async (e) => {
    const chartType = e.target.value;
    chartCtrl.setChartType(chartType);
    await api.updateSettings({ chartType });
  });

  el('select-expiration').addEventListener('change', async (e) => {
    await api.updateSettings({ defaultExpiration: Number(e.target.value) });
    updateTimers();
  });

  document.querySelectorAll('.quick-bet').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.dataset.val) || 1;
      el('inp-amount').value = val;
      api.updateSettings({ amount: val });
    });
  });

  el('select-mm-strategy').addEventListener('change', (e) => {
    api.updateSettings({ mmStrategy: e.target.value });
  });
  el('inp-mm-mult').addEventListener('change', (e) => {
    api.updateSettings({ mmMultiplier: Number(e.target.value) });
  });
  el('inp-mm-steps').addEventListener('change', (e) => {
    api.updateSettings({ mmMaxSteps: Number(e.target.value) });
  });
  el('btn-reset-mm').addEventListener('click', () => {
    api.resetMoneyManager();
  });

  el('input-pair-search').addEventListener('input', () => {
    if (appState) renderScanner(appState.scanResults);
  });

  el('select-asset-category').addEventListener('change', () => {
    if (appState) renderScanner(appState.scanResults);
  });

  el('btn-sort-payout').addEventListener('click', () => {
    payoutSortDescending = !payoutSortDescending;
    el('btn-sort-payout').textContent = payoutSortDescending ? 'Выплата: ↓' : 'Выплата: ↑';
    el('btn-sort-payout').title = payoutSortDescending
      ? 'Сначала высокая выплата'
      : 'Сначала низкая выплата';
    if (appState) renderScanner(appState.scanResults);
  });

  el('scanner-list').addEventListener('click', async (e) => {
    const row = e.target.closest('.pair-row');
    if (!row) return;
    const symbol = row.dataset.symbol;
    if (!symbol) return;
    const tf = Number(el('select-timeframe').value) || 60;
    await api.selectPair(symbol, tf);
  });

  let savedChartAutoScroll = true;
  try { savedChartAutoScroll = localStorage.getItem('ppt-chart-autoscroll') !== '0'; } catch {}
  chartCtrl.setAutoScroll(savedChartAutoScroll, false);
  el('chk-chart-autoscroll').checked = savedChartAutoScroll;
  el('chk-chart-autoscroll').addEventListener('change', (e) => {
    chartCtrl.setAutoScroll(e.target.checked);
  });

  el('btn-select-region').addEventListener('click', () => {
    const next = !chartCtrl.selectionMode;
    chartCtrl.setSelectionMode(next);
    el('btn-select-region').classList.toggle('active', next);
    el('selection-banner').classList.toggle('hidden', !next);
  });

  el('btn-cancel-selection').addEventListener('click', () => {
    chartCtrl.setSelectionMode(false);
    el('btn-select-region').classList.remove('active');
    el('selection-banner').classList.add('hidden');
  });

  el('btn-close-pattern-modal').addEventListener('click', closePatternModal);
  el('btn-cancel-pattern-modal').addEventListener('click', closePatternModal);
  el('btn-confirm-save-pattern').addEventListener('click', async () => {
    if (!pendingSelectedCandles.length) return;
    await api.savePattern({
      name: el('pat-name').value || `Паттерн ${new Date().toLocaleTimeString('ru-RU')}`,
      direction: el('pat-direction').value,
      expiration: Number(el('pat-expiration').value) || 60,
      threshold: Number(el('pat-threshold').value) || 82,
      timeframe: Number(el('pat-timeframe').value) || 60,
      sourceSymbol: appState?.market?.activePair || '',
      note: el('pat-note').value,
      candles: pendingSelectedCandles
    });
    closePatternModal();
  });

  el('patterns-list').addEventListener('change', (e) => {
    if (e.target.classList.contains('pat-toggle')) {
      api.updatePattern(e.target.dataset.id, { enabled: e.target.checked });
    }
  });
  el('patterns-list').addEventListener('click', (e) => {
    if (e.target.classList.contains('pat-del')) {
      api.deletePattern(e.target.dataset.id);
    }
  });

  el('btn-export-patterns').addEventListener('click', () => api.exportPatterns());
  el('btn-import-patterns').addEventListener('click', async () => {
    try {
      const result = await api.importPatterns();
      if (result?.canceled) return;
      if (!result?.ok) {
        alert(result?.error || 'Не удалось импортировать базу паттернов.');
        return;
      }
      const details = [
        `Добавлено: ${result.added || 0}`,
        `Дубликатов: ${result.duplicates || 0}`,
        `Пропущено некорректных: ${result.invalid || 0}`
      ].join('\n');
      alert(`Импорт завершён.\n${details}`);
    } catch (err) {
      alert(err.message || String(err));
    }
  });

  el('btn-autotrade-toggle').addEventListener('click', () => {
    const running = Boolean(appState?.settings?.autoTradeEnabled);
    api.updateSettings({ autoTradeEnabled: !running });
  });

  const bindNumericSetting = (id, key) => {
    el(id).addEventListener('change', (e) => {
      api.updateSettings({ [key]: Number(e.target.value) });
    });
  };
  bindNumericSetting('inp-amount', 'amount');
  bindNumericSetting('inp-min-payout', 'minPayout');
  bindNumericSetting('inp-max-open', 'maxOpenDeals');
  bindNumericSetting('inp-cooldown', 'cooldownSec');
  bindNumericSetting('inp-stop-loss', 'dailyStopLoss');
  bindNumericSetting('inp-take-profit', 'dailyTakeProfit');

  el('chk-closed-only').addEventListener('change', (e) => api.updateSettings({ matchOnClosedOnly: e.target.checked }));
  el('chk-time-stretch').addEventListener('change', (e) => api.updateSettings({ allowTimeStretch: e.target.checked }));
  el('chk-scanner').addEventListener('change', (e) => api.updateSettings({ scannerEnabled: e.target.checked }));
  el('select-route').addEventListener('change', (e) => api.updateSettings({ executionRoute: e.target.value }));

  el('btn-sim-toggle').addEventListener('click', () => {
    if (appState?.simulationActive) api.stopSimulation();
    else api.startSimulation();
  });

  const triggerManual = async (action) => {
    const asset = appState?.market?.activePair;
    if (!asset || asset.includes('[SIM]')) {
      alert('Выберите реальную пару Pocket Option для открытия сделки.');
      return;
    }
    try {
      const stake = appState?.moneyManager?.nextAmount ?? (Number(el('inp-amount').value) || 1);
      const duration = Number(el('select-expiration').value) || Number(el('select-timeframe').value) || 60;
      await api.manualTrade({
        asset,
        action,
        amount: stake,
        duration
      });
    } catch (err) {
      alert(err.message || String(err));
    }
  };
  el('btn-manual-call').addEventListener('click', () => triggerManual('call'));
  el('btn-manual-put').addEventListener('click', () => triggerManual('put'));

  el('btn-clear-trades').addEventListener('click', () => api.clearTrades());

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      el('tab-deals').classList.toggle('hidden', tab !== 'deals');
      el('tab-logs').classList.toggle('hidden', tab !== 'logs');
    });
  });

  // Main process streams
  api.onState(applyState);
  api.onChartData(({ symbol, candles }) => {
    el('lbl-active-pair').textContent = symbol || '—';
    chartCtrl.setCandles(candles);
  });
  api.onChartTick(({ candle, isNewCandle }) => {
    chartCtrl.updateTick(candle, isNewCandle);
  });
  api.onScanUpdate((scanResults) => {
    if (appState) appState.scanResults = scanResults;
    renderScanner(scanResults);
  });
  api.onLog((entry) => {
    if (!appState) return;
    appState.logs = [entry, ...(appState.logs || [])].slice(0, 80);
    renderLogs(appState.logs);
  });

  // Live countdown timers (candle close & trade expiration)
  function updateTimers() {
    const nowSec = Math.floor(Date.now() / 1000);
    const tf = Number(appState?.settings?.timeframe || el('select-timeframe').value || 60);
    const candleRem = tf - (nowSec % tf);
    el('timer-candle').textContent = formatMm(candleRem);

    const openDeals = (appState?.stats?.openDeals || []).filter((d) => d.expiresAtMs && d.expiresAtMs > Date.now() - 2000);
    const expBox = el('timer-exp-box');
    if (openDeals.length) {
      const nearest = Math.min(...openDeals.map((d) => d.expiresAtMs));
      const rem = Math.max(0, Math.ceil((nearest - Date.now()) / 1000));
      expBox.classList.add('active-deal');
      el('timer-expiration').textContent = formatMm(rem);
    } else {
      expBox.classList.remove('active-deal');
      const defExp = Number(appState?.settings?.defaultExpiration || el('select-expiration').value || 60);
      el('timer-expiration').textContent = formatMm(defExp);
    }

    document.querySelectorAll('[data-deal-exp]').forEach((node) => {
      const expMs = Number(node.getAttribute('data-deal-exp'));
      const rem = Math.max(0, Math.ceil((expMs - Date.now()) / 1000));
      node.textContent = `⏱ ${formatMm(rem)}`;
    });
  }

  setInterval(updateTimers, 500);

  // Init
  api.getState().then((state) => {
    applyState(state);
    updateTimers();
    if (state.market?.activePair) {
      api.getChartCandles(state.market.activePair, state.settings?.timeframe || 60).then((res) => {
        if (res?.candles?.length) chartCtrl.setCandles(res.candles);
      });
    }
  });
})();
