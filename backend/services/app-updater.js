"use strict";

const { tr } = require("../utils/ui-message");

// In-app updates for GetVideosLocally.
//
// Installed copies (NSIS) use electron-updater: the new version downloads in
// the background and installs on "Restart to update" (or the next time the app
// quits). The installer upgrades in place, and settings, history and
// downloads live in the user's AppData, so they carry over.
//
// Portable copies cannot replace themselves, so they only compare against the
// latest GitHub release and point the user to the download page.
//
// Betas are opt-in ("Get beta versions" in Settings > About). They are GitHub
// pre-releases: with the setting off, only the "latest" release counts, and
// GitHub never marks a pre-release as latest, so a beta cannot reach anyone
// who did not ask for it.

const RELEASES_PAGE_URL = "https://getvideoslocally.com/#download";
const LATEST_RELEASE_API =
  "https://api.github.com/repos/FCGLITCHES/GetVideosLocally/releases/latest";
const RELEASES_API =
  "https://api.github.com/repos/FCGLITCHES/GetVideosLocally/releases?per_page=20";

// Orders versions like semver: 3.3.0-beta.2 < 3.3.0-beta.10 < 3.3.0.
function compareVersions(a, b) {
  const split = (value) => {
    const [main, pre = ""] = String(value || "").replace(/^v/, "").split("-", 2);
    return { main: main.split(".").map((n) => parseInt(n, 10) || 0), pre: pre ? pre.split(".") : [] };
  };
  const va = split(a);
  const vb = split(b);
  for (let i = 0; i < Math.max(va.main.length, vb.main.length); i++) {
    const diff = (va.main[i] || 0) - (vb.main[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (!va.pre.length || !vb.pre.length) return Math.sign(vb.pre.length - va.pre.length);
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const bothNumbers = /^\d+$/.test(x) && /^\d+$/.test(y);
    const diff = bothNumbers ? Number(x) - Number(y) : x.localeCompare(y);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function isPrerelease(version) {
  return /-/.test(String(version || "").replace(/^v/, ""));
}

function createAppUpdater({
  currentVersion,
  canSelfUpdate,
  getAutoUpdater,
  getActiveDownloadCount,
  prepareForInstall = async () => {},
  fetchImpl = globalThis.fetch,
  onStatus = () => {},
  logger = console,
}) {
  let state = {
    status: "idle", // idle | checking | up-to-date | downloading | ready | available-manual | error
    currentVersion,
    latestVersion: null,
    progress: 0,
    canSelfUpdate: Boolean(canSelfUpdate),
    downloadUrl: RELEASES_PAGE_URL,
    lastChecked: null,
    error: null,
    beta: false,
  };
  let updater = null;
  let checking = null;

  function setState(patch) {
    state = { ...state, ...patch };
    try {
      onStatus({ ...state });
    } catch (error) {
      logger.warn?.("App update status listener failed:", error.message);
    }
  }

  function getUpdater() {
    if (updater || !state.canSelfUpdate) return updater;
    updater = getAutoUpdater();
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.allowPrerelease = false;
    updater.logger = null;
    updater.on("checking-for-update", () => setState({ status: "checking", error: null }));
    updater.on("update-not-available", () =>
      setState({ status: "up-to-date", latestVersion: currentVersion, lastChecked: Date.now() }),
    );
    updater.on("update-available", (info) =>
      setState({ status: "downloading", latestVersion: info?.version || null, progress: 0, lastChecked: Date.now() }),
    );
    updater.on("download-progress", (progress) =>
      setState({ status: "downloading", progress: Math.round(progress?.percent || 0) }),
    );
    updater.on("update-downloaded", (info) =>
      setState({ status: "ready", latestVersion: info?.version || state.latestVersion, progress: 100 }),
    );
    updater.on("error", (error) => {
      logger.warn?.("App update failed:", error?.message || error);
      // A finished download stays installable even if a later check fails.
      if (state.status !== "ready") setState({ status: "error", error: tr("Couldn't check for updates. Try again later.") });
    });
    return updater;
  }

  async function checkPortable(beta) {
    // Once a newer version has been found, a later check must not hide it: the
    // header button and the update card stay up while the copy looks again.
    const foundEarlier = state.status === "available-manual";
    if (!foundEarlier) setState({ status: "checking", error: null });
    try {
      const response = await fetchImpl(beta ? RELEASES_API : LATEST_RELEASE_API, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "GetVideosLocally-App" },
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      const answer = await response.json();
      // With betas on, the newest published release counts, beta or not.
      const release = beta
        ? (Array.isArray(answer) ? answer : [])
            .filter((entry) => entry && !entry.draft && entry.tag_name)
            .sort((x, y) => compareVersions(y.tag_name, x.tag_name))[0] || {}
        : answer;
      const latestVersion = String(release.tag_name || "").replace(/^v/, "");
      const newer = latestVersion && compareVersions(latestVersion, currentVersion) > 0;
      setState({
        status: newer ? "available-manual" : "up-to-date",
        latestVersion: latestVersion || currentVersion,
        lastChecked: Date.now(),
      });
    } catch (error) {
      logger.warn?.("Portable update check failed:", error.message);
      if (!foundEarlier) setState({ status: "error", error: tr("Couldn't check for updates. Try again later.") });
    }
  }

  async function check({ beta = false } = {}) {
    if (state.status === "ready" || state.status === "downloading") return { ...state };
    if (checking) return checking;
    const wantsBeta = beta === true;
    if (state.beta !== wantsBeta) setState({ beta: wantsBeta });
    checking = (async () => {
      try {
        if (!state.canSelfUpdate) {
          await checkPortable(wantsBeta);
        } else {
          setState({ status: "checking", error: null });
          const autoUpdater = getUpdater();
          // Off: only the "latest" (stable) release. A beta copy then moves to
          // the next stable release and never back to an older one.
          autoUpdater.allowPrerelease = wantsBeta;
          autoUpdater.allowDowngrade = false;
          await autoUpdater.checkForUpdates();
        }
      } catch (error) {
        logger.warn?.("Update check failed:", error?.message || error);
        if (state.status !== "ready") setState({ status: "error", error: tr("Couldn't check for updates. Try again later.") });
      } finally {
        checking = null;
      }
      return { ...state };
    })();
    return checking;
  }

  let installing = false;
  async function install() {
    if (state.status !== "ready" || !updater) return { ok: false, reason: "not-ready" };
    if (getActiveDownloadCount() > 0) return { ok: false, reason: "downloads-active" };
    if (installing) return { ok: true };
    installing = true;
    // Reply to the window first, then save state and hand over to the
    // installer: silent install, then reopen the app on the new version.
    setImmediate(async () => {
      try {
        await prepareForInstall();
      } catch (error) {
        logger.warn?.("Preparing for update failed:", error?.message || error);
      }
      updater.quitAndInstall(true, true);
    });
    return { ok: true };
  }

  return {
    check,
    install,
    getState: () => ({ ...state }),
  };
}

module.exports = { createAppUpdater, compareVersions, isPrerelease, RELEASES_PAGE_URL };
