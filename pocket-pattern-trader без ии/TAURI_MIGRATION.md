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
3. The current renderer talks to the sidecar through a loopback-only API.
4. The Pocket Option login is a dedicated Tauri WebviewWindow. Its injected initialization script observes the same Socket.IO auth frame and browser storage token signals as the current Electron auth capture preload.
5. Captured credentials are passed to the desktop process and then to the sidecar over the private local bridge. They must not be sent to third-party services or written to application logs.

## Current implementation stage

- Added a Tauri 2 Rust application scaffold.
- Added a dedicated Pocket Option authentication WebviewWindow.
- Added an injected WebSocket-auth-frame/storage observer and a Rust command that accepts and temporarily holds captured credentials in process memory.
- Added an event for the main window to receive the captured auth payload.

## Remaining work before Tauri can replace Electron

- Extract the business logic currently embedded in the Electron main process into a reusable Node backend service, replacing Electron IPC and BrowserWindow dependencies with a transport/event interface.
- Bundle a supported Node runtime and the backend as a Tauri sidecar for Windows; do not rely on the end user's globally installed Node.js.
- Implement the full renderer bridge for every existing window.pocketApp method and event subscription.
- Port import/export dialogs to the Tauri dialog plugin.
- Persist captured credentials using the existing AppStorage format and reconnect both broker clients exactly as the Electron app does today.
- Add integration tests for auth capture handoff, sidecar lifecycle, event delivery, and manual/automated trade parity.
- Build and test on Windows before enabling Tauri packaging.

## Build status

The scaffold is not yet a replacement for Electron. The existing renderer expects window.pocketApp, which is currently provided by Electron preload. Do not use this scaffold for live or demo trading until the backend bridge and end-to-end checks are complete.
