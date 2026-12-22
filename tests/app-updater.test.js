const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("fs");
const path = require("path");

const {
  createAppUpdater,
  compareVersions,
  RELEASES_PAGE_URL,
} = require("../backend/services/app-updater");

const quietLogger = { warn() {}, info() {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeAutoUpdater({ onCheck } = {}) {
  const updater = new EventEmitter();
  updater.installCalls = [];
  updater.checkForUpdates = async () => {
    updater.emit("checking-for-update");
    if (onCheck) await onCheck(updater);
  };
  updater.quitAndInstall = (...args) => updater.installCalls.push(args);
  return updater;
}

test("compareVersions orders release numbers", () => {
  assert.equal(compareVersions("3.2.12", "3.2.11"), 1);
  assert.equal(compareVersions("v3.2.11", "3.2.11"), 0);
  assert.equal(compareVersions("3.2.9", "3.2.10"), -1);
  assert.equal(compareVersions("3.3", "3.2.99"), 1);
  assert.equal(compareVersions("", "3.2.11"), -1);
});

test("installed copies download in the background and install only when ready", async () => {
  const statuses = [];
  const updater = fakeAutoUpdater({
    onCheck: async (u) => {
      u.emit("update-available", { version: "3.2.13" });
      u.emit("download-progress", { percent: 41.6 });
    },
  });
  const app = createAppUpdater({
    currentVersion: "3.2.12",
    canSelfUpdate: true,
    getAutoUpdater: () => updater,
    getActiveDownloadCount: () => 0,
    onStatus: (s) => statuses.push(s.status),
    logger: quietLogger,
  });

  const state = await app.check();
  assert.equal(state.status, "downloading");
  assert.equal(state.progress, 42);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.deepEqual(await app.install(), { ok: false, reason: "not-ready" });

  updater.emit("update-downloaded", { version: "3.2.13" });
  assert.equal(app.getState().status, "ready");
  assert.equal(app.getState().latestVersion, "3.2.13");
  // A check while an update waits does not throw it away.
  assert.equal((await app.check()).status, "ready");
  assert.ok(statuses.includes("checking"));
});

test("restart to update waits for downloads and saves before installing", async () => {
  let active = 2;
  const order = [];
  const updater = fakeAutoUpdater();
  updater.quitAndInstall = (...args) => order.push(["install", ...args]);
  const app = createAppUpdater({
    currentVersion: "3.2.12",
    canSelfUpdate: true,
    getAutoUpdater: () => updater,
    getActiveDownloadCount: () => active,
    prepareForInstall: async () => {
      await tick();
      order.push(["prepare"]);
    },
    logger: quietLogger,
  });
  await app.check();
  updater.emit("update-downloaded", { version: "3.2.13" });

  assert.deepEqual(await app.install(), { ok: false, reason: "downloads-active" });
  await tick();
  assert.deepEqual(order, []);

  active = 0;
  assert.deepEqual(await app.install(), { ok: true });
  assert.deepEqual(await app.install(), { ok: true });
  for (let i = 0; i < 5; i++) await tick();
  // Saved first, installed once, silently, and the app reopens.
  assert.deepEqual(order, [["prepare"], ["install", true, true]]);
});

test("a failed later check keeps a finished update installable", async () => {
  const updater = fakeAutoUpdater();
  const app = createAppUpdater({
    currentVersion: "3.2.12",
    canSelfUpdate: true,
    getAutoUpdater: () => updater,
    getActiveDownloadCount: () => 0,
    logger: quietLogger,
  });
  await app.check();
  updater.emit("update-downloaded", { version: "3.2.13" });
  updater.emit("error", new Error("offline"));
  assert.equal(app.getState().status, "ready");
});

test("portable copies point to the download page when a newer release exists", async () => {
  const calls = [];
  const release = (tag) => async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ tag_name: tag }) };
  };
  const make = (fetchImpl) =>
    createAppUpdater({
      currentVersion: "3.2.12",
      canSelfUpdate: false,
      getAutoUpdater: () => {
        throw new Error("portable copies never load electron-updater");
      },
      getActiveDownloadCount: () => 0,
      fetchImpl,
      logger: quietLogger,
    });

  const newer = await make(release("v3.2.13")).check();
  assert.equal(newer.status, "available-manual");
  assert.equal(newer.latestVersion, "3.2.13");
  assert.equal(newer.downloadUrl, RELEASES_PAGE_URL);
  assert.match(calls[0].url, /api\.github\.com\/repos\/FCGLITCHES\/GetVideosLocally\/releases\/latest$/);

  assert.equal((await make(release("v3.2.12")).check()).status, "up-to-date");

  const offline = await make(async () => ({ ok: false, status: 503 })).check();
  assert.equal(offline.status, "error");
  assert.match(offline.error, /Try again later/);

  const portable = make(release("v3.2.13"));
  await portable.check();
  assert.deepEqual(await portable.install(), { ok: false, reason: "not-ready" });
});

test("a portable copy keeps showing a found update while it checks again", async () => {
  let answer = async () => ({ ok: true, json: async () => ({ tag_name: "v3.2.13" }) });
  const seen = [];
  const portable = createAppUpdater({
    currentVersion: "3.2.12",
    canSelfUpdate: false,
    getAutoUpdater: () => {
      throw new Error("portable copies never load electron-updater");
    },
    getActiveDownloadCount: () => 0,
    fetchImpl: (...args) => answer(...args),
    onStatus: (state) => seen.push(state.status),
    logger: quietLogger,
  });
  assert.equal((await portable.check()).status, "available-manual");

  seen.length = 0;
  answer = async () => ({ ok: false, status: 503 });
  const offline = await portable.check();
  assert.equal(offline.status, "available-manual");
  assert.equal(offline.latestVersion, "3.2.13");
  assert.deepEqual(seen, [], "no checking or error state flashes the update away");

  answer = async () => ({ ok: true, json: async () => ({ tag_name: "v3.2.14" }) });
  const newer = await portable.check();
  assert.equal(newer.status, "available-manual");
  assert.equal(newer.latestVersion, "3.2.14");
});

