"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  COMPACT_TITLE_BAR_ARG,
  appMenuNeeded,
  compactTitleBarSupported,
  readNativeTitleBar,
  runWindowControl,
  titleBarWindowOptions,
  writeNativeTitleBar,
} = require("../backend/services/window-chrome");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("the compact top bar is the default on Windows and never used elsewhere", () => {
  assert.equal(compactTitleBarSupported("win32"), true);
  assert.equal(compactTitleBarSupported("linux"), false);
  assert.equal(compactTitleBarSupported("darwin"), false);

  // No overlay: the buttons are the app's own, not drawn by Windows.
  assert.deepEqual(titleBarWindowOptions({ platform: "win32" }), { titleBarStyle: "hidden" });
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

test("the window's own buttons minimize, maximize, restore and close, and nothing else", () => {
  const calls = [];
  const fake = (state = {}) => ({
    isDestroyed: () => state.destroyed === true,
    isMaximized: () => state.maximized === true,
    isFullScreen: () => state.fullScreen === true,
    minimize: () => calls.push("minimize"),
    maximize: () => calls.push("maximize"),
    unmaximize: () => calls.push("unmaximize"),
    setFullScreen: (value) => calls.push(`fullscreen:${value}`),
    close: () => calls.push("close"),
  });
  assert.equal(runWindowControl(fake(), "minimize"), true);
  assert.equal(runWindowControl(fake(), "toggle-maximize"), true);
  assert.equal(runWindowControl(fake({ maximized: true }), "toggle-maximize"), true);
  assert.equal(runWindowControl(fake({ fullScreen: true, maximized: true }), "toggle-maximize"), true);
  assert.equal(runWindowControl(fake(), "close"), true);
  assert.deepEqual(calls, ["minimize", "maximize", "unmaximize", "fullscreen:false", "close"]);

  for (const bad of ["destroy", "", "CLOSE", "__proto__", undefined, null, 7]) {
    assert.equal(runWindowControl(fake(), bad), false);
  }
  assert.equal(runWindowControl(null, "close"), false);
  assert.equal(runWindowControl(fake({ destroyed: true }), "close"), false);
  assert.equal(calls.length, 5);
});

test("there is no File / Edit / View / Window menu bar, except the system menu on macOS", () => {
  assert.equal(appMenuNeeded("win32"), false);
  assert.equal(appMenuNeeded("linux"), false);
  assert.equal(appMenuNeeded("darwin"), true);
  const main = read("electron-main.js");
  const removed = main.indexOf("if (!appMenuNeeded()) Menu.setApplicationMenu(null);");
  assert.ok(removed > 0);
  assert.ok(removed < main.indexOf("app.on('ready'"), "removed before the app is ready");
});

test("the main window is built with the chosen frame and its buttons check who is calling", () => {
  const main = read("electron-main.js");
  assert.match(main, /Object\.assign\(winOptions, titleBarWindowOptions\(/);
  // The page learns its frame through the preload script, before it draws.
  assert.match(main, /if \(compactTitleBarActive\) winOptions\.webPreferences\.additionalArguments = \[COMPACT_TITLE_BAR_ARG\];/);
  const preload = read("preload.js");
  assert.ok(preload.includes(`compactTitleBar: process.argv.includes("${COMPACT_TITLE_BAR_ARG}")`));
  assert.doesNotMatch(main + preload, /titleBarOverlay|setTitleBarOverlay/);
  for (const channel of ["window-chrome:state", "window-chrome:set-native", "window-chrome:restart"]) {
    const start = main.indexOf(`ipcMain.handle('${channel}'`);
    assert.ok(start > 0, `${channel} is handled`);
    assert.match(main.slice(start, start + 200), /assertTrustedIpcSender\(event\)/);
  }
  const control = main.indexOf("ipcMain.on('window-chrome:control'");
  assert.ok(control > 0);
  const handler = main.slice(control, control + 400);
  assert.match(handler, /assertTrustedIpcSender\(event\)/);
  assert.match(handler, /event\.sender !== mainWindow\.webContents\) return;/);
  assert.match(handler, /runWindowControl\(mainWindow, String\(action \|\| ''\)\)/);
  // The Maximize button turns into Restore when the window fills the screen.
  assert.match(main, /for \(const name of \['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'\]\)/);
});

test("the top bar is the drag handle, and nothing clickable or layered over it drags the window", () => {
  const css = read("style.css");
  assert.match(css, /html\.compact-titlebar \.header \{[^}]*-webkit-app-region: drag;/);
  const noDrag = css.match(/html\.compact-titlebar :is\(([^)]*)\) \{\s*-webkit-app-region: no-drag;/);
  assert.ok(noDrag, "a no-drag rule exists");
  for (const selector of [".header .logo", ".header .logo-text", ".header-buttons > *", ".header button", ".header select", ".failure-popup", ".app-update-card"]) {
    assert.ok(noDrag[1].includes(selector), `${selector} does not drag the window`);
  }
});

test("a dialog leaves the top bar free, so the window can still be moved and closed", () => {
  const css = read("style.css");
  assert.match(css, /html\.compact-titlebar :is\(\.modal, \.onboarding-modal\) \{\s*top: var\(--titlebar-height/);
  // A dialog sized against the whole window would hide its last rows behind the edge.
  const dialogs = css.slice(css.indexOf(".modal {"), css.indexOf(".app-update-card {"));
  assert.doesNotMatch(dialogs, /\b\d+dvh/);
});

test("the window buttons are in the header, hidden unless the compact top bar is on", () => {
  const html = read("index.html");
  const header = html.slice(html.indexOf('<header class="header">'), html.indexOf("</header>"));
  for (const [id, label] of [["windowMinimizeBtn", "Minimize"], ["windowMaximizeBtn", "Maximize"], ["windowRestoreBtn", "Restore"], ["windowCloseBtn", "Close"]]) {
    assert.match(header, new RegExp(`<button type="button" class="window-control [a-z-]+" id="${id}" aria-label="${label}" title="${label}">`));
  }
  const css = read("style.css");
  assert.match(css, /\.window-controls \{\s*display: none;/);
  assert.match(css, /html\.compact-titlebar \.window-controls \{\s*display: flex;/);
  assert.match(css, /\.window-restore,\s*html\.window-maximized \.window-maximize \{\s*display: none;/);
  const script = read("public/window-chrome.js");
  assert.match(script, /api\.compactTitleBar !== true/);
  for (const [id, action] of [["windowMinimizeBtn", "minimize"], ["windowMaximizeBtn", "toggle-maximize"], ["windowRestoreBtn", "toggle-maximize"], ["windowCloseBtn", "close"]]) {
    assert.ok(script.includes(`${id}: '${action}'`), `${id} is wired`);
  }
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
  // The backend is asked first, and the window's count is read after that wait.
  const asked = handler.indexOf("const backendWork = await backendWorkInFlight();");
  const guard = handler.indexOf("if (backendWork > 0 || activeDownloadCount > 0) return { restarting: false, reason: 'downloads' };");
  assert.ok(asked > 0 && guard > asked, "both counts are checked, the window's last");
  assert.ok(guard < handler.indexOf("app.relaunch()"), "the check comes before the relaunch");
  // A backend that does not answer is not an idle backend.
  const unknown = handler.indexOf("if (backendWork === null) return { restarting: false, reason: 'unknown' };");
  assert.ok(unknown > asked && unknown < guard);
  const probe = main.slice(main.indexOf("function backendWorkInFlight()"), start);
  assert.match(probe, /request\.on\('error', \(\) => resolve\(null\)\);/);
  assert.match(probe, /if \(response\.statusCode !== 200\) return resolve\(null\);/);
  assert.doesNotMatch(probe.slice(probe.indexOf("new Promise")), /resolve\(0\)/);
  assert.match(read("script.js"), /result\.reason === 'unknown'\s*\? t\('That did not work\. Please try again\.'\)/);
  assert.match(main, /path: '\/download-requests\/in-flight',\s*headers: \{ 'X-Server-Token': serverToken/);

  // The backend counts work from the moment it is accepted until it is done:
  // every request, a scheduled job before its schedule is removed, and a single
  // download for as long as it is queued or running.
  const server = read("server.js");
  assert.match(server, /downloadWorkInFlight \+= 1;\s*try \{\s*return await work\(\);\s*\} finally \{\s*downloadWorkInFlight -= 1;/);
  assert.match(server, /return whileInFlight\(\(\) => runDownloadRequest\(clientId, requestData\)\);/);
  const scheduled = server.slice(server.indexOf("function scheduleDownloadExecution"), server.indexOf("function queueScheduledTimer"));
  const counted = scheduled.indexOf("whileInFlight(");
  assert.ok(counted >= 0, "a scheduled job is counted");
  assert.ok(scheduled.indexOf("scheduledDownloads.delete(scheduleId)") > counted, "and counted before its schedule is removed");
  assert.match(server, /whileInFlight\(\(\) => singleVideoProcessingLimit\(async \(\) => \{/);
  assert.match(server, /getDownloadRequestsInFlight: answerDownloadsInFlight,/);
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

test("a scheduled download waits while the app may be restarting, and keeps its schedule", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000000 });
  const server = read("server.js");
  const source = server.slice(server.indexOf("let downloadWorkInFlight = 0;"), server.indexOf("async function createScheduledDownload"));
  const started = [];
  const scheduledDownloads = new Map();
  const { answerDownloadsInFlight, queueScheduledTimer } = new Function(
    "scheduledDownloads", "scheduledDownloadTimers", "saveScheduledJobs", "handleDownloadRequest", "logger", "tr",
    `${source}\nreturn { answerDownloadsInFlight, queueScheduledTimer };`,
  )(scheduledDownloads, new Map(), async () => {}, (clientId, job) => {
    started.push(job.url);
    return new Promise(() => {});
  }, { error() {} }, String);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const schedule = (id) => {
    scheduledDownloads.set(id, { clientId: "a", url: id, settings: {} });
    queueScheduledTimer(id, new Date(Date.now() + 1000).toISOString());
  };

  schedule("held");
  assert.equal(answerDownloadsInFlight(), 0);
  // Even when the shutdown request fails and the app ends the backend by force.
  const shutdown = read("electron-main.js").split("function shutdownBackendServer()")[1];
  const forcedMs = Number(shutdown.match(/exitingProcess\.kill\(\);\s*\}, (\d+)\);/)[1]);
  const probeMs = 3000;
  t.mock.timers.tick(forcedMs + probeMs);
  await settle();
  assert.deepEqual(started, []);
  assert.ok(scheduledDownloads.has("held"), "a restart now still finds the schedule");

  // No restart came, so it starts by itself.
  t.mock.timers.tick(30000);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(started, ["held"]);

  // While something runs the app refuses to restart, so nothing is held back.
  assert.equal(answerDownloadsInFlight(), 1);
  schedule("free");
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(started, ["held", "free"]);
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

test("with the compact top bar the content scrolls in its own box, under the top bar", () => {
  const html = read("index.html");
  const open = html.indexOf('<div class="app-scroll" id="appScroll">');
  const footer = html.indexOf('<footer class="footer">');
  assert.ok(open > html.indexOf("</header>") && open < html.indexOf('<nav class="navigation main-nav">'));
  for (const inside of ['<main class="container">', 'id="historyPanel"']) {
    const at = html.indexOf(inside);
    assert.ok(at > open && at < footer, `${inside} scrolls`);
  }
  assert.match(html.slice(open, footer), /<\/div>\s*$/);

  const css = read("style.css");
  // Without the compact top bar the wrapper is not a box, so nothing changes there.
  assert.match(css, /\n\.app-scroll \{\s*display: contents;\s*\}/);
  assert.match(css, /html\.compact-titlebar body \{[^}]*height: 100dvh;[^}]*overflow: hidden;/);
  assert.match(css, /html\.compact-titlebar \.app-scroll \{[^}]*flex: 1 1 0;[^}]*overflow-y: auto;/);
  assert.match(css, /html\.compact-titlebar \.footer \{\s*position: static;/);
  assert.match(css, /html\.compact-titlebar \.header \{[^}]*flex-shrink: 0;/);

  // The scroll-to-top button and the keyboard follow the box.
  const script = read("script.js");
  assert.match(script, /scrollBox \? scrollBox\.scrollTop : window\.pageYOffset/);
  assert.match(script, /scrollTarget\.addEventListener\('scroll', toggleScrollButton\)/);
  const chrome = read("public/window-chrome.js");
  assert.match(chrome, /document\.addEventListener\('keydown', scrollKeys\)/);
  // From the page itself, or from a button in the top bar or footer; never from a field.
  assert.match(chrome, /target\.closest\('\.header, \.footer'\) !== null;/);
  assert.match(chrome, /if \(!onPage && !onBar\) return;/);
  assert.match(chrome, /if \(onBar && event\.key === ' '\) return;/);
});
