'use strict';

const { ipcRenderer, webFrame } = require('electron');

function injectPageSniffer() {
  const code = `(() => {
    if (window.__PPT_AUTH_SNIFFER__) return;
    window.__PPT_AUTH_SNIFFER__ = true;

    const NativeWS = window.WebSocket;
    const nativeSend = NativeWS && NativeWS.prototype && NativeWS.prototype.send;

    function scanStorageTokens() {
      const tokens = [];
      for (const st of [window.localStorage, window.sessionStorage]) {
        try {
          if (!st) continue;
          for (let i = 0; i < st.length; i++) {
            const k = st.key(i) || '';
            const v = st.getItem(k) || '';
            if (/jwt|token|access|auth/i.test(k) && v.length > 25) {
              const cleaned = v.replace(/^"|"$/g, '').replace(/^Bearer\\s+/i, '');
              if (cleaned.split('.').length === 3 && cleaned.length > 40) {
                tokens.push(cleaned);
              }
            }
          }
        } catch {}
      }
      return tokens;
    }

    function tryEmitAuth(url, rawFrame) {
      if (typeof rawFrame !== 'string') return;
      const idx = rawFrame.indexOf('[');
      if (idx < 0) return;
      try {
        const parsed = JSON.parse(rawFrame.slice(idx));
        if (!Array.isArray(parsed) || parsed[0] !== 'auth' || !parsed[1]) return;
        const p = parsed[1];
        if (!p.uid && !p.session) return;
        const jwtList = scanStorageTokens();
        window.postMessage({
          __pptAuthCapture: true,
          uid: p.uid ? String(p.uid) : '',
          session: p.session ? String(p.session) : '',
          isDemo: p.isDemo != null ? Boolean(Number(p.isDemo)) : String(url).includes('demo'),
          platform: p.platform || 2,
          socketUrl: String(url || ''),
          accessToken: jwtList[0] || ''
        }, '*');
      } catch {}
    }

    if (nativeSend) {
      NativeWS.prototype.send = function(data) {
        tryEmitAuth(this.url || '', data);
        return nativeSend.call(this, data);
      };
    }

    // Periodically check localStorage + AppData in case WS auth happened before hook
    setInterval(() => {
      try {
        const jwtList = scanStorageTokens();
        let uid = '';
        if (window.AppData && window.AppData.uid) uid = String(window.AppData.uid);
        if (jwtList.length || uid) {
          window.postMessage({
            __pptAuthHeartbeat: true,
            uid,
            accessToken: jwtList[0] || ''
          }, '*');
        }
      } catch {}
    }, 2500);
  })();`;

  webFrame.executeJavaScript(code).catch(() => {});
}

window.addEventListener('DOMContentLoaded', () => {
  injectPageSniffer();
});

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data) return;
  if (event.data.__pptAuthCapture) {
    ipcRenderer.send('po-auth-captured', event.data);
  } else if (event.data.__pptAuthHeartbeat) {
    ipcRenderer.send('po-auth-heartbeat', event.data);
  }
});