test("release config publishes the files the in-app updater needs", () => {
  const builder = require("../electron-builder.json");
  const manifest = require("../package.json");
  assert.deepEqual(builder.publish, [
    { provider: "github", owner: "FCGLITCHES", repo: "GetVideosLocally", releaseType: "release" },
  ]);
  // latest.yml names this file, so the uploaded asset must keep the name.
  assert.equal(builder.nsis.artifactName, "GetVideosLocally.Setup.${version}.${ext}");
  assert.match(manifest.scripts["build:installer"], /--publish never$/);
  assert.ok(manifest.dependencies["electron-updater"]);
});

test("the app wires updates, settings backup and the About page", () => {
  const root = path.join(__dirname, "..");
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const main = read("electron-main.js");
  const preload = read("preload.js");
  const renderer = read("script.js");
  const html = read("index.html");
  const server = read("server.js");

  // Only installed copies (which ship app-update.yml) replace themselves.
  assert.match(main, /fs\.existsSync\(path\.join\(process\.resourcesPath, 'app-update\.yml'\)\)/);
  assert.match(main, /prepareForInstall: async \(\) => \{[^}]*flushRendererStorage\(\);[^}]*await shutdownBackendServer\(\);/);
  for (const name of [
    "readSettingsBackup",
    "writeSettingsBackup",
    "getAppInfo",
    "checkForAppUpdate",
    "getAppUpdateState",
    "installAppUpdate",
    "onAppUpdateStatus",
  ]) {
    assert.match(preload, new RegExp(`\\b${name}\\b`), `preload exposes ${name}`);
  }
  assert.match(renderer, /autoCheckUpdates: true/);
  assert.match(renderer, /function scheduleAppUpdateChecks\(/);
  for (const id of [
    "settingsTab-about",
    "settingsPanel-about",
    "aboutVersion",
    "checkAppUpdateBtn",
    "autoCheckUpdates",
    "aboutReportProblemBtn",
    "aboutExtensionBtn",
    "appUpdateBtn",
    "appUpdateCard",
    "appUpdateCardAction",
    "appUpdateCardClose",
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html has #${id}`);
  }
  // The page shows the running version, not a hard-coded one.
  assert.match(server, /data-app-version="\$\{version\}"/);
});

test("versions order like semver, betas before their release", () => {
  const { isPrerelease } = require("../backend/services/app-updater");
  assert.equal(compareVersions("3.3.0-beta.2", "3.2.13"), 1);
  assert.equal(compareVersions("3.3.0", "3.3.0-beta.2"), 1);
  assert.equal(compareVersions("3.3.0-beta.10", "3.3.0-beta.2"), 1);
  assert.equal(compareVersions("v3.3.0-beta.2", "3.3.0-beta.2"), 0);
  assert.equal(isPrerelease("3.3.0-beta.2"), true);
  assert.equal(isPrerelease("3.3.0"), false);
});

test("betas are opt-in: installed copies only look at pre-releases when asked", async () => {
  const seen = [];
  const updater = fakeAutoUpdater({ onCheck: async (u) => { seen.push(u.allowPrerelease); u.emit("update-not-available"); } });
  const app = createAppUpdater({
    currentVersion: "3.3.0-beta.2",
    canSelfUpdate: true,
    getAutoUpdater: () => updater,
    getActiveDownloadCount: () => 0,
    logger: quietLogger,
  });
  await app.check();
  await app.check({ beta: true });
  await app.check({ beta: "yes" });
  assert.deepEqual(seen, [false, true, false]);
  assert.equal(updater.allowDowngrade, false, "turning betas off never installs an older version");
  assert.equal(app.getState().beta, false);
});

test("betas are opt-in: a portable copy reads all releases only when asked", async () => {
  const urls = [];
  const releases = [
    { tag_name: "v3.3.0-beta.2", prerelease: true },
    { tag_name: "v3.3.0-beta.3", draft: true },
    { tag_name: "v3.2.13" },
  ];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => (url.endsWith("/latest") ? releases[2] : releases) };
  };
  const make = () => createAppUpdater({
    currentVersion: "3.2.13",
    canSelfUpdate: false,
    getAutoUpdater: () => { throw new Error("portable"); },
    getActiveDownloadCount: () => 0,
    fetchImpl,
    logger: quietLogger,
  });
  assert.equal((await make().check()).status, "up-to-date");
  const beta = await make().check({ beta: true });
  assert.equal(beta.status, "available-manual");
  assert.equal(beta.latestVersion, "3.3.0-beta.2", "drafts are never offered");
  assert.match(urls[0], /\/releases\/latest$/);
  assert.match(urls[1], /\/releases\?per_page=20$/);
});

test("the beta setting is off by default and passed to every update check", () => {
  const root = path.join(__dirname, "..");
  const renderer = fs.readFileSync(path.join(root, "script.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(renderer, /betaUpdates: false/);
  assert.match(renderer, /checkForAppUpdate\(\{ beta: userSettings\.betaUpdates === true \}\)/);
  assert.match(html, /<input type="checkbox" id="betaUpdates" name="betaUpdates">/);
});
