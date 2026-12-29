'use strict';

const EventEmitter = require('events');
const { app, shell, net } = require('electron');

const REPO = 'Maestro-777/LiveAITraderPO';

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * Обновление программы из GitHub Releases.
 * Установленная версия скачивает и ставит обновление сама (electron-updater),
 * переносная (portable) открывает страницу релиза для скачивания нового файла.
 */
class Updater extends EventEmitter {
  constructor() {
    super();
    this.portable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    this.state = { status: 'idle', current: app.getVersion(), latest: null, percent: 0, error: null, portable: this.portable };
    this.au = null;
  }

  _set(patch) {
    Object.assign(this.state, patch);
    this.emit('state', { ...this.state });
  }

  getState() {
    return { ...this.state };
  }

  async check() {
    if (['checking', 'downloading'].includes(this.state.status)) return this.getState();
    this._set({ status: 'checking', error: null });
    try {
      const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PatternTrader' }
      });
      if (res.status === 404) { this._set({ status: 'none', latest: null }); return this.getState(); }
      if (!res.ok) throw new Error(`GitHub ответил ${res.status}`);
      const rel = await res.json();
      const latest = String(rel.tag_name || '').replace(/^v/i, '');
      if (!latest || compareVersions(latest, this.state.current) <= 0) {
        this._set({ status: 'none', latest: latest || null });
      } else {
        this._set({ status: this.state.status === 'ready' ? 'ready' : 'available', latest, url: rel.html_url, notes: String(rel.body || '').slice(0, 2000) });
      }
    } catch (e) {
      this._set({ status: 'error', error: `Не удалось проверить обновления: ${e.message}` });
    }
    return this.getState();
  }

  _autoUpdater() {
    if (this.au) return this.au;
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.on('download-progress', (p) => this._set({ status: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('error', (e) => this._set({ status: 'error', error: `Ошибка обновления: ${e?.message || e}` }));
    this.au = autoUpdater;
    return autoUpdater;
  }

  async download() {
    if (this.state.status !== 'available') return this.getState();
    if (this.portable || !app.isPackaged) {
      await shell.openExternal(this.state.url || `https://github.com/${REPO}/releases/latest`);
      return { ...this.getState(), openedPage: true };
    }
    this._set({ status: 'downloading', percent: 0, error: null });
    try {
      const au = this._autoUpdater();
      await au.checkForUpdates();
      await au.downloadUpdate();
      this._set({ status: 'ready', percent: 100 });
    } catch (e) {
      this._set({ status: 'error', error: `Не удалось скачать обновление: ${e?.message || e}` });
    }
    return this.getState();
  }

  install() {
    if (this.state.status !== 'ready' || !this.au) return false;
    setImmediate(() => this.au.quitAndInstall(false, true));
    return true;
  }
}

module.exports = { Updater, compareVersions };
