"use strict";

// The main window's frame.
//
// "Compact" (the default on Windows): no native title bar and no File / Edit /
// View / Window menu bar. The app's own top bar is the title bar, and Windows
// draws the minimize, maximize and close buttons into its corner (Electron's
// window controls overlay), so snap layouts and keyboard shortcuts keep working.
//
// "Native": the standard Windows frame. It is the only frame on Linux and macOS.
//
// The choice is made in Settings and saved in the window's own storage. This
// process keeps a copy in a small file, because it has to know before the
// window exists. A change therefore applies at the next start.

const fs = require("fs");

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

// Used until the window reports its theme's colors.
const DEFAULT_OVERLAY = Object.freeze({
  color: "#7f0d18",
  symbolColor: "#ffffff",
  height: 40,
});
const MIN_OVERLAY_HEIGHT = 28;
const MAX_OVERLAY_HEIGHT = 64;

function compactTitleBarSupported(platform = process.platform) {
  return platform === "win32";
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

// Keeps only what Electron's setTitleBarOverlay accepts, so a broken or
// hostile value from the window can never throw in this process.
function cleanOverlay(input, fallback = DEFAULT_OVERLAY) {
  const source = input && typeof input === "object" ? input : {};
  const height = Math.round(Number(source.height));
  return {
    color: HEX_COLOR.test(source.color) ? source.color.toLowerCase() : fallback.color,
    symbolColor: HEX_COLOR.test(source.symbolColor)
      ? source.symbolColor.toLowerCase()
      : fallback.symbolColor,
    height: Number.isFinite(height)
      ? Math.min(MAX_OVERLAY_HEIGHT, Math.max(MIN_OVERLAY_HEIGHT, height))
      : fallback.height,
  };
}

// BrowserWindow options for the chosen frame. Empty for the native frame.
function titleBarWindowOptions({ platform = process.platform, nativeTitleBar = false, overlay } = {}) {
  if (!compactTitleBarSupported(platform) || nativeTitleBar) return {};
  return { titleBarStyle: "hidden", titleBarOverlay: cleanOverlay(overlay) };
}

module.exports = {
  DEFAULT_OVERLAY,
  cleanOverlay,
  compactTitleBarSupported,
  readNativeTitleBar,
  titleBarWindowOptions,
  writeNativeTitleBar,
};
