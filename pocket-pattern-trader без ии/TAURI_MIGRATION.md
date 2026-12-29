# Tauri 2 migration

This is a staged migration. The existing Electron app remains intact until the Tauri replacement has parity and passes the same tests.

## Non-negotiable compatibility requirements

- Keep the existing JavaScript trading engine, MoneyManager, pattern matcher, market and Partners WebSocket clients, and storage format.
- Preserve the embedded Pocket Option login window and automatic capture of UID, session, access token, socket URL, account type, and platform.
- Never print captured credentials to logs.
- Do not enable REAL trading by default; retain the explicit REAL confirmation and all existing trade validation/accounting rules.

## Target architecture

1. Tauri 2 owns the desktop windows and native file dialogs.
2. A bundled Node.js sidecar hosts the existing JavaScript trading engine.
3. The current renderer talks to the sidecar through an authenticated loopback-only API.
4. The Pocket Option login is a dedicated Tauri WebviewWindow. Its injected initialization script observes the Socket.IO auth frame and browser storage token signals used by the Electron auth preload.
5. Captured credentials are handed from the login webview to the Rust desktop process, then to the sidecar over the private local bridge. They must not be sent to third-party services or written to application logs.

## Implemented

- Tauri 2 Rust application scaffold and a dedicated Pocket Option authentication WebviewWindow.
- Injected observer for Socket.IO `auth` frames, JWT-like browser storage entries, and the `AppData.uid` heartbeat.
- Rust-side accumulation of partial auth updates. A later token-only or session-only update does not erase previously captured fields.
- Captured payload includes UID, session, access token, socket URL, demo/real classification, platform, capture timestamp, and source.
- The auth command rejects calls from windows other than the dedicated `auth-capture` webview.
- Credentials are not written to logs by the capture code.
- Added Rust unit tests for partial credential merging, readiness validation, and demo socket URL classification.
- Added a Windows GitHub Actions `cargo check` workflow for the Tauri Rust crate.
- Added `TAURI_BACKEND_CONTRACT.md` with the complete existing renderer command/event inventory and sidecar security requirements.

## Remaining work before Tauri can replace Electron

- Extract the business logic currently embedded in the Electron main process into a reusable Node backend service, replacing Electron IPC and BrowserWindow dependencies with a transport/event interface. The full command/event compatibility inventory is in `TAURI_BACKEND_CONTRACT.md`.
- Bundle a supported Node.js runtime and the backend as a Tauri sidecar for Windows; do not rely on the end user's globally installed Node.js.
- Implement the full renderer bridge for every existing `window.pocketApp` method and event subscription.
- Port import/export dialogs to the Tauri dialog plugin.
- Persist captured credentials using the existing AppStorage format and reconnect both broker clients exactly as the Electron app does today.
- Add integration tests for auth capture handoff, sidecar lifecycle, event delivery, and manual/automated trade parity.
- Build and test on Windows before enabling Tauri packaging.

## Verification status

The Rust capture changes have not yet been compiled or exercised against a live Pocket Option login. The renderer still expects the Electron-provided `window.pocketApp` bridge. The sidecar, credential persistence/handoff, and broker reconnection are not implemented. Packaging is disabled.

**This scaffold is not runnable as a trading application and must not be used for live or demo trading.** Keep Electron as the runnable application until the complete Tauri path passes its build and integration checks.


## Backend extraction milestone (in progress)

- Added `src/backend/sidecar.js`, a Node.js process containing the existing trading engine and IPC command handlers, adapted to a loopback HTTP RPC + Server-Sent Events transport.
- The sidecar binds to `127.0.0.1` on an OS-assigned port and requires a fresh 64-character per-launch bearer secret for RPC and event-stream access. It prints only its readiness port to stdout; stderr is suppressed by the Tauri launcher.
- Tauri now starts the sidecar during application setup, waits for a JSON readiness handshake, stores the child process for shutdown, and exposes the port/token only to the main webview.
- Added development scripts `npm run start:sidecar` and `npm run check:sidecar`.
- Windows CI now runs the existing Node test suite, checks sidecar JavaScript syntax, and runs `cargo check`.

### Remaining blockers after this milestone

- A first renderer compatibility bridge is now committed and loaded before `app.js`; it implements the existing command/event surface over authenticated RPC/SSE. It still needs runtime verification and reconnect/error handling tests.
- The login capture event must be forwarded from the Rust webview to the sidecar and verified against live Pocket Option authentication.
- Added a Windows preparation script to bundle Node.js 22.20.0 and copy Lightweight Charts into the Tauri frontend; the Tauri config now lists the sidecar, engine, broker clients, WebSocket dependency, and Node runtime as bundle resources. A Windows installer build is now part of CI, but it has not passed yet.
- Add a process-health monitor/restart or visible fatal-state behavior if the Node sidecar exits after startup.
- Run end-to-end Windows tests for login, DEMO connection, charts, scanning, pattern import/export, and trade-result accounting before considering release.


## Renderer and Windows packaging milestone

- Added `src/renderer/tauri-bridge.js` and loaded it before the existing `app.js`. It adapts the legacy `window.pocketApp` methods to the authenticated sidecar RPC and forwards sidecar events to the existing renderer subscriptions.
- Pattern import/export uses browser file selection/download so no absolute filesystem path is exposed to the renderer.
- Added a preparation script for the local Lightweight Charts browser bundle and a PowerShell script that downloads the Node.js runtime into the Tauri resources directory.
- Added a Windows build command: `npm run build:tauri:win` (requires Rust and the Tauri CLI).
- CI now separates Node dependency installation, existing tests, sidecar syntax validation, asset preparation, Rust compilation, and NSIS/MSI packaging to isolate failures.
