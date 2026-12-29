(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TIMEFRAMES = [[5, '5 сек'], [10, '10 сек'], [15, '15 сек'], [30, '30 сек'], [60, '1 мин'], [120, '2 мин'], [180, '3 мин'], [300, '5 мин'], [600, '10 мин'], [900, '15 мин'], [1800, '30 мин'], [3600, '1 час']];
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

  const state = { assets: [], pair: null, timeframe: 60, status: {}, settings: null, patterns: [], auto: {}, direction: 'call', auth: null };
  const chart = new window.PatternChart($('chart'), $('overlay'));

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
  function fillTimeframes() {
    $('tfSelect').innerHTML = TIMEFRAMES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    $('tfSelect').value = String(state.timeframe);
  }

  function renderPairs() {
    const q = $('pairSearch').value.trim().toLowerCase();
    const list = state.assets.filter((a) => !q || a.symbol.toLowerCase().includes(q) || (a.label || '').toLowerCase().includes(q));
    $('pairSelect').innerHTML = list.map((a) => `<option value="${esc(a.symbol)}"${a.active ? '' : ' disabled'}>${esc(a.label || a.symbol)} · ${a.payout || 0}%</option>`).join('');
    if (state.pair) $('pairSelect').value = state.pair;
    const cur = state.assets.find((a) => a.symbol === state.pair);
    $('pairPayout').textContent = cur ? `Выплата ${cur.payout}%` : '';
  }

  async function selectPair(pair, tf) {
    state.pair = pair;
    state.timeframe = Number(tf);
    chart.clear();
    resetPatternForm();
    const res = await window.api.selectPair(pair, state.timeframe);
    chart.setData(res.candles || []);
    renderPairs();
  }

  $('pairSearch').addEventListener('input', renderPairs);
  $('pairSelect').addEventListener('change', (e) => selectPair(e.target.value, state.timeframe));
  $('tfSelect').addEventListener('change', (e) => state.pair && selectPair(state.pair, e.target.value));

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
    $('settingsSaved').textContent = `Сохранено в ${new Date().toLocaleTimeString('ru-RU')}`;
  });

  // ---------- Журнал ----------
  function addLog(entry, prepend = true) {
    const div = document.createElement('div');
    div.className = entry.level;
    div.textContent = `[${entry.time}] ${entry.message}`;
    if (prepend) $('logList').prepend(div); else $('logList').appendChild(div);
  }

  // ---------- События из основного процесса ----------
  window.api.on('status', (s) => { state.status = s; renderHeader(); });
  window.api.on('balance', (b) => { state.status.balances = b; renderHeader(); });
  window.api.on('auth', (a) => { state.auth = a; renderHeader(); if (a) toast(`Вход выполнен, UID ${a.uid}. Теперь нажмите «Подключить».`); });
  window.api.on('auto', (a) => { state.auto = a; renderHeader(); });
  window.api.on('log', (e) => addLog(e));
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
    fillTimeframes();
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
