"use strict";

// The main window's frame.
//
// "Compact" (the default on Windows): no native title bar. The app's own top
// bar is the title bar: it drags the window, and it holds the app's own
// minimize, maximize and close buttons (public/window-chrome.js).
//
// "Native": the standard Windows frame. It is the only frame on Linux and macOS.
//
// Neither has a File / Edit / View / Window menu bar: the app never used it.
// macOS keeps its menu, which lives in the system bar and carries Quit, Copy
// and Paste.
//
// The choice is made in Settings and saved in the window's own storage. This
// process keeps a copy in a small file, because it has to know before the
// window exists. A change therefore applies at the next start.

const fs = require("fs");

// Passed to the window's preload script, so the page knows its frame before
// it draws anything.
const COMPACT_TITLE_BAR_ARG = "--gvl-compact-titlebar";

const WINDOW_CONTROL_ACTIONS = Object.freeze(["minimize", "toggle-maximize", "close"]);

function compactTitleBarSupported(platform = process.platform) {
  return platform === "win32";
}

function appMenuNeeded(platform = process.platform) {
  return platform === "darwin";
}

function readNativeTitleBar(filePath, fsImpl = fs) {
  try {
    return JSON.parse(fsImpl.readFileSync(filePath, "utf8")).nativeTitleBar === true;
  } catch (_) {
    return false;
  }
}

function writeNativeTitleBar(filePath, value, fsImpl = fs) {
  const temp = `${filePath}.tmp`;
  fsImpl.writeFileSync(temp, JSON.stringify({ nativeTitleBar: value === true }), "utf8");
  fsImpl.renameSync(temp, filePath);
}

// BrowserWindow options for the chosen frame. Empty for the native frame.
// "hidden" removes the title bar and keeps the Windows frame itself: resizing
// from the edges, the shadow, rounded corners and snapping to screen edges.
function titleBarWindowOptions({ platform = process.platform, nativeTitleBar = false } = {}) {
  if (!compactTitleBarSupported(platform) || nativeTitleBar) return {};
  return { titleBarStyle: "hidden" };
}

// Runs one of the window's own buttons. Anything else is ignored.
function runWindowControl(win, action) {
  if (!win || win.isDestroyed() || !WINDOW_CONTROL_ACTIONS.includes(action)) return false;
  if (action === "minimize") win.minimize();
  else if (action === "close") win.close();
  else if (win.isFullScreen()) win.setFullScreen(false);
  else if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  return true;
}

module.exports = {
  COMPACT_TITLE_BAR_ARG,
  WINDOW_CONTROL_ACTIONS,
  appMenuNeeded,
  compactTitleBarSupported,
  readNativeTitleBar,
  runWindowControl,
  titleBarWindowOptions,
  writeNativeTitleBar,
};
