"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  DEFAULT_OVERLAY,
  cleanOverlay,
  compactTitleBarSupported,
  readNativeTitleBar,
  titleBarWindowOptions,
  writeNativeTitleBar,
} = require("../backend/services/window-chrome");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("the compact top bar is the default on Windows and never used elsewhere", () => {
  assert.equal(compactTitleBarSupported("win32"), true);
  assert.equal(compactTitleBarSupported("linux"), false);
  assert.equal(compactTitleBarSupported("darwin"), false);

  assert.deepEqual(titleBarWindowOptions({ platform: "win32" }), {
    titleBarStyle: "hidden",
    titleBarOverlay: { ...DEFAULT_OVERLAY },
  });
  assert.deepEqual(titleBarWindowOptions({ platform: "win32", nativeTitleBar: true }), {});
  assert.deepEqual(titleBarWindowOptions({ platform: "linux" }), {});
  assert.deepEqual(titleBarWindowOptions({ platform: "darwin", nativeTitleBar: false }), {});
});

test("the saved choice survives a restart and a missing or broken file means compact", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-window-chrome-"));
  const file = path.join(dir, "window-chrome.json");
  try {
    assert.equal(readNativeTitleBar(file), false);
    writeNativeTitleBar(file, true);
    assert.equal(readNativeTitleBar(file), true);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    writeNativeTitleBar(file, false);
    assert.equal(readNativeTitleBar(file), false);
    writeNativeTitleBar(file, "yes");
    assert.equal(readNativeTitleBar(file), false);
    fs.writeFileSync(file, "{not json");
    assert.equal(readNativeTitleBar(file), false);
    fs.writeFileSync(file, JSON.stringify({ nativeTitleBar: "true" }));
    assert.equal(readNativeTitleBar(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("window button colors from the window are checked before Electron gets them", () => {
  assert.deepEqual(cleanOverlay({ color: "#8E1120", symbolColor: "#FFFFFF", height: 44.4 }), {
    color: "#8e1120",
    symbolColor: "#ffffff",
    height: 44,
  });
  for (const bad of [null, undefined, "red", 7, [], { color: "red", symbolColor: "#fff", height: "tall" }]) {
    assert.deepEqual(cleanOverlay(bad), { ...DEFAULT_OVERLAY });
  }
  assert.equal(cleanOverlay({ color: "url(javascript:1)" }).color, DEFAULT_OVERLAY.color);
  assert.equal(cleanOverlay({ color: "#12345678" }).color, DEFAULT_OVERLAY.color);
  assert.equal(cleanOverlay({ height: 5 }).height, 28);
  assert.equal(cleanOverlay({ height: 4000 }).height, 64);
  assert.equal(cleanOverlay({ height: Infinity }).height, DEFAULT_OVERLAY.height);
});

test("the main window is built with the chosen frame and keeps the menu out of sight", () => {
  const main = read("electron-main.js");
  assert.match(main, /Object\.assign\(winOptions, titleBarWindowOptions\(/);
  assert.match(main, /if \(compactTitleBarActive\) mainWindow\.setMenuBarVisibility\(false\)/);
  // Every channel checks who is calling.
  for (const channel of ["window-chrome:state", "window-chrome:set-native", "window-chrome:restart"]) {
    const start = main.indexOf(`ipcMain.handle('${channel}'`);
    assert.ok(start > 0, `${channel} is handled`);
    assert.match(main.slice(start, start + 200), /assertTrustedIpcSender\(event\)/);
  }
  const overlay = main.indexOf("ipcMain.on('window-chrome:overlay'");
  assert.ok(overlay > 0);
  assert.match(main.slice(overlay, overlay + 200), /assertTrustedIpcSender\(event\)/);
});

test("the top bar is the drag handle, and nothing clickable or layered over it drags the window", () => {
  const css = read("style.css");
  assert.match(css, /html\.compact-titlebar \.header \{[^}]*-webkit-app-region: drag;/);
  const noDrag = css.match(/html\.compact-titlebar :is\(([^)]*)\) \{\s*-webkit-app-region: no-drag;/);
  assert.ok(noDrag, "a no-drag rule exists");
  for (const selector of [".header .logo", ".header .logo-text", ".header-buttons > *", ".header button", ".header select", ".modal", ".onboarding-modal", ".failure-popup", ".app-update-card"]) {
    assert.ok(noDrag[1].includes(selector), `${selector} does not drag the window`);
  }
  // Room for the window buttons comes from the measured overlay, not a guess.
  assert.match(css, /border-right: var\(--window-controls-right, 0px\) solid transparent;/);
  assert.match(css, /border-left: var\(--window-controls-left, 0px\) solid transparent;/);
  const script = read("public/window-chrome.js");
  assert.match(script, /overlay\.getTitlebarAreaRect\(\)/);
  assert.match(script, /classList\.toggle\('compact-titlebar', visible\)/);
});

test("the setting is offered on Windows only and asks for a restart", () => {
  const html = read("index.html");
  assert.match(html, /<script src="\/public\/window-chrome\.js"><\/script>/);
  assert.match(html, /id="nativeTitleBarRow"[^>]*hidden/);
  assert.match(html, /id="nativeTitleBar"/);
  assert.match(html, /id="restartForTitleBarRow"[^>]*hidden/);
  assert.match(html, /id="restartForTitleBarBtn"/);
  const script = read("script.js");
  assert.match(script, /nativeTitleBar: false,/);
  assert.match(script, /setNativeTitleBar\(/);
});

test("a restart is refused while downloads run or a request is still being prepared", () => {
  const main = read("electron-main.js");
  const start = main.indexOf("ipcMain.handle('window-chrome:restart'");
  const handler = main.slice(start, main.indexOf("ipcMain.handle('settings-backup:write'", start));
  const guard = handler.indexOf("activeDownloadCount > 0 || await downloadRequestsInFlight() > 0");
  assert.ok(guard > 0, "both counts are checked");
  assert.ok(guard < handler.indexOf("app.relaunch()"), "the check comes before the relaunch");
  assert.match(main, /path: '\/download-requests\/in-flight',\s*headers: \{ 'X-Server-Token': serverToken/);

  // The backend counts a request from the moment it is accepted until it is done.
  const server = read("server.js");
  assert.match(server, /downloadRequestsInFlight \+= 1;\s*try \{\s*return await runDownloadRequest\(clientId, requestData\);\s*\} finally \{\s*downloadRequestsInFlight -= 1;/);
  const routes = new Map();
  const app = new Proxy({}, { get: (_, method) => (route, handler) => routes.set(`${method} ${route}`, handler) });
  let inFlight = 2;
  require("../backend/routes/api-routes").registerApiRoutes(app, {
    logger: { log() {}, info() {}, warn() {}, error() {} },
    getDownloadRequestsInFlight: () => inFlight,
  });
  const ask = () => {
    let body;
    routes.get("get /download-requests/in-flight")({}, { json: (value) => { body = value; } });
    return body;
  };
  assert.deepEqual(ask(), { count: 2 });
  inFlight = 0;
  assert.deepEqual(ask(), { count: 0 });
});

test("only the Save button saves the Settings form, and a failed save is shown", () => {
  const script = read("script.js");
  // The header theme picker used to save the whole form, unsaved title bar choice included.
  const picker = script.indexOf("headerThemeSelect.addEventListener('change'");
  assert.ok(picker > 0);
  const handler = script.slice(picker, script.indexOf("});", picker));
  assert.match(handler, /saveUserSettingsToStorage\(\);\s*applyTheme\(theme\);/);
  assert.doesNotMatch(handler, /^\s*saveSettings\(\);/m);
  assert.match(script, /if \(announce\) showNotification\(t\('Could not save this change\.'\), 'error'\);/);
});
