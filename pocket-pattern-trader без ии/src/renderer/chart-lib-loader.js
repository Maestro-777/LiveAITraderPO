'use strict';
// Electron keeps loading the dependency from node_modules; Tauri ships a local
// copy inside frontendDist so the packaged app never needs a CDN or network.
const isTauri = Boolean(window.__TAURI__?.core?.invoke);
const chartLibrary = isTauri
  ? 'vendor/lightweight-charts.standalone.production.js'
  : '../../node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js';
document.write('<script src="' + chartLibrary + '"><\\/script>');
