'use strict';

const path = require('path');
const { BrowserWindow, ipcMain } = require('electron');

let authWindow = null;

function openAuthCaptureWindow({ onCaptured }) {
  if (authWindow && !authWindow.isDestroyed()) {
    authWindow.focus();
    return authWindow;
  }

  let latest = {
    uid: '',
    session: '',
    accessToken: '',
    demoSocketUrl: '',
    realSocketUrl: '',
    platform: 2
  };
  let emittedComplete = false;

  const win = new BrowserWindow({
    width: 1180,
    height: 820,
    title: 'Pocket Option — Авторизация и захват сессии',
    backgroundColor: '#0b0f17',
    webPreferences: {
      preload: path.join(__dirname, 'auth-preload.js'),
      partition: 'persist:pocketoption',
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  authWindow = win;

  const onCapture = (_ev, data) => {
    if (!data) return;
    if (data.uid) latest.uid = String(data.uid);
    if (data.session) latest.session = String(data.session);
    if (data.accessToken) latest.accessToken = String(data.accessToken);
    if (data.platform) latest.platform = Number(data.platform) || 2;
    if (data.socketUrl) {
      if (String(data.socketUrl).includes('demo')) latest.demoSocketUrl = data.socketUrl;
      else latest.realSocketUrl = data.socketUrl;
      latest.socketUrl = data.socketUrl;
    }
    if (latest.uid && (latest.session || latest.accessToken)) {
      onCaptured({
        ...latest,
        capturedAt: new Date().toISOString(),
        source: 'builtin_login_capture'
      });
      if (!emittedComplete && latest.session && latest.uid) {
        emittedComplete = true;
      }
    }
  };

  const onHeartbeat = (_ev, data) => {
    if (!data) return;
    let changed = false;
    if (data.uid && !latest.uid) {
      latest.uid = String(data.uid);
      changed = true;
    }
    if (data.accessToken && data.accessToken !== latest.accessToken) {
      latest.accessToken = String(data.accessToken);
      changed = true;
    }
    if (changed && latest.uid && (latest.session || latest.accessToken)) {
      onCaptured({
        ...latest,
        capturedAt: new Date().toISOString(),
        source: 'builtin_login_capture'
      });
    }
  };

  ipcMain.on('po-auth-captured', onCapture);
  ipcMain.on('po-auth-heartbeat', onHeartbeat);

  win.on('closed', () => {
    ipcMain.removeListener('po-auth-captured', onCapture);
    ipcMain.removeListener('po-auth-heartbeat', onHeartbeat);
    authWindow = null;
  });

  win.loadURL('https://pocketoption.com/en/cabinet/demo-quick-high-low/');
  return win;
}

module.exports = { openAuthCaptureWindow };
