'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, payload) => ipcRenderer.invoke(ch, payload);

contextBridge.exposeInMainWorld('api', {
  getState: () => invoke('app:state'),
  login: () => invoke('auth:login'),
  logout: () => invoke('auth:logout'),
  connect: (accountMode) => invoke('market:connect', accountMode),
  disconnect: () => invoke('market:disconnect'),
  selectPair: (pair, timeframe) => invoke('market:select', { pair, timeframe }),
  getCandles: (pair, timeframe) => invoke('market:candles', { pair, timeframe }),
  savePattern: (p) => invoke('patterns:add', p),
  updatePattern: (id, patch) => invoke('patterns:update', { id, patch }),
  deletePattern: (id) => invoke('patterns:delete', id),
  backtest: (id) => invoke('patterns:backtest', id),
  saveSettings: (patch) => invoke('settings:save', patch),
  startAuto: () => invoke('auto:start'),
  stopAuto: () => invoke('auto:stop'),
  listTrades: () => invoke('trades:list'),
  checkUpdate: () => invoke('update:check'),
  downloadUpdate: () => invoke('update:download'),
  installUpdate: () => invoke('update:install'),
  on: (channel, cb) => {
    const allowed = ['status', 'assets', 'candles', 'log', 'auto', 'trades', 'balance', 'auth', 'update'];
    if (!allowed.includes(channel)) return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  }
});
