#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

const PO_LOGIN_URL: &str = "https://pocketoption.com/en/cabinet/demo-quick-high-low/";

#[derive(Default)]
struct AppState {
    captured_auth: Mutex<Option<CapturedAuth>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapturedAuth {
    uid: Option<String>,
    session: Option<String>,
    access_token: Option<String>,
    socket_url: Option<String>,
    is_demo: Option<bool>,
    platform: Option<u32>,
}

#[tauri::command]
fn open_auth_capture(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("auth-capture") {
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    let init_script = r#"
(() => {
  if (window.__PPT_AUTH_CAPTURE_INSTALLED__) return;
  window.__PPT_AUTH_CAPTURE_INSTALLED__ = true;

  const scanTokens = () => {
    const found = [];
    for (const storage of [window.localStorage, window.sessionStorage]) {
      try {
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i) || '';
          const value = storage.getItem(key) || '';
          if (/jwt|token|access|auth/i.test(key) && value.length > 25) {
            const token = value.replace(/^"|"$/g, '').replace(/^Bearer\s+/i, '');
            if (token.split('.').length === 3 && token.length > 40) found.push(token);
          }
        }
      } catch (_) {}
    }
    return found;
  };

  const emitCapture = (data) => {
    const api = window.__TAURI__ && window.__TAURI__.core;
    if (!api || typeof api.invoke !== 'function') return;
    api.invoke('auth_captured', { payload: data }).catch(() => {});
  };

  const NativeWebSocket = window.WebSocket;
  if (NativeWebSocket && NativeWebSocket.prototype) {
    const nativeSend = NativeWebSocket.prototype.send;
    NativeWebSocket.prototype.send = function(data) {
      try {
        if (typeof data === 'string') {
          const start = data.indexOf('[');
          if (start >= 0) {
            const frame = JSON.parse(data.slice(start));
            if (Array.isArray(frame) && frame[0] === 'auth' && frame[1]) {
              const auth = frame[1];
              if (auth.uid || auth.session) {
                emitCapture({
                  uid: auth.uid ? String(auth.uid) : null,
                  session: auth.session ? String(auth.session) : null,
                  accessToken: scanTokens()[0] || null,
                  socketUrl: String(this.url || ''),
                  isDemo: auth.isDemo == null ? String(this.url || '').includes('demo') : Boolean(Number(auth.isDemo)),
                  platform: Number(auth.platform || 2)
                });
              }
            }
          }
        }
      } catch (_) {}
      return nativeSend.call(this, data);
    };
  }

  const heartbeat = () => {
    try {
      const token = scanTokens()[0] || null;
      const uid = window.AppData && window.AppData.uid ? String(window.AppData.uid) : null;
      if (token || uid) emitCapture({ uid, accessToken: token, session: null, socketUrl: null, isDemo: null, platform: 2 });
    } catch (_) {}
  };
  window.addEventListener('DOMContentLoaded', heartbeat, { once: true });
  setInterval(heartbeat, 2500);
})();
"#;

    WebviewWindowBuilder::new(
        &app,
        "auth-capture",
        WebviewUrl::External(PO_LOGIN_URL.parse().map_err(|e| format!("Invalid login URL: {e}"))?),
    )
    .title("Pocket Option — Авторизация и захват сессии")
    .inner_size(1180.0, 820.0)
    .initialization_script(init_script)
    .build()
    .map(|_| ())
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn auth_captured(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: CapturedAuth,
) -> Result<(), String> {
    let has_identity = payload.uid.as_deref().is_some_and(|v| !v.is_empty());
    let has_session = payload.session.as_deref().is_some_and(|v| !v.is_empty());
    let has_token = payload.access_token.as_deref().is_some_and(|v| !v.is_empty());

    if !has_identity || (!has_session && !has_token) {
        return Ok(());
    }

    let mut current = state.captured_auth.lock().map_err(|e| e.to_string())?;
    *current = Some(payload.clone());
    drop(current);

    app.emit("po-auth-captured", payload).map_err(|e| e.to_string())
}

#[tauri::command]
fn take_captured_auth(state: State<'_, AppState>) -> Result<Option<CapturedAuth>, String> {
    let mut current = state.captured_auth.lock().map_err(|e| e.to_string())?;
    Ok(current.take())
}

fn main() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            open_auth_capture,
            auth_captured,
            take_captured_auth
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pocket Pattern Trader");
}
