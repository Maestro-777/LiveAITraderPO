#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use rand::{distributions::Alphanumeric, Rng};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WebviewUrl, WebviewWindowBuilder};

const PO_LOGIN_URL: &str = "https://pocketoption.com/en/cabinet/demo-quick-high-low/";

#[derive(Default)]
struct AppState {
    captured_auth: Mutex<Option<CapturedAuth>>,
    sidecar_config: Mutex<Option<SidecarConfig>>,
    sidecar_process: Mutex<Option<Child>>,
}

impl Drop for AppState {
    fn drop(&mut self) {
        if let Ok(child_slot) = self.sidecar_process.get_mut() {
            if let Some(mut child) = child_slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SidecarConfig {
    port: u16,
    token: String,
}

#[derive(Deserialize)]
struct SidecarReady {
    ready: bool,
    port: u16,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CapturedAuth {
    uid: Option<String>,
    session: Option<String>,
    access_token: Option<String>,
    socket_url: Option<String>,
    demo_socket_url: Option<String>,
    real_socket_url: Option<String>,
    is_demo: Option<bool>,
    platform: Option<u32>,
    captured_at: Option<String>,
    source: Option<String>,
}

// Pocket Option may reveal identity, session and JWT in separate frames or
// storage heartbeats. Merge partial observations instead of dropping fields.
fn merge_auth(merged: &mut CapturedAuth, payload: CapturedAuth) -> bool {
    let mut changed = false;
    macro_rules! merge_string {
        ($field:ident) => {
            if let Some(value) = payload.$field.filter(|v| !v.is_empty()) {
                if merged.$field.as_deref() != Some(value.as_str()) {
                    merged.$field = Some(value);
                    changed = true;
                }
            }
        };
    }
    merge_string!(uid);
    merge_string!(session);
    merge_string!(access_token);

    if let Some(url) = payload.socket_url.filter(|v| !v.is_empty()) {
        if merged.socket_url.as_deref() != Some(url.as_str()) {
            merged.socket_url = Some(url.clone());
            changed = true;
        }
        let target = if payload.is_demo == Some(true) || url.to_lowercase().contains("demo") {
            &mut merged.demo_socket_url
        } else {
            &mut merged.real_socket_url
        };
        if target.as_deref() != Some(url.as_str()) {
            *target = Some(url);
            changed = true;
        }
    }
    if let Some(value) = payload.is_demo {
        if merged.is_demo != Some(value) { merged.is_demo = Some(value); changed = true; }
    }
    if let Some(value) = payload.platform {
        if merged.platform != Some(value) { merged.platform = Some(value); changed = true; }
    }
    if let Some(value) = payload.captured_at {
        // Heartbeats carry a fresh timestamp; do not treat it as a credential change.
        if merged.captured_at.is_none() { merged.captured_at = Some(value); }
    }
    if let Some(value) = payload.source {
        if merged.source.as_deref() != Some(value.as_str()) {
            merged.source = Some(value);
            changed = true;
        }
    }
    changed
}

fn auth_is_usable(auth: &CapturedAuth) -> bool {
    auth.uid.as_deref().is_some_and(|v| !v.is_empty())
        && (auth.session.as_deref().is_some_and(|v| !v.is_empty())
            || auth.access_token.as_deref().is_some_and(|v| !v.is_empty()))
}

fn start_sidecar(app: &tauri::AppHandle, state: &AppState) -> Result<(), String> {
    let token: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(64)
        .map(char::from)
        .collect();

    let resource_dir = app.path().resource_dir().map_err(|e| e.to_string())?;
    let bundled_script = resource_dir.join("src").join("backend").join("sidecar.js");
    let dev_script = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..").join("src").join("backend").join("sidecar.js");
    let script = if bundled_script.exists() { bundled_script } else { dev_script };
    if !script.exists() {
        return Err(format!("Node sidecar script not found: {}", script.display()));
    }

    let bundled_node = resource_dir.join("node").join("node.exe");
    let mut command = if bundled_node.exists() {
        Command::new(bundled_node)
    } else {
        Command::new(if cfg!(windows) { "node.exe" } else { "node" })
    };
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let mut child = command
        .arg(&script)
        .env("PPT_SIDECAR_TOKEN", &token)
        .env("PPT_SIDECAR_PORT", "0")
        .env("PPT_DATA_DIR", data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not start Node sidecar: {e}"))?;

    let stdout = child.stdout.take().ok_or("Sidecar stdout unavailable")?;
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| format!("Sidecar startup handshake failed: {e}"))?;
    let ready: SidecarReady = serde_json::from_str(&line)
        .map_err(|e| format!("Invalid sidecar startup handshake: {e}"))?;
    if !ready.ready || ready.port == 0 {
        let _ = child.kill();
        return Err("Node sidecar did not become ready".into());
    }

    *state.sidecar_config.lock().map_err(|e| e.to_string())? =
        Some(SidecarConfig { port: ready.port, token });
    *state.sidecar_process.lock().map_err(|e| e.to_string())? = Some(child);
    Ok(())
}

#[tauri::command]
fn get_sidecar_config(
    caller: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SidecarConfig, String> {
    if caller.label() != "main" {
        return Err("Sidecar configuration is available only to the main window".into());
    }
    state.sidecar_config.lock().map_err(|e| e.to_string())?
        .clone().ok_or_else(|| "Node sidecar is not ready".into())
}

#[tauri::command]
fn open_auth_capture(caller: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("Only the main application window can open the login window".into());
    }
    if let Some(window) = app.get_webview_window("auth-capture") {
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    // Runs in the Pocket Option webview. Credentials are sent only to this app's
    // Rust command and are never written to logs or exposed to the renderer.
    let init_script = r#"
(() => {
  if (window.__PPT_AUTH_CAPTURE_INSTALLED__) return;
  window.__PPT_AUTH_CAPTURE_INSTALLED__ = true;

  const scanTokens = () => {
    const found = [];
    for (const storage of [window.localStorage, window.sessionStorage]) {
      try {
        if (!storage) continue;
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
    const invoke = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
    if (typeof invoke !== 'function') return;
    invoke('auth_captured', { payload: {
      ...data,
      capturedAt: new Date().toISOString(),
      source: 'builtin_login_capture'
    }}).catch(() => {});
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
                const url = String(this.url || '');
                emitCapture({
                  uid: auth.uid ? String(auth.uid) : null,
                  session: auth.session ? String(auth.session) : null,
                  accessToken: scanTokens()[0] || null,
                  socketUrl: url,
                  isDemo: auth.isDemo == null ? url.toLowerCase().includes('demo') : Boolean(Number(auth.isDemo)),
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
      if (token || uid) emitCapture({
        uid, accessToken: token, session: null, socketUrl: null, isDemo: null, platform: 2
      });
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
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, AppState>,
    payload: CapturedAuth,
) -> Result<(), String> {
    // Do not accept credentials from the main renderer or any other webview.
    if window.label() != "auth-capture" {
        return Err("Authentication capture is restricted to the Pocket Option login window".into());
    }

    let mut current = state.captured_auth.lock().map_err(|e| e.to_string())?;
    let mut merged = current.take().unwrap_or_default();
    let changed = merge_auth(&mut merged, payload);

    if !auth_is_usable(&merged) || !changed {
        *current = Some(merged);
        return Ok(());
    }

    *current = Some(merged.clone());
    drop(current);
    app.emit("po-auth-captured", merged).map_err(|e| e.to_string())
}

#[tauri::command]
fn take_captured_auth(caller: WebviewWindow, state: State<'_, AppState>) -> Result<Option<CapturedAuth>, String> {
    if caller.label() != "main" {
        return Err("Captured credentials are available only to the main application window".into());
    }
    let mut current = state.captured_auth.lock().map_err(|e| e.to_string())?;
    Ok(current.take())
}

fn main() {
    tauri::Builder::default()
        .manage(AppState::default())
        .setup(|app| {
            let state = app.state::<AppState>();
            start_sidecar(&app.handle(), &state)
                .map_err(|e| std::io::Error::other(e))?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_auth_capture,
            auth_captured,
            take_captured_auth,
            get_sidecar_config
        ])
        .run(tauri::generate_context!())
        .expect("error while running Pocket Pattern Trader");
}

#[cfg(test)]
mod tests {
    use super::{auth_is_usable, merge_auth, CapturedAuth};

    #[test]
    fn token_heartbeat_does_not_erase_session_or_uid() {
        let mut current = CapturedAuth {
            uid: Some("12345".into()),
            session: Some("session-secret".into()),
            ..Default::default()
        };
        merge_auth(&mut current, CapturedAuth {
            access_token: Some("jwt-secret".into()),
            ..Default::default()
        });

        assert_eq!(current.uid.as_deref(), Some("12345"));
        assert_eq!(current.session.as_deref(), Some("session-secret"));
        assert_eq!(current.access_token.as_deref(), Some("jwt-secret"));
        assert!(auth_is_usable(&current));
    }

    #[test]
    fn session_frame_does_not_erase_previously_captured_token() {
        let mut current = CapturedAuth {
            uid: Some("12345".into()),
            access_token: Some("jwt-secret".into()),
            ..Default::default()
        };
        merge_auth(&mut current, CapturedAuth {
            session: Some("session-secret".into()),
            ..Default::default()
        });

        assert_eq!(current.access_token.as_deref(), Some("jwt-secret"));
        assert_eq!(current.session.as_deref(), Some("session-secret"));
        assert!(auth_is_usable(&current));
    }

    #[test]
    fn socket_url_is_classified_and_retained() {
        let mut current = CapturedAuth::default();
        merge_auth(&mut current, CapturedAuth {
            socket_url: Some("wss://demo-api-eu.po.market/socket.io/".into()),
            is_demo: Some(true),
            ..Default::default()
        });

        assert_eq!(
            current.demo_socket_url.as_deref(),
            Some("wss://demo-api-eu.po.market/socket.io/")
        );
        assert!(current.real_socket_url.is_none());
    }

    #[test]
    fn duplicate_auth_heartbeat_does_not_emit_a_new_capture() {
        let mut current = CapturedAuth {
            uid: Some("12345".into()),
            access_token: Some("jwt-secret".into()),
            ..Default::default()
        };
        let changed = merge_auth(&mut current, CapturedAuth {
            uid: Some("12345".into()),
            access_token: Some("jwt-secret".into()),
            captured_at: Some("later-heartbeat".into()),
            ..Default::default()
        });
        assert!(!changed);
    }

    #[test]
    fn identity_without_credential_is_not_ready() {
        let current = CapturedAuth {
            uid: Some("12345".into()),
            ..Default::default()
        };
        assert!(!auth_is_usable(&current));
    }
}
