'use strict';

(() => {
  const callbacks = new Map();
  let config = null;
  let eventStreamStarted = false;

  const channelEvents = {
    'app:state': 'state',
    'app:chart-data': 'chart-data',
    'app:chart-tick': 'chart-tick',
    'app:scan-update': 'scan-update',
    'app:log': 'log'
  };

  const ready = (async () => {
    if (!window.__TAURI__?.core?.invoke || !window.__TAURI__?.event?.listen) {
      throw new Error('Tauri runtime API is unavailable');
    }
    config = await window.__TAURI__.core.invoke('get_sidecar_config');
    const on = (event, data) => {
      for (const fn of callbacks.get(event) || []) {
        try { fn(data); } catch (error) { console.error('UI event callback failed', error); }
      }
    };
    const response = await fetch('http://127.0.0.1:' + config.port + '/events', {
      headers: { Authorization: 'Bearer ' + config.token }
    });
    if (!response.ok || !response.body) throw new Error('Trading backend event stream failed: ' + response.status);
    eventStreamStarted = true;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      buffer += decoder.decode(part.value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() || '';
      for (const frame of frames) {
        const line = frame.split('\n').find((entry) => entry.startsWith('data: '));
        if (!line) continue;
        try {
          const message = JSON.parse(line.slice(6));
          if (message.event === 'app:open-auth-capture') {
            window.__TAURI__.core.invoke('open_auth_capture').catch(showFatal);
          } else if (message.event === 'app:dialog-request') {
            on('dialog-request', message.data);
          } else {
            on(channelEvents[message.event] || message.event, message.data);
          }
        } catch (error) { console.error('Invalid backend event frame', error); }
      }
    }
    throw new Error('Trading backend event stream disconnected');
  })();

  const rpc = async (channel, ...args) => {
    await ready;
    const response = await fetch('http://127.0.0.1:' + config.port + '/rpc', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + config.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ channel, args })
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Backend request failed');
    return body.result;
  };

  function showFatal(error) {
    console.error(error);
    const message = String(error?.message || error);
    let node = document.getElementById('ppt-startup-error');
    if (!node) {
      node = document.createElement('div');
      node.id = 'ppt-startup-error';
      node.style.cssText = 'position:fixed;z-index:99999;inset:12px 12px auto;padding:14px 18px;background:#7f1d1d;color:white;border:1px solid #ef4444;border-radius:8px;font:14px sans-serif;white-space:pre-wrap';
      document.body.appendChild(node);
    }
    node.textContent = 'Ошибка запуска торгового движка: ' + message;
  }

  window.pocketApp = {
    getState: () => rpc('app:get-state'),
    saveAuth: (payload) => rpc('app:save-auth', payload),
    clearAuth: () => rpc('app:clear-auth'),
    openAuthCapture: () => rpc('app:open-auth-capture'),
    connect: () => rpc('app:connect'),
    disconnect: () => rpc('app:disconnect'),
    updateSettings: (patch) => rpc('app:update-settings', patch),
    selectPair: (symbol, period) => rpc('app:select-pair', { symbol, period }),
    getChartCandles: (symbol, period) => rpc('app:get-chart-candles', { symbol, period }),
    savePattern: (payload) => rpc('app:save-pattern', payload),
    updatePattern: (id, patch) => rpc('app:update-pattern', { id, patch }),
    deletePattern: (id) => rpc('app:delete-pattern', id),
    exportPatterns: async () => {
      const result = await rpc('app:export-patterns');
      const blob = new Blob([JSON.stringify(result.patterns || [], null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'pocket-patterns.json';
      anchor.click();
      URL.revokeObjectURL(url);
      return { ok: true };
    },
    importPatterns: async () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      const selected = new Promise((resolve) => {
        input.addEventListener('change', () => resolve(input.files?.[0] || null), { once: true });
      });
      input.click();
      const file = await selected;
      if (!file) return { ok: false, canceled: true };
      const parsed = JSON.parse(await file.text());
      return rpc('app:import-patterns-data', parsed);
    },
    manualTrade: (payload) => rpc('app:manual-trade', payload),
    startSimulation: () => rpc('app:start-simulation'),
    stopSimulation: () => rpc('app:stop-simulation'),
    clearTrades: () => rpc('app:clear-trades'),
    resetMoneyManager: () => rpc('app:reset-mm'),
    onState: (cb) => subscribe('state', cb),
    onChartData: (cb) => subscribe('chart-data', cb),
    onChartTick: (cb) => subscribe('chart-tick', cb),
    onScanUpdate: (cb) => subscribe('scan-update', cb),
    onLog: (cb) => subscribe('log', cb)
  };

  function subscribe(event, callback) {
    if (!callbacks.has(event)) callbacks.set(event, new Set());
    callbacks.get(event).add(callback);
    return () => callbacks.get(event)?.delete(callback);
  }

  ready.catch(showFatal);

  window.__TAURI__.event.listen('po-auth-captured', async (event) => {
    try {
      await ready;
      const response = await fetch('http://127.0.0.1:' + config.port + '/auth-captured', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + config.token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(event.payload)
      });
      if (!response.ok) throw new Error('Could not forward captured Pocket Option credentials');
    } catch (error) { showFatal(error); }
  }).catch(showFatal);
})();
