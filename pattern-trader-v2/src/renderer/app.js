(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TIMEFRAMES = [[5, 'S5'], [10, 'S10'], [15, 'S15'], [30, 'S30'], [60, 'M1'], [120, 'M2'], [180, 'M3'], [300, 'M5'], [600, 'M10'], [900, 'M15'], [1800, 'M30'], [3600, 'H1'], [14400, 'H4'], [86400, 'D1']];
  const store = {
    get(key, fallback) { try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} }
  };
  const STRATEGY_HELP = {
    fixed: 'Каждая сделка на базовую сумму.',
    martingale: 'После проигрыша ставка умножается на множитель, после выигрыша — сброс. После «Макс. шагов» проигрышей подряд — сброс к базе.',
    anti_martingale: 'После выигрыша ставка умножается на множитель, после проигрыша — сброс. После «Макс. шагов» выигрышей подряд — сброс.',
    parlay: 'После выигрыша следующая ставка = прошлая ставка + прибыль. После «Макс. шагов» выигрышей подряд или проигрыша — сброс.',
    fibonacci: 'Ставка = база × число Фибоначчи (1, 1, 2, 3, 5, 8…). Проигрыш — шаг вперёд, выигрыш — два шага назад.'
  };
  const fmtExp = (s) => (s % 3600 === 0 ? `${s / 3600} ч` : s % 60 === 0 ? `${s / 60} мин` : `${s} сек`);
  const fmtTf = (s) => (TIMEFRAMES.find((t) => t[0] === s) || [s, `${s} c`])[1];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const state = { assets: [], pair: null, timeframe: Number(store.get('pt.tf', 60)) || 60, status: {}, settings: null, patterns: [], auto: {}, direction: 'call', auth: null };
  const chart = new window.PatternChart($('chart'), $('overlay'), store.get('pt.view', {}));

  function toast(msg, isError = false) {
    const t = $('toast');
    t.textContent = msg;
    t.className = `toast${isError ? ' error' : ''}`;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add('hidden'), 4500);
  }

  // ---------- Вкладки ----------
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab-page').forEach((p) => p.classList.toggle('active', p.id === `tab-${b.dataset.tab}`));
    if (b.dataset.tab === 'trades') loadTrades();
  }));

  // ---------- Шапка ----------
  function renderHeader() {
    const s = state.status;
    $('connDot').className = `dot ${s.authenticated ? 'on' : s.connected ? 'wait' : ''}`;
    $('connText').textContent = s.authenticated ? `Подключено · ${s.accountMode === 'REAL' ? 'РЕАЛЬНЫЙ' : 'ДЕМО'}` : s.connected ? 'Авторизация…' : (s.lastError ? `Нет связи: ${s.lastError}` : 'Не подключено');
    const bal = s.accountMode === 'REAL' ? s.balances?.real : s.balances?.demo;
    $('balanceText').innerHTML = bal != null ? `Баланс: <b>${Number(bal).toFixed(2)}</b>` : '—';
    $('loginBtn').textContent = state.auth ? `UID ${state.auth.uid} · Выйти` : 'Войти в Pocket Option';
    $('connectBtn').textContent = s.connected ? 'Отключить' : 'Подключить';
    $('accountSelect').value = s.accountMode || 'DEMO';
    $('accountSelect').disabled = Boolean(s.connected);
    const running = state.auto?.running;
    $('autoBtn').disabled = !s.authenticated;
    $('autoBtn').textContent = running ? 'Остановить автоторговлю' : 'Запустить автоторговлю';
    $('autoBtn').className = `btn ${running ? 'danger' : 'primary'}`;
  }

  $('loginBtn').addEventListener('click', async () => {
    if (state.auth) {
      if (!confirm('Выйти из аккаунта Pocket Option? Сохранённая сессия будет удалена.')) return;
      await window.api.logout();
      state.auth = null;
      renderHeader();
    } else {
      await window.api.login();
      toast('Войдите в Pocket Option в открывшемся окне. После входа сессия сохранится автоматически.');
    }
  });

  $('connectBtn').addEventListener('click', async () => {
    if (state.status.connected) { await window.api.disconnect(); return; }
    const res = await window.api.connect($('accountSelect').value);
    if (!res.ok) toast(res.error, true);
  });

  $('autoBtn').addEventListener('click', async () => {
    const res = state.auto?.running ? await window.api.stopAuto() : await window.api.startAuto();
    if (!res.ok) toast(res.error, true);
  });

  // ---------- Пары и график ----------
  function renderPairs() {
    const cur = state.assets.find((a) => a.symbol === state.pair);
    $('pairName').textContent = cur ? (cur.label || cur.symbol) : (state.pair || 'Выберите пару');
    $('pairPayout').textContent = cur ? `+${cur.payout || 0}%` : '';
    $('tfLabel').textContent = fmtTf(state.timeframe);
    if (!$('assetModal').classList.contains('hidden')) renderAssets();
    renderScan();
  }

  async function selectPair(pair, tf) {
    state.pair = pair;
    state.timeframe = Number(tf);
    store.set('pt.tf', state.timeframe);
    chart.clear();
    resetPatternForm();
    const res = await window.api.selectPair(pair, state.timeframe);
    chart.setData(res.candles || []);
    renderPairs();
    renderView();
  }

  // ---------- Вид графика ----------
  const VIEW_ICONS = { line: '📈', candles: '🕯', bars: '┃', heikin: 'HA' };
  $('tfGrid').innerHTML = TIMEFRAMES.map(([v, l]) => `<button type="button" class="tf" data-tf="${v}">${l}</button>`).join('');

  function renderView() {
    const v = chart.view;
    document.querySelectorAll('[data-ctype]').forEach((b) => b.classList.toggle('active', b.dataset.ctype === v.type));
    document.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('active', Number(b.dataset.tf) === state.timeframe));
    $('viewIcon').textContent = VIEW_ICONS[v.type] || '';
    $('tfLabel').textContent = fmtTf(state.timeframe);
    $('optTimer').checked = v.timer; $('optAutoscroll').checked = v.autoscroll; $('optSnap').checked = v.snap;
    $('upColor').value = v.up; $('downColor').value = v.down;
    tickTimer();
  }

  function setView(patch) {
    chart.setView(patch);
    store.set('pt.view', chart.view);
    renderView();
  }

  $('viewBtn').addEventListener('click', (e) => { e.stopPropagation(); $('viewPanel').classList.toggle('hidden'); renderView(); });
  $('viewPanel').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => $('viewPanel').classList.add('hidden'));
  document.querySelectorAll('[data-ctype]').forEach((b) => b.addEventListener('click', () => setView({ type: b.dataset.ctype })));
  $('tfGrid').addEventListener('click', (e) => {
    const tf = Number(e.target.dataset.tf);
    if (!tf) return;
    if (state.pair) selectPair(state.pair, tf); else { state.timeframe = tf; store.set('pt.tf', tf); renderView(); }
  });
  $('optTimer').addEventListener('change', (e) => setView({ timer: e.target.checked }));
  $('optAutoscroll').addEventListener('change', (e) => setView({ autoscroll: e.target.checked }));
  $('optSnap').addEventListener('change', (e) => setView({ snap: e.target.checked }));
  $('colorsToggle').addEventListener('click', () => $('colorsBox').classList.toggle('hidden'));
  $('upColor').addEventListener('change', (e) => setView({ up: e.target.value }));
  $('downColor').addEventListener('change', (e) => setView({ down: e.target.value }));
  $('colorsReset').addEventListener('click', () => setView({ up: window.PatternChart.DEFAULT_VIEW.up, down: window.PatternChart.DEFAULT_VIEW.down }));

  function tickTimer() {
    const el = $('candleTimer');
    if (!chart.view.timer || !state.pair) { el.classList.add('hidden'); return; }
    const tf = state.timeframe;
    const left = tf - (Math.floor(Date.now() / 1000) % tf);
    const h = Math.floor(left / 3600); const m = Math.floor((left % 3600) / 60); const sec = left % 60;
    const pad = (n) => String(n).padStart(2, '0');
    el.textContent = `До закрытия свечи ${h ? `${h}:${pad(m)}` : pad(m)}:${pad(sec)}`;
    el.classList.remove('hidden');
  }
  setInterval(tickTimer, 1000);

  // ---------- Выбор актива ----------
  const CAT_OF = (type) => {
    const t = String(type || '').toLowerCase();
    if (t.includes('crypto')) return 'crypto';
    if (t.includes('commod')) return 'commodity';
    if (t.includes('stock')) return 'stock';
    if (t.includes('ind')) return 'index';
    return 'currency';
  };
  const picker = { mode: 'single', cat: 'currency', sortDesc: true, picked: new Set() };
  let favorites = new Set(store.get('pt.fav', []));

  function openAssets(mode) {
    picker.mode = mode;
    picker.picked = new Set(mode === 'multi' ? state.settings.scanPairs : []);
    $('assetFooter').classList.toggle('hidden', mode !== 'multi');
    $('assetColName').textContent = mode === 'multi' ? 'Отметьте пары для анализа' : 'Актив';
    $('assetSearch').value = '';
    $('assetModal').classList.remove('hidden');
    renderAssets();
    $('assetSearch').focus();
  }

  function renderAssets() {
    document.querySelectorAll('[data-cat]').forEach((b) => b.classList.toggle('active', b.dataset.cat === picker.cat));
    const q = $('assetSearch').value.trim().toLowerCase();
    const minTrade = state.settings?.minTradePayout ?? 85;
    let list = state.assets.filter((a) => {
      if (q) return a.symbol.toLowerCase().includes(q) || (a.label || '').toLowerCase().includes(q);
      if (picker.cat === 'fav') return favorites.has(a.symbol);
      if (picker.cat === 'all') return true;
      return CAT_OF(a.type) === picker.cat;
    });
    list = list.sort((a, b) => (picker.sortDesc ? 1 : -1) * ((b.payout || 0) - (a.payout || 0)) || String(a.label).localeCompare(String(b.label)));
    $('payoutSort').textContent = `Выплата ${picker.sortDesc ? '▾' : '▴'}`;
    $('assetList').innerHTML = list.map((a) => `<div class="asset-row${a.symbol === state.pair && picker.mode === 'single' ? ' current' : ''}${a.active ? '' : ' closed'}" data-sym="${esc(a.symbol)}">
        <button type="button" class="star" data-star="${esc(a.symbol)}" title="Избранное">${favorites.has(a.symbol) ? '★' : '☆'}</button>
        ${picker.mode === 'multi' ? `<input type="checkbox" data-pick="${esc(a.symbol)}"${picker.picked.has(a.symbol) ? ' checked' : ''}>` : ''}
        <span class="name">${esc(a.label || a.symbol)}${a.active ? '' : ' <span class="muted small">закрыт</span>'}</span>
        <span class="pp ${(a.payout || 0) >= minTrade ? 'hi' : 'lo'}">+${a.payout || 0}%</span>
      </div>`).join('') || `<div class="muted" style="padding:10px">${state.assets.length ? 'Ничего не найдено' : 'Список активов появится после подключения к Pocket Option'}</div>`;
    $('assetPicked').textContent = `Выбрано: ${picker.picked.size} из 50`;
  }

  $('pairBtn').addEventListener('click', () => openAssets('single'));
  $('scanPickBtn').addEventListener('click', () => openAssets('multi'));
  $('assetClose').addEventListener('click', () => $('assetModal').classList.add('hidden'));
  $('assetModal').addEventListener('click', (e) => { if (e.target.id === 'assetModal') $('assetModal').classList.add('hidden'); });
  $('assetSearch').addEventListener('input', renderAssets);
  $('payoutSort').addEventListener('click', () => { picker.sortDesc = !picker.sortDesc; renderAssets(); });
  $('assetCats').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cat]');
    if (!b) return;
    picker.cat = b.dataset.cat;
    $('assetSearch').value = '';
    renderAssets();
  });
  $('assetList').addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    if (star) {
      const sym = star.dataset.star;
      if (favorites.has(sym)) favorites.delete(sym); else favorites.add(sym);
      store.set('pt.fav', [...favorites]);
      renderAssets();
      return;
    }
    const row = e.target.closest('[data-sym]');
    if (!row) return;
    const sym = row.dataset.sym;
    if (picker.mode === 'multi') {
      if (picker.picked.has(sym)) picker.picked.delete(sym);
      else if (picker.picked.size >= 50) { toast('Можно выбрать не больше 50 пар', true); return; }
      else picker.picked.add(sym);
      renderAssets();
    } else {
      $('assetModal').classList.add('hidden');
      selectPair(sym, state.timeframe);
    }
  });
  $('assetClear').addEventListener('click', () => { picker.picked.clear(); renderAssets(); });
  $('assetDone').addEventListener('click', async () => {
    const res = await window.api.saveSettings({ scanPairs: [...picker.picked] });
    state.settings = res.settings;
    $('assetModal').classList.add('hidden');
    renderScan();
    toast(`Пар для анализа: ${res.settings.scanPairs.length}`);
  });

  function renderScan() {
    const s = state.settings;
    if (!s) return;
    const n = s.scanPairs.length;
    $('scanCount').textContent = n ? `Выбрано пар: ${n}` : 'Пары не выбраны';
    $('scanList').innerHTML = s.scanPairs.map((sym) => {
      const a = state.assets.find((x) => x.symbol === sym);
      if (!a) return `<span class="chip off" title="Нет данных — подключитесь">${esc(sym)}</span>`;
      if (!a.active) return `<span class="chip off" title="Пара закрыта">${esc(a.label || sym)} · закрыта</span>`;
      const trade = (a.payout || 0) >= s.minTradePayout;
      return `<span class="chip ${trade ? 'trade' : 'watch'}" title="${trade ? 'Анализ и сделки' : 'Только анализ: выплата ниже порога'}">${esc(a.label || sym)} · ${a.payout || 0}%</span>`;
    }).join('');
  }

  // ---------- Создание паттерна ----------
  function setStep(n) {
    ['step1', 'step2', 'step3'].forEach((id, i) => {
      $(id).className = i + 1 < n ? 'done' : i + 1 === n ? 'now' : '';
    });
  }

  function resetPatternForm() {
    $('patternForm').classList.add('hidden');
    $('chartHint').classList.add('hidden');
    $('selectBtn').disabled = false;
    setStep(1);
  }

  $('selectBtn').addEventListener('click', () => {
    if (!state.pair || chart.candles.length < 5) { toast('Подключитесь и выберите пару — нужен график со свечами.', true); return; }
    chart.startSelection();
    $('selectBtn').disabled = true;
    $('chartHint').textContent = 'Зажмите кнопку мыши и протяните по свечам';
    $('chartHint').classList.remove('hidden');
    setStep(1);
  });

  chart.onSelected = () => {
    $('chartHint').textContent = 'Кликните свечу входа внутри выделения (сделка откроется после её закрытия)';
    setStep(2);
  };

  chart.onEntry = () => {
    const candles = chart.patternCandles();
    $('chartHint').classList.add('hidden');
    const { minLen, maxLen } = state.limits;
    if (candles.length < minLen || candles.length > maxLen) {
      toast(`Паттерн должен содержать от ${minLen} до ${maxLen} свечей, сейчас ${candles.length}. Выделите заново.`, true);
      chart.clear();
      resetPatternForm();
      return;
    }
    const last = candles[candles.length - 1];
    $('selSummary').innerHTML = `${esc(state.pair)} · ТФ ${fmtTf(state.timeframe)}<br>${candles.length} свечей, вход после свечи ${new Date((last.time + state.timeframe) * 1000).toLocaleTimeString('ru-RU')}`;
    $('patternForm').classList.remove('hidden');
    setStep(3);
  };

  document.querySelectorAll('.seg-btn').forEach((b) => b.addEventListener('click', () => {
    state.direction = b.dataset.dir;
    document.querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
  }));

  $('pExp').addEventListener('change', () => $('customExpWrap').classList.toggle('hidden', $('pExp').value !== 'custom'));
  $('cancelSel').addEventListener('click', () => { chart.clear(); resetPatternForm(); });

  $('patternForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const expiration = $('pExp').value === 'custom' ? Number($('pExpCustom').value) : Number($('pExp').value);
    const res = await window.api.savePattern({
      name: $('pName').value,
      pair: state.pair,
      timeframe: state.timeframe,
      direction: state.direction,
      expiration,
      threshold: $('pThreshold').value,
      candles: chart.patternCandles()
    });
    if (!res.ok) { toast(res.error, true); return; }
    state.patterns = res.patterns;
    renderPatterns();
    $('pName').value = '';
    chart.clear();
    resetPatternForm();
    toast(`Паттерн «${res.pattern.name}» сохранён в базу`);
  });

  // ---------- Паттерны ----------
  function renderPatterns() {
    $('patternsCount').textContent = state.patterns.length;
    const thr = state.settings?.threshold;
    $('patternsBody').innerHTML = state.patterns.map((p) => {
      const bt = p.backtest;
      const btText = !bt ? '<span class="muted">не запускался</span>'
        : bt.winRate == null ? `<span class="muted">совпадений нет (${bt.pairs} пар)</span>`
          : `<span class="${bt.winRate >= bt.breakEven ? 'win' : 'loss'}">${bt.winRate}%</span> из ${bt.samples} <span class="muted">(окупаемость ${bt.breakEven}%)</span>`;
      const lv = p.live;
      const liveText = lv && lv.wins + lv.losses ? `${lv.wins}/${lv.wins + lv.losses} · <span class="${lv.pnl >= 0 ? 'win' : 'loss'}">${lv.pnl.toFixed(2)}</span>` : '<span class="muted">—</span>';
      return `<tr>
        <td><input type="checkbox" data-toggle="${p.id}"${p.enabled ? ' checked' : ''}></td>
        <td>${esc(p.name)}</td>
        <td>${esc(p.pair)} · ${fmtTf(p.timeframe)}</td>
        <td>${p.candlesCount}</td>
        <td class="${p.direction === 'call' ? 'win' : 'loss'}">${p.direction === 'call' ? '▲ CALL' : '▼ PUT'}</td>
        <td>${fmtExp(p.expiration)}</td>
        <td>${p.threshold ?? `${thr} <span class="muted">(общий)</span>`}</td>
        <td>${btText}</td>
        <td>${liveText}</td>
        <td><button class="btn sm" data-bt="${p.id}">Бэктест</button> <button class="btn sm ghost" data-del="${p.id}">Удалить</button></td>
      </tr>`;
    }).join('') || '<tr><td colspan="10" class="muted">Паттернов пока нет. Создайте первый на вкладке «График».</td></tr>';
  }

  $('patternsBody').addEventListener('click', async (e) => {
    const t = e.target;
    if (t.dataset.toggle) {
      const res = await window.api.updatePattern(Number(t.dataset.toggle), { enabled: t.checked });
      state.patterns = res.patterns;
    } else if (t.dataset.del) {
      if (!confirm('Удалить паттерн из базы?')) return;
      const res = await window.api.deletePattern(Number(t.dataset.del));
      state.patterns = res.patterns;
      renderPatterns();
    } else if (t.dataset.bt) {
      t.disabled = true; t.textContent = '…';
      const res = await window.api.backtest(Number(t.dataset.bt));
      state.patterns = res.patterns;
      renderPatterns();
    }
  });

  $('backtestAll').addEventListener('click', async () => {
    $('backtestAll').disabled = true;
    const res = await window.api.backtest(null);
    $('backtestAll').disabled = false;
    state.patterns = res.patterns;
    renderPatterns();
    toast('Бэктест завершён');
  });

  function renderHistoryInfo(history) {
    $('historyInfo').textContent = history && history.length
      ? `История в базе: ${history.map((h) => `${fmtTf(h.period)} — ${h.pairs} пар, ${h.candles} свечей`).join('; ')}`
      : 'История свечей ещё не накоплена — она собирается во время работы сканера и просмотра графиков.';
  }

  // ---------- Сделки ----------
  async function loadTrades() {
    const { trades, auto } = await window.api.listTrades();
    state.auto = auto;
    const d = auto.today;
    const decided = d.wins + d.losses;
    $('todayStats').innerHTML = [
      ['Сегодня сделок', d.trades],
      ['Выигрыши / проигрыши', `${d.wins} / ${d.losses}`],
      ['Винрейт', decided ? `${Math.round((d.wins / decided) * 1000) / 10}%` : '—'],
      ['Результат за день', `<span class="${d.pnl >= 0 ? 'win' : 'loss'}">${d.pnl.toFixed(2)}</span>`],
      ['Следующая ставка', `${auto.money.nextStake} <span class="muted small">(${auto.accountMode})</span>`]
    ].map(([k, v]) => `<div class="stat"><div class="muted small">${k}</div><div class="v">${v}</div></div>`).join('');
    const statusText = { pending: 'отправлена', open: 'открыта', closed: 'закрыта', failed: 'отклонена', unknown: 'неизвестно' };
    $('tradesBody').innerHTML = trades.map((t) => `<tr>
      <td>${t.id}</td><td>${new Date(t.opened_at).toLocaleString('ru-RU')}</td><td>${t.account_mode}</td><td>${esc(t.pair)}</td>
      <td>${esc(t.pattern_name || '')}</td><td>${t.score ?? ''}%</td>
      <td class="${t.direction === 'call' ? 'win' : 'loss'}">${t.direction.toUpperCase()}</td><td>${t.amount}</td><td>${fmtExp(t.expiration)}</td>
      <td class="${t.status === 'unknown' || t.status === 'failed' ? 'warn' : ''}" title="${esc(t.error || '')}">${statusText[t.status] || t.status}</td>
      <td class="${t.result === 'win' ? 'win' : t.result === 'loss' ? 'loss' : ''}">${t.profit != null ? Number(t.profit).toFixed(2) : ''}</td>
    </tr>`).join('') || '<tr><td colspan="11" class="muted">Сделок пока нет.</td></tr>';
    renderHeader();
  }

  // ---------- Настройки ----------
  function fillSettings(s) {
    const f = $('settingsForm');
    for (const el of f.elements) {
      if (!el.name) continue;
      const [a, b] = el.name.split('.');
      el.value = b ? s[a][b] : s[a];
    }
    updateStrategyFields();
    renderScan();
  }

  function updateStrategyFields() {
    const strat = $('settingsForm').elements['money.strategy'].value;
    $('settingsForm').querySelectorAll('label[data-for]').forEach((l) => l.classList.toggle('hidden', !l.dataset.for.split(' ').includes(strat)));
    $('strategyHelp').textContent = STRATEGY_HELP[strat];
  }

  $('settingsForm').elements['money.strategy'].addEventListener('change', updateStrategyFields);

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = { money: {}, risk: {} };
    for (const el of e.target.elements) {
      if (!el.name) continue;
      const [a, b] = el.name.split('.');
      if (b) patch[a][b] = el.value; else patch[a] = el.value;
    }
    const res = await window.api.saveSettings(patch);
    state.settings = res.settings;
    fillSettings(res.settings);
    renderPatterns();
    renderScan();
    $('settingsSaved').textContent = `Сохранено в ${new Date().toLocaleTimeString('ru-RU')}`;
  });

  // ---------- Журнал ----------
  function addLog(entry, prepend = true) {
    const div = document.createElement('div');
    div.className = entry.level;
    div.textContent = `[${entry.time}] ${entry.message}`;
    if (prepend) $('logList').prepend(div); else $('logList').appendChild(div);
  }

  // ---------- Обновление программы ----------
  function renderUpdate(u) {
    state.update = u;
    const b = $('updateBtn');
    b.classList.toggle('has-update', Boolean(u && ['available', 'ready'].includes(u.status)));
    b.disabled = Boolean(u && ['checking', 'downloading'].includes(u.status));
    if (!u) return;
    b.textContent = {
      idle: 'Проверить обновления', none: 'Проверить обновления', error: 'Проверить обновления',
      checking: 'Проверка…', available: u.portable ? `Скачать v${u.latest}` : `Обновить до v${u.latest}`,
      downloading: `Загрузка ${u.percent || 0}%`, ready: 'Перезапустить и обновить'
    }[u.status] || 'Обновления';
  }

  $('updateBtn').addEventListener('click', async () => {
    const u = state.update || {};
    if (u.status === 'available') {
      const res = await window.api.downloadUpdate();
      if (res.openedPage) toast('Открыта страница новой версии — скачайте файл PatternTrader-portable и замените старый.');
      else if (res.status === 'ready') toast('Обновление скачано. Нажмите «Перезапустить и обновить».');
      return;
    }
    if (u.status === 'ready') {
      const busy = state.auto?.running || state.auto?.openTrades;
      if (busy && !confirm('Автоторговля будет остановлена, программа перезапустится. Открытые сделки продолжат работать у брокера. Продолжить?')) return;
      await window.api.installUpdate();
      return;
    }
    const res = await window.api.checkUpdate();
    if (res.status === 'none') toast(`У вас последняя версия ${res.current}`);
    else if (res.status === 'error') toast(res.error, true);
    else if (res.status === 'available') toast(`Доступна версия ${res.latest}. Нажмите кнопку ещё раз, чтобы ${res.portable ? 'скачать' : 'установить'}.`);
  });

  // ---------- События из основного процесса ----------
  window.api.on('status', (s) => { state.status = s; renderHeader(); });
  window.api.on('balance', (b) => { state.status.balances = b; renderHeader(); });
  window.api.on('auth', (a) => { state.auth = a; renderHeader(); if (a) toast(`Вход выполнен, UID ${a.uid}. Теперь нажмите «Подключить».`); });
  window.api.on('auto', (a) => { state.auto = a; renderHeader(); });
  window.api.on('log', (e) => addLog(e));
  window.api.on('update', (u) => { renderUpdate(u); if (u.status === 'error') toast(u.error, true); });
  window.api.on('trades', () => { if ($('tab-trades').classList.contains('active')) loadTrades(); });
  window.api.on('assets', (list) => {
    state.assets = list;
    if (!state.pair && list.length) {
      const first = list.find((a) => a.active) || list[0];
      selectPair(first.symbol, state.timeframe);
    } else {
      renderPairs();
    }
  });
  window.api.on('candles', (d) => {
    if (d.pair !== state.pair || d.timeframe !== state.timeframe) return;
    if (chart.mode !== 'idle' || chart.selection) {
      // во время выделения не перерисовываем график целиком, только обновляем последнюю свечу
      if (d.candle) chart.update(d.candle);
      return;
    }
    if (d.full) chart.setData(d.candles); else chart.update(d.candle);
  });

  // ---------- Старт ----------
  (async () => {
    const s = await window.api.getState();
    Object.assign(state, { status: s.status, settings: s.settings, patterns: s.patterns, auto: s.auto, auth: s.auth, assets: s.assets, limits: s.limits });
    $('versionText').textContent = `v${s.version}`;
    renderUpdate(s.update);
    renderView();
    fillSettings(s.settings);
    renderPatterns();
    renderPairs();
    renderHistoryInfo(s.history);
    s.logs.forEach((e) => addLog(e, false));
    renderHeader();
    setStep(1);
    setInterval(async () => {
      const st = await window.api.getState();
      renderHistoryInfo(st.history);
    }, 30000);
  })();
})();
