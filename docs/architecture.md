# Backend Architecture

## Overview

The backend is still a local Node.js service started by Electron, but it is no longer shaped as one giant file with every responsibility mixed together.

The current design keeps `server.js` as the composition root and moves the main responsibilities into focused backend modules:

- `backend/config/download-config.js`
- `backend/state/download-state.js`
- `backend/state/history-index.js`
- `backend/services/metadata-service.js`
- `backend/services/playlist-service.js`
- `backend/services/download-runner.js`
- `backend/websocket/client-hub.js`
- `backend/routes/api-routes.js`

That keeps the Electron-friendly runtime model, while making queue logic, metadata, routes, websocket messaging, and history persistence easier to reason about.

## Runtime Shape

`server.js` now does four main jobs:

1. Resolve environment paths and tool executables.
2. Create shared state and service instances.
3. Mount HTTP routes and websocket handlers.
4. Own server startup and graceful shutdown.

Everything else is delegated to modules.

## Module Responsibilities

### `backend/state/download-state.js`

Centralizes backend maps that used to be created ad hoc inside `server.js`:

- connected websocket clients
- active child processes
- queued downloads
- paused downloads
- client auto-update preferences

It also owns paused job persistence through `paused_jobs.json`, so pause/resume state is loaded and saved through one small state module instead of being scattered through the file.

### `backend/state/history-index.js`

Provides a lightweight persisted history/index layer backed by `data/history-index.json`.

It stores normalized history entries per `clientId`, keeps summary counts, and lets the backend:

- record completed downloads immediately
- rebuild the index from renderer history when needed
- return indexed history to the renderer without making the history tab reconstruct everything from raw local storage every time

### `backend/services/metadata-service.js`

Owns video metadata lookup and metadata prefetch scheduling.

It now handles:

- in-memory metadata caching
- in-flight request deduplication
- separate prefetch lanes for single items and playlist items
- centralized metadata concurrency settings

This is the main anti-throttling improvement: metadata prefetch is still parallel, but singles and playlist items are limited independently through one shared config entry point.

### `backend/services/playlist-service.js`

Wraps playlist discovery work:

- fetch playlist items
- fetch playlist title
- fetch both in parallel through `fetchPlaylistContext`

That keeps playlist resolution logic out of the middle of the download request handler.

### `backend/services/download-runner.js`

Holds shared download-runner support logic:

- filename sanitizing
- unique folder creation
- completion payload creation
- completion message dispatch
- history index recording for finished downloads

The heavy `yt-dlp` and `ffmpeg` process control still lives in `server.js`, but completion handling is now standardized and routed through one shared service.

### `backend/services/ffmpeg-update-security.js`

Owns the security-sensitive FFmpeg update path:

- loads the shipped `ffmpeg-checksums.json` trust manifest
- rejects versions that are not in the manifest
- computes SHA256 for downloaded FFmpeg zip files before extraction
- extracts binaries into a staging directory before replacing the active tools
- rolls back backups when files are locked or the post-install FFmpeg check fails

The app never fetches runtime checksums from GitHub. New FFmpeg versions must be added to the shipped manifest by a maintainer.

### `backend/utils/path-validator.js`

Validates renderer-provided file paths before Electron performs local file actions.

`validateDownloadPath(downloadsRoot, targetPath)` resolves both paths through `fs.realpathSync.native`, then rejects traversal, symlink escapes, missing paths, non-string input, and anything outside the configured downloads root.

### `backend/websocket/client-hub.js`

Owns websocket connection lifecycle and message broadcasting:

- client registration
- client removal
- websocket message parsing
- targeted sends
- broadcast sends
- auto-update preference awareness

This keeps websocket broadcasting out of the main route/download logic.

### `backend/routes/api-routes.js`

Owns HTTP API registration for:

- support email
- video info lookup
- history index sync/read
- tool update endpoints
- diagnostics
- shutdown

That separates HTTP concerns from process orchestration.

## History Flow

The history system now has two layers:

### Renderer layer

The renderer still writes local history to `localStorage` for resilience and backward compatibility.

### Backend index layer

The renderer now syncs that history to `/history-index/sync`, and reads indexed history from `/history-index`.

Each normalized history entry keeps both its absolute `fullPath` and the `folder` that contained the completed download. History actions derive their validation root from that stored item location instead of the currently selected Settings folder, so older downloads remain playable and locatable after the user changes future download destinations.

Windows version upgrades run the previously installed uninstaller before the new application files are written. The new installer first moves `%APPDATA%\GetVideosLocally` to a dedicated recovery path, stops if that snapshot cannot be created safely, and restores it after the application is installed. Its own uninstall cleanup also skips all user-state removal in update mode. Together these contracts protect `data\history-index.json`, Electron Local Storage, and future persisted state even when upgrading from an older release whose uninstaller predates the update guard. Cleanup remains available for a deliberate uninstall, while the main navigation continues to expose the static History tab and panel after an update.

That means:

- the renderer can still fall back safely if the backend is unavailable
- the backend has a persisted normalized history view
- playlist folder counts and grouped metadata can be reused without rebuilding everything from raw local storage on every render

## Download Request Flow

1. The renderer sends a websocket `download_request`.
2. `client-hub` routes the message into `handleDownloadRequest`.
3. Singles and playlists are split early.
4. Playlist discovery runs through `playlist-service`.
5. Metadata prefetch runs through `metadata-service`.
6. Download execution still runs through `yt-dlp` and `ffmpeg` orchestration in `server.js`.
7. Completion payloads go through `download-runner`.
8. Completed downloads are recorded into `history-index`.
9. The renderer updates local UI state and syncs its history snapshot back to the backend.

## Download Location Ownership

