# Tauri backend and renderer compatibility contract

This document is the acceptance checklist for replacing Electron IPC. It deliberately describes the existing public renderer contract before changing its implementation.

## Renderer commands to preserve

The current `src/main/preload.js` exposes these methods on `window.pocketApp`. Tauri must provide all of them with the same argument and result semantics:

| Method | Existing Electron handler | Purpose |
|---|---|---|
| `getState()` | `app:get-state` | Initial application snapshot |
| `saveAuth(payload)` | `app:save-auth` | Save manually supplied credentials |
| `clearAuth()` | `app:clear-auth` | Disconnect and clear credentials |
| `openAuthCapture()` | `app:open-auth-capture` | Open embedded Pocket Option login |
| `connect()` | `app:connect` | Connect broker clients with saved auth |
| `disconnect()` | `app:disconnect` | Stop simulation and disconnect |
| `updateSettings(patch)` | `app:update-settings` | Persist settings and apply runtime changes |
| `selectPair(symbol, period)` | `app:select-pair` | Select chart instrument |
| `getChartCandles(symbol, period)` | `app:get-chart-candles` | Read cached candles |
| `savePattern(payload)` | `app:save-pattern` | Save selected chart pattern |
| `updatePattern(id, patch)` | `app:update-pattern` | Update a saved pattern |
| `deletePattern(id)` | `app:delete-pattern` | Delete a saved pattern |
| `exportPatterns()` | `app:export-patterns` | Native save dialog and JSON export |
| `importPatterns()` | `app:import-patterns` | Native open dialog and JSON import |
| `manualTrade(payload)` | `app:manual-trade` | Submit a manually requested trade |
| `startSimulation()` | `app:start-simulation` | Start local chart simulation |
| `stopSimulation()` | `app:stop-simulation` | Stop local chart simulation |
| `clearTrades()` | `app:clear-trades` | Clear trade ledger |
| `resetMoneyManager()` | `app:reset-mm` | Reset active account money manager |

## Events to preserve

The renderer subscribes to all five streams below. Delivery order should be preserved per stream, and subscriptions must return an unsubscribe function:

- `app:state` — full state snapshot.
- `app:chart-data` — `{ symbol, period, candles }`.
- `app:chart-tick` — live tick and candle update.
- `app:scan-update` — current multi-pair scanner results.
- `app:log` — one activity-log entry.

The UI must not silently start if any required method or event subscription is missing. A visible startup error is preferable to a partially working terminal.

## Authentication handoff

The login webview must capture and merge partial updates for:

- `uid`
- `session`
- `accessToken` (the JWT used by the Partners WebSocket)
- `socketUrl`
- `demoSocketUrl` and `realSocketUrl`
- `platform`, `isDemo`, `capturedAt`, and `source`

A token-only heartbeat must not erase a previously captured session, and a session update must not erase the token. Do not log, display, or include credential values in diagnostics. Once a complete identity plus at least one usable credential is available, the backend must persist it using the existing `AppStorage.saveAuth()` schema and run the same `connectAllWithSavedAuth()` path as Electron.

## Sidecar transport requirements

The intended sidecar is a child process owned by Tauri. It must:

1. Bind only to loopback on an OS-assigned ephemeral port.
2. Generate a fresh high-entropy per-launch bearer secret; never use a fixed port plus unauthenticated endpoints.
3. Expose a health/readiness handshake before the renderer is enabled.
4. Authenticate every command and event-stream connection.
5. Keep trading logic and credentials inside the sidecar; renderer receives masked auth state only.
6. Shut down cleanly when the desktop app exits and be restarted or report a visible fatal error if it exits unexpectedly.
7. Be bundled with a supported Node runtime; never assume Node.js is installed globally.

## Trading safety acceptance

- DEMO remains the default account mode.
- REAL execution still requires the existing explicit confirmation.
- Keep the existing stake, balance, payout, daily stop, open-deal, pending-order, cooldown, and unknown-outcome protections.
- No automatic fallback to a different execution route after an uncertain order result.
- Do not enable automatic trading on first launch.
- Run the existing Node test suite and new sidecar/IPC/auth integration tests before removing Electron.

## Current implementation status

This contract is not an assertion that the sidecar or bridge already exists. The Tauri scaffold currently implements only the login webview and in-memory capture. The remaining items above are release blockers.
