'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pocketApp', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  saveAuth: (payload) => ipcRenderer.invoke('app:save-auth', payload),
  clearAuth: () => ipcRenderer.invoke('app:clear-auth'),
  openAuthCapture: () => ipcRenderer.invoke('app:open-auth-capture'),
  connect: () => ipcRenderer.invoke('app:connect'),
  disconnect: () => ipcRenderer.invoke('app:disconnect'),
  updateSettings: (patch) => ipcRenderer.invoke('app:update-settings', patch),
  selectPair: (symbol, period) => ipcRenderer.invoke('app:select-pair', { symbol, period }),
  getChartCandles: (symbol, period) => ipcRenderer.invoke('app:get-chart-candles', { symbol, period }),
  savePattern: (payload) => ipcRenderer.invoke('app:save-pattern', payload),
  updatePattern: (id, patch) => ipcRenderer.invoke('app:update-pattern', { id, patch }),
  deletePattern: (id) => ipcRenderer.invoke('app:delete-pattern', id),
  exportPatterns: () => ipcRenderer.invoke('app:export-patterns'),
  importPatterns: () => ipcRenderer.invoke('app:import-patterns'),
  manualTrade: (payload) => ipcRenderer.invoke('app:manual-trade', payload),
  startSimulation: () => ipcRenderer.invoke('app:start-simulation'),
  stopSimulation: () => ipcRenderer.invoke('app:stop-simulation'),
  clearTrades: () => ipcRenderer.invoke('app:clear-trades'),
  resetMoneyManager: () => ipcRenderer.invoke('app:reset-mm'),

  onState: (cb) => {
    const fn = (_ev, data) => cb(data);
    ipcRenderer.on('app:state', fn);
    return () => ipcRenderer.removeListener('app:state', fn);
  },
  onChartData: (cb) => {
    const fn = (_ev, data) => cb(data);
    ipcRenderer.on('app:chart-data', fn);
    return () => ipcRenderer.removeListener('app:chart-data', fn);
  },
  onChartTick: (cb) => {
    const fn = (_ev, data) => cb(data);
    ipcRenderer.on('app:chart-tick', fn);
    return () => ipcRenderer.removeListener('app:chart-tick', fn);
  },
  onScanUpdate: (cb) => {
    const fn = (_ev, data) => cb(data);
    ipcRenderer.on('app:scan-update', fn);
    return () => ipcRenderer.removeListener('app:scan-update', fn);
  },
  onLog: (cb) => {
    const fn = (_ev, data) => cb(data);
    ipcRenderer.on('app:log', fn);
    return () => ipcRenderer.removeListener('app:log', fn);
  }
});