The persisted `downloadFolder` field inside `ytdUserSettings` is the runtime source of truth. The legacy standalone `downloadFolder` local-storage key is maintained only as a synchronized compatibility mirror. First-launch defaults, onboarding selection, and Settings saves all update the same persisted field before download requests read it. Changing the destination affects future downloads; existing history entries retain their own completed folder.

## Quality Selection And Speed Reporting

Video quality names are normalized once in `backend/utils/download-job-helpers.js`. `highest`, `8k`, and `4320p` resolve to a 4320p ceiling; lower presets retain their own ceilings. Every yt-dlp video selector includes the requested maximum height so selecting 4K cannot silently pull an 8K stream, while the explicit 8K option can select a real 7680×4320 stream when the source exposes one. Within the requested resolution, sorting prioritizes frame rate and then applies the request's HDR preference before bitrate and codec preference.

The persisted HDR owner is `preferHdr` inside the renderer's `ytdUserSettings` object. Settings writes the global default, while Advanced Options produces a one-request override without mutating that saved preference. The resolved boolean travels inside the download request's settings payload, remains attached to scheduled and recoverable jobs, and is converted by `getHdrFormatSortKey` into yt-dlp's HDR-first (`hdr:12`) or SDR-first (`+hdr`) sort key.

Download speed is reported through a hybrid estimator. Disk growth remains the preferred measurement, but the estimator resets when yt-dlp switches from one output stream to another, accepts sustained increases after a low startup sample, and falls back to smoothed yt-dlp throughput when disk tracking is stale or differs implausibly from the native transfer rate. This prevents a tiny first write from pinning the UI at a false low speed for the rest of a fast download.

## Concurrency Model

Concurrency is now centralized in `backend/config/download-config.js`.

There are separate knobs for:

- single download concurrency
- playlist item download concurrency
- single-item metadata prefetch concurrency
- playlist-item metadata prefetch concurrency

This matters because metadata and downloads have different throttling risks. Playlist metadata in particular needs tighter control than normal download throughput.

## Why Node Still Fits

Node is still the right runtime for the current desktop architecture because the backend needs:

- local child-process control
- tight Electron integration
- filesystem-heavy workflows
- simple packaging with the desktop app

FastAPI is still a possible future option if the app becomes a real client/server product, but for the current Electron-first design, the modular Node backend is the lower-risk and more maintainable path.

## Desktop Security Model

Renderer-provided paths for delete and open operations are validated before any filesystem action.

- `delete-file` requires a trusted IPC sender, validates the target inside the downloads root, confirms the target is a file, then sends it to the Recycle Bin with `shell.trashItem`.
- `delete-folder` requires a trusted IPC sender, validates the target inside the downloads root, confirms the target is a directory, rejects deleting the downloads root itself, then sends it to the Recycle Bin with `shell.trashItem`.
- `openPathInExplorer` requires a trusted IPC sender, validates the target inside the downloads root, opens directories with `shell.openPath`, and reveals files with `shell.showItemInFolder`.
- `open-media-file` requires a trusted IPC sender, validates that the target is a file inside the history item's stored folder, then launches it with the operating system's default media application.
- No delete handler has a permanent-deletion fallback.

IPC sender validation allows only the app's main renderer or the exact `http://127.0.0.1:PORT` origin for the active local server port.

Windows Firewall access is explicit opt-in. Startup no longer silently adds firewall rules. Settings query the real `netsh advfirewall` rule state, and enable/disable actions require a native confirmation dialog before running `netsh`.

Electron is pinned to `42.1.0`. `sandbox: false` is documented as temporary compatibility for the current CommonJS preload; migrating the preload to sandbox-compatible APIs remains a follow-up task.

## Package And Storage Ownership

The Windows package uses an explicit application-file allowlist. `public` is stored inside `app.asar`, while `bin` and `assets` are external resources because executables and runtime assets need normal filesystem paths. A resource must not be present in both locations.

The bundled runtime tools are:

- `yt-dlp.exe` for extraction and downloads
- `ffmpeg.exe` for media conversion and merging
- `ffprobe.exe` for media validation and duration probing
- `node.exe` as the JavaScript runtime passed to yt-dlp

`ffplay.exe` is not a product dependency and is not shipped or installed by FFmpeg updates.

Electron user data is stored under `%APPDATA%\GetVideosLocally`. Caches, cookies, logs, queue state, settings, and updater data are app-owned. Media under its `downloads` child is user-owned. The Windows uninstaller removes app-owned data and asks before deleting downloaded media; choosing No preserves only the downloads folder.

## Application Icon Ownership

The logo is drawn in `assets/logo.svg`. `npm run icon:generate` writes every logo file from it, including the browser extension icons. The Windows icon is `public/Logo1.ico`; it contains 16, 24, 32, 48, 64, 128, and 256 pixel images. `scripts/windows-branding.js` owns the shared Windows resource-editing contract: Electron Builder calls it from its Windows `afterPack` hook, and the portable packaging path calls the same helper.

On Linux the same hook (`scripts/after-pack.js`) moves the program to `getvideoslocally-bin` and puts a small shell launcher in its place (`backend/services/linux-launcher.js`). Chromium's sandbox needs user namespaces an ordinary program may create, or a root-owned setuid `chrome-sandbox`; Ubuntu 23.10 and later block the first for programs without an AppArmor profile, and an AppImage or unpacked folder cannot carry the second. The launcher starts the app with `--no-sandbox` only in that case (and for root); otherwise the sandbox stays on.

The builders, NSIS installer/uninstaller, Electron windows, system tray, desktop and Start Menu shortcuts, web favicons, and Apps & Features registration all reference this icon. `com.getvideoslocally.app` is both the package app ID and Windows AppUserModelID. No alternate logo files are kept under `public`.
