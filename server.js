"use strict";

require("dotenv").config();

// Set UTF-8 encoding for proper Unicode support (Arabic, etc.)
process.env.PYTHONIOENCODING = "utf-8";
if (process.platform === "win32") process.env.LANG = "en_US.UTF-8";

const { logger, LOG_FILE } = require("./backend/utils/logger");
const express = require("express");
const { spawn, exec } = require("child_process");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const cors = require("cors");
const http = require("http");
const https = require("https");
const WebSocket = require("ws");
const url = require("url");
const os = require("os");
const { promisify } = require("util");
const globAsync = promisify(require("glob"));
const { loadEnv } = require("./backend/config/env");
const { isLocalOrigin, createLocalRequestGuard } = require("./backend/middleware/local-origin");
const { assertMediaUrl } = require("./backend/utils/media-url");
const {
  tr,
  uiMessage,
  uiException,
  classificationFields,
} = require("./backend/utils/ui-message");
const { createManagedTool } = require("./backend/services/tool-store");
const { describeFailure, withToolOutput } = require("./backend/services/failure-detail");
const {
  collectDiagnostics,
  inspectCookies,
  matchSignatures,
  summarizeCookieHealth,
} = require("./backend/services/diagnostics-report");
const { getCookiesFilePath, isValidCookiesText } = require("./backend/utils/cookie-storage");
const { cleanBrowserChoices, createExtensionRouter, listPairings: listExtensionPairings } = require("./backend/routes/extension-routes");
const { createDownloadProgress } = require("./backend/services/download-progress");
const tiktokPhoto = require("./backend/services/tiktok-photo");
const { postAddress } = require("./backend/services/post-address");
const { createRedditPosts } = require("./backend/services/reddit-post");
// Ports the browser extension tries, in order. Keep in step with
// browser-extension/background.js.
const EXTENSION_PORTS = Array.from({ length: 10 }, (_, index) => 9875 + index);
const {
  hasCookiesForUrl,
  hasOnlySignedOutCookies,
  mergeRunCookies,
  siteForUrl,
  summarizeCookieSites,
} = require("./backend/utils/cookie-jar");
const {
  buildSponsorBlockArgs,
  detectSiteKeyFromUrl,
  getSiteDownloadProfile,
  hasSponsorBlockArgs,
  stripSponsorBlockArgs,
  resolveDownloadConcurrency,
  resolveSiteConcurrency,
} = require("./backend/config/download-config");
const { createDownloadState } = require("./backend/state/download-state");
const { HistoryIndex } = require("./backend/state/history-index");
const {
  createMetadataService,
} = require("./backend/services/metadata-service");
const {
  createPlaylistService,
} = require("./backend/services/playlist-service");
const { findPagePicture } = require("./backend/services/page-picture");
const {
  createDownloadCompletionService,
  getUniqueFolderPath,
  sanitizeFilename,
} = require("./backend/services/download-runner");
const {
  ERROR_CODES,
  classifyRuntimeError,
  createClassifiedError,
  withoutSponsorBlockLines,
} = require("./backend/services/error-classifier");
const {
  createUsageTelemetry,
  detectChannel: detectInstallChannel,
  fileSize: usageTelemetryFileSize,
} = require("./backend/services/usage-telemetry");
const {
  createOutputNameReservations,
  findMatchingDownload,
} = require("./backend/services/download-dedupe");
const {
  createSiteRequestGuard,
} = require("./backend/services/site-request-guard");
const { sendProblemReport } = require("./backend/services/problem-report");
const {
  installFfmpegRelease,
  pickTrustedFfmpegUpdate,
  loadFfmpegChecksumManifest,
  readFfmpegVersion,
} = require("./backend/services/ffmpeg-update-security");
const {
  readBinaryVersion,
  updateYtDlpTool,
} = require("./backend/services/ytdlp-updater");
const {
  buildSubtitleArgs,
  computeSiteRetryDelayMs,
  createTransferSpeedEstimator,
  ensureOrganizedTargetDir,
  getSiteKeyFromUrl,
  getHdrFormatSortKey,
  normalizeVideoTargetHeight,
  shouldSmartRetry,
} = require("./backend/utils/download-job-helpers");
const { createWebSocketHub } = require("./backend/websocket/client-hub");
const { registerApiRoutes } = require("./backend/routes/api-routes");
const { registerSubscriptionRoutes } = require("./backend/routes/subscription-routes");
const { createSubscriptionService } = require("./backend/services/subscription-service");
const {
  contentFilter_isBlockedUrl,
} = require("./backend/shared/content-filter");
const {
  generateToken,
  createAuthMiddleware,
  isValidToken,
} = require("./backend/middleware/auth");
const {
  createRateLimiter,
  strictLimiter,
  standardLimiter,
  looseLimiter,
} = require("./backend/middleware/rate-limit");

logger.info("[server.js] Server process started.");
logger.info(
  "[server.js] Received YTDLP_PATH from env: ",
  process.env.YTDLP_PATH,
);
logger.info(
  "[server.js] Received FFMPEG_PATH from env: ",
  process.env.FFMPEG_PATH,
);
logger.info(
  "[server.js] Received NODE_BINARY from env: ",
  process.env.NODE_BINARY,
);

const env = loadEnv(process.env);

(async () => {
  // Dynamically import ESM modules
  const open = (await import("open")).default;
  const getPort = (await import("get-port")).default;

  const preferredPort = env.PORT;
  // A short, fixed list so the browser extension can find the app even when
  // the first port is taken.
  const PORT = await getPort({
    port: [preferredPort, ...EXTENSION_PORTS.filter((port) => port !== preferredPort)],
    host: "127.0.0.1",
  });
  const fallbackUserDataRoot =
    process.platform === "win32"
      ? path.join(process.env.APPDATA || os.homedir(), "GetVideosLocally")
      : path.join(os.homedir(), ".getvideoslocally");
  let writableDataRoot =
    env.USER_DATA_PATH || process.env.USER_DATA_PATH || __dirname;
  if (writableDataRoot.includes("app.asar")) {
    writableDataRoot = fallbackUserDataRoot;
  }
  const runtimeDataDir = path.join(writableDataRoot, "data");
  let DOWNLOAD_DIR = path.join(writableDataRoot, "downloads");

  // Safety: Never allow app.asar in the path
  if (DOWNLOAD_DIR.includes("app.asar") || DOWNLOAD_DIR.includes("app.asa")) {
    DOWNLOAD_DIR = path.join(fallbackUserDataRoot, "downloads");
  }

  if (!fs.existsSync(runtimeDataDir)) {
    fs.mkdirSync(runtimeDataDir, { recursive: true });
  }

  logger.info("[server.js] FINAL DOWNLOAD_DIR:", DOWNLOAD_DIR);
  if (!fs.existsSync(DOWNLOAD_DIR)) {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  }

  const ffmpegChecksums = loadFfmpegChecksumManifest(
    path.join(__dirname, "ffmpeg-checksums.json"),
    logger,
  );

  function readAppVersion() {
    try {
      return require("./package.json").version;
    } catch (_) {
      return null;
    }
  }

  // Anonymous usage statistics. Off here until the window turns it on after the
  // setup guide or from Settings (see usage-telemetry.js).
  const usageTelemetry = createUsageTelemetry({
    userDataPath: writableDataRoot,
    appVersion: readAppVersion(),
    getExtensionBrowsers: () =>
      listExtensionPairings(env.USER_DATA_PATH || fallbackUserDataRoot).map((pairing) => pairing.browser),
    logger,
  });
  usageTelemetry.init().catch((error) =>
    logger.warn("[usage-telemetry] init failed:", error.message),
  );
  // Why a download failed, as a label for usage statistics: the first failure
  // signature found in the error text. Links are taken out first, so a word in
  // an address cannot match, and only the label leaves this function.
  const failureReasonForStats = (error) =>
    matchSignatures(
      [error?.message, error?.toolOutput]
        .filter((part) => typeof part === "string")
        .join("\n")
        .replace(/https?:\/\/\S+/gi, ""),
    )[0]?.id || null;

  // What the saved cookies hold for a link's site, as one label.
  async function cookieStateForStats(url) {
    try {
      const cookiesPath = await getCookiesPath();
      if (!cookiesPath) return "none";
      const text = await fs.promises.readFile(cookiesPath, "utf8");
      const sites = summarizeCookieSites(text);
      if (!sites.length) return "invalid";
      const status = sites.find((site) => site.id === siteForUrl(url)?.id)?.status;
      return status ? status.replace("-", "_") : "other_sites";
    } catch (_) {
      return "invalid";
    }
  }

  // One place for every failed download, so each is counted with the same
  // detail: only labels leave here, never the error text (failure-detail.js).
  async function recordFailedDownload(error, { url, classification, attempts, stage, fallbackStage, ...details }) {
    try {
      const failure = describeFailure(error, { stage, fallbackStage });
      const category = classification?.category;
      usageTelemetry.recordDownloadFinished({
        ...details,
        result: "failed",
        url,
        errorCategory: category && category !== "unknown" ? category : failure.category,
        errorReason: failureReasonForStats(error),
        failure: {
          ...failure,
          code: classification?.code,
          cookies: await cookieStateForStats(url),
          ytdlpVersion: ytdlpTool.get().version,
          attempts,
        },
      });
    } catch (recordError) {
      logger.warn("[usage-telemetry] Could not record a failure:", recordError.message);
    }
  }

  const PAUSED_JOBS_FILE = path.join(writableDataRoot, "paused_jobs.json");
  const SCHEDULED_JOBS_FILE = path.join(writableDataRoot, "scheduled_jobs.json");
  const FAILED_JOBS_FILE = path.join(writableDataRoot, "failed_jobs.json");
  const HISTORY_INDEX_FILE = path.join(runtimeDataDir, "history-index.json");
  const METADATA_CACHE_FILE = path.join(
    runtimeDataDir,
    "metadata-cache.json",
  );
  const PLAYLIST_CACHE_FILE = path.join(runtimeDataDir, "playlist-cache.json");
  const downloadState = createDownloadState({
    pausedJobsFile: PAUSED_JOBS_FILE,
    scheduledJobsFile: SCHEDULED_JOBS_FILE,
    failedJobsFile: FAILED_JOBS_FILE,
    logger: logger,
    appVersion: require("./package.json").version,
  });
  const {
    clients,
    activeProcesses,
    downloadQueue,
    pausedDownloads,
    scheduledDownloads,
    failedDownloads,
    clientAutoUpdateSettings,
    loadFailedJobs,
    loadPausedJobs,
    loadScheduledJobs,
    markDirty,
    saveFailedJobs,
    savePausedJobs,
    saveScheduledJobs,
    saveRuntimeState,
  } = downloadState;
  const historyIndex = new HistoryIndex({
    filePath: HISTORY_INDEX_FILE,
    logger: logger,
  });
  await loadPausedJobs();
  await historyIndex._loadPromise;

  // Set up executables with unified env var reading (support legacy names for compatibility)
  const exeName = (name) => (process.platform === "win32" ? `${name}.exe` : name);
  // The tools bundled with the app (bin/ in development).
  const bundledTool = (name) => path.join(__dirname, "bin", exeName(name));
  const pickBundled = (fromEnv, name) => {
    if (fromEnv) return fromEnv;
    return fs.existsSync(bundledTool(name)) ? bundledTool(name) : null;
  };
  const bundledYtdlp = pickBundled(process.env.YTDLP_PATH || process.env.YTDLPPATH, "yt-dlp");
  const bundledFfmpeg = pickBundled(process.env.FFMPEG_PATH || process.env.FFMPEGPATH, "ffmpeg");
  let nodeExecutable = process.env.NODE_BINARY;
  if (!nodeExecutable && fs.existsSync(bundledTool("node"))) {
    nodeExecutable = bundledTool("node");
  }

  // Updates go into versioned folders under the data folder (see
  // backend/services/tool-store.js); the bundled copies are never changed.
  // A tool on the system PATH is left to the package manager.
  const toolsRoot = path.join(writableDataRoot, "tools");
  const isUpdatableFile = (filePath) => Boolean(filePath) && path.isAbsolute(filePath) && fs.existsSync(filePath);
  const ytdlpTool = await createManagedTool({
    name: "yt-dlp",
    mainFile: exeName("yt-dlp"),
    rootDir: toolsRoot,
    bundledPath: bundledYtdlp || "yt-dlp",
    // Copy kept up to date by earlier versions of the app (AppImage and
    // system-wide installs).
    extraPaths: [path.join(writableDataRoot, "bin", exeName("yt-dlp"))],
    updatable: isUpdatableFile(bundledYtdlp),
    versionOf: readBinaryVersion,
    logger,
  });
  const ffmpegTool = await createManagedTool({
    name: "ffmpeg",
    mainFile: exeName("ffmpeg"),
    rootDir: toolsRoot,
    bundledPath: bundledFfmpeg || "ffmpeg",
    // The in-app FFmpeg update installs the Windows build. On Linux and
    // macOS, FFmpeg ships with the app and changes when the app updates.
    updatable: process.platform === "win32" && isUpdatableFile(bundledFfmpeg),
    versionOf: readFfmpegVersion,
    logger,
  });
  await Promise.all([ytdlpTool.init(), ffmpegTool.init()]);

  // ffprobe always comes from the same folder as the FFmpeg it belongs to.
  const ffprobeFor = (ffmpegPath) => {
    if (!ffmpegPath || !path.isAbsolute(ffmpegPath)) return "ffprobe";
    const candidate = path.join(path.dirname(ffmpegPath), exeName("ffprobe"));
    return fs.existsSync(candidate) ? candidate : "ffprobe";
  };

  // The versions new processes start with. Running processes keep theirs.
  let ytdlpExecutable = ytdlpTool.get().path;
  let ffmpegExecutable = ffmpegTool.get().path;
  let ffprobeExecutable = ffprobeFor(ffmpegExecutable);
  function refreshToolPaths() {
    ytdlpExecutable = ytdlpTool.get().path;
    ffmpegExecutable = ffmpegTool.get().path;
    ffprobeExecutable = ffprobeFor(ffmpegExecutable);
    global.ytdlpExecutable = ytdlpExecutable;
    global.ffmpegExecutable = ffmpegExecutable;
    global.ffprobeExecutable = ffprobeExecutable;
  }
  refreshToolPaths();
  global.nodeExecutable = nodeExecutable;

  // Every process the app starts takes the current yt-dlp and FFmpeg for its
  // whole life: their folders stay on disk until it exits, even if an update
  // makes a newer version current meanwhile. yt-dlp needs both, because it
  // runs FFmpeg itself for merging.
  function leaseTools() {
    const ytdlp = ytdlpTool.lease();
    const ffmpeg = ffmpegTool.lease();
    let released = false;
    return {
      ytdlp: ytdlp.path,
      ffmpeg: ffmpeg.path,
      ffprobe: ffprobeFor(ffmpeg.path),
      release() {
        if (released) return;
        released = true;
        ytdlp.release();
        ffmpeg.release();
      },
    };
  }
  function releaseOnExit(child, release) {
    child.once("close", release);
    child.once("error", release);
  }

  logger.info("[server.js] Effective ytdlpExecutable: ", ytdlpExecutable);
  logger.info("[server.js] Effective ffmpegExecutable: ", ffmpegExecutable);
  logger.info("[server.js] Effective ffprobeExecutable: ", ffprobeExecutable);
  logger.info(
    "[server.js] Effective nodeExecutable: ",
    nodeExecutable || "NOT SET - 4K may fail",
  );

  // ==================== AUTO-UPDATE SYSTEM ====================
  // A tool update never touches a binary that is running: the new version
  // goes into its own folder and becomes current for processes started after
  // it, so downloads never wait for an update and updates never wait for
  // downloads.
  let toolUpdateRun = null;
  let toolUpdateRunForced = false;

  function checkAndUpdateTools(forceCheck = false, notifyClients = false) {
    // Callers share one run. A forced check that arrives during a routine one
    // would only get its "checked recently" result, so it runs right after.
    if (!toolUpdateRun || (forceCheck && !toolUpdateRunForced)) {
      const previous = toolUpdateRun;
      const next = (previous ? previous.catch(() => {}) : Promise.resolve())
        .then(() => runToolUpdates(forceCheck, notifyClients))
        .finally(() => {
          if (toolUpdateRun === next) {
            toolUpdateRun = null;
            toolUpdateRunForced = false;
          }
        });
      toolUpdateRun = next;
      toolUpdateRunForced = forceCheck;
    }
    return toolUpdateRun;
  }

  async function runToolUpdates(forceCheck, notifyClients) {
    logger.info("🔄 Starting tool updates...");
    try {
      const ytdlpResult = await updateYtDlp(forceCheck);
      const ffmpegResult = await updateFFmpeg(forceCheck);

      logger.info("✅ Tool update check completed");

      if (notifyClients) {
        const updateMessage = {
          type: "tool_update_complete",
          ytdlp: {
            updated: ytdlpResult.updated || false,
            oldVersion: ytdlpResult.oldVersion,
            newVersion: ytdlpResult.newVersion,
            error: ytdlpResult.error,
          },
          ffmpeg: {
            updated: ffmpegResult.updated || false,
            oldVersion: ffmpegResult.oldVersion,
            newVersion: ffmpegResult.newVersion,
            error: ffmpegResult.error,
          },
        };

        wsHub.broadcast(updateMessage);
      }

      return { ytdlp: ytdlpResult, ffmpeg: ffmpegResult };
    } catch (error) {
      logger.error("❌ Error during tool updates:", error);
      return { error: error.message };
    }
  }

  async function updateYtDlp(forceCheck = false) {
    try {
      logger.info("🔄 Checking yt-dlp for updates...");
      const currentVersion = await getToolVersion(ytdlpExecutable);
      logger.info(`📋 Current yt-dlp version: ${currentVersion}`);

      if (!forceCheck) {
        const lastUpdateCheck = getLastUpdateCheck("ytdlp");
        const daysSinceLastCheck =
          (Date.now() - lastUpdateCheck) / (1000 * 60 * 60 * 24);

        if (daysSinceLastCheck < 3) {
          logger.info(
            `⏰ yt-dlp update check skipped (last checked ${Math.round(daysSinceLastCheck)} days ago)`,
          );
          return {
            updated: false,
            currentVersion,
            reason: tr("Update check skipped (checked recently)"),
          };
        }
      }

      if (!ytdlpTool.canUpdate) {
        return {
          updated: false,
          currentVersion,
          reason: tr("yt-dlp is not bundled with the app; update it with your package manager"),
        };
      }

      const result = await updateYtDlpTool({ tool: ytdlpTool, logger });
      setLastUpdateCheck("ytdlp");

      if (result.upToDate) {
        logger.info(`ℹ️ yt-dlp is up to date (${result.version})`);
        return {
          updated: false,
          currentVersion,
          reason: tr("Already up to date"),
        };
      }

      refreshToolPaths();
      logger.info(
        `✅ yt-dlp ${result.version} verified (sha256 ${result.sha256}) and current: ${currentVersion} → ${result.version}. Running downloads keep the version they started with.`,
      );
      return {
        updated: true,
        oldVersion: currentVersion,
        newVersion: `yt-dlp ${result.version}`,
      };
    } catch (error) {
      logger.error("❌ Error updating yt-dlp:", error.message);
      return { updated: false, error: error.message };
    }
  }

  // "ffmpeg version 8.1.1-essentials_build-www.gyan.dev Copyright ..." -> "8.1.1"
  function shortFfmpegVersion(versionLine) {
    const match = String(versionLine || "").match(/ffmpeg version\s+n?(\d+(?:\.\d+)*)/i);
    return match ? match[1] : versionLine;
  }

  async function updateFFmpeg(forceCheck = false) {
    try {
      logger.info("🔄 Checking FFmpeg for updates...");
      let currentVersion = await getToolVersion(ffmpegExecutable);
      logger.info(`📋 Current FFmpeg version: ${currentVersion}`);

      if (currentVersion === "unknown" || currentVersion === "error") {
        logger.info(
          "🔄 FFmpeg version unknown, testing if executable works...",
        );
        const isWorking = await testFFmpegWorking();
        currentVersion = isWorking
          ? "Working (version unknown)"
          : "Not working";
        logger.info(
          isWorking
            ? "✅ FFmpeg is working but version detection failed"
            : "❌ FFmpeg executable is not working",
        );
      }

      // The in-app FFmpeg update installs the Windows build. On Linux and
      // macOS, FFmpeg ships with the app and changes when the app updates.
      if (!ffmpegTool.canUpdate) {
        return {
          updated: false,
          currentVersion,
          reason: tr("Already up to date"),
        };
      }

      if (!forceCheck) {
        const lastUpdateCheck = getLastUpdateCheck("ffmpeg");
        const daysSinceLastCheck =
          (Date.now() - lastUpdateCheck) / (1000 * 60 * 60 * 24);

        if (daysSinceLastCheck < 7) {
          logger.info(
            `⏰ FFmpeg update check skipped (last checked ${Math.round(daysSinceLastCheck)} days ago)`,
          );
          return {
            updated: false,
            currentVersion,
            reason: tr("Update check skipped (checked recently)"),
          };
        }
      }

      logger.info("📥 Checking FFmpeg for new versions...");
      const ffmpegResult = await checkFFmpegUpdates();

      if (ffmpegResult.error) {
        logger.info(`❌ FFmpeg update check failed: ${ffmpegResult.error}`);
        setLastUpdateCheck("ffmpeg");
        return {
          updated: false,
          currentVersion,
          error: ffmpegResult.error,
        };
      }

      if (ffmpegResult.hasUpdate) {
        logger.info(
          `🔄 FFmpeg update available: ${ffmpegResult.latestVersion}. Downloading...`,
        );

        const downloadResult = await downloadAndInstallFFmpeg(
          ffmpegResult.downloadUrl,
          ffmpegResult.latestVersion,
        );

        if (downloadResult.success) {
          refreshToolPaths();
          const newVersion = await getToolVersion(ffmpegExecutable);
          logger.info(
            `✅ FFmpeg updated successfully! ${currentVersion} → ${newVersion}`,
          );
          setLastUpdateCheck("ffmpeg");
          return {
            updated: true,
            oldVersion: shortFfmpegVersion(currentVersion),
            newVersion: shortFfmpegVersion(newVersion),
          };
        } else {
          logger.error(
            `❌ FFmpeg download/install failed: ${downloadResult.error}`,
          );
          setLastUpdateCheck("ffmpeg");
          return {
            updated: false,
            currentVersion,
            hasUpdate: true,
            latestVersion: ffmpegResult.latestVersion,
            ...uiMessage("Auto-update failed: {error}", { error: downloadResult.error }, "reason"),
          };
        }
      } else {
        logger.info("✅ FFmpeg is up to date");
        setLastUpdateCheck("ffmpeg");
        return {
          updated: false,
          currentVersion,
          reason: ffmpegResult.reason || tr("Already up to date"),
        };
      }
    } catch (error) {
      logger.error("❌ Error checking FFmpeg updates:", error.message);
      return { updated: false, error: error.message };
    }
  }

  async function getToolVersion(executable) {
    try {
      return await new Promise((resolve) => {
        logger.info(`🔍 Getting version for: ${executable}`);

        const versionProc = spawn(executable, [executable.toLowerCase().includes("ffmpeg") ? "-version" : "--version"], {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30000,
        });

        let stdout = "";
        let stderr = "";

        versionProc.stdout.on("data", (data) => {
          stdout += data;
        });

        versionProc.stderr.on("data", (data) => {
          stderr += data;
        });

        versionProc.on("close", (code) => {
          const output = stdout.trim() || stderr.trim();
          if (output) {
            if (executable.includes("ffmpeg")) {
              const match = output.match(
                /ffmpeg version ([0-9]{4}-[0-9]{2}-[0-9]{2}-git-[a-f0-9]+)/,
              );
              if (match) {
                resolve(`ffmpeg version ${match[1]}`);
              } else {
                const dateMatch = output.match(
                  /ffmpeg version ([0-9]{4}-[0-9]{2}-[0-9]{2})/,
                );
                resolve(
                  dateMatch
                    ? `ffmpeg version ${dateMatch[1]}`
                    : output.split("\n")[0],
                );
              }
            } else if (executable.includes("yt-dlp")) {
              const match = output.match(/yt-dlp ([0-9]+\.[0-9]+\.[0-9]+)/);
              resolve(match ? `yt-dlp ${match[1]}` : output.split("\n")[0]);
            } else {
              resolve(output.split("\n")[0]);
            }
          } else {
            resolve("unknown");
          }
        });

        versionProc.on("error", (error) => {
          logger.error(
            `❌ Error getting version for ${executable}:`,
            error.message,
          );
          resolve("error");
        });
      });
    } catch (error) {
      logger.error(
        `❌ Exception getting version for ${executable}:`,
        error.message,
      );
      return "error";
    }
  }

  async function checkFFmpegUpdates() {
    try {
      const currentVersion = await getToolVersion(ffmpegExecutable);

      logger.info("🌐 Fetching latest FFmpeg release info from GitHub...");
      const releaseInfo = await new Promise((resolve, reject) => {
        const options = {
          hostname: "api.github.com",
          path: "/repos/GyanD/codexffmpeg/releases/latest",
          headers: { "User-Agent": "GetVideosLocally-App" },
          timeout: 15000,
        };

        const req = https.get(options, (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            try {
              resolve(JSON.parse(data));
            } catch (e) {
              reject(
                new Error(`Failed to parse GitHub API response: ${e.message}`),
              );
            }
          });
        });

        req.on("error", (err) => reject(err));
        req.on("timeout", () => {
          req.destroy();
          reject(new Error("GitHub API request timed out"));
        });
      });

      if (!releaseInfo.tag_name) {
        logger.warn("⚠️ Could not determine latest FFmpeg version from GitHub");
        return {
          hasUpdate: false,
          latestVersion: "unknown",
          error: "No tag_name in release info",
        };
      }

      const latestVersion = releaseInfo.tag_name.replace(/^v/, "");
      logger.info(`📦 Latest FFmpeg version from GitHub: ${latestVersion}`);

      let downloadUrl = null;
      if (Array.isArray(releaseInfo.assets)) {
        const essentialsAsset = releaseInfo.assets.find((a) =>
          /essentials_build\.zip$/.test(a.name),
        );
        if (essentialsAsset) {
          downloadUrl = essentialsAsset.browser_download_url;
        }
      }

      if (!downloadUrl) {
        logger.warn("⚠️ Could not find essentials build download URL");
        return {
          hasUpdate: false,
          latestVersion,
          error: "Could not find essentials build download URL",
        };
      }

      // "ffmpeg version 8.1.1-essentials_build-www.gyan.dev ..." -> "8.1.1"
      const currentVersionClean =
        (currentVersion.match(/ffmpeg version\s+n?(\d+(?:\.\d+)*)/i) || [])[1] ||
        "unknown";
      // Only releases whose checksum this app version has vetted are
      // installed; a newer, not-yet-vetted release waits for an app update.
      const pick = pickTrustedFfmpegUpdate({
        currentVersion: currentVersionClean,
        latestVersion,
        latestUrl: downloadUrl,
        manifest: ffmpegChecksums,
      });
      if (pick && pick.version !== latestVersion) {
        logger.info(
          `ℹ️ FFmpeg ${latestVersion} is not vetted by this app version yet; using ${pick.version}`,
        );
      } else if (!pick && compareVersions(currentVersionClean, latestVersion) < 0) {
        logger.info(
          `ℹ️ FFmpeg ${latestVersion} is not vetted by this app version yet; keeping ${currentVersionClean}`,
        );
      }

      return {
        hasUpdate: Boolean(pick),
        latestVersion: pick ? pick.version : latestVersion,
        currentVersion: currentVersionClean,
        downloadUrl: pick ? pick.downloadUrl : downloadUrl,
      };
    } catch (error) {
      logger.error("Error checking FFmpeg updates:", error);
      return {
        hasUpdate: false,
        latestVersion: "unknown",
        error: error.message,
      };
    }
  }

  async function downloadAndInstallFFmpeg(downloadUrl, version) {
    return await installFfmpegRelease({
      tool: ffmpegTool,
      downloadUrl,
      version,
      manifest: ffmpegChecksums,
      testFFmpegWorking,
      logger,
    });
  }

  function compareVersions(v1, v2) {
    if (v1 === "unknown" || v1 === "error") return 0;
    if (v2 === "unknown") return 0;

    const parts1 = v1.split(".").map(Number);
    const parts2 = v2.split(".").map(Number);

    for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
      const part1 = parts1[i] || 0;
      const part2 = parts2[i] || 0;

      if (part1 < part2) return -1;
      if (part1 > part2) return 1;
    }

    return 0;
  }

  function getLastUpdateCheck(tool) {
    try {
      const checkFile = path.join(runtimeDataDir, `${tool}_last_check.json`);
      if (fs.existsSync(checkFile)) {
        const data = JSON.parse(fs.readFileSync(checkFile, "utf8"));
        return data.lastCheck || 0;
      }
    } catch (error) {
      logger.error(`Error reading last update check for ${tool}:`, error);
    }
    return 0;
  }

  function setLastUpdateCheck(tool) {
    try {
      const checkFile = path.join(runtimeDataDir, `${tool}_last_check.json`);
      const data = { lastCheck: Date.now() };
      fs.writeFileSync(checkFile, JSON.stringify(data, null, 2));
    } catch (error) {
      logger.error(`Error writing last update check for ${tool}:`, error);
    }
  }

  async function testFFmpegWorking(executable = ffmpegExecutable) {
    try {
      return await new Promise((resolve) => {
        const testProc = spawn(
          executable,
          [
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=1:size=320x240:rate=1",
            "-f",
            "null",
            "-",
          ],
          {
            stdio: ["ignore", "ignore", "pipe"],
            timeout: 10000,
          },
        );

        let stderr = "";
        testProc.stderr.on("data", (data) => (stderr += data));

        testProc.on("close", (code) => {
          const isWorking =
            stderr.includes("ffmpeg") ||
            stderr.includes("Input") ||
            stderr.includes("Output");
          resolve(isWorking);
        });

        testProc.on("error", (error) => {
          logger.error("FFmpeg test error:", error.message);
          resolve(false);
        });
      });
    } catch (error) {
      logger.error("Exception testing FFmpeg:", error.message);
      return false;
    }
  }

  // Dynamically import p-limit
  let pLimit;
  let singleVideoProcessingLimit;
  let playlistItemProcessingLimit;
  let concurrencySettings = resolveDownloadConcurrency();
  let currentSingleConcurrency = concurrencySettings.singleDownloads;
  let currentPlaylistConcurrency = concurrencySettings.playlistDownloads;
  let autoUpdateInterval = null; // For periodic auto-update checks
  let sendMessageToClient = () => {};
  const safeSendMessageToClient = (...args) => sendMessageToClient(...args);
  const scheduledDownloadTimers = new Map();
  const siteRetryState = new Map();
  const cookieBurstValidationCache = new Map();
  const redditPosts = createRedditPosts({ logger });
  const siteRequestGuard = createSiteRequestGuard({
    logger: logger,
  });

  const metadataService = createMetadataService({
    runYtDlpCommand,
    sendMessageToClient: safeSendMessageToClient,
    pLimitFactory: null,
    logger: logger,
    initialConcurrency: concurrencySettings,
    cacheFilePath: METADATA_CACHE_FILE,
  });
  await metadataService.loadPersistedCache();

  const playlistService = createPlaylistService({
    runYtDlpCommand,
    sendMessageToClient: safeSendMessageToClient,
    logger: logger,
    cacheFilePath: PLAYLIST_CACHE_FILE,
  });
  await playlistService.ready;

  const wsHub = createWebSocketHub({
    WebSocket,
    urlParser: url,
    state: downloadState,
    logger: logger,
    // A window that connects (or reconnects) reloads its Following list.
    onConnect: (clientId) => sendMessageToClient(clientId, { type: "subscriptions_changed" }),
    onMessage: async (clientId, messageData) => {
      const { type, itemId } = messageData;

      if (type === "download_request") {
        await handleDownloadRequest(clientId, messageData);
      } else if (type === "cancel" && itemId) {
        const cancelledJobs = collectCancellableJobsForTelemetry(itemId);
        await handleCancelRequest(clientId, itemId);
        for (const job of cancelledJobs) {
          usageTelemetry.recordDownloadFinished({
            result: "cancelled",
            url: job.videoUrl,
            format: job.format,
            isPlaylistItem: job.isPlaylistItem === true,
          });
        }
      } else if (type === "pause" && itemId) {
        await handlePauseRequest(clientId, itemId);
      } else if (type === "resume" && itemId) {
        await handleResumeRequest(clientId, itemId);
      } else if (type === "auto_update_preference") {
        const autoUpdateEnabled = messageData.enabled !== false;
        clientAutoUpdateSettings.set(clientId, autoUpdateEnabled);
        logger.info(
          `Client ${clientId} auto-update preference: ${autoUpdateEnabled ? "enabled" : "disabled"}`,
        );
      } else {
        logger.warn(`Unknown message type from ${clientId}: ${type}`);
      }
    },
  });

  // Every progress message is also noted for the browser extension's
  // toolbar button (see /extension/progress).
  const downloadProgress = createDownloadProgress();
  sendMessageToClient = (clientId, message) => {
    downloadProgress.note(message);
    wsHub.sendMessageToClient(clientId, message);
  };

  // Followed channels and playlists. New uploads go through
  // handleDownloadRequest, the same path as a pasted link.
  // The window that followed gets the downloads; when it is not connected,
  // the window that is.
  function subscriptionClientId(storedClientId) {
    if (storedClientId && clients.has(storedClientId)) return storedClientId;
    const connected = Array.from(clients.keys());
    return connected[connected.length - 1] || storedClientId || "subscriptions";
  }
  const subscriptionService = createSubscriptionService({
    filePath: path.join(writableDataRoot, "subscriptions.json"),
    listEntries: async ({ url: listUrl, limit, subscription }) => {
      // yt-dlp names a channel's picture only for YouTube. For other sites the
      // page is asked for it, while the listing runs.
      const pagePicture = subscription.site === "youtube" ? null : findPagePicture(listUrl);
      const listing = await playlistService.listRecentEntries(subscriptionClientId(subscription.clientId), listUrl, {
        limit,
        itemId: `subscription_${subscription.id}_${Date.now()}`,
      });
      if (listing && !listing.image && pagePicture) listing.image = await pagePicture;
      return listing;
    },
    queueDownload: async (subscription, entry) => {
      if (!entry.url) throw new Error("The listing gave no link for this video.");
      const itemId = await handleDownloadRequest(subscriptionClientId(subscription.clientId), {
        ...subscription.settings,
        // Lets the finished download count on the followed row.
        followId: subscription.id,
        url: entry.url,
        format: subscription.format,
        quality: subscription.quality,
        source: "youtube",
        playlistAction: "single",
        concurrency: 1,
        singleConcurrency: subscription.settings?.singleConcurrency || 1,
        downloadFolder: subscription.downloadFolder,
      });
      if (!itemId) throw new Error("The download could not be queued.");
      return itemId;
    },
    checkUrl: (candidateUrl) => {
      assertMediaUrl(candidateUrl, true);
      const blocked = contentFilter_isBlockedUrl(candidateUrl);
      if (blocked.blocked) {
        throw new TypeError(
          blocked.reason === "pornography"
            ? tr("Pornography sites are not allowed.")
            : tr("Gambling sites are not allowed."),
        );
      }
    },
    onChange: () => wsHub.broadcast({ type: "subscriptions_changed" }),
    logger,
  });
  await subscriptionService.ready;

  // A finished download that a followed channel or playlist started adds one
  // to the "Downloaded" number on its row.
  function noteFollowDownload(itemData) {
    const followId = itemData?.settings?.followId;
    if (typeof followId !== "string" || !followId) return;
    subscriptionService.noteDownloaded(followId).catch((error) => {
      logger.warn("[Subscriptions] Could not count a finished download:", error.message);
    });
  }


  function applyQueueProfile(profileName) {
    const normalizedProfile = String(profileName || "balanced").toLowerCase();
    const profileOverrides =
      normalizedProfile === "aggressive"
        ? {
            singleDownloads: 2,
            playlistDownloads: 5,
            metadataSingles: 4,
            metadataPlaylists: 3,
          }
        : normalizedProfile === "conservative"
          ? {
              singleDownloads: 1,
              playlistDownloads: 2,
              metadataSingles: 1,
              metadataPlaylists: 1,
            }
          : {
              singleDownloads: 1,
              playlistDownloads: 3,
              metadataSingles: 3,
              metadataPlaylists: 2,
            };

    concurrencySettings = resolveDownloadConcurrency({
      ...concurrencySettings,
      ...profileOverrides,
    });
    currentSingleConcurrency = concurrencySettings.singleDownloads;
    currentPlaylistConcurrency = concurrencySettings.playlistDownloads;
    if (pLimit) {
      singleVideoProcessingLimit = pLimit(currentSingleConcurrency);
      playlistItemProcessingLimit = pLimit(currentPlaylistConcurrency);
    }
    metadataService.configureConcurrency(concurrencySettings);
    return concurrencySettings;
  }

  function buildRetrySummary(itemId, failedJob) {
    return {
      itemId,
      title: failedJob.title,
      source: failedJob.source,
      message: failedJob.message,
      ...(failedJob.messageKey
        ? { messageKey: failedJob.messageKey, messageVars: failedJob.messageVars }
        : {}),
      failedAt: failedJob.failedAt,
      attempt: failedJob.attempt || 0,
      siteKey: failedJob.siteKey || getSiteKeyFromUrl(failedJob.videoUrl),
      videoUrl: failedJob.videoUrl,
      cause: failedJob.cause,
      format: failedJob.format,
      quality: failedJob.quality,
      thumbnail: failedJob.thumbnail || null,
    };
  }

  function getRecoverableDownloads(clientId) {
    return Array.from(pausedDownloads.entries())
      .filter(([, jobSpec]) => String(jobSpec.clientId) === String(clientId))
      .map(([itemId, jobSpec]) => ({
        itemId,
        title: jobSpec.title || "Recoverable download",
        source: jobSpec.source || "youtube",
        format: jobSpec.format || null,
        quality: jobSpec.quality || null,
        pausedAt: jobSpec.pausedAt || null,
        isPlaylistItem: jobSpec.isPlaylistItem || false,
        playlistTitle: jobSpec.playlistTitle || null,
      }));
  }

  function getScheduledDownloads(clientId) {
    return Array.from(scheduledDownloads.entries())
      .filter(([, jobSpec]) => String(jobSpec.clientId) === String(clientId))
      .map(([scheduleId, jobSpec]) => ({
        scheduleId,
        scheduledFor: jobSpec.scheduledFor,
        createdAt: jobSpec.createdAt,
        title: jobSpec.previewTitle || jobSpec.url,
        url: jobSpec.url,
        format: jobSpec.format,
        quality: jobSpec.quality,
        source: jobSpec.source || "youtube",
        playlistAction: jobSpec.playlistAction || "single",
      }));
  }

  function getFailedDownloads(clientId) {
    return Array.from(failedDownloads.entries())
      .filter(([, failedJob]) => String(failedJob.clientId) === String(clientId))
      .map(([itemId, failedJob]) => buildRetrySummary(itemId, failedJob));
  }

  // downloadFolder: a folder chosen since, for a download the old one failed.
  async function queueFailedDownloadRetry(clientId, itemId, { downloadFolder } = {}) {
    const failedJob = failedDownloads.get(itemId);
    if (!failedJob || String(failedJob.clientId) !== String(clientId)) {
      throw new Error(tr("Failed download not found."));
    }

    const newItemId = await handleDownloadRequest(clientId, {
      url: failedJob.videoUrl,
      format: failedJob.format,
      quality: failedJob.quality,
      source: failedJob.source,
      concurrency: failedJob.concurrency || 1,
      singleConcurrency: failedJob.singleConcurrency || 1,
      ...failedJob.settings,
      ...(downloadFolder ? { downloadFolder } : {}),
      playlistAction: "single",
    });
    if (!newItemId) {
      throw new Error(tr("The download could not be queued. The failed item is still available."));
    }
    failedDownloads.delete(itemId);
    await downloadState.saveRuntimeState();

    return { success: true, itemId, newItemId };
  }

  async function retryAllFailedDownloads(clientId) {
    const failedItems = getFailedDownloads(clientId);
    const retriedItemIds = [];
    for (const item of failedItems) {
      await queueFailedDownloadRetry(clientId, item.itemId);
      retriedItemIds.push(item.itemId);
    }
    return { success: true, count: retriedItemIds.length, retriedItemIds };
  }

  // Work the backend has accepted and not finished: a request being prepared (a
  // playlist that is being read has no download card yet), a scheduled job on
  // its way into the queue, a download that is queued or running. The desktop
  // app asks for this number before it restarts itself, because the window's
  // own count learns about each of these a moment later, or not at all.
  let downloadWorkInFlight = 0;
  async function whileInFlight(work) {
    downloadWorkInFlight += 1;
    try {
      return await work();
    } finally {
      downloadWorkInFlight -= 1;
    }
  }

  // After the app hears "nothing is running" it may restart at once. Scheduled
  // downloads wait out that moment with their schedule still saved, so the
  // restarted app runs them; if no restart follows, they start a little later.
  // Longer than the app waits before it ends this process by force (12 seconds).
  const RESTART_HOLD_MS = 30000;
  let scheduledStartsHeldUntil = 0;
  function answerDownloadsInFlight() {
    if (downloadWorkInFlight === 0) scheduledStartsHeldUntil = Date.now() + RESTART_HOLD_MS;
    return downloadWorkInFlight;
  }

  function scheduleDownloadExecution(scheduleId) {
    const scheduledJob = scheduledDownloads.get(scheduleId);
    if (!scheduledJob) {
      return Promise.resolve();
    }

    // Counted before the schedule is removed: from here until the job is in
    // the queue it exists nowhere else.
    return whileInFlight(async () => {
      scheduledDownloads.delete(scheduleId);
      await saveScheduledJobs();
      scheduledDownloadTimers.delete(scheduleId);
      await handleDownloadRequest(scheduledJob.clientId, {
        url: scheduledJob.url,
        format: scheduledJob.format,
        quality: scheduledJob.quality,
        source: scheduledJob.source,
        playlistAction: scheduledJob.playlistAction,
        concurrency: scheduledJob.concurrency,
        singleConcurrency: scheduledJob.singleConcurrency,
        selectedPlaylistItems: scheduledJob.selectedPlaylistItems,
        ...scheduledJob.settings,
      });
    });
  }

  function queueScheduledTimer(scheduleId, scheduledFor) {
    const scheduledTimeMs = new Date(scheduledFor).getTime();
    if (!Number.isFinite(scheduledTimeMs)) {
      throw new Error(tr("Invalid scheduled time."));
    }

    const delayMs = Math.min(2147483647, Math.max(0, scheduledTimeMs - Date.now()));
    const existingTimer = scheduledDownloadTimers.get(scheduleId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      const heldMs = scheduledStartsHeldUntil - Date.now();
      if (heldMs > 0) {
        scheduledDownloadTimers.set(
          scheduleId,
          setTimeout(() => queueScheduledTimer(scheduleId, scheduledFor), heldMs),
        );
        return;
      }
      if (scheduledTimeMs > Date.now()) {
        queueScheduledTimer(scheduleId, scheduledFor);
        return;
      }
      scheduleDownloadExecution(scheduleId).catch((error) => {
        logger.error(
          `[Schedule] Failed to execute scheduled job ${scheduleId}:`,
          error,
        );
      });
    }, delayMs);
    scheduledDownloadTimers.set(scheduleId, timer);
  }

  async function createScheduledDownload(clientId, requestData) {
    assertMediaUrl(requestData.url);
    const scheduledFor = requestData.scheduledFor;
    const scheduledTime = new Date(scheduledFor).getTime();
    if (!scheduledFor || !Number.isFinite(scheduledTime) || scheduledTime <= Date.now()) {
      throw new Error(tr("Scheduled time must be in the future."));
    }

    const scheduleId = `schedule_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const scheduledJob = {
      clientId,
      url: requestData.url,
      format: requestData.format,
      quality: requestData.quality,
      source: requestData.source || "youtube",
      playlistAction: requestData.playlistAction || "single",
      concurrency: requestData.concurrency || 1,
      singleConcurrency: requestData.singleConcurrency || 1,
      selectedPlaylistItems: Array.isArray(requestData.selectedPlaylistItems)
        ? requestData.selectedPlaylistItems
        : [],
      previewTitle: requestData.previewTitle || "",
      scheduledFor: new Date(scheduledTime).toISOString(),
      createdAt: new Date().toISOString(),
      settings: { ...requestData },
    };
    delete scheduledJob.settings.url;
    delete scheduledJob.settings.clientId;
    delete scheduledJob.settings.scheduledFor;
    delete scheduledJob.settings.previewTitle;

    scheduledDownloads.set(scheduleId, scheduledJob);
    await saveScheduledJobs();
    queueScheduledTimer(scheduleId, scheduledJob.scheduledFor);
    return {
      success: true,
      scheduleId,
      scheduledFor: scheduledJob.scheduledFor,
    };
  }

  async function deleteScheduledDownload(clientId, scheduleId) {
    const scheduledJob = scheduledDownloads.get(scheduleId);
    if (!scheduledJob || String(scheduledJob.clientId) !== String(clientId)) {
      throw new Error(tr("Scheduled download not found."));
    }

    const timer = scheduledDownloadTimers.get(scheduleId);
    if (timer) {
      clearTimeout(timer);
      scheduledDownloadTimers.delete(scheduleId);
    }
    scheduledDownloads.delete(scheduleId);
    await saveScheduledJobs();
    return { success: true, scheduleId };
  }

  async function previewPlaylist(clientId, playlistUrl) {
    const previewId = `playlist_preview_${Date.now()}`;
    const { items, title } = await playlistService.fetchPlaylistContext(
      clientId,
      playlistUrl,
      previewId,
    );
    return {
      title: title || "Playlist",
      items: items.map((item, index) => ({
        id: item.id,
        title: item.title,
        index,
        thumbnail:
          item.thumbnail ||
          (/^[\w-]{11}$/.test(String(item.id || "")) &&
          detectSiteKeyFromUrl(playlistUrl) === "youtube"
            ? `https://i.ytimg.com/vi/${item.id}/mqdefault.jpg`
            : null),
        duration: item.duration || null,
      })),
    };
  }

  async function storeFailedDownload(itemId, failedJob) {
    failedDownloads.set(itemId, failedJob);
    await downloadState.saveRuntimeState();
  }

  async function clearFailedDownload(itemId) {
    if (!failedDownloads.has(itemId)) {
      return;
    }
    failedDownloads.delete(itemId);
    await downloadState.saveRuntimeState();
  }

  async function dismissDownloadItem(clientId, itemId) {
    const savedJob = failedDownloads.get(itemId)
      || pausedDownloads.get(itemId)
      || downloadQueue.get(itemId)
      || activeProcesses.get(itemId)
      || scheduledDownloads.get(itemId);
    if (!savedJob) {
      return { success: true, itemId };
    }
    const owner = savedJob.clientId || savedJob.itemData?.clientId;
    if (String(owner) !== String(clientId)) {
      throw new Error(tr("Download item not found."));
    }
    if (failedDownloads.has(itemId)) {
      failedDownloads.delete(itemId);
    } else if (scheduledDownloads.has(itemId)) {
      await deleteScheduledDownload(clientId, itemId);
    } else {
      await handleCancelRequest(clientId, itemId);
    }
    await downloadState.saveRuntimeState();
    return { success: true, itemId };
  }

  function buildRecoveryJobSpec(itemId, jobData, overrides = {}) {
    return {
      clientId: jobData.clientId,
      itemId,
      videoUrl: jobData.videoUrl,
      format: jobData.format,
      quality: jobData.quality,
      source: jobData.source || "youtube",
      settings: jobData.settings || {},
      isPlaylistItem: jobData.isPlaylistItem || false,
      playlistIndex: jobData.playlistIndex,
      playlistFolderPath: jobData.playlistFolderPath,
      playlistTitle: jobData.playlistTitle,
      title: jobData.title || "Recoverable download",
      outputTemplate: jobData.outputTemplate,
      pausedAt: Date.now(),
      resumeAttempts: jobData.resumeAttempts || 0,
      ...overrides,
    };
  }

  async function snapshotRecoverableDownloadsForShutdown() {
    for (const [itemId, queuedItem] of downloadQueue.entries()) {
      if (queuedItem?.isMeta || queuedItem?.cancelled) {
        continue;
      }
      pausedDownloads.set(itemId, buildRecoveryJobSpec(itemId, queuedItem));
    }

    for (const [itemId, procInfo] of activeProcesses.entries()) {
      if (procInfo.cancelled) continue;
      const jobData = procInfo.itemData || procInfo;
      pausedDownloads.set(
        itemId,
        buildRecoveryJobSpec(itemId, jobData, {
          outputTemplate: procInfo.outputTemplate || jobData.outputTemplate,
        }),
      );
    }

    await saveRuntimeState();
  }

  for (const [scheduleId, scheduledJob] of scheduledDownloads.entries()) {
    try {
      queueScheduledTimer(scheduleId, scheduledJob.scheduledFor);
    } catch (error) {
      logger.warn(
        `[Schedule] Failed to restore scheduled job ${scheduleId}: ${error.message}`,
      );
    }
  }

  async function probeMediaFile(filePath) {
    if (!ffprobeExecutable) {
      return null;
    }

    const tools = leaseTools();
    return new Promise((resolve) => {
      const ffprobeProc = spawn(
        tools.ffprobe,
        [
          "-v",
          "error",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          filePath,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      releaseOnExit(ffprobeProc, tools.release);

      let stdout = "";
      let stderr = "";

      ffprobeProc.stdout.setEncoding("utf8");
      ffprobeProc.stderr.setEncoding("utf8");
      ffprobeProc.stdout.on("data", (data) => {
        stdout += data;
      });
      ffprobeProc.stderr.on("data", (data) => {
        stderr += data;
      });
      ffprobeProc.on("error", () => resolve(null));
      ffprobeProc.on("close", (code) => {
        if (code !== 0 || !stdout.trim()) {
          if (stderr.trim()) {
            logger.warn(`[MediaProbe] ffprobe warning for ${filePath}: ${stderr.trim()}`);
          }
          return resolve(null);
        }

        try {
          resolve(JSON.parse(stdout));
        } catch (_error) {
          resolve(null);
        }
      });
    });
  }

  async function verifyDownload({
    expectedFormat = null,
    filePath,
    itemId,
  }) {
    if (!filePath || !fs.existsSync(filePath)) {
      throw createClassifiedError({
        code: "DOWNLOAD_MISSING",
        message: `Download missing: ${filePath || "unknown file path"}`,
      });
    }

    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) {
      throw createClassifiedError({
        code: "DOWNLOAD_MISSING",
        message: `Download missing: ${filePath} is not a file`,
      });
    }

    if (stats.size <= 0) {
      throw createClassifiedError({
        code: "DOWNLOAD_EMPTY",
        message: `Download empty: ${filePath} is 0 bytes`,
      });
    }

    if (expectedFormat) {
      const expectedExtension = `.${String(expectedFormat).toLowerCase()}`;
      const actualExtension = path.extname(filePath).toLowerCase();
      if (actualExtension && actualExtension !== expectedExtension) {
        logger.warn(
          `[${itemId}] Output extension mismatch. Expected ${expectedExtension}, got ${actualExtension} for ${filePath}`,
        );
      }
    }

    const mediaProbe = await probeMediaFile(filePath);
    if (
      mediaProbe &&
      (!Array.isArray(mediaProbe.streams) || mediaProbe.streams.length === 0)
    ) {
      throw createClassifiedError({
        code: "DOWNLOAD_MISSING",
        message: `Download verification failed: ${filePath} has no readable media streams`,
      });
    }

    return {
      mediaProbe,
      stats,
    };
  }

  const downloadCompletionService = createDownloadCompletionService({
    fs,
    pathModule: path,
    downloadDir: DOWNLOAD_DIR,
    formatBytes,
    verifyDownload,
    sendMessageToClient: safeSendMessageToClient,
    historyIndex,
    logger: logger,
  });

  import("p-limit")
    .then((module) => {
      pLimit = module.default;
      singleVideoProcessingLimit = pLimit(currentSingleConcurrency);
      playlistItemProcessingLimit = pLimit(currentPlaylistConcurrency);
      metadataService.setLimitFactory(pLimit);
      metadataService.configureConcurrency(concurrencySettings);
      logger.info("p-limit loaded and limiters initialized.");
    })
    .catch((err) => logger.error("Failed to load p-limit:", err));

  const app = express();
  app.disable("x-powered-by");
  const server = http.createServer(app);
  const serverToken = generateToken();
  const authMiddleware = createAuthMiddleware(serverToken);
  const wss = new WebSocket.Server({ noServer: true, maxPayload: 1024 * 1024 });
  // The newest open app window: links from the browser start there.
  const newestClientId = () => [...downloadState.clients.entries()]
    .filter(([, socket]) => socket.readyState === WebSocket.OPEN)
    .map(([id]) => id)
    .pop();
  // Smart download as the window last reported it, for the extension's popup.
  let browserChoices = null;

  // ==================== MIDDLEWARE ====================
  // The browser extension's routes check their own origin and key, so they
  // come before the guard that accepts only the app's own pages.
  app.use(
    "/extension",
    createExtensionRouter({
      port: PORT,
      userDataPath: env.USER_DATA_PATH || fallbackUserDataRoot,
      cookiesPath: getCookiesFilePath(env.USER_DATA_PATH || fallbackUserDataRoot),
      appVersion: readAppVersion(),
      isBlockedUrl: (url) => contentFilter_isBlockedUrl(url).blocked,
      limiter: createRateLimiter({ windowMs: 60000, maxRequests: 120 }),
      logger,
      getProgress: () => downloadProgress.summary(activeProcesses.keys(), downloadQueue.size),
      // The newest open app window starts it, with that window's settings.
      // A link already queued or downloading is not started a second time;
      // the window points at the existing download instead.
      deliverLink: (link) => {
        const clientId = newestClientId();
        if (!clientId) return false;
        const existing =
          findMatchingDownload(activeProcesses, link.url, link.kind) ||
          findMatchingDownload(downloadQueue, link.url, link.kind);
        wsHub.sendMessageToClient(clientId, {
          type: "external_link",
          ...link,
          autoStart: true,
          ...(existing ? { duplicateOf: existing.itemId } : {}),
        });
        return existing ? "duplicate" : "started";
      },
      getBrowserChoices: () => browserChoices,
      changeBrowserChoices: (change) => {
        const clientId = newestClientId();
        if (!clientId || !browserChoices) return false;
        wsHub.sendMessageToClient(clientId, { type: "browser_choices", ...change });
        const isVideo = ["mp4", "mkv", "mov", "webm"].includes(browserChoices.format);
        browserChoices = {
          ...browserChoices,
          ...(change.smart === undefined ? {} : { smart: change.smart }),
          ...(change.quality && isVideo ? { quality: change.quality } : {}),
        };
        return browserChoices;
      },
      // Lets the sign-in steps in the window tick themselves off and retry.
      onSignInSaved: (saved) => wsHub.broadcast({ type: "sign_in_saved", ...saved }),
    }),
  );
  app.use(createLocalRequestGuard(PORT));
  app.use(express.json({ limit: "5mb" }));
  app.use(express.urlencoded({ extended: true, limit: "5mb" }));
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (like mobile apps or curl) or from localhost
        if (
          !origin ||
          isLocalOrigin(origin, PORT)
        ) {
          callback(null, true);
        } else {
          callback(new Error("Not allowed by CORS"));
        }
      },
      methods: "GET,HEAD,PUT,PATCH,POST,DELETE",
      allowedHeaders: "Content-Type,Authorization,X-Server-Token",
    }),
  );

  // ==================== AUTH & RATE LIMITING ====================
  app.use(authMiddleware);

  app.post("/api/browser-choices", (req, res) => {
    const choices = cleanBrowserChoices(req.body);
    if (!choices) return res.status(400).json({ error: "Unknown choices." });
    browserChoices = choices;
    return res.json({ ok: true });
  });
  app.use("/shutdown", strictLimiter);
  app.use("/update-tools", standardLimiter);
  app.use("/force-update-tools", standardLimiter);
  app.use("/video-info", standardLimiter);
  app.use("/api", standardLimiter);
  app.use("/diagnostics", looseLimiter);
  app.use("/cookies-status", looseLimiter);
  app.use("/tools-status", looseLimiter);
  app.use("/history-index", looseLimiter);
  app.use("/playlist-preview", standardLimiter);
  app.use("/scheduled-downloads", standardLimiter);
  app.use("/failed-downloads", standardLimiter);
  app.use("/recoverable-downloads", looseLimiter);
  app.use("/download-items", standardLimiter);

  // --- STATIC ROOT (dev + packaged) ---
  const resourcesRoot = process.resourcesPath || __dirname;

  const publicDir = fs.existsSync(path.join(resourcesRoot, "public"))
    ? path.join(resourcesRoot, "public")
    : path.join(__dirname, "public");

  const assetsDir = fs.existsSync(path.join(resourcesRoot, "assets"))
    ? path.join(resourcesRoot, "assets")
    : path.join(__dirname, "assets");

  app.use("/public", express.static(publicDir));
  app.get("/favicon.ico", (req, res) => res.sendFile(path.join(publicDir, "Logo1.ico")));
  app.use("/assets", express.static(assetsDir));

  const rootFile = (filename) => {
    // When packaged, your app is in app.asar; resources live in process.resourcesPath.
    const packaged = path.join(resourcesRoot, filename);
    const devOrAsar = path.join(__dirname, filename);
    return fs.existsSync(packaged) ? packaged : devOrAsar;
  };

  // Stamp the real app version into the page so About and What's new always
  // match the build that is running.
  const sendIndexHtml = (req, res, next) => {
    fs.promises
      .readFile(rootFile("index.html"), "utf8")
      .then((html) => {
        const version = String(readAppVersion() || "").replace(/[^0-9A-Za-z.+-]/g, "");
        const stamped = version
          ? html.replace(/data-app-version="[^"]*"/, `data-app-version="${version}"`)
          : html;
        res.type("html").send(stamped);
      })
      .catch(next);
  };
  app.get("/", sendIndexHtml);
  app.get("/index.html", sendIndexHtml);
  app.get("/script.js", (req, res) => res.sendFile(rootFile("script.js")));

  // IMPORTANT: pick ONE that matches your real file (recommended: styles.css if that's what you have)
  app.get("/style.css", (req, res) => res.sendFile(rootFile("style.css")));
  // If you instead use style.css, use this route name and delete the styles.css route:
  // app.get('/style.css', (req, res) => res.sendFile(rootFile('style.css')));

  app.use(
    "/downloads",
    express.static(DOWNLOAD_DIR, {
      setHeaders: (res, filePath) => {
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${encodeURIComponent(path.basename(filePath))}"`,
        );
      },
    }),
  );

  // ==================== WEBSOCKET HANDLING ====================
  wsHub.attach(wss);
  server.on("upgrade", (request, socket, head) => {
    try {
      const requestUrl = new URL(
        request.url || "/",
        `http://${request.headers.host || "127.0.0.1"}`,
      );
      const clientId = requestUrl.searchParams.get("clientId");
      const providedToken = requestUrl.searchParams.get("token");

      if (!isLocalOrigin(`http://${request.headers.host}`, PORT) ||
          (request.headers.origin && !isLocalOrigin(request.headers.origin, PORT)) ||
          !clientId || clientId.length > 128 || !isValidToken(serverToken, providedToken)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    } catch (error) {
      logger.warn(`[server.js] Rejected websocket upgrade: ${error.message}`);
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
    }
  });

  async function preflightYouTubeBurstCookies(
    clientId,
    videoUrl,
    itemId,
    itemCount,
  ) {
    const siteProfile = getSiteDownloadProfile("youtube");
    if (itemCount < siteProfile.cookieBurstThreshold) {
      return { ok: true };
    }

    const cookieFilePath = await getCookiesPath();
    if (!cookieFilePath) {
      return { ok: true, mode: "anonymous" };
    }

    const stats = fs.statSync(cookieFilePath);
    const cacheKey = `${cookieFilePath}:${stats.size}:${stats.mtimeMs}`;
    const cached = cookieBurstValidationCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < 5 * 60 * 1000) {
      return cached.result;
    }

    const isValid = await validateCookiesFile(cookieFilePath, stats);
    if (!isValid) {
      const result = {
        ok: false,
        error: createClassifiedError({
          code: "COOKIE_INVALID",
          hasCookies: true,
          message:
            "Cookie preflight failed: imported cookies file is not a valid Netscape cookies.txt file.",
          siteKey: "youtube",
        }),
      };
      cookieBurstValidationCache.set(cacheKey, {
        checkedAt: Date.now(),
        result,
      });
      return result;
    }

    try {
      await runYtDlpCommand(
        clientId,
        [
          "--flat-playlist",
          "--playlist-items",
          "1",
          "--skip-download",
          "--print",
          "%(id)s",
          videoUrl,
        ],
        `cookie_preflight_${itemId}`,
        true,
      );
      const result = { ok: true, mode: "cookies" };
      cookieBurstValidationCache.set(cacheKey, {
        checkedAt: Date.now(),
        result,
      });
      return result;
    } catch (error) {
      const classification =
        error.classification ||
        classifyRuntimeError({
          hasCookies: true,
          message: error.message,
          siteKey: "youtube",
        });
      if (classification.category === "cookies" || classification.category === "auth") {
        const result = {
          ok: false,
          error: withToolOutput(
            createClassifiedError({
              code: classification.code,
              hasCookies: true,
              message:
                classification.code === "COOKIE_EXPIRED"
                  ? "Cookie preflight failed: imported cookies appear to be expired."
                  : "Cookie preflight failed before starting the YouTube playlist burst.",
              siteKey: "youtube",
            }),
            error.toolOutput,
            "playlist",
          ),
        };
        cookieBurstValidationCache.set(cacheKey, {
          checkedAt: Date.now(),
          result,
        });
        return result;
      }

      return { ok: true };
    }
  }

  // ==================== DOWNLOAD REQUEST HANDLING ====================
  function handleDownloadRequest(clientId, requestData) {
    return whileInFlight(() => runDownloadRequest(clientId, requestData));
  }

  async function runDownloadRequest(clientId, requestData) {
    const {
      url: requestedUrl,
      format,
      quality,
      source,
      playlistAction,
      concurrency,
      singleConcurrency,
      selectedPlaylistItems,
      ...settings
    } = requestData;
    // A TikTok "/photo/" link is read under its "/video/" form, and a LinkedIn
    // feed link under the address of the post it shows.
    // A Reddit post that only points to another site is read there.
    const videoUrl = await redditPosts.followLink(postAddress(requestedUrl));
    // Set when the link came from the browser extension; the card shows its icon.
    const fromBrowser =
      typeof settings.fromBrowser === "string" ? settings.fromBrowser.slice(0, 40) : "";

    if (!videoUrl) {
      return sendMessageToClient(clientId, {
        type: "error",
        message: tr("Missing video URL."),
      });
    }
    // Counted before the link is checked, so a link the app turns away still
    // shows up as an attempt. One event per request: a playlist counts once.
    usageTelemetry.recordDownloadStarted({
      url: videoUrl,
      format,
      isPlaylist: playlistAction === "full",
    });

    try {
      assertMediaUrl(videoUrl, true);
      if (!["mp3", "wav", "m4a", "opus", "flac", "mp4", "mkv", "mov", "webm"].includes(format)) {
        throw new TypeError(tr("Select a supported download format."));
      }
      if (settings.downloadFolder !== undefined && typeof settings.downloadFolder !== "string") {
        throw new TypeError(tr("Download folder must be a path."));
      }
    } catch (error) {
      // The link or format needs changing, so the window offers no error report.
      sendMessageToClient(clientId, { type: "error", message: error.message, expected: true });
      void recordFailedDownload(error, {
        url: videoUrl,
        format,
        isPlaylistItem: playlistAction === "full",
        stage: "link",
      });
      return;
    }

    // Check if URL is blocked
    const blocked = contentFilter_isBlockedUrl(videoUrl);
    if (blocked.blocked) {
      const reason =
        blocked.reason === "pornography"
          ? tr("Pornography sites are not allowed.")
          : tr("Gambling sites are not allowed.");
      return sendMessageToClient(clientId, { type: "error", message: reason, expected: true });
    }

    if (
      !pLimit ||
      !singleVideoProcessingLimit ||
      !playlistItemProcessingLimit
    ) {
      return sendMessageToClient(clientId, {
        type: "error",
        message: tr("Server not ready. Please try again shortly."),
      });
    }

    applyQueueProfile(settings.queueTuningProfile);
    const playlistLikelyByUrl =
      videoUrl.includes("list=") ||
      videoUrl.includes("/playlist") ||
      videoUrl.includes("/videos");
    const shouldProbePlaylist = playlistAction === "full" || playlistLikelyByUrl;
    const playlistProbe = shouldProbePlaylist
      ? await playlistService.probeCollection(
          clientId,
          videoUrl,
          `probe_${Date.now()}`,
        )
      : {
          isPlaylist: false,
          playlistTitle: null,
          siteKey: detectSiteKeyFromUrl(videoUrl, source),
        };
    const siteKey = playlistProbe.siteKey || detectSiteKeyFromUrl(videoUrl, source);
    const isPlaylist = playlistAction === "full"
      ? playlistProbe.isPlaylist !== false
      : playlistProbe.isPlaylist === true;

    if (isPlaylist && playlistAction === "full") {
      const playlistMetaId = `playlist_${source}_${Date.now()}`;
      downloadQueue.set(playlistMetaId, {
        status: "processing_playlist",
        title: `Playlist from ${videoUrl}`,
        source: source,
        clientId: clientId,
        isMeta: true,
      });
      sendMessageToClient(clientId, {
        type: "queued",
        itemId: playlistMetaId,
        ...uiMessage("Fetching playlist: {url}", { url: videoUrl }, "title"),
        source,
      });

      let playlistFolderPath = null;
      try {
        const { items: fetchedItems, title: resolvedPlaylistTitle } =
          await playlistService.fetchPlaylistContext(
            clientId,
            videoUrl,
            playlistMetaId,
          );
        const filteredItems =
          Array.isArray(selectedPlaylistItems) && selectedPlaylistItems.length > 0
            ? fetchedItems.filter((item) =>
                selectedPlaylistItems.includes(String(item.id)),
              )
            : fetchedItems;
        if (filteredItems.length === 0) {
          throw new Error(tr("No playlist items were selected for download."));
        }
        if (siteKey === "youtube") {
          const cookiePreflight = await preflightYouTubeBurstCookies(
            clientId,
            videoUrl,
            playlistMetaId,
            filteredItems.length,
          );
          if (!cookiePreflight.ok) {
            throw cookiePreflight.error;
          }
        }
        if (downloadQueue.get(playlistMetaId)?.cancelled) {
          logger.info(
            `[${playlistMetaId}] Playlist processing cancelled before starting items.`,
          );
          downloadQueue.delete(playlistMetaId);
          return;
        }
        sendMessageToClient(clientId, {
          type: "status",
          itemId: playlistMetaId,
          ...uiMessage("Found {count} items in playlist. Queuing downloads...", {
            count: filteredItems.length,
          }),
          source,
        });

        const playlistTitle =
          resolvedPlaylistTitle ||
          playlistProbe.playlistTitle ||
          filteredItems[0]?.title ||
          `Playlist_${Date.now()}`;

        // Use user's selected download folder if available, otherwise fall back to DOWNLOAD_DIR
        const baseDownloadFolder =
          settings.downloadFolder && settings.downloadFolder.trim() !== ""
            ? settings.downloadFolder
            : DOWNLOAD_DIR;

        // Ensure base folder exists
        if (!fs.existsSync(baseDownloadFolder)) {
          fs.mkdirSync(baseDownloadFolder, { recursive: true });
        }

        const organizedBaseFolder = await ensureOrganizedTargetDir({
          fs,
          baseDir: baseDownloadFolder,
          videoUrl,
          videoInfo: {
            siteKey: getSiteKeyFromUrl(videoUrl),
          },
          playlistTitle,
          isPlaylistItem: true,
          settings,
        });

        playlistFolderPath = await getUniqueFolderPath(
          fs,
          organizedBaseFolder,
          playlistTitle,
        );
        if (!fs.existsSync(playlistFolderPath))
          fs.mkdirSync(playlistFolderPath, { recursive: true });

        logger.info(`[Playlist] Saving to folder: ${playlistFolderPath}`);

        const playlistRequestContext = resolveSiteConcurrency({
          videoUrl,
          source: siteKey,
          overrides: {
            ...concurrencySettings,
            playlistDownloads: concurrency,
          },
          adaptiveConcurrency: siteRequestGuard.getAdaptiveConcurrency(
            siteKey,
            resolveDownloadConcurrency({
              ...concurrencySettings,
              playlistDownloads: concurrency,
            }),
          ),
        });
        const newPlaylistConcurrency =
          playlistRequestContext.concurrency.playlistDownloads;
        if (currentPlaylistConcurrency !== newPlaylistConcurrency) {
          logger.info(
            `Updating playlist item concurrency from ${currentPlaylistConcurrency} to: ${newPlaylistConcurrency}`,
          );
          currentPlaylistConcurrency = newPlaylistConcurrency;
          concurrencySettings = {
            ...concurrencySettings,
            playlistDownloads: newPlaylistConcurrency,
          };
          playlistItemProcessingLimit = pLimit(newPlaylistConcurrency);
        }
        metadataService.configureConcurrency(playlistRequestContext.concurrency);

        const prefetchBudget =
          playlistRequestContext.prefetchVisiblePlaylistItems;

        const downloadPromises = filteredItems.map((item, index) => {
          const individualItemId = `${source}_${item.id}_${Date.now()}_${index}`;
          const itemData = {
            clientId,
            videoUrl: item.url || item.id,
            format,
            quality,
            source,
            settings,
            isPlaylistItem: true,
            playlistIndex: index,
            status: "queued",
            parentPlaylistId: playlistMetaId,
            title: item.title || `Video ${index + 1}`,
            playlistFolderPath,
            playlistTitle, // Add playlist title to item data
            siteKey,
          };
          downloadQueue.set(individualItemId, itemData);
          sendMessageToClient(clientId, {
            type: "queued",
            itemId: individualItemId,
            title: itemData.title,
            ...(item.title ? {} : uiMessage("Video {number}", { number: index + 1 }, "title")),
            source,
            format: format,
            quality: quality,
            isPlaylistItem: itemData.isPlaylistItem || false,
            playlistIndex: itemData.playlistIndex || null,
            fromBrowser,
          });

          if (index < prefetchBudget) {
            schedulePlaylistMetadataPrefetch(individualItemId, async () => {
              try {
                if (
                  !downloadQueue.has(individualItemId) ||
                  downloadQueue.get(playlistMetaId)?.cancelled ||
                  downloadQueue.get(individualItemId)?.cancelled
                ) {
                  return;
                }
                const videoInfo = await getVideoInfo(
                  clientId,
                  item.url || item.id,
                  individualItemId,
                  quality,
                  format,
                );
                if (
                  !downloadQueue.has(individualItemId) ||
                  downloadQueue.get(playlistMetaId)?.cancelled ||
                  downloadQueue.get(individualItemId)?.cancelled
                ) {
                  return;
                }
                const currentItemData = downloadQueue.get(individualItemId);
                if (currentItemData) {
                  currentItemData.title =
                    videoInfo.title || currentItemData.title;
                  markDirty();
                }
                sendMessageToClient(clientId, {
                  type: "item_info",
                  itemId: individualItemId,
                  title: videoInfo.title || itemData.title,
                  source,
                  format: format,
                  quality: quality,
                  thumbnail: videoInfo.thumbnail,
                  isPlaylistItem: true,
                  playlistIndex: index,
                });
              } catch (error) {
                logger.info(
                  `[${individualItemId}] Failed to fetch early metadata: ${error.message}`,
                );
              }
            });
          }

          return playlistItemProcessingLimit(async () => {
            if (downloadQueue.get(individualItemId) !== itemData) return;
            if (
              !downloadQueue.has(individualItemId) ||
              downloadQueue.get(playlistMetaId)?.cancelled ||
              downloadQueue.get(individualItemId)?.cancelled
            ) {
              sendMessageToClient(clientId, {
                type: "cancel_confirm",
                message: tr("Skipped due to cancellation."),
                itemId: individualItemId,
                source,
              });
              downloadQueue.delete(individualItemId);
              return;
            }
            // Use unified video processor for all supported sites
            await processVideo(clientId, individualItemId, itemData);
          });
        });
        await Promise.all(downloadPromises);
        if (!downloadQueue.get(playlistMetaId)?.cancelled) {
          sendMessageToClient(clientId, {
            type: "playlist_complete",
            message: tr("All playlist items processed."),
            itemId: playlistMetaId,
            source,
          });
        }
      } catch (error) {
        logger.error(`Error processing playlist ${playlistMetaId}:`, error);
        if (!downloadQueue.get(playlistMetaId)?.cancelled) {
          sendMessageToClient(clientId, {
            type: "error",
            ...uiMessage("Playlist processing error: {error}", { error: error.message }),
            itemId: playlistMetaId,
            // Lets the help panel open this playlist for a site check.
            videoUrl,
            cause: describeFailure(error).detail,
            source,
          });
          void recordFailedDownload(error, {
            url: videoUrl,
            format,
            isPlaylistItem: true,
            classification: error.classification,
            stage: "playlist",
          });
        }
      } finally {
        downloadQueue.delete(playlistMetaId);
      }
    } else {
      const itemId = `${source}_${videoUrl.split("v=")[1]?.split("&")[0] || videoUrl.split("/").pop()?.split("?")[0] || Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const itemData = {
        clientId,
        videoUrl,
        format,
        quality,
        source,
        settings,
        isPlaylistItem: isPlaylist && playlistAction === "single",
        siteKey,
        status: "queued",
        title: `Video: ${videoUrl}`,
      };
      const cachedVideoInfo = getCachedVideoInfo(videoUrl);
      if (cachedVideoInfo) {
        itemData.title = cachedVideoInfo.title || itemData.title;
        itemData.thumbnail = cachedVideoInfo.thumbnail || null;
      }
      downloadQueue.set(itemId, itemData);
      sendMessageToClient(clientId, {
        type: "queued",
        itemId: itemId,
        title: itemData.title,
        ...(itemData.title === `Video: ${videoUrl}`
          ? uiMessage("Video: {url}", { url: videoUrl }, "title")
          : {}),
        source,
        format: itemData.format || format,
        quality: quality,
        thumbnail: itemData.thumbnail || null,
        fromBrowser,
      });

      // Fetch metadata immediately for single videos (not playlist items) so users can confirm it's the right video
      const isSingleVideo = !itemData.isPlaylistItem;
      if (isSingleVideo) {
        // Fetch metadata asynchronously without blocking the queue
        scheduleSingleMetadataPrefetch(itemId, async () => {
          try {
            // Check if item was cancelled before fetching
            if (!downloadQueue.has(itemId) || downloadQueue.get(itemId)?.cancelled) {
              return;
            }
            const videoInfo = await getVideoInfo(
              clientId,
              videoUrl,
              itemId,
              quality,
              format,
            );
            // Check again after fetch in case it was cancelled during fetch
            if (!downloadQueue.has(itemId) || downloadQueue.get(itemId)?.cancelled) {
              return;
            }
            // Update the item data with the fetched title
            const currentItemData = downloadQueue.get(itemId);
            if (currentItemData) {
              currentItemData.title = videoInfo.title || currentItemData.title;
              markDirty();
            }
            // Send metadata to client immediately
            sendMessageToClient(clientId, {
              type: "item_info",
              itemId,
              title: videoInfo.title || itemData.title,
              source,
              format: format,
              quality: quality,
              thumbnail: videoInfo.thumbnail,
              isPlaylistItem: false,
            });
          } catch (error) {
            // Silently fail - metadata will be fetched again when processing starts
            logger.info(
              `[${itemId}] Failed to fetch early metadata: ${error.message}`,
            );
          }
        });
      }

      const singleRequestContext = resolveSiteConcurrency({
        videoUrl,
        source: siteKey,
        overrides: {
          ...concurrencySettings,
          singleDownloads: singleConcurrency,
        },
        adaptiveConcurrency: siteRequestGuard.getAdaptiveConcurrency(
          siteKey,
          resolveDownloadConcurrency({
            ...concurrencySettings,
            singleDownloads: singleConcurrency,
          }),
        ),
      });
      const newSingleConcurrency = singleRequestContext.concurrency.singleDownloads;
      if (currentSingleConcurrency !== newSingleConcurrency) {
        logger.info(
          `Updating single video concurrency from ${currentSingleConcurrency} to: ${newSingleConcurrency}`,
        );
        currentSingleConcurrency = newSingleConcurrency;
        concurrencySettings = {
          ...concurrencySettings,
          singleDownloads: newSingleConcurrency,
        };
        singleVideoProcessingLimit = pLimit(newSingleConcurrency);
      }
      metadataService.configureConcurrency(singleRequestContext.concurrency);

      // Not awaited: the request is answered as soon as the download is queued.
      // It stays counted until the download itself is over.
      whileInFlight(() => singleVideoProcessingLimit(async () => {
        if (downloadQueue.get(itemId) !== itemData) return;
        if (!downloadQueue.has(itemId) || downloadQueue.get(itemId)?.cancelled) {
          sendMessageToClient(clientId, {
            type: "cancel_confirm",
            message: tr("Download cancelled before start."),
            itemId: itemId,
            source,
          });
          downloadQueue.delete(itemId);
          return;
        }
        // Use unified video processor for all supported sites
        await processVideo(clientId, itemId, itemData);
      })).catch((error) => {
        logger.error(`[${itemId}] Download task failed:`, error);
      });
      return itemId;
    }
  }

  // Snapshot the jobs a cancel request will stop, so usage statistics can count
  // them afterwards. Only format/URL/playlist flags are read; nothing is sent here.
  function collectCancellableJobsForTelemetry(itemId) {
    const jobs = [];
    const add = (job) => {
      if (job && !job.isMeta && !job.cancelled && job.videoUrl) jobs.push(job);
    };
    const queued = downloadQueue.get(itemId);
    if (queued?.isMeta) {
      downloadQueue.forEach((item) => {
        if (item.parentPlaylistId === itemId) add(item);
      });
      activeProcesses.forEach((proc) => {
        if (proc.itemData?.parentPlaylistId === itemId && !proc.cancelled) add(proc.itemData);
      });
      return jobs;
    }
    const active = activeProcesses.get(itemId);
    add(queued || pausedDownloads.get(itemId) || (active && !active.cancelled ? active.itemData : null));
    return jobs;
  }

  // ==================== CANCELLATION HANDLING ====================
  async function handleCancelRequest(clientId, itemId) {
    const job = downloadQueue.get(itemId) || pausedDownloads.get(itemId) || activeProcesses.get(itemId);
    if (job && String(job.clientId || job.itemData?.clientId) !== String(clientId)) {
      throw new Error(tr("Download item not found."));
    }
    sendMessageToClient(clientId, {
      type: "status",
      message: tr("Cancellation request received..."),
      itemId,
    });

    // 1. Check Queue
    const queuedItem = downloadQueue.get(itemId);
    if (queuedItem) {
      queuedItem.cancelled = true;
      if (queuedItem.isMeta) {
        const childIds = new Set();
        downloadQueue.forEach((item, childId) => {
          if (item.parentPlaylistId === itemId) childIds.add(childId);
        });
        activeProcesses.forEach((item, childId) => {
          if (item.itemData?.parentPlaylistId === itemId) childIds.add(childId);
        });
        await Promise.all(Array.from(childIds, childId => handleCancelRequest(clientId, childId)));
      } else {
        downloadQueue.delete(itemId);
      }
      markDirty(); // Remove from queue immediately
      await downloadState.saveRuntimeState();
      sendMessageToClient(clientId, {
        type: "cancel_confirm",
        message: tr("Download cancelled from queue."),
        itemId,
      });
      return;
    }

    // 2. Check Paused Downloads
    if (pausedDownloads.has(itemId)) {
      const pausedJob = pausedDownloads.get(itemId);
      // Clean up files for paused job
      if (pausedJob.outputTemplate) {
        await cleanupFilesByTemplate(pausedJob.outputTemplate, itemId);
      }
      pausedDownloads.delete(itemId);
      await downloadState.saveRuntimeState();
      sendMessageToClient(clientId, {
        type: "cancel_confirm",
        message: tr("Paused download cancelled and removed."),
        itemId,
      });
      return;
    }

    // 3. Check Active Processes
    const processInfo = activeProcesses.get(itemId);
    if (processInfo) {
      processInfo.cancelled = true;
      markDirty();

      // Terminate processes
      try {
        if (
          processInfo.ytdlpProc &&
          processInfo.ytdlpProc.pid &&
          !processInfo.ytdlpProc.killed
        ) {
          logger.info(
            `[${itemId}] Terminating yt-dlp process (PID: ${processInfo.ytdlpProc.pid})`,
          );
          await terminateProcessGracefully(processInfo.ytdlpProc.pid, itemId);
          processInfo.ytdlpProc.killed = true;
        }
        if (
          processInfo.ffmpegProc &&
          processInfo.ffmpegProc.pid &&
          !processInfo.ffmpegProc.killed
        ) {
          logger.info(
            `[${itemId}] Terminating ffmpeg process (PID: ${processInfo.ffmpegProc.pid})`,
          );
          await terminateProcessGracefully(processInfo.ffmpegProc.pid, itemId);
          processInfo.ffmpegProc.killed = true;
        }
      } catch (killError) {
        logger.error(
          `Error during process termination for ${itemId}:`,
          killError,
        );
      }

      // Wait a bit for file locks to release
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Clean up explicit temp files
      if (processInfo.tempFiles) {
        await Promise.all(processInfo.tempFiles.map((filePathPattern) => {
          return cleanupFilesByPattern(filePathPattern, itemId);
        }));
      }

      // Clean up based on Output Template (catch partials and main file)
      if (processInfo.outputTemplate) {
        await cleanupFilesByTemplate(processInfo.outputTemplate, itemId);
      }

      activeProcesses.delete(itemId);
      await downloadState.saveRuntimeState();
      sendMessageToClient(clientId, {
        type: "cancel_confirm",
        message: tr("Download cancelled and files cleaned up."),
        itemId,
      });
    } else {
      sendMessageToClient(clientId, {
        type: "error",
        message: tr("Item not found or already completed/cancelled."),
        itemId,
      });
    }
  }

  // Helper to cleanup files based on glob pattern
  function escapeGlob(value) {
    return value.replace(/([*?\[\]{}()!+@\\])/g, "\\$1");
  }

  async function cleanupFilesByPattern(pattern, itemId) {
    try {
      const files = await globAsync(path.basename(pattern), {
        cwd: path.dirname(pattern),
        absolute: true,
      });
      await Promise.all(files.map(async (file) => {
        try {
          await fs.promises.unlink(file);
          logger.info(`[${itemId}] 🗑️ Deleted file on cancel: ${file}`);
        } catch (unlinkError) {
          if (unlinkError && unlinkError.code === "ENOENT") {
            return;
          }
          logger.warn(
            `[${itemId}] Could not delete file ${file}: ${unlinkError.message}`,
          );
        }
      }));
    } catch (e) {
      logger.error(`[${itemId}] Error in cleanupFilesByPattern: ${e.message}`);
    }
  }

  // Helper to cleanup files based on output template
  async function cleanupFilesByTemplate(template, itemId) {
    try {
      const dir = path.dirname(template);
      const base = path.basename(template);
      // Remove extension placeholders for matching
      const basePattern = base.split(/%\([^)]+\)s/g).map(escapeGlob).join("*");
      // Get base name without extension for thumbnail matching
      const nameNoExt = basePattern.replace(/\.[^.]+$/, "");

      // Match:
      // 1. Exact file
      // 2. .part files
      // 3. .ytdl files
      // 4. .temp files
      // 5. any fragment files like .f137.mp4

      const patterns = [
        basePattern,
        `${basePattern}.part`,
        `${basePattern}.ytdl`,
        `${basePattern}.temp`,
        // Thumbnail files (written by --write-thumbnail)
        `${nameNoExt ? nameNoExt : basePattern}.jpg`,
        `${nameNoExt ? nameNoExt : basePattern}.webp`,
        `${nameNoExt ? nameNoExt : basePattern}.png`,
      ];

      const allFiles = new Set();

      for (const pattern of patterns) {
        const matches = await globAsync(pattern, { cwd: dir, absolute: true });
        matches.forEach((m) => allFiles.add(m));
      }

      // Also explicitly look for fragments that might match the base excluding extension
      // e.g. "Video.mp4" -> look for "Video.f*.mp4" or "Video.f*.*"
      if (nameNoExt && nameNoExt !== "*") {
        const fragmentMatches = await globAsync(`${nameNoExt}.f*.*`, {
          cwd: dir,
          absolute: true,
        });
        fragmentMatches.forEach((m) => allFiles.add(m));
      }

      await Promise.all(Array.from(allFiles).map(async (file) => {
        try {
          await fs.promises.unlink(file);
          logger.info(
            `[${itemId}] 🗑️ Deleted related file on cancel: ${file}`,
          );
        } catch (unlinkError) {
          if (unlinkError && unlinkError.code === "ENOENT") {
            return;
          }
          logger.warn(
            `[${itemId}] Could not delete related file ${file}: ${unlinkError.message}`,
          );
        }
      }));
    } catch (e) {
      logger.error(`[${itemId}] Error in cleanUpFilesByTemplate: ${e.message}`);
    }
  }

  // ==================== PAUSE HANDLING ====================
  // Pause = graceful stop (not SIGSTOP - Windows doesn't support it)
  // Terminates yt-dlp process but keeps .part files for resume
  async function handlePauseRequest(clientId, itemId) {
    logger.info(`[${itemId}] ⏸️ Pause request received`);

    const processInfo = activeProcesses.get(itemId);
    const queuedItem = downloadQueue.get(itemId);
    const owner = processInfo?.itemData?.clientId || processInfo?.clientId || queuedItem?.clientId || pausedDownloads.get(itemId)?.clientId;
    if (owner && String(owner) !== String(clientId)) throw new Error(tr("Download item not found."));

    // Build the job spec to save for resume
    let jobSpec = null;

    if (processInfo) {
      // Download is actively running
      // IMPORTANT: Set paused flags FIRST before any termination
      processInfo.paused = true;
      processInfo.pausedByUser = true; // Mark as user-initiated pause
      markDirty();

      // Get the full item data for the job spec
      const itemData = queuedItem || processInfo.itemData || {};

      jobSpec = {
        clientId,
        itemId,
        videoUrl: itemData.videoUrl || processInfo.videoUrl,
        format: itemData.format || processInfo.format,
        quality: itemData.quality || processInfo.quality,
        source: itemData.source || processInfo.source || "youtube",
        settings: itemData.settings || processInfo.settings || {},
        isPlaylistItem: itemData.isPlaylistItem || false,
        playlistIndex: itemData.playlistIndex,
        playlistFolderPath: itemData.playlistFolderPath,
        playlistTitle: itemData.playlistTitle,
        title: itemData.title || processInfo.title || "Paused download",
        outputTemplate: processInfo.outputTemplate || itemData.outputTemplate, // CRITICAL for resume
        pausedAt: Date.now(),
        resumeAttempts: 0,
      };

      // Store job spec for resume BEFORE terminating (in case of crash)
      pausedDownloads.set(itemId, jobSpec);
      savePausedJobs();

      // Terminate the active yt-dlp process gracefully
      // yt-dlp will keep .part files by default
      try {
        if (
          processInfo.ytdlpProc &&
          processInfo.ytdlpProc.pid &&
          !processInfo.ytdlpProc.killed
        ) {
          logger.info(
            `[${itemId}] ⏸️ Terminating yt-dlp process (PID: ${processInfo.ytdlpProc.pid})`,
          );
          await terminateProcessGracefully(processInfo.ytdlpProc.pid, itemId);
          processInfo.ytdlpProc.killed = true;
        }

        // Also terminate any ffmpeg process (shouldn't be running during download phase)
        if (
          processInfo.ffmpegProc &&
          processInfo.ffmpegProc.pid &&
          !processInfo.ffmpegProc.killed
        ) {
          logger.info(
            `[${itemId}] ⏸️ Terminating ffmpeg process (PID: ${processInfo.ffmpegProc.pid})`,
          );
          await terminateProcessGracefully(processInfo.ffmpegProc.pid, itemId);
          processInfo.ffmpegProc.killed = true;
        }
      } catch (killError) {
        logger.error(`[${itemId}] Error during pause termination:`, killError);
      }

      // Small delay to ensure process close handlers have run
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Now remove from active processes
      activeProcesses.delete(itemId);

      sendMessageToClient(clientId, {
        type: "pause_confirm",
        message: tr("Download paused"),
        itemId,
        source: jobSpec.source,
      });

      logger.info(
        `[${itemId}] ✅ Paused successfully. Job spec saved for resume.`,
      );
    } else if (queuedItem) {
      // Download is queued but not started yet - easy to pause
      queuedItem.paused = true;
      markDirty();

      jobSpec = {
        clientId,
        itemId,
        videoUrl: queuedItem.videoUrl,
        format: queuedItem.format,
        quality: queuedItem.quality,
        source: queuedItem.source || "youtube",
        settings: queuedItem.settings || {},
        isPlaylistItem: queuedItem.isPlaylistItem || false,
        playlistIndex: queuedItem.playlistIndex,
        playlistFolderPath: queuedItem.playlistFolderPath,
        playlistTitle: queuedItem.playlistTitle,
        title: queuedItem.title || "Queued download",
        outputTemplate: queuedItem.outputTemplate,
        pausedAt: Date.now(),
        resumeAttempts: 0,
      };

      pausedDownloads.set(itemId, jobSpec);
      savePausedJobs();

      // Remove from queue
      downloadQueue.delete(itemId);

      sendMessageToClient(clientId, {
        type: "pause_confirm",
        message: tr("Queued download paused."),
        itemId,
        source: jobSpec.source,
      });

      logger.info(`[${itemId}] ✅ Queued download paused.`);
    } else {
      // Check if already paused
      if (pausedDownloads.has(itemId)) {
        sendMessageToClient(clientId, {
          type: "status",
          message: tr("This download is already paused."),
          itemId,
        });
      } else {
        sendMessageToClient(clientId, {
          type: "error",
          message: tr("Item not found or already completed."),
          itemId,
        });
      }
    }
  }

  // ==================== RESUME HANDLING ====================
  // Resume = respawn yt-dlp with same args and --continue flag
  async function handleResumeRequest(clientId, itemId) {
    logger.info(`[${itemId}] ▶️ Resume request received`);

    const jobSpec = pausedDownloads.get(itemId);
    if (jobSpec && String(jobSpec.clientId) !== String(clientId)) throw new Error(tr("Download item not found."));
    if (!jobSpec) {
      sendMessageToClient(clientId, {
        type: "error",
        message: tr("No paused download found for this item."),
        itemId,
      });
      return;
    }

    // Update client ID to the resuming client (might be different if app restarted)
    jobSpec.clientId = clientId;
    jobSpec.resumeAttempts = (jobSpec.resumeAttempts || 0) + 1;

    // Remove from paused downloads
    pausedDownloads.delete(itemId);
    savePausedJobs();

    // Reconstruct itemData from job spec
    const itemData = {
      clientId,
      videoUrl: jobSpec.videoUrl,
      format: jobSpec.format,
      quality: jobSpec.quality,
      source: jobSpec.source,
      settings: jobSpec.settings,
      isPlaylistItem: jobSpec.isPlaylistItem,
      playlistIndex: jobSpec.playlistIndex,
      playlistFolderPath: jobSpec.playlistFolderPath,
      playlistTitle: jobSpec.playlistTitle,
      title: jobSpec.title,
      outputTemplate: jobSpec.outputTemplate,
      resumed: true,
      resumeAttempts: jobSpec.resumeAttempts,
      // Flag to use --continue on first resume, --no-continue if retrying at same point
      useNoContinue: jobSpec.resumeAttempts > 1,
    };

    sendMessageToClient(clientId, {
      type: "status",
      ...uiMessage("Resuming download... (attempt {attempt})", { attempt: jobSpec.resumeAttempts }),
      itemId,
      source: jobSpec.source,
    });

    // Re-queue the download using the appropriate processing limit
    downloadQueue.set(itemId, itemData);
    if (itemData.isPlaylistItem) {
      playlistItemProcessingLimit(async () => {
        if (downloadQueue.get(itemId) !== itemData) return;
        downloadQueue.delete(itemId);
        await processVideoWithResume(clientId, itemId, itemData);
      });
    } else {
      singleVideoProcessingLimit(async () => {
        if (downloadQueue.get(itemId) !== itemData) return;
        downloadQueue.delete(itemId);
        await processVideoWithResume(clientId, itemId, itemData);
      });
    }
  }

  // ==================== PROCESS TERMINATION (Windows-safe) ====================
  // Graceful termination with timeout fallback
  async function terminateProcessGracefully(pid, itemId, timeoutMs = 5000) {
    return new Promise((resolve) => {
      logger.info(`[${itemId}] Terminating PID ${pid} gracefully...`);

      if (os.platform() === "win32") {
        // Windows: Use taskkill with /T to kill process tree
        exec(`taskkill /PID ${pid} /T /F`, (error, stdout, stderr) => {
          if (error) {
            // Process might already be dead - that's fine
            if (
              !error.message.includes("not found") &&
              !error.message.includes("could not be terminated")
            ) {
              logger.warn(
                `[${itemId}] taskkill warning for PID ${pid}: ${error.message}`,
              );
            }
          }
          resolve();
        });
      } else {
        // Unix: Try SIGTERM first, then SIGKILL after timeout. Downloads run
        // in their own process group, so signal the group to also stop the
        // FFmpeg that yt-dlp started; fall back to the single process.
        // Returns true when the whole group took the signal.
        const signalTree = (signal) => {
          try {
            process.kill(-pid, signal);
            return true;
          } catch (groupError) {
            process.kill(pid, signal);
            return false;
          }
        };
        try {
          const usesGroup = signalTree("SIGTERM");

          // Set timeout for force kill
          const forceKillTimeout = setTimeout(() => {
            try {
              signalTree("SIGKILL");
              logger.info(`[${itemId}] Force killed PID ${pid}`);
            } catch (e) {
              // Already dead
            }
            resolve();
          }, timeoutMs);

          // Check if process died
          const checkInterval = setInterval(() => {
            try {
              // yt-dlp can exit while the FFmpeg it started is still
              // running, so watch the group that was signalled, not only
              // its first process. The force kill stays armed until then.
              process.kill(usesGroup ? -pid : pid, 0);
            } catch (e) {
              // Nothing left to stop
              clearTimeout(forceKillTimeout);
              clearInterval(checkInterval);
              resolve();
            }
          }, 100);
        } catch (err) {
          logger.warn(
            `[${itemId}] Error sending signal to PID ${pid}: ${err.message}`,
          );
          resolve();
        }
      }
    });
  }

  // Legacy function for backward compatibility
  function terminateProcessTree(pid) {
    logger.info(`[terminateProcessTree] Attempting to terminate PID: ${pid}`);
    if (os.platform() === "win32") {
      exec(`taskkill /PID ${pid} /T /F`, (error, stdout, stderr) => {
        if (error)
          logger.error(
            `[terminateProcessTree] taskkill error for PID ${pid}: ${error.message}`,
          );
        if (
          stderr &&
          !stderr.toLowerCase().includes("could not be terminated") &&
          !stderr.toLowerCase().includes("not found")
        ) {
          logger.error(
            `[terminateProcessTree] taskkill stderr for PID ${pid}: ${stderr}`,
          );
        }
      });
    } else {
      try {
        process.kill(-pid, "SIGTERM");
        logger.info(
          `[terminateProcessTree] Sent SIGTERM to process group ${-pid}`,
        );
      } catch (err) {
        logger.warn(
          `[terminateProcessTree] Error sending SIGTERM to process group ${-pid}: ${err.message}. Trying direct PID.`,
        );
        try {
          process.kill(pid, "SIGTERM");
          logger.info(`[terminateProcessTree] Sent SIGTERM to PID ${pid}`);
        } catch (e2) {
          logger.warn(
            `[terminateProcessTree] Error sending SIGTERM to PID ${pid}: ${e2.message}. Trying SIGKILL.`,
          );
          try {
            process.kill(pid, "SIGKILL");
            logger.info(`[terminateProcessTree] Sent SIGKILL to PID ${pid}.`);
          } catch (e3) {
            logger.error(
              `[terminateProcessTree] Error SIGKILLing PID ${pid}: ${e3.message}`,
            );
          }
        }
      }
    }
  }

  // ==================== VIDEO PROCESSING LOGIC ====================
  function formatBytes(bytesInput, decimals = 2) {
    if (
      !bytesInput ||
      bytesInput === "N/A" ||
      bytesInput === "NA" ||
      isNaN(parseFloat(bytesInput))
    )
      return null;
    const bytes = parseFloat(bytesInput);
    if (bytes === 0) return "0 Bytes";
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ["Bytes", "KB", "MB", "GB", "TB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return (
      parseFloat(
        (bytes / Math.pow(k, Math.min(i, sizes.length - 1))).toFixed(dm),
      ) +
      " " +
      sizes[Math.min(i, sizes.length - 1)]
    );
  }

  async function getVideoInfo(clientId, videoUrl, itemId) {
    if (getCachedVideoInfo(videoUrl)) {
      return metadataService.getVideoInfo(clientId, videoUrl, itemId);
    }
    return metadataService.getVideoInfo(clientId, videoUrl, itemId);
  }

  function getCachedVideoInfo(videoUrl) {
    return metadataService.getCachedVideoInfo(videoUrl);
  }

  function scheduleSingleMetadataPrefetch(itemId, task) {
    metadataService.scheduleSinglePrefetch(itemId, task);
  }

  function schedulePlaylistMetadataPrefetch(itemId, task) {
    metadataService.schedulePlaylistPrefetch(itemId, task);
  }

  function extractAvailableQualities(formats) {
    return metadataService.extractAvailableQualities(formats);
  }

  function logDetailed(level, itemId, message) {
    const prefix = `[${itemId}]`;
    if (level === "info") {
      logger.info(prefix, message);
    } else if (level === "error") {
      logger.error(prefix, message);
    } else {
      logger.info(prefix, message);
    }
  }

  // File names held by running and paused downloads; see download-dedupe.js.
  const outputNameReservations = createOutputNameReservations({
    isLive: (itemId) =>
      activeProcesses.has(itemId) || pausedDownloads.has(itemId),
  });

  // Unified video processor - supports all yt-dlp compatible sites
  async function processVideo(clientId, itemId, itemData) {
    const {
      videoUrl,
      format,
      quality,
      source,
      settings,
      isPlaylistItem,
      playlistIndex,
    } = itemData;
    let currentVideoTitle = itemData.title || "video";
    let tempFilesCreated = [];
    let finalFilePathValue; // Declare at function scope for access in finally block

    // Create process tracking info with all data needed for pause/resume
    const itemProcInfo = {
      ytdlpProc: null,
      ffmpegProc: null,
      tempFiles: tempFilesCreated,
      cancelled: false,
      paused: false,
      // Store all item data for potential pause
      itemData: { ...itemData },
      videoUrl,
      format,
      quality,
      source,
      settings,
      title: currentVideoTitle,
    };
    activeProcesses.set(itemId, itemProcInfo);
    downloadQueue.delete(itemId);

    try {
      if (itemProcInfo.cancelled) {
        logger.info(`[${itemId}] Pre-cancelled processVideo.`);
        return;
      }

      const videoInfo = await getVideoInfo(
        clientId,
        videoUrl,
        itemId,
        quality,
        format,
      );
      if (itemProcInfo.cancelled) return;
      currentVideoTitle = videoInfo.title || currentVideoTitle;
      itemProcInfo.videoInfo = videoInfo;
      itemProcInfo.thumbnail = videoInfo.thumbnail; // Store thumbnail for complete message
      markDirty();
      sendMessageToClient(clientId, {
        type: "item_info",
        itemId,
        title: currentVideoTitle,
        source,
        format: format,
        quality: quality,
        thumbnail: videoInfo.thumbnail,
        isPlaylistItem: itemData.isPlaylistItem || false,
        playlistIndex: itemData.playlistIndex || null,
      });

      let targetDir;
      if (
        isPlaylistItem &&
        itemData.playlistFolderPath &&
        fs.existsSync(itemData.playlistFolderPath)
      ) {
        targetDir = itemData.playlistFolderPath;
        logger.info(`[${itemId}] 📁 Using playlist folder: ${targetDir}`);
      } else if (
        settings &&
        settings.downloadFolder &&
        settings.downloadFolder.trim() !== "" &&
        fs.existsSync(settings.downloadFolder)
      ) {
        targetDir = settings.downloadFolder;
        logger.info(`[${itemId}] 📁 Using settings folder: ${targetDir}`);
      } else if (
        settings &&
        settings.downloadFolder &&
        settings.downloadFolder.trim() !== ""
      ) {
        // User specified a folder but it doesn't exist yet - create it
        try {
          fs.mkdirSync(settings.downloadFolder, { recursive: true });
          targetDir = settings.downloadFolder;
          logger.info(
            `[${itemId}] 📁 Created and using settings folder: ${targetDir}`,
          );
        } catch (mkdirError) {
          logger.error(
            `[${itemId}] Failed to create download folder ${settings.downloadFolder}:`,
            mkdirError,
          );
          targetDir = itemData.playlistFolderPath || DOWNLOAD_DIR;
          logger.info(
            `[${itemId}] 📁 Fallback to default folder: ${targetDir}`,
          );
        }
      } else {
        targetDir = itemData.playlistFolderPath || DOWNLOAD_DIR;
        logger.info(
          `[${itemId}] 📁 Using default folder (no settings folder specified): ${targetDir}`,
        );
      }

      if (!isPlaylistItem || !itemData.playlistFolderPath) {
        targetDir = await ensureOrganizedTargetDir({
          fs,
          baseDir: targetDir,
          videoUrl,
          videoInfo,
          playlistTitle: itemData.playlistTitle,
          isPlaylistItem,
          settings,
        });
      }

      const finalBaseFilename = sanitizeFilename(currentVideoTitle);

      // Helper to generate unique filename - ALWAYS ensures no file is overwritten
      // Excludes temp files (.part, .ytdl, .temp, .f*.m4a, .f*.webm) from duplicate detection,
      // but a name another running download is writing to counts as taken.
      function getUniqueFilename(baseName, dir, targetExt) {
        const glob = require("glob");
        const tempExtensions = [".part", ".ytdl", ".temp"];
        const isTaken = (name) => {
          if (outputNameReservations.isTaken(dir, name, itemId)) return true;
          return glob.sync(`${escapeGlob(name)}.*`, { cwd: dir }).some((f) => {
            const ext = path.extname(f).toLowerCase();
            // Exclude temp files and fragment files (like .f140.m4a or .f251-19.webm)
            return !tempExtensions.includes(ext) && !/\.f\d+(?:-\d+)?\./.test(f);
          });
        };

        let uniqueName = baseName;
        let counter = 0;
        while (isTaken(uniqueName)) {
          counter++;
          uniqueName = `${baseName} (${counter})`;
        }
        if (counter > 0) {
          logger.info(
            `[${itemId}] File exists or is being downloaded with base name "${baseName}", using unique name: ${uniqueName}`,
          );
        }
        outputNameReservations.reserve(dir, uniqueName, itemId);
        return uniqueName;
      }

      let outputTemplate;
      if (isPlaylistItem && itemData.playlistFolderPath) {
        if (settings.numerateFiles && playlistIndex !== null) {
          const displayIndex = (playlistIndex + 1).toString();
          const numberedBase = `${displayIndex}_${finalBaseFilename}`;
          const uniqueBase = getUniqueFilename(numberedBase, targetDir, format);
          outputTemplate = path.join(targetDir, `${uniqueBase}.%(ext)s`);
        } else {
          const uniqueBase = getUniqueFilename(
            finalBaseFilename,
            targetDir,
            format,
          );
          outputTemplate = path.join(targetDir, `${uniqueBase}.%(ext)s`);
        }
      } else {
        const uniqueBase = getUniqueFilename(
          finalBaseFilename,
          targetDir,
          format,
        );
        outputTemplate = path.join(targetDir, `${uniqueBase}.%(ext)s`);
      }

      // Store outputTemplate for pause/resume functionality
      itemProcInfo.outputTemplate = outputTemplate;
      markDirty();

      sendMessageToClient(clientId, {
        type: "status",
        message: tr("Starting optimized download..."),
        itemId,
        source,
      });

      const audioFormats = ["mp3", "wav", "m4a", "opus", "flac"];
      const videoFormats = ["mp4", "mkv", "mov", "webm"];

      // A TikTok photo post has no video to download: one is made from its
      // pictures and its sound. Audio formats take the normal route below.
      const photoPost =
        videoFormats.includes(format) &&
        tiktokPhoto.isTikTokPost(videoUrl) &&
        videoInfo.hasVideo !== true
          ? await tiktokPhoto.fetchPhotoPost(videoUrl).catch((error) => {
              logger.info(`[${itemId}] TikTok photo check failed: ${error.message}`);
              return null;
            })
          : null;
      if (itemProcInfo.cancelled || itemProcInfo.paused) return;

      if (photoPost) {
        logger.info(
          `[${itemId}] TikTok photo post with ${photoPost.photos.length} photo(s): making a video`,
        );
        finalFilePathValue = await makeTikTokPhotoVideo({
          clientId,
          itemId,
          itemProcInfo,
          photoPost,
          videoUrl,
          format,
          quality,
          settings,
          outputTemplate,
          title: currentVideoTitle,
          durationSeconds: videoInfo.duration,
        });
        // Paused or cancelled part-way.
        if (!finalFilePathValue) return;
      } else if (audioFormats.includes(format) && format !== "webm") {
        const finalOutputFilename = outputTemplate.replace("%(ext)s", format);

        let audioArgs = [
          "--extract-audio",
          "--audio-format",
          format,
          "--no-playlist",
          "-o",
          outputTemplate,
          videoUrl,
        ];

        // Audio quality settings - some formats have different handling
        if (format === "flac") {
          // FLAC is lossless, no quality setting needed
          audioArgs.push("--audio-quality", "0");
        } else if (format === "wav") {
          // WAV is typically uncompressed, but we can still specify
          audioArgs.push("--audio-quality", "0");
        } else if (
          quality &&
          quality !== "highest" &&
          !isNaN(parseInt(quality))
        ) {
          audioArgs.push("--audio-quality", quality + "K");
        } else {
          audioArgs.push("--audio-quality", "0");
        }

        // Always embed metadata and thumbnail for audio formats
        audioArgs.push("--embed-metadata");
        audioArgs.push("--add-metadata"); // Comprehensive tagging for Windows Explorer
        // yt-dlp stops with an error when the file type cannot hold a picture (WAV).
        if (format !== "wav") audioArgs.push("--embed-thumbnail");
        audioArgs.push(
          ...buildSponsorBlockArgs({ settings, videoUrl, baseArgs: audioArgs }),
        );

        if (settings.maxSpeed && parseInt(settings.maxSpeed) > 0) {
          audioArgs.unshift("--limit-rate", `${settings.maxSpeed}K`);
          logger.info(
            `[${itemId}] 🚦 SPEED LIMIT APPLIED: ${settings.maxSpeed}K (KB/s)`,
          );
        } else {
          logger.info(
            `[${itemId}] 🚦 SPEED LIMIT: None (maxSpeed=${settings.maxSpeed})`,
          );
        }

        // ALWAYS prevent overwrites to protect existing files
        audioArgs.unshift("--no-overwrites");

        const result = await runYtDlpCommand(
          clientId,
          audioArgs,
          itemId,
          false,
          itemProcInfo,
        );

        // Check if download was paused or cancelled
        if (result.wasPaused || itemProcInfo.paused) {
          logger.info(`[${itemId}] ⏸️ Audio download paused - returning early`);
          return;
        }
        if (result.wasCancelled || itemProcInfo.cancelled) {
          logger.info(
            `[${itemId}] ❌ Audio download cancelled - returning early`,
          );
          return;
        }

        finalFilePathValue = result.actualPath || finalOutputFilename;
      } else if (videoFormats.includes(format)) {
        // ==================== QUALITY NORMALIZATION ====================
        let targetHeight;
        try {
          targetHeight = normalizeVideoTargetHeight(quality);
        } catch (error) {
          logger.error(
            `[${itemId}] ❌ INVALID QUALITY VALUE: "${quality}" - ${error.message}`,
          );
          throw error;
        }

        if (String(quality || "").trim().toLowerCase() === "highest") {
          logger.info(
            `[${itemId}] 🎯 HIGHEST MODE: Selecting the best stream up to ${targetHeight}p`,
          );
        }

        logger.info(
          `[${itemId}] 🎯 QUALITY NORMALIZATION: input="${quality}" → targetHeight=${targetHeight}`,
        );

        // ==================== CONTAINER FORMAT SELECTION ====================
        // Use the user-selected format directly
        const containerFormat = format;

        logger.info(
          `[${itemId}] 📦 CONTAINER SELECTION: targetHeight=${targetHeight}, container=${containerFormat}`,
        );
        const finalOutputFilename = outputTemplate.replace(
          "%(ext)s",
          containerFormat,
        );

        // ==================== PROPER YT-DLP FORMAT SELECTORS ====================
        // Using correct bracket syntax with explicit resolution filters
        // Each selector chain ends with /best as ultimate fallback
        let formatString;
        let sortOrder;
        const hdrSortKey = getHdrFormatSortKey(settings);

        // Filter to exclude auto-dubbed/translated audio: exclude tracks with asr=1 (auto-generated)
        const originalAudioFilter = "[asr!=1]";

        // For MOV and WEBM, use simpler format selectors to ensure compatibility
        if (containerFormat === "mov") {
          // MOV works best with H.264/H.265 codecs
          if (targetHeight >= 2160) {
            formatString = `bestvideo*[height<=${targetHeight}][vcodec^=avc][ext=mp4]+bestaudio${originalAudioFilter}[ext=m4a]/bestvideo*[height<=${targetHeight}][vcodec^=avc][ext=mp4]+bestaudio[ext=m4a]/bestvideo*[height<=${targetHeight}][vcodec^=hevc][ext=mp4]+bestaudio${originalAudioFilter}[ext=m4a]/bestvideo*[height<=${targetHeight}][vcodec^=hevc][ext=mp4]+bestaudio[ext=m4a]/bestvideo*[height<=${targetHeight}][ext=mp4]+bestaudio${originalAudioFilter}[ext=m4a]/bestvideo*[height<=${targetHeight}][ext=mp4]+bestaudio[ext=m4a]/best[height<=?${targetHeight}]`;
            sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:h264,vcodec:hevc`;
          } else {
            formatString = `bv*[height<=${targetHeight}][vcodec^=avc][ext=mp4]+ba${originalAudioFilter}[ext=m4a]/bv*[height<=${targetHeight}][vcodec^=avc][ext=mp4]+ba[ext=m4a]/bv*[height<=${targetHeight}][vcodec^=hevc][ext=mp4]+ba${originalAudioFilter}[ext=m4a]/bv*[height<=${targetHeight}][vcodec^=hevc][ext=mp4]+ba[ext=m4a]/bv*[height<=${targetHeight}][ext=mp4]+ba${originalAudioFilter}[ext=m4a]/bv*[height<=${targetHeight}][ext=mp4]+ba[ext=m4a]/best[height<=?${targetHeight}]`;
            sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:h264,vcodec:hevc`;
          }
          logger.info(
            `[${itemId}] 📺 FORMAT: MOV MODE - Selector: ${formatString}`,
          );
        } else if (containerFormat === "webm") {
          // WEBM works best with VP8/VP9 codecs
          if (targetHeight >= 2160) {
            formatString = `bestvideo*[height<=${targetHeight}][vcodec^=vp9]+bestaudio${originalAudioFilter}[acodec^=opus]/bestvideo*[height<=${targetHeight}][vcodec^=vp9]+bestaudio[acodec^=opus]/bestvideo*[height<=${targetHeight}][vcodec^=vp8]+bestaudio${originalAudioFilter}[acodec^=vorbis]/bestvideo*[height<=${targetHeight}][vcodec^=vp8]+bestaudio[acodec^=vorbis]/bestvideo*[height<=${targetHeight}][vcodec^=vp9]+bestaudio${originalAudioFilter}/bestvideo*[height<=${targetHeight}][vcodec^=vp9]+bestaudio/best[height<=?${targetHeight}]`;
            sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:vp9,vcodec:vp8`;
          } else {
            formatString = `bv*[height<=${targetHeight}][vcodec^=vp9]+ba${originalAudioFilter}[acodec^=opus]/bv*[height<=${targetHeight}][vcodec^=vp9]+ba[acodec^=opus]/bv*[height<=${targetHeight}][vcodec^=vp8]+ba${originalAudioFilter}[acodec^=vorbis]/bv*[height<=${targetHeight}][vcodec^=vp8]+ba[acodec^=vorbis]/bv*[height<=${targetHeight}][vcodec^=vp9]+ba${originalAudioFilter}/bv*[height<=${targetHeight}][vcodec^=vp9]+ba/best[height<=?${targetHeight}]`;
            sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:vp9,vcodec:vp8`;
          }
          logger.info(
            `[${itemId}] 📺 FORMAT: WEBM MODE - Selector: ${formatString}`,
          );
        } else if (targetHeight >= 2160) {
          // 4K+ / HIGHEST MODE: Prefer original audio, fallback to any audio
          formatString = `bestvideo*[height<=${targetHeight}]+bestaudio${originalAudioFilter}/bestvideo*[height<=${targetHeight}]+bestaudio/best[height<=?${targetHeight}]`;
          sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:av01,vcodec:vp9.2,vcodec:vp9,vcodec:h264`;
          logger.info(
            `[${itemId}] 📺 FORMAT: HIGHEST/4K+ MODE - Selector: ${formatString}`,
          );
        } else if (targetHeight >= 1440) {
          // 2K (1440p): Prefer 1440p → 1080p → bestvideo+original audio → best
          formatString = `bv*[height<=${targetHeight}]+ba${originalAudioFilter}/bv*[height<=${targetHeight}]+ba/best[height<=?${targetHeight}]`;
          sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:av01,vcodec:vp9.2,vcodec:vp9,vcodec:h264`;
          logger.info(
            `[${itemId}] 📺 FORMAT: 2K MODE - Selector: ${formatString}`,
          );
        } else {
          // 1080p and below: Prefer H.264/MP4 → any video+original audio → best
          formatString = `bv*[height<=${targetHeight}][ext=mp4][vcodec^=avc]+ba${originalAudioFilter}[ext=m4a]/bv*[height<=${targetHeight}][ext=mp4][vcodec^=avc]+ba[ext=m4a]/bv*[height<=${targetHeight}][ext=mp4]+ba${originalAudioFilter}[ext=m4a]/bv*[height<=${targetHeight}][ext=mp4]+ba[ext=m4a]/bv*[height<=${targetHeight}]+ba${originalAudioFilter}/bv*[height<=${targetHeight}]+ba/bestvideo*[height<=${targetHeight}]+bestaudio${originalAudioFilter}/bestvideo*[height<=${targetHeight}]+bestaudio/best[height<=?${targetHeight}]`;
          sortOrder = `res,fps,${hdrSortKey},tbr,vcodec:h264,ext:mp4`;
          logger.info(
            `[${itemId}] 📺 FORMAT: STANDARD MODE (${targetHeight}p) - Selector: ${formatString}`,
          );
        }

        // CRITICAL: Use fixed extension in output path, not %(ext)s
        // This ensures the file always ends with the correct extension
        const fixedOutputTemplate = outputTemplate.replace(
          "%(ext)s",
          containerFormat,
        );

        let videoArgs = [
          "-f",
          formatString,
          "-S",
          sortOrder, // Sort formats by resolution preference, then bitrate
          "--merge-output-format",
          containerFormat,
          "--embed-metadata", // Embed metadata (title, artist, etc.)
          "--add-metadata", // Ensure comprehensive tagging for Windows Explorer
        ];

        // Embed chapters and thumbnail (no separate thumbnail file)
        if (containerFormat !== "mov" && containerFormat !== "webm") {
          videoArgs.push("--embed-chapters", "--embed-thumbnail");
        } else {
          // MOV/WEBM: chapters only (thumbnail embedding not well supported)
          videoArgs.push("--embed-chapters");
        }

        const subtitleArgs = buildSubtitleArgs(settings, containerFormat);
        if (subtitleArgs.length > 0) {
          videoArgs.push(...subtitleArgs);
        }

        videoArgs.push(
          ...buildSponsorBlockArgs({ settings, videoUrl, baseArgs: videoArgs }),
        );

        videoArgs.push(
          // Keep a final safeguard if concurrent jobs select the same name.
          "--no-overwrites",
          "--no-playlist",
          "-o",
          fixedOutputTemplate, // Use fixed extension template
          videoUrl,
        );

        if (settings.maxSpeed && parseInt(settings.maxSpeed) > 0) {
          videoArgs.unshift("--limit-rate", `${settings.maxSpeed}K`);
          logger.info(
            `[${itemId}] 🚦 SPEED LIMIT APPLIED: ${settings.maxSpeed}K (KB/s)`,
          );
        } else {
          logger.info(
            `[${itemId}] 🚦 SPEED LIMIT: None (maxSpeed=${settings.maxSpeed})`,
          );
        }

        const containerLabel = containerFormat.toUpperCase();
        sendMessageToClient(clientId, {
          type: "status",
          ...(quality === "highest"
            ? uiMessage("Downloading in highest available quality ({container})...", {
                container: containerLabel,
              })
            : uiMessage("Downloading in {quality}p with highest bitrate ({container})...", {
                quality,
                container: containerLabel,
              })),
          itemId,
          source,
        });

        // VERBOSE LOGGING for debugging 4K issues
        logger.info(`[${itemId}] ========== VIDEO DOWNLOAD DEBUG ==========`);
        logger.info(`[${itemId}] Quality requested: ${quality}`);
        logger.info(`[${itemId}] Target height: ${targetHeight}`);
        logger.info(`[${itemId}] Container format: ${containerFormat}`);
        logger.info(`[${itemId}] Format string: ${formatString}`);
        logger.info(`[${itemId}] Sort order: ${sortOrder}`);
        logger.info(`[${itemId}] Output template: ${fixedOutputTemplate}`);
        logger.info(
          `[${itemId}] Full video args:`,
          JSON.stringify(videoArgs, null, 2),
        );
        logger.info(`[${itemId}] ============================================`);

        const result = await runYtDlpCommand(
          clientId,
          videoArgs,
          itemId,
          false,
          itemProcInfo,
        );

        // Check if download was paused or cancelled
        if (result.wasPaused || itemProcInfo.paused) {
          logger.info(`[${itemId}] ⏸️ Video download paused - returning early`);
          return;
        }
        if (result.wasCancelled || itemProcInfo.cancelled) {
          logger.info(
            `[${itemId}] ❌ Video download cancelled - returning early`,
          );
          return;
        }

        finalFilePathValue = result.actualPath || finalOutputFilename;

        // ==================== NO FALLBACK - EXPLICIT ERROR ====================
        // If yt-dlp didn't return a path and expected file doesn't exist, fail explicitly
        if (!finalFilePathValue || !fs.existsSync(finalFilePathValue)) {
          logger.error(`[${itemId}] ❌ DOWNLOAD FAILED - File not found`);
          logger.error(`[${itemId}] Expected path: ${finalOutputFilename}`);
          logger.error(`[${itemId}] Returned path: ${result.actualPath}`);
          logger.error(`[${itemId}] Target directory: ${targetDir}`);

          // List files in target directory for debugging
          try {
            const dirContents = fs.readdirSync(targetDir);
            logger.error(
              `[${itemId}] 📁 Files in target directory (${dirContents.length} total):`,
            );
            dirContents
              .slice(0, 20)
              .forEach((f) => logger.error(`[${itemId}]    - ${f}`));
            if (dirContents.length > 20) {
              logger.error(
                `[${itemId}]    ... and ${dirContents.length - 20} more files`,
              );
            }
          } catch (dirErr) {
            logger.error(
              `[${itemId}] Could not list directory: ${dirErr.message}`,
            );
          }

          throw uiException(
            uiMessage(
              "Download failed: yt-dlp completed but output file was not created. Expected: {file}. Check format selector compatibility with this video.",
              { file: path.basename(finalOutputFilename) },
            ),
          );
        }

        logger.info(
          `[${itemId}] ✅ Download successful: ${finalFilePathValue}`,
        );
      } else {
        throw uiException(uiMessage("Unsupported format: {format}", { format }));
      }

      if (itemProcInfo.cancelled) {
        logger.info(`[${itemId}] Cancelled after download.`);
        return;
      }

      sendMessageToClient(clientId, {
        type: "progress",
        percent: 100,
        speedBytesPerSec: null,
        itemId,
      });

      if (!finalFilePathValue || !fs.existsSync(finalFilePathValue)) {
        throw uiException(
          uiMessage("Processing failed, final file not found at: {path}", {
            path: finalFilePathValue,
          }),
        );
      }

      try {
        const now = new Date();
        fs.utimesSync(finalFilePathValue, now, now);
      } catch (e) {
        logger.error(`[${itemId}] Failed to set file modification time:`, e);
      }

      const actualFinalFilenameDisplay = path.basename(finalFilePathValue);

      try {
        await clearFailedDownload(itemId);
        const payload = await downloadCompletionService.createPayloadFromFileStats({
          expectedFormat: format,
          itemId,
          source,
          targetDir,
          finalFilePath: finalFilePathValue,
          itemData,
          itemProcInfo,
          title: currentVideoTitle || actualFinalFilenameDisplay,
          message: tr("Download complete!"),
        });

        await downloadCompletionService.sendAndRecord(clientId, payload);
        noteFollowDownload(itemData);
        usageTelemetry.recordDownloadFinished({
          result: "success",
          url: videoUrl,
          format,
          isPlaylistItem: itemData.isPlaylistItem === true,
          durationSeconds: itemProcInfo.videoInfo?.duration,
          sizeBytes: usageTelemetryFileSize(finalFilePathValue),
        });
      } catch (e) {
        logger.error(`[${itemId}] Stat error for ${finalFilePathValue}:`, e);
      }
    } catch (error) {
      if (!itemProcInfo.cancelled) {
        logger.error(
          `[${itemId}] Error in processVideo for ${videoUrl}:`,
          error,
        );

        const errorMsg = error.message || "";
        const retryAttempt = Number(itemData.retryCount || 0);
        const siteKey =
          itemProcInfo.videoInfo?.siteKey ||
          itemData.siteKey ||
          getSiteKeyFromUrl(videoUrl);
        const classification =
          error.classification ||
          classifyRuntimeError({
            hasCookies: errorMsg.toLowerCase().includes("cookie"),
            message: errorMsg,
            messageKey: error.messageKey,
            messageVars: error.messageVars,
            siteKey,
          });

        if (
          settings.smartRetry !== false && retryAttempt < Number(settings.smartRetryAttempts || 3) &&
          (classification.retryable ||
          shouldSmartRetry({
            message: errorMsg,
            attempt: retryAttempt,
            maxAttempts: Number(settings.smartRetryAttempts || 3),
            smartRetryEnabled: settings.smartRetry !== false,
          }))
        ) {
          const siteFailures = (siteRetryState.get(siteKey) || 0) + 1;
          siteRetryState.set(siteKey, siteFailures);
          const delayMs = computeSiteRetryDelayMs({
            siteKey,
            attempt: retryAttempt + 1,
            siteFailures,
          });
          const nextRetryItemData = {
            ...itemData,
            retryCount: retryAttempt + 1,
          };
          downloadQueue.set(itemId, nextRetryItemData);
          sendMessageToClient(clientId, {
            type: "status",
            ...(classification.category === "rate_limit"
              ? uiMessage(
                  "Retrying in {seconds}s with rate-limit safe pacing (attempt {attempt}/{max}).",
                  {
                    seconds: Math.ceil(delayMs / 1000),
                    attempt: retryAttempt + 1,
                    max: Number(settings.smartRetryAttempts || 3),
                  },
                )
              : uiMessage(
                  "Retrying in {seconds}s due to a temporary {site} issue (attempt {attempt}/{max}).",
                  {
                    seconds: Math.ceil(delayMs / 1000),
                    site: siteKey,
                    attempt: retryAttempt + 1,
                    max: Number(settings.smartRetryAttempts || 3),
                  },
                )),
            itemId,
            source,
          });
          setTimeout(() => {
            if (!downloadQueue.has(itemId)) {
              return;
            }
            const runRetry = async () => {
              if (downloadQueue.get(itemId) !== nextRetryItemData) return;
              await processVideo(clientId, itemId, nextRetryItemData);
            };
            if (itemData.isPlaylistItem) {
              playlistItemProcessingLimit(runRetry);
            } else {
              singleVideoProcessingLimit(runRetry);
            }
          }, delayMs);
          return;
        }

        await storeFailedDownload(itemId, {
          clientId,
          videoUrl,
          format,
          quality,
          source,
          title: currentVideoTitle,
          thumbnail: itemProcInfo.thumbnail || itemData.thumbnail || null,
          ...classificationFields(classification, { message: errorMsg }),
          cause: describeFailure(error).detail,
          failedAt: new Date().toISOString(),
          attempt: retryAttempt,
          siteKey,
          playlistAction: itemData.isPlaylistItem ? "full" : "single",
          concurrency: settings.concurrency || 1,
          singleConcurrency: settings.singleConcurrency || 1,
          settings,
        });

        sendMessageToClient(clientId, {
          type: "error",
          ...classificationFields(
            classification,
            uiMessage("Failed: {error}", { error: error.message }),
          ),
          cause: describeFailure(error).detail,
          itemId,
          source,
          videoUrl,
        });
        void recordFailedDownload(error, {
          url: videoUrl,
          format,
          isPlaylistItem: itemData.isPlaylistItem === true,
          classification,
          attempts: retryAttempt + 1,
          fallbackStage: itemProcInfo.videoInfo ? "finish" : "info",
          durationSeconds: itemProcInfo.videoInfo?.duration,
        });
      } else {
        logger.info(
          `[${itemId}] Processing stopped due to cancellation for ${videoUrl}.`,
        );
        sendMessageToClient(clientId, {
          type: "cancel_confirm",
          message: tr("Processing stopped due to cancellation."),
          itemId,
          source,
        });
      }
    } finally {
      // SAFE CLEANUP: Only delete specific temp files that we tracked during this download
      // Never use broad glob patterns that could match other files
      const safeMediaExtensions =
        /\.(mp3|mp4|webm|m4a|mkv|avi|flv|mov|wmv|ogg)$/i;

      itemProcInfo.tempFiles.forEach((trackedFile) => {
        // Only process if this is an actual file path (not a pattern)
        if (!trackedFile || trackedFile.includes("*")) {
          logger.info(
            `[${itemId}] Skipping cleanup of pattern: ${trackedFile}`,
          );
          return;
        }

        // Check if file exists and is a temp file (not a completed media file)
        if (fs.existsSync(trackedFile)) {
          const ext = path.extname(trackedFile).toLowerCase();

          // Never delete completed media files
          if (safeMediaExtensions.test(trackedFile)) {
            logger.info(`[${itemId}] Preserving media file: ${trackedFile}`);
            return;
          }

          // Only delete known temp extensions
          if ([".part", ".ytdl", ".temp"].includes(ext)) {
            try {
              fs.unlinkSync(trackedFile);
              logger.info(`[${itemId}] Cleaned up temp file: ${trackedFile}`);
            } catch (e) {
              logger.error(
                `[${itemId}] Error cleaning up temp file ${trackedFile}:`,
                e,
              );
            }
          }
        }
      });

      activeProcesses.delete(itemId);
    }
  }

      // Legacy site-specific path removed - use the unified processVideo flow for all supported sites

  // Makes a video from a TikTok photo post: yt-dlp fetches the sound, the
  // pictures come from TikTok's page, and ffmpeg joins them. Returns the
  // finished file, or null when the download was paused or cancelled.
  async function makeTikTokPhotoVideo({
    clientId,
    itemId,
    itemProcInfo,
    photoPost,
    videoUrl,
    format,
    quality,
    settings,
    outputTemplate,
    title,
    durationSeconds,
  }) {
    const finalPath = outputTemplate.replace("%(ext)s", format);
    const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gvl-photo-"));
    const stopped = () => itemProcInfo.cancelled || itemProcInfo.paused;
    try {
      const soundArgs = [
        "-f",
        "bestaudio/best",
        "--no-playlist",
        "-o",
        path.join(workDir, "sound.%(ext)s"),
        videoUrl,
      ];
      if (settings?.maxSpeed && parseInt(settings.maxSpeed) > 0) {
        soundArgs.unshift("--limit-rate", `${settings.maxSpeed}K`);
      }
      const result = await runYtDlpCommand(clientId, soundArgs, itemId, false, itemProcInfo);
      if (result.wasPaused || result.wasCancelled || stopped()) return null;

      let sound = result.actualPath && fs.existsSync(result.actualPath) ? result.actualPath : null;
      if (!sound) {
        const name = (await fs.promises.readdir(workDir)).find(
          (file) => file.startsWith("sound.") && !/\.(part|ytdl|temp)$/i.test(file),
        );
        sound = name ? path.join(workDir, name) : null;
      }
      if (!sound) throw new Error("The sound of this TikTok photo post could not be downloaded.");

      const photos = await tiktokPhoto.savePhotos(photoPost.photos, workDir);
      if (stopped()) return null;

      const probe = await probeMediaFile(sound);
      const soundSeconds = Number(probe?.format?.duration) || Number(durationSeconds) || 0;
      const madePath = path.join(workDir, `video.${format}`);
      try {
        await runFFmpegCommand(
          clientId,
          tiktokPhoto.slideshowArgs({
            photos,
            sound,
            output: madePath,
            container: format,
            size: tiktokPhoto.canvasSize(photoPost.photos, normalizeVideoTargetHeight(quality, 1080)),
            plan: tiktokPhoto.slideshowPlan(photos.length, soundSeconds),
            title,
          }),
          itemId,
          itemProcInfo,
        );
      } catch (error) {
        if (stopped()) return null;
        throw error;
      }
      if (stopped()) return null;

      try {
        await fs.promises.rename(madePath, finalPath);
      } catch (error) {
        // The temporary folder is on another drive than the download folder.
        if (error.code !== "EXDEV") throw error;
        await fs.promises.copyFile(madePath, finalPath);
      }
      return finalPath;
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function getPlaylistItems(clientId, playlistUrl, playlistMetaId) {
    return playlistService.getPlaylistItems(
      clientId,
      playlistUrl,
      playlistMetaId,
    );
  }

  async function getPlaylistTitle(clientId, playlistUrl, playlistMetaId) {
    return playlistService.getPlaylistTitle(
      clientId,
      playlistUrl,
      playlistMetaId,
    );
  }

  // ==================== COOKIE MANAGEMENT ====================
  const ADAPTIVE_THROTTLE_COOLDOWN_MS = 15 * 60 * 1000;
  let cachedCookieValidationResult = {
    path: null,
    size: 0,
    mtimeMs: 0,
    isValid: false,
  };
  let slowerDownloadModeUntil = 0;

  function markSlowerDownloadMode(reason, itemId) {
    slowerDownloadModeUntil = Date.now() + ADAPTIVE_THROTTLE_COOLDOWN_MS;
    logger.warn(
      `[${itemId}] Slower download pacing enabled for ${Math.round(
        ADAPTIVE_THROTTLE_COOLDOWN_MS / 60000,
      )} minutes due to ${reason}.`,
    );
  }

  function getDownloadPacingProfile() {
    if (Date.now() < slowerDownloadModeUntil) {
      return {
        name: "rate-limit-safe",
        concurrentFragments: "4",
        sleepRequests: "0.85",
        sleepInterval: "1",
        maxSleepInterval: "2",
      };
    }

    return {
      name: "balanced-fast",
      concurrentFragments: "6",
      sleepRequests: "0.35",
      sleepInterval: null,
      maxSleepInterval: null,
    };
  }

  async function getCookiesPath() {
    const cookiesPath = getCookiesFilePath(env.USER_DATA_PATH || fallbackUserDataRoot);
    try {
      const stats = fs.statSync(cookiesPath);
      return stats.isFile() && stats.size > 0 ? cookiesPath : null;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }

  // Each yt-dlp run reads and rewrites its own copy of cookies.txt. When it
  // exits, only the cookies it changed are carried back, and only where the
  // saved file still holds what the run started with, so an import, a removed
  // site or another download finishing meanwhile is never overwritten.
  const COOKIE_RUN_PREFIX = "run-";
  function startCookieRun(savedPath, itemId) {
    try {
      const baseText = fs.readFileSync(savedPath, "utf8");
      const runPath = path.join(
        path.dirname(savedPath),
        `${COOKIE_RUN_PREFIX}${crypto.randomBytes(8).toString("hex")}.txt`,
      );
      fs.writeFileSync(runPath, baseText, { encoding: "utf8", mode: 0o600 });
      let finished = false;
      return {
        path: runPath,
        finish() {
          if (finished) return;
          finished = true;
          try {
            const runText = fs.readFileSync(runPath, "utf8");
            let currentText = "";
            try { currentText = fs.readFileSync(savedPath, "utf8"); } catch (_) { /* cleared */ }
            const merged = mergeRunCookies(baseText, runText, currentText);
            if (merged) {
              const tempPath = `${savedPath}.${process.pid}.tmp`;
              fs.writeFileSync(tempPath, merged, { encoding: "utf8", mode: 0o600 });
              fs.renameSync(tempPath, savedPath);
            }
          } catch (error) {
            logger.warn(`[${itemId}] Could not keep cookies updated by yt-dlp: ${error.message}`);
          }
          fs.rm(runPath, { force: true }, () => {});
        },
      };
    } catch (error) {
      logger.warn(`[${itemId}] Using saved cookies directly: ${error.message}`);
      return null;
    }
  }

  // Copies left by a run that never finished (a crash or a forced quit).
  function sweepCookieRuns() {
    const dir = path.dirname(getCookiesFilePath(env.USER_DATA_PATH || fallbackUserDataRoot));
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    for (const name of names) {
      if (name.startsWith(COOKIE_RUN_PREFIX) && name.endsWith(".txt")) {
        fs.rm(path.join(dir, name), { force: true }, () => {});
      }
    }
  }
  sweepCookieRuns();

  async function validateCookiesFile(filePath, fileStats = null) {
    try {
      const stats = fileStats || fs.statSync(filePath);
      if (
        cachedCookieValidationResult.path === filePath &&
        cachedCookieValidationResult.size === stats.size &&
        cachedCookieValidationResult.mtimeMs === stats.mtimeMs
      ) {
        return cachedCookieValidationResult.isValid;
      }

      const content = fs.readFileSync(filePath, "utf8").trim();
      const isValid = isValidCookiesText(content);

      cachedCookieValidationResult = {
        path: filePath,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        isValid,
      };
      return isValid;
    } catch (e) {
      logger.error(
        `[validateCookiesFile] Error validating ${filePath}:`,
        e.message,
      );
      return false;
    }
  }

  // ==================== RESUME-SPECIFIC VIDEO PROCESSOR ====================
  // Handles resumed downloads with --continue flag and proper .part file detection
  async function processVideoWithResume(clientId, itemId, itemData) {
    // A TikTok photo post is small and made in one go, so it starts over.
    if (
      ["mp4", "mkv", "mov", "webm"].includes(itemData.format) &&
      tiktokPhoto.isTikTokPost(itemData.videoUrl) &&
      getCachedVideoInfo(itemData.videoUrl)?.hasVideo === false
    ) {
      return processVideo(clientId, itemId, itemData);
    }
    logger.info(`[${itemId}] ▶️ Processing resumed download...`);

    const {
      videoUrl,
      format,
      quality,
      source,
      settings,
      isPlaylistItem,
      playlistIndex,
      resumed,
      resumeAttempts,
      useNoContinue,
    } = itemData;
    let currentVideoTitle = itemData.title || "video";
    let tempFilesCreated = [];

    // Create process tracking info and store itemData for pause functionality
    const itemProcInfo = {
      ytdlpProc: null,
      ffmpegProc: null,
      tempFiles: tempFilesCreated,
      cancelled: false,
      paused: false,
      // Store all item data for potential re-pause
      itemData: { ...itemData },
      videoUrl,
      format,
      quality,
      source,
      settings,
      title: currentVideoTitle,
    };
    activeProcesses.set(itemId, itemProcInfo);

    try {
      if (itemProcInfo.cancelled || itemProcInfo.paused) {
        logger.info(`[${itemId}] Pre-cancelled/paused processVideoWithResume.`);
        return;
      }

      // For resumed downloads, we might already have the title
      // Only fetch info if we don't have it or need to update UI
      if (
        !currentVideoTitle ||
        currentVideoTitle === "video" ||
        currentVideoTitle === "Paused download"
      ) {
        try {
          const videoInfo = await getVideoInfo(
            clientId,
            videoUrl,
            itemId,
            quality,
            format,
          );
          if (itemProcInfo.cancelled || itemProcInfo.paused) return;
          currentVideoTitle = videoInfo.title || currentVideoTitle;
          itemProcInfo.title = currentVideoTitle;
          itemProcInfo.thumbnail = videoInfo.thumbnail; // Store thumbnail for complete message
          markDirty();

          sendMessageToClient(clientId, {
            type: "item_info",
            itemId,
            title: currentVideoTitle,
            source,
            format: format,
            quality: quality,
            thumbnail: videoInfo.thumbnail,
            isPlaylistItem: itemData.isPlaylistItem || false,
            playlistIndex: itemData.playlistIndex || null,
          });
        } catch (infoError) {
          logger.info(
            `[${itemId}] Could not fetch video info on resume, using existing title`,
          );
        }
      } else {
        // Just send status update
        sendMessageToClient(clientId, {
          type: "status",
          ...uiMessage("Resuming: {title}", { title: currentVideoTitle }),
          itemId,
          source,
        });
      }

      // Determine target directory
      let targetDir;
      if (
        isPlaylistItem &&
        itemData.playlistFolderPath &&
        fs.existsSync(itemData.playlistFolderPath)
      ) {
        targetDir = itemData.playlistFolderPath;
      } else if (
        settings &&
        settings.downloadFolder &&
        settings.downloadFolder.trim() !== ""
      ) {
        targetDir = settings.downloadFolder;
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
      } else {
        targetDir = itemData.playlistFolderPath || DOWNLOAD_DIR;
      }

      // Use existing output template if available (CRITICAL for resume)
      // Otherwise generate a new one
      let outputTemplate = itemData.outputTemplate;
      if (!outputTemplate) {
        const finalBaseFilename = sanitizeFilename(currentVideoTitle);

        if (
          isPlaylistItem &&
          itemData.playlistFolderPath &&
          settings?.numerateFiles &&
          playlistIndex !== null
        ) {
          const displayIndex = (playlistIndex + 1).toString();
          outputTemplate = path.join(
            targetDir,
            `${displayIndex}_${finalBaseFilename}.%(ext)s`,
          );
        } else {
          outputTemplate = path.join(targetDir, `${finalBaseFilename}.%(ext)s`);
        }
      }

      // Store output template in process info for potential re-pause
      itemProcInfo.outputTemplate = outputTemplate;
      outputNameReservations.reserve(
        path.dirname(outputTemplate),
        path.basename(outputTemplate).replace(/\.%\(ext\)s$/, ""),
        itemId,
      );
      markDirty();

      logger.info(`[${itemId}] 📁 Resume output template: ${outputTemplate}`);

      // Check if .part files exist (indicates previous download was interrupted)
      const glob = require("glob");
      const templateDir = path.dirname(outputTemplate);
      const templateBase = path
        .basename(outputTemplate)
        .replace(".%(ext)s", "");
      const partFiles = glob.sync(`${escapeGlob(templateBase)}*.part`, {
        cwd: templateDir,
        absolute: true,
      });

      if (partFiles.length > 0) {
        logger.info(
          `[${itemId}] 📂 Found ${partFiles.length} .part files - will attempt to continue`,
        );
      } else {
        logger.info(`[${itemId}] ℹ️ No .part files found - will start fresh`);
      }

      sendMessageToClient(clientId, {
        type: "status",
        message: tr("Resuming download..."),
        itemId,
        source,
      });

      // Build yt-dlp arguments for resume
      const audioFormats = ["mp3", "wav", "m4a", "opus", "flac"];
      const videoFormats = ["mp4", "mkv", "mov", "webm"];

      let ytdlpArgs = [];

      // CRITICAL: Add --continue flag for resume (or --no-continue if retry failed at same point)
      if (useNoContinue) {
        logger.info(
          `[${itemId}] ⚠️ Using --no-continue (retry attempt ${resumeAttempts})`,
        );
        ytdlpArgs.push("--no-continue");
      } else {
        ytdlpArgs.push("--continue"); // Explicitly enable continue mode
      }

      // Keep .part files for potential re-pause
      ytdlpArgs.push("--part");

      // Don't overwrite existing files
      ytdlpArgs.push("--no-overwrites");

      if (audioFormats.includes(format) && format !== "webm") {
        // Audio download
        ytdlpArgs.push(
          "--extract-audio",
          "--audio-format",
          format,
          "--no-playlist",
          "-o",
          outputTemplate,
          videoUrl,
        );

        if (format === "flac" || format === "wav") {
          ytdlpArgs.push("--audio-quality", "0");
        } else if (
          quality &&
          quality !== "highest" &&
          !isNaN(parseInt(quality))
        ) {
          ytdlpArgs.push("--audio-quality", quality + "K");
        } else {
          ytdlpArgs.push("--audio-quality", "0");
        }

        ytdlpArgs.push("--embed-metadata");
      } else if (videoFormats.includes(format)) {
        // Video download - use similar logic to processVideo
        const targetHeight = normalizeVideoTargetHeight(quality, 1080);

        const containerFormat = format;
        const finalOutputFilename = outputTemplate.replace(
          "%(ext)s",
          containerFormat,
        );

        const formatString = `bestvideo[height<=${targetHeight}]+bestaudio/best[height<=?${targetHeight}]`;
        const hdrSortKey = getHdrFormatSortKey(settings);

        ytdlpArgs.push(
          "-f",
          formatString,
          "-S",
          `res,fps,${hdrSortKey},tbr`,
          "--merge-output-format",
          containerFormat,
          "--no-playlist",
          "-o",
          outputTemplate,
          videoUrl,
        );
      }

      ytdlpArgs.push(
        ...buildSponsorBlockArgs({
          settings: settings || {},
          videoUrl,
          baseArgs: ytdlpArgs,
        }),
      );

      // Add speed limit if set
      if (settings?.maxSpeed && parseInt(settings.maxSpeed) > 0) {
        ytdlpArgs.unshift("--limit-rate", `${settings.maxSpeed}K`);
      }

      // Run yt-dlp with resume args
      try {
        const result = await runYtDlpCommand(
          clientId,
          ytdlpArgs,
          itemId,
          false,
          itemProcInfo,
        );

        // Check if paused or cancelled during download
        if (result.wasPaused || itemProcInfo.paused) {
          logger.info(`[${itemId}] ⏸️ Download paused during processing`);
          return;
        }
        if (result.wasCancelled || itemProcInfo.cancelled) {
          logger.info(`[${itemId}] ❌ Download cancelled during processing`);
          return;
        }

        sendMessageToClient(clientId, {
          type: "progress",
          percent: 100,
          speedBytesPerSec: null,
          itemId,
        });

        const finalPath =
          result.actualPath || outputTemplate.replace("%(ext)s", format);

        // Verify file exists
        if (fs.existsSync(finalPath)) {
          const payload =
            await downloadCompletionService.createPayloadFromFileStats({
            expectedFormat: format,
            itemId,
            source,
            targetDir,
            finalFilePath: finalPath,
            itemData,
            itemProcInfo,
            title: currentVideoTitle,
            message: tr("Download complete!"),
          });
          await downloadCompletionService.sendAndRecord(clientId, payload);
          noteFollowDownload(itemData);
          usageTelemetry.recordDownloadFinished({
            result: "success",
            url: videoUrl,
            format,
            isPlaylistItem: itemData.isPlaylistItem === true,
            sizeBytes: usageTelemetryFileSize(finalPath),
          });

          logger.info(
            `[${itemId}] ✅ Resume complete: ${finalPath} (${payload.actualSize})`,
          );
        } else {
          throw new Error("Output file not found after download");
        }
      } catch (downloadError) {
        throw downloadError;
      }
    } catch (error) {
      if (itemProcInfo.cancelled || itemProcInfo.paused) return;
      logger.error(`[${itemId}] processVideoWithResume error:`, error);
      const classification = error.classification || classifyRuntimeError({
        hasCookies: error.message?.toLowerCase().includes("cookie"),
        message: error.message,
        messageKey: error.messageKey,
        messageVars: error.messageVars,
        siteKey: itemData.siteKey || getSiteKeyFromUrl(videoUrl),
      });
      const messageFields = classificationFields(
        classification,
        error.message ? { message: error.message } : { message: tr("Resume failed") },
      );
      // Picks the help shown for it (public/failure-help.js).
      messageFields.cause = describeFailure(error).detail;
      await storeFailedDownload(itemId, {
        ...itemData, clientId, title: currentVideoTitle,
        thumbnail: itemProcInfo.thumbnail || itemData.thumbnail || null,
        ...messageFields, failedAt: new Date().toISOString(), playlistAction: "single",
      });
      sendMessageToClient(clientId, { type: "error", ...messageFields, itemId, source, videoUrl });
      void recordFailedDownload(error, {
        url: videoUrl,
        format,
        isPlaylistItem: itemData.isPlaylistItem === true,
        classification,
        attempts: Number(itemData.retryCount || 0) + 1,
        fallbackStage: "finish",
      });
    } finally {
      activeProcesses.delete(itemId);
    }
  }

  // ==================== YT-DLP COMMAND RUNNER (OPTIMIZED) ====================
  async function runYtDlpCommand(
    clientId,
    baseArgs,
    itemId,
    suppressProgress = false,
    itemProcInfoRef = null,
  ) {
    const candidateUrl =
      itemProcInfoRef?.videoUrl ||
      baseArgs.find((arg) => /^https?:\/\//i.test(String(arg))) ||
      "";
    const siteKey = detectSiteKeyFromUrl(candidateUrl, itemProcInfoRef?.source);
    const isInfoOnly =
      suppressProgress ||
      baseArgs.includes("--print-json") ||
      baseArgs.includes("--print");
    const maxAttempts = siteKey === "youtube" ? (isInfoOnly ? 2 : 3) : 1;
    // A Reddit post is read by its video's own address, which needs no sign-in.
    baseArgs = await redditPosts.forYtDlp(baseArgs);

    let attempt = 0;
    let lastError = null;
    // SponsorBlock's server could not be reached. yt-dlp saved the file but
    // exited with an error, so the next run goes without SponsorBlock: it
    // reuses what was downloaded ("has already been downloaded") and finishes
    // the file with its sponsor segments kept. That run keeps the normal
    // YouTube rate-limit retries.
    let argsAfterSponsorBlock = baseArgs;
    while (attempt < maxAttempts) {
      attempt += 1;
      siteRequestGuard.assertRequestAllowed(siteKey);
      if (attempt > 1) {
        await siteRequestGuard.waitForBackoff(siteKey, itemId);
      }

      try {
        const result = await runSingleYtDlpCommand(
          clientId,
          argsAfterSponsorBlock,
          itemId,
          suppressProgress,
          itemProcInfoRef,
        );
        siteRequestGuard.recordSuccess(siteKey);
        if (siteRetryState.has(siteKey)) {
          siteRetryState.delete(siteKey);
        }
        return result;
      } catch (error) {
        const classification =
          error.classification ||
          classifyRuntimeError({
            hasCookies: String(error.message || "")
              .toLowerCase()
              .includes("cookie"),
            message: error.message,
            siteKey,
          });
        error.classification = classification;
        lastError = error;

        if (
          classification.code === ERROR_CODES.sponsorBlockUnavailable &&
          argsAfterSponsorBlock === baseArgs &&
          hasSponsorBlockArgs(baseArgs) &&
          !itemProcInfoRef?.cancelled &&
          !itemProcInfoRef?.paused
        ) {
          argsAfterSponsorBlock = stripSponsorBlockArgs(baseArgs);
          logger.warn(
            `[${itemId}] SponsorBlock API unreachable. Finishing the download without SponsorBlock.`,
          );
          if (!suppressProgress) {
            sendMessageToClient(clientId, {
              type: "status",
              itemId,
              message: tr("Couldn't reach SponsorBlock, so this video keeps its sponsor segments."),
            });
          }
          // Only SponsorBlock failed, so this rerun does not use up an attempt.
          attempt -= 1;
          continue;
        }

        if (!classification.shouldBackoff || attempt >= maxAttempts) {
          break;
        }

        const backoff = siteRequestGuard.recordFailure(siteKey, classification);
        if (!suppressProgress) {
          sendMessageToClient(clientId, {
            type: "status",
            itemId,
            ...(backoff.openedCircuit
              ? { message: tr("YouTube protection opened a short cooldown to avoid further rate limiting.") }
              : uiMessage("YouTube rate limiting detected. Retrying in {seconds}s...", {
                  seconds: Math.ceil(backoff.retryDelayMs / 1000),
                })),
          });
        }
      }
    }

    const fallbackArgs =
      siteKey === "youtube" &&
      !isInfoOnly &&
      lastError?.classification?.code === "STREAM_FORBIDDEN" &&
      !itemProcInfoRef?.cancelled &&
      !itemProcInfoRef?.paused
        ? buildYouTubeHlsFallbackArgs(argsAfterSponsorBlock)
        : null;
    if (fallbackArgs) {
      logger.warn(
        `[${itemId}] Direct YouTube stream refused (403). Retrying with the HLS stream.`,
      );
      sendMessageToClient(clientId, {
        type: "status",
        itemId,
        message: tr("YouTube refused the direct stream. Retrying with the HLS stream..."),
      });
      try {
        const result = await runSingleYtDlpCommand(
          clientId,
          fallbackArgs,
          itemId,
          suppressProgress,
          itemProcInfoRef,
        );
        siteRequestGuard.recordSuccess(siteKey);
        return result;
      } catch (fallbackError) {
        logger.error(
          `[${itemId}] HLS fallback failed: ${fallbackError.message}`,
        );
      }
    }

    throw lastError;
  }

  // YouTube can refuse the direct (DASH/https) media stream with a 403 even when
  // extraction and cookies are fine. The web_safari client exposes HLS streams
  // that are still served, so retry once with a muxed HLS selector.
  function buildYouTubeHlsFallbackArgs(baseArgs) {
    if (baseArgs.includes("--extractor-args")) return null;

    const args = [...baseArgs];
    const isAudio = args.includes("--extract-audio");
    const mergeIndex = args.indexOf("--merge-output-format");
    const container = mergeIndex >= 0 ? args[mergeIndex + 1] : null;
    // HLS streams are H.264/AAC; WebM output would need a full re-encode.
    if (!isAudio && container === "webm") return null;

    const formatIndex = args.indexOf("-f");
    const heightMatch =
      formatIndex >= 0 ? /height<=\??(\d+)/.exec(args[formatIndex + 1]) : null;
    const targetHeight = isAudio ? 360 : Number(heightMatch?.[1]) || 1080;
    const selector = `b[protocol*=m3u8][height<=${targetHeight}]/b[protocol*=m3u8]`;

    if (formatIndex >= 0) {
      args[formatIndex + 1] = selector;
    } else {
      args.unshift("-f", selector);
    }
    const sortIndex = args.indexOf("-S");
    if (sortIndex >= 0) args[sortIndex + 1] = "res,fps";
    if (!isAudio && (container === "mkv" || container === "mov")) {
      args.unshift("--remux-video", container);
    }
    args.unshift("--extractor-args", "youtube:player_client=default,web_safari");
    return args;
  }

  async function runSingleYtDlpCommand(
    clientId,
    baseArgs,
    itemId,
    suppressProgress = false,
    itemProcInfoRef = null,
  ) {
    logger.info(`[${itemId}] 🚀 Starting yt-dlp command...`);

    const requestUrl =
      itemProcInfoRef?.videoUrl ||
      baseArgs.find((arg) => /^https?:\/\//i.test(String(arg))) ||
      "";
    if (requestUrl) assertMediaUrl(requestUrl, true);
    const siteKey = detectSiteKeyFromUrl(requestUrl, itemProcInfoRef?.source);
    const isInfoOnly =
      suppressProgress ||
      baseArgs.includes("--print-json") ||
      baseArgs.includes("--print");
    const cookieFilePath = await getCookiesPath();

    let cookieArgs = [];
    // Whether this link's own site got saved cookies. A file holding only
    // other sites' cookies is passed too, but says nothing about this site's
    // sign-in, so errors are explained as if no cookies were sent.
    let sentSiteCookies = false;
    if (cookieFilePath) {
      try {
        const stats = fs.statSync(cookieFilePath);
        const isValid = await validateCookiesFile(cookieFilePath, stats);
        const cookieText = isValid && requestUrl ? fs.readFileSync(cookieFilePath, "utf8") : "";

        if (isValid && hasOnlySignedOutCookies(cookieText, requestUrl)) {
          // Signed-out YouTube cookies (from visiting it without signing in)
          // make YouTube refuse downloads that work without them.
          logger.info(`[${itemId}] Not using saved cookies: the ${siteForUrl(requestUrl)?.label || "site"} ones are not signed in`);
        } else if (isValid) {
          cookieArgs = ["--cookies", cookieFilePath];
          // The file holds every site's sign-in; yt-dlp only sends each site
          // its own cookies. Say so only when this site has one saved.
          const site = siteForUrl(requestUrl);
          const hasSiteSignIn =
            Boolean(requestUrl) && hasCookiesForUrl(cookieText, requestUrl);
          sentSiteCookies = hasSiteSignIn;
          logger.info(
            `[${itemId}] ✅ Using saved cookies${hasSiteSignIn ? ` (includes ${site.label})` : ""}`,
          );

          if (!isInfoOnly) {
            cookieArgs.push("--extractor-retries", "3");
            if (hasSiteSignIn) {
              sendMessageToClient(clientId, {
                type: "status",
                ...uiMessage("🍪 Using your saved {site} sign-in", { site: site.label }),
                itemId,
              });
            }
          }
        } else {
          logger.info(
            `[${itemId}] ⚠️ Cookies file found but appears invalid format`,
          );
          if (!isInfoOnly) {
            sendMessageToClient(clientId, {
              type: "status",
              message: tr(
                "⚠️ Cookies found but invalid format. Using standard access...",
              ),
              itemId,
            });
          }
        }
      } catch (e) {
        logger.error(`[${itemId}] ❌ Cookie file error: ${e.message}`);
        if (!isInfoOnly) {
          sendMessageToClient(clientId, {
            type: "status",
            ...uiMessage("❌ Cookie error: {error}", { error: e.message }),
            itemId,
          });
        }
      }
    } else if (!isInfoOnly) {
      logger.info(
        `[${itemId}] ℹ️ No cookies file found - using standard requests`,
      );
      sendMessageToClient(clientId, {
        type: "status",
        message: tr("ℹ️ No cookies found - add cookies for enhanced access"),
        itemId,
      });
    }

    // OPTIMIZED ARGS - Different settings for info vs downloads
    const finalArgs = [
      "--ignore-config",
      ...cookieArgs,
      ...baseArgs,
      "--ffmpeg-location",
      ffmpegExecutable, // CRITICAL: Enables stream merging for 4K
      "--encoding",
      "utf-8",
      "--no-colors",
      "--user-agent",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ];

    // DETERMINISTIC JS RUNTIME: Force yt-dlp to use ONLY our bundled Node binary
    // This prevents "user has Deno installed" situations from affecting behavior
    if (nodeExecutable && fs.existsSync(nodeExecutable)) {
      finalArgs.push("--no-js-runtimes"); // Clear all defaults first
      finalArgs.push("--js-runtimes", `node:${nodeExecutable}`); // Then set our bundled binary
      logger.info(
        `[${itemId}] ✅ Using bundled Node runtime: ${nodeExecutable}`,
      );
    } else {
      logger.warn(
        `[${itemId}] ⚠️ NODE_BINARY not available. High-res extraction may be limited.`,
      );
      // If cookies are being used and Node is missing, this is a critical issue
      if (cookieArgs.length > 0) {
        logger.error(
          `[${itemId}] ❌ CRITICAL: Cookies require Node runtime for signature extraction!`,
        );
      }
    }

    if (isInfoOnly) {
      // Fast settings for info - no throttles
      finalArgs.push(
        "--retries",
        "2",
        "--extractor-retries",
        "2",
        "--socket-timeout",
        "20",
        "--no-warnings",
      );
    } else {
      // Adaptive download pacing: start faster, only slow down after actual rate limiting.
      const pacingProfile = getDownloadPacingProfile();
      logger.info(
        `[${itemId}] Using ${pacingProfile.name} yt-dlp pacing profile.`,
      );

      finalArgs.push(
        "--retries",
        "5",
        "--fragment-retries",
        "4",
        "--retry-sleep",
        "linear=1::2",
        "--concurrent-fragments",
        pacingProfile.concurrentFragments,
        "--buffer-size",
        "256K", // INCREASED from 64K to 256K
        "--socket-timeout",
        "45", // Prevents hanging
        "--http-chunk-size",
        "10M", // Better chunk handling
        "--sleep-requests",
        pacingProfile.sleepRequests,
        // NOTE: Removed --no-part to allow .part files for interrupted downloads
        // This prevents corrupt "complete" files and allows proper resume/cleanup
        // Browser-like headers for anti-bot
        "--add-header",
        "Accept-Language:en-US,en;q=0.9",
        "--add-header",
        "Accept:text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "--add-header",
        "Accept-Encoding:gzip, deflate, br",
        "--add-header",
        "DNT:1",
        "--add-header",
        "Connection:keep-alive",
        "--add-header",
        "Upgrade-Insecure-Requests:1",
      );

      if (pacingProfile.sleepInterval && pacingProfile.maxSleepInterval) {
        finalArgs.push(
          "--sleep-interval",
          pacingProfile.sleepInterval,
          "--max-sleep-interval",
          pacingProfile.maxSleepInterval,
        );
      }
    }

    if (!suppressProgress) finalArgs.push("--progress", "--newline");

    const shouldLogFullCommand =
      logger.level === "debug" || !isInfoOnly;
    if (shouldLogFullCommand) {
      logger.info(`[${itemId}] ======================================`);
      logger.info(`[${itemId}] 🚀 YT-DLP FULL COMMAND DEBUG`);
      logger.info(`[${itemId}] Executable: ${ytdlpExecutable}`);
      logger.info(`[${itemId}] Args count: ${finalArgs.length}`);

      const formatIndex = finalArgs.indexOf("-f");
      if (formatIndex !== -1 && finalArgs[formatIndex + 1]) {
        logger.info(
          `[${itemId}] 📺 FORMAT SELECTOR (-f): ${finalArgs[formatIndex + 1]}`,
        );
      }

      const mergeIndex = finalArgs.indexOf("--merge-output-format");
      if (mergeIndex !== -1 && finalArgs[mergeIndex + 1]) {
        logger.info(
          `[${itemId}] 📦 MERGE FORMAT: ${finalArgs[mergeIndex + 1]}`,
        );
      }

      const outputIndex = finalArgs.indexOf("-o");
      if (outputIndex !== -1 && finalArgs[outputIndex + 1]) {
        logger.info(
          `[${itemId}] 📁 OUTPUT TEMPLATE: ${finalArgs[outputIndex + 1]}`,
        );
      }

      logger.info(`[${itemId}] 📋 FULL ARGS:`);
      logger.info(JSON.stringify(finalArgs, null, 2));
      logger.info(`[${itemId}] ======================================`);
    } else {
      logger.info(
        `[${itemId}] Starting lightweight metadata probe with ${finalArgs.length} yt-dlp args.`,
      );
    }

    // This run keeps these yt-dlp and FFmpeg versions until it exits.
    const tools = leaseTools();
    const releaseToolSlot = tools.release;
    const ffmpegFlag = finalArgs.indexOf("--ffmpeg-location");
    if (ffmpegFlag !== -1) finalArgs[ffmpegFlag + 1] = tools.ffmpeg;
    // yt-dlp rewrites its cookies file on exit, so it gets its own copy.
    const cookieRun = cookieArgs.length ? startCookieRun(cookieFilePath, itemId) : null;
    if (cookieRun) finalArgs[finalArgs.indexOf("--cookies") + 1] = cookieRun.path;

    return new Promise((resolve, reject) => {
      const currentProcInfo = itemProcInfoRef || activeProcesses.get(itemId);
      if (currentProcInfo?.cancelled) {
        cookieRun?.finish();
        releaseToolSlot();
        return reject(
          new Error(
            `[${itemId}] Download cancelled before yt-dlp process start.`,
          ),
        );
      }

      const startTime = Date.now();
      let downloadStartTime = startTime;
      let downloadEndTime = null;
      let initialFileSize = 0;

      // NEW: Try to detect initial file size for accurate speed on resume
      if (!isInfoOnly) {
        const outputIndex = finalArgs.indexOf("-o");
        if (outputIndex !== -1 && finalArgs[outputIndex + 1]) {
          const template = finalArgs[outputIndex + 1];
          try {
            const baseDir = path.dirname(template);
            const baseName = path.basename(template);

            // Check if file or partial file exists
            let checkPath = template;
            if (template.includes("%(ext)s")) {
              // If it's a template, look for .part files that yt-dlp would resume
              const glob = require("glob");
              const matches = glob.sync(
                `${escapeGlob(baseName.replace("%(ext)s", ""))}*.part`,
                { cwd: baseDir, absolute: true },
              );
              if (matches.length > 0) checkPath = matches[0];
            }

            if (fs.existsSync(checkPath)) {
              initialFileSize = fs.statSync(checkPath).size;
              logger.info(
                `[${itemId}] 📊 Detected initial file size for speed calculation: ${initialFileSize} bytes`,
              );
            }
          } catch (e) {
            /* Ignore stat errors */
          }
        }
      }

      logger.info(`[${itemId}] 🚀 Starting yt-dlp...`);
      const ytdlpProc = spawn(tools.ytdlp, finalArgs, {
        detached: os.platform() !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", LANG: "en_US.UTF-8" },
      });
      releaseOnExit(ytdlpProc, releaseToolSlot);
      if (cookieRun) releaseOnExit(ytdlpProc, cookieRun.finish);

      if (currentProcInfo) currentProcInfo.ytdlpProc = ytdlpProc;
      else if (itemProcInfoRef && typeof itemProcInfoRef === "object")
        itemProcInfoRef.ytdlpProc = ytdlpProc;

      let stdoutData = "";
      let stderrData = "";
      let destinationPath = null;

      let stdoutBuffer = ""; // Buffer for incomplete lines

      ytdlpProc.stdout.setEncoding("utf8");
      ytdlpProc.stderr.setEncoding("utf8");

      // Speed monitoring for throttle detection only
      let lastSpeedCheck = Date.now();
      let speedSamples = [];
      let rateLimitDetected = false;

      // HYBRID SPEED MEASUREMENT: disk growth first, smoothed yt-dlp fallback
      let diskSpeedInterval = null;
      const diskSpeedEstimator = createTransferSpeedEstimator();
      let lastSentPercent = null;
      let lastSpeedSendTime = Date.now();
      let parsedSpeedEma = null;

      ytdlpProc.stdout.on("data", (data) => {
        stdoutData += data;
        stdoutBuffer += data;

        // Process complete lines from buffer
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || ""; // Keep the last incomplete line

        lines.forEach((line) => {
          if (!line.trim()) return;

          // Detect when download actually starts and ends
          if (!downloadEndTime) {
            if (
              line.includes("[download] Destination:") ||
              line.includes("[download] Resuming download")
            ) {
              downloadStartTime = Date.now();
            }
            if (
              line.includes("[Merger]") ||
              line.includes("[ExtractAudio]") ||
              line.includes("[VideoConvertor]") ||
              line.includes("[EmbedSubtitle]") ||
              line.includes("[ModifyChapters]")
            ) {
              downloadEndTime = Date.now();
              logger.info(
                `[${itemId}] ⏱️ Download phase completed. Starting post-processing...`,
              );
            }
          }

          // Robust Destination Detection
          // We look for multiple patterns and keep the LATEST one seen (especially important after merging)
          const destMatch =
            line.match(/\[download\] Destination:\s*(.*)/) ||
            line.match(/\[Merger\] Merging formats into "([^"]+)"/) ||
            line.match(/\[ExtractAudio\] Destination:\s*(.*)/) ||
            line.match(/\[VideoConvertor\] Converting video to "([^"]+)"/) ||
            line.match(/\[FixupM3u8\] Fixup m3u8 manifest for "([^"]+)"/);

          if (destMatch && (destMatch[1] || destMatch[2])) {
            let pathMatch = (destMatch[1] || destMatch[2]).trim();
            if (pathMatch.endsWith('"')) pathMatch = pathMatch.slice(0, -1);
            if (pathMatch.startsWith('"')) pathMatch = pathMatch.slice(1);
            destinationPath = pathMatch;
            logger.info(
              `[${itemId}] 📁 NEW DESTINATION DETECTED: ${destinationPath}`,
            );

            // Start hybrid speed measurement when yt-dlp reveals an output path.
            if (!diskSpeedInterval) {
              // Find the actual file being written (could be .part file)
              const getActiveFilePath = () => {
                const partPath = destinationPath + ".part";
                if (fs.existsSync(partPath)) return partPath;
                if (fs.existsSync(destinationPath)) return destinationPath;
                // Try common yt-dlp part patterns
                const dir = path.dirname(destinationPath);
                const base = path.basename(
                  destinationPath,
                  path.extname(destinationPath),
                );
                const patterns = [`${base}*.part`, `${base}.f*.part`];
                for (const pattern of patterns) {
                  try {
                    const glob = require("glob");
                    const matches = glob.sync(pattern, {
                      cwd: dir,
                      absolute: true,
                    });
                    if (matches.length > 0) return matches[0];
                  } catch (e) {
                    /* ignore */
                  }
                }
                return null;
              };

              diskSpeedInterval = setInterval(() => {
                try {
                  const filePath = getActiveFilePath();
                  if (!filePath) return;

                  const stats = fs.statSync(filePath);
                  diskSpeedEstimator.observe({
                    filePath,
                    fileSize: stats.size,
                    observedAt: Date.now(),
                  });
                } catch (e) {
                  // File might not exist yet or be locked, ignore
                }
              }, 500); // Check every 500ms

              logger.info(
                `[${itemId}] 📊 Started disk-based speed measurement`,
              );
            }
          }

          if (!suppressProgress) {
            const progressMatch = line.match(
              /\[download\]\s*(\d+\.?\d*)%.*?at\s*([\d.]+(?:[KMG]?i?B)\/s)/,
            );
            if (progressMatch) {
              const percent = parseFloat(progressMatch[1]);
              const speed = progressMatch[2];
              const now = Date.now();

              // Parse speed to bytes (only as fallback when disk speed not available)
              let parsedBytes = null;
              try {
                const speedValue = parseFloat(speed);
                if (!isNaN(speedValue) && speedValue > 0) {
                  const speedLower = speed.toLowerCase();
                  parsedBytes = speedValue;

                  if (speedLower.includes("gib") || speedLower.includes("gb")) {
                    parsedBytes *= 1024 * 1024 * 1024;
                  } else if (
                    speedLower.includes("mib") ||
                    speedLower.includes("mb")
                  ) {
                    parsedBytes *= 1024 * 1024;
                  } else if (
                    speedLower.includes("kib") ||
                    speedLower.includes("kb")
                  ) {
                    parsedBytes *= 1024;
                  }
                  parsedSpeedEma =
                    parsedSpeedEma === null
                      ? parsedBytes
                      : parsedSpeedEma * 0.75 + parsedBytes * 0.25;
                }
              } catch (e) {
                /* Ignore parsing errors */
              }

              // Speed monitoring for throttle detection (every 5 seconds)
              if (now - lastSpeedCheck > 5000 && parsedBytes !== null) {
                speedSamples.push(parsedBytes);
                if (speedSamples.length > 10) speedSamples.shift();

                if (speedSamples.length >= 3) {
                  const recentAvg =
                    speedSamples.slice(-3).reduce((a, b) => a + b, 0) / 3;
                  const earlierAvg =
                    speedSamples.slice(0, 3).reduce((a, b) => a + b, 0) / 3;

                  if (earlierAvg > 0 && recentAvg < earlierAvg * 0.3) {
                    logger.info(
                      `[${itemId}] ⚠️ Speed drop detected: ${(earlierAvg / 1024 / 1024).toFixed(2)} MB/s → ${(recentAvg / 1024 / 1024).toFixed(2)} MB/s`,
                    );
                  }
                }
                lastSpeedCheck = now;
              }

              // SEND PROGRESS UPDATE (every 1 second for speed, more often for percent)
              const timeSinceLastSpeedSend = now - lastSpeedSendTime;

              const speedToSend = diskSpeedEstimator.getSpeed({
                now,
                fallbackSpeed: parsedSpeedEma,
              });

              if (timeSinceLastSpeedSend >= 1000) {
                lastSpeedSendTime = now;
                lastSentPercent = percent;

                sendMessageToClient(clientId, {
                  type: "progress",
                  percent,
                  speedBytesPerSec: speedToSend
                    ? Math.round(speedToSend)
                    : null,
                  itemId,
                });
              } else if (
                lastSentPercent === null ||
                Math.abs(percent - lastSentPercent) >= 0.5
              ) {
                // Send progress update for percent changes
                lastSentPercent = percent;
                sendMessageToClient(clientId, {
                  type: "progress",
                  percent,
                  speedBytesPerSec: speedToSend
                    ? Math.round(speedToSend)
                    : null,
                  itemId,
                });
              }
            } else if (line.includes("[download]") && line.includes("%")) {
              // Fallback: try to extract just the percent from lines we couldn't fully parse
              const percentOnlyMatch = line.match(/(\d+\.?\d*)%/);
              if (percentOnlyMatch) {
                const percent = parseFloat(percentOnlyMatch[1]);
                if (!isNaN(percent)) {
                  const speedToSend = diskSpeedEstimator.getSpeed({
                    fallbackSpeed: parsedSpeedEma,
                  });
                  lastSentPercent = percent;
                  sendMessageToClient(clientId, {
                    type: "progress",
                    percent,
                    speedBytesPerSec: speedToSend
                      ? Math.round(speedToSend)
                      : null,
                    itemId,
                  });
                }
              }
            }
          }

          // SponsorBlock stages are normal status, never an error.
          if (line.includes("[SponsorBlock]") || line.includes("[ModifyChapters]")) {
            logger.info(`[${itemId}] 📋 YTDLP: ${line.trim()}`);
            if (!suppressProgress) {
              if (line.includes("[SponsorBlock] Fetching SponsorBlock segments")) {
                sendMessageToClient(clientId, {
                  type: "status",
                  itemId,
                  message: tr("Checking SponsorBlock for sponsor segments..."),
                });
              } else if (line.includes("[ModifyChapters] Removing chapters from")) {
                // Cutting can take a while after the download reached 100%.
                // A progress message without a percent replaces the item's
                // "100%" with this text, so it does not look stuck.
                const stageMessage = tr("Removing sponsor segments...");
                sendMessageToClient(clientId, {
                  type: "status",
                  itemId,
                  message: stageMessage,
                });
                sendMessageToClient(clientId, {
                  type: "progress",
                  itemId,
                  message: stageMessage,
                  speedBytesPerSec: null,
                });
              }
            }
          }

          // Log format selection info
          if (
            line.includes("[info]") ||
            line.includes("Downloading") ||
            line.includes("format") ||
            line.includes("Merging")
          ) {
            logger.info(`[${itemId}] 📋 YTDLP: ${line.trim()}`);
          }
        });
      });

      // A data event can end mid-line, so stderr is inspected one complete
      // line at a time; the rest waits for the next chunk or the stream end.
      let stderrBuffer = "";
      ytdlpProc.stderr.on("data", (chunk) => {
        stderrData += chunk;
        stderrBuffer += chunk;
        const lines = stderrBuffer.split(/\r?\n/);
        stderrBuffer = lines.pop() || "";
        inspectStderrLines(lines.join("\n"));
      });
      ytdlpProc.stderr.on("end", () => {
        const rest = stderrBuffer;
        stderrBuffer = "";
        inspectStderrLines(rest);
      });

      function inspectStderrLines(text) {
        // Warnings about SponsorBlock's own server are not about the site.
        const data = withoutSponsorBlockLines(text);
        if (!data.trim()) return;

        // Enhanced error detection
        if (data.includes("403") || data.includes("Forbidden")) {
          logger.info(`[${itemId}] 🚨 HTTP 403 detected: ${data.trim()}`);
          if (!isInfoOnly && !/unable to download video data/i.test(data)) {
            sendMessageToClient(clientId, {
              type: "status",
              message: tr(
                "⚠️ Authentication issue detected. Consider updating cookies.",
              ),
              itemId,
            });
          }
        }

        if (
          data.includes("429") ||
          data.includes("Too Many Requests") ||
          data.includes("rate limit")
        ) {
          rateLimitDetected = true;
          markSlowerDownloadMode("rate limiting", itemId);
          logger.info(`[${itemId}] 🚨 Rate limiting detected: ${data.trim()}`);
          if (!isInfoOnly) {
            sendMessageToClient(clientId, {
              type: "status",
              message: tr(
                "⚠️ Rate limiting detected. Adjusting download strategy...",
              ),
              itemId,
            });
          }
        }

        if (
          data.includes("throttled") ||
          data.includes("blocked") ||
          data.includes("temporarily unavailable")
        ) {
          logger.info(
            `[${itemId}] ⚠️ Possible throttling detected: ${data.trim()}`,
          );
        }
      }

      ytdlpProc.on("error", (error) => {
        logger.error(
          `[${itemId}] yt-dlp spawn error using ${tools.ytdlp}: ${error.message}`,
        );
        if (currentProcInfo) currentProcInfo.ytdlpProc = null;
        if (!itemProcInfoRef) activeProcesses.delete(itemId);
        reject(
          createClassifiedError({
            code: "TOOLING",
            message: `yt-dlp process failed to start (${tools.ytdlp}): ${error.message}`,
            siteKey,
          }),
        );
      });

      ytdlpProc.on("close", async (code, signal) => {
        // Cleanup disk speed measurement interval
        if (diskSpeedInterval) {
          clearInterval(diskSpeedInterval);
          diskSpeedInterval = null;
        }

        if (currentProcInfo) currentProcInfo.ytdlpProc = null;

        // Check if this was a user-initiated cancellation
        if (currentProcInfo?.cancelled) {
          logger.info(
            `[${itemId}] ❌ Process terminated due to cancellation (exit code ${code})`,
          );
          return resolve({
            stdout: stdoutData,
            stderr: stderrData,
            actualPath: destinationPath,
            wasCancelled: true,
          });
        }

        if (code === 0) {
          if (!destinationPath && stdoutData) {
            const mergedPathMatch = stdoutData.match(
              /Merging formats into "([^"]+)"/,
            );
            const extractAudioMatch = stdoutData.match(
              /\[ExtractAudio\] Destination: (.*)/,
            );
            const destinationMatch = stdoutData.match(
              /\[download\] Destination: (.+)/,
            );

            if (mergedPathMatch && mergedPathMatch[1])
              destinationPath = mergedPathMatch[1];
            else if (extractAudioMatch && extractAudioMatch[1])
              destinationPath = extractAudioMatch[1];
            else if (destinationMatch && destinationMatch[1])
              destinationPath = destinationMatch[1].trim();

            if (destinationPath) {
              if (destinationPath.endsWith('"'))
                destinationPath = destinationPath.slice(0, -1);
              if (destinationPath.startsWith('"'))
                destinationPath = destinationPath.slice(1);
            }
          }

          if (!destinationPath && baseArgs.includes("-o")) {
            const outputTemplateIndex = baseArgs.indexOf("-o") + 1;
            if (outputTemplateIndex < baseArgs.length) {
              const template = baseArgs[outputTemplateIndex];
              if (!template.includes("%(") && fs.existsSync(template)) {
                destinationPath = template;
              } else if (template.includes("%(ext)s")) {
                const globPattern = template.replace(/%\([^)]+\)s/g, "*");
                try {
                  const glob = require("glob");
                  const files = glob.sync(path.basename(globPattern), {
                    cwd: path.dirname(template),
                    absolute: true,
                  });
                  if (files.length === 1) {
                    destinationPath = files[0];
                  } else if (files.length > 1) {
                    // Filter for media files to avoid matching .f137.mp4 fragments
                    const mediaFiles = files.filter(
                      (f) => !f.match(/\.f\d+\./),
                    );
                    if (mediaFiles.length === 1)
                      destinationPath = mediaFiles[0];
                  }
                } catch (e) {
                  /* Silent */
                }
              } else if (fs.existsSync(template)) {
                destinationPath = template;
              }
            }
          }

          // INTEGRITY CHECK: Verify the file exists and is not empty
          if (destinationPath) {
            try {
              if (fs.existsSync(destinationPath)) {
                const stats = fs.statSync(destinationPath);
                if (stats.size > 0) {
                  logger.info(
                    `[${itemId}] ✅ Integrity Check Passed: ${destinationPath} (${stats.size} bytes)`,
                  );
                } else {
                  logger.warn(
                    `[${itemId}] ⚠️ Integrity Warning: File exists but is empty (0 bytes): ${destinationPath}`,
                  );
                  // Don't reject yet, maybe it's still being moved? Wait a tiny bit.
                  setTimeout(() => {
                    try {
                      const reStats = fs.statSync(destinationPath);
                      if (reStats.size === 0) {
                        return reject(
                          new Error(
                            `Download failed: File is empty (0 bytes) at ${destinationPath}. Check logs for details.`,
                          ),
                        );
                      }
                      // If it’s not empty after waiting, continue as success:
                      return resolve({
                        stdout: stdoutData,
                        stderr: stderrData,
                        actualPath: destinationPath,
                      });
                    } catch (e) {
                      return reject(e);
                    }
                  }, 1000);

                  return; // IMPORTANT: stop execution here so resolve() isn't called twice
                }
              } else {
                // Try fallback: search for file in the target directory if template was used
                logger.warn(
                  `[${itemId}] ⚠️ Post-process path missing: ${destinationPath}. Check if download actually succeeded.`,
                );
              }
            } catch (e) {
              logger.error(
                `[${itemId}] ❌ Integrity check failed: ${e.message}`,
              );
            }
          }

          if (!destinationPath && !isInfoOnly) {
            logger.error(
              `[${itemId}] ❌ CRITICAL: Download reported success but no destination path was captured!`,
            );
          }

          resolve({
            stdout: stdoutData,
            stderr: stderrData,
            actualPath: destinationPath,
          });
        } else {
          // Check if this was a user-initiated pause (not a real error)
          if (currentProcInfo?.paused || currentProcInfo?.pausedByUser) {
            logger.info(
              `[${itemId}] ⏸️ Process terminated due to pause (exit code ${code})`,
            );
            // Resolve with partial data - pause handler will manage the state
            return resolve({
              stdout: stdoutData,
              stderr: stderrData,
              actualPath: destinationPath,
              wasPaused: true,
            });
          }

          let errorMsg =
            stderrData
              .split("\n")
              .filter((line) => line.toLowerCase().includes("error:"))
              .join("; ") ||
            stderrData.trim();
          // Translatable form of errorMsg for the window, when it is our own sentence.
          let errorText = null;
          if (!errorMsg) {
            errorText = uiMessage("yt-dlp exited with code {code}", { code });
            errorMsg = errorText.message;
          }

          // Lines about SponsorBlock's own server say nothing about the site,
          // so they must not turn into cookie or rate-limit advice.
          const siteErrorMsg = withoutSponsorBlockLines(
            errorMsg.split("; ").join("\n"),
          ).trim();
          if (!siteErrorMsg) {
            // Only SponsorBlock failed: the classifier marks it for a rerun.
          } else if (/unable to download video data: HTTP Error 403/i.test(siteErrorMsg)) {
            // Extraction already succeeded, so the cookies were accepted.
            errorMsg = `The media stream was refused by the site (HTTP 403). Original error: ${errorMsg}`;
          } else if (siteErrorMsg.includes("403") || siteErrorMsg.includes("Forbidden")) {
            errorText = cookieFilePath
              ? uiMessage(
                  "Authentication failed despite cookies. Your cookies may be expired or invalid. Original error: {error}",
                  { error: errorMsg },
                )
              : uiMessage(
                  "Authentication required (403 Forbidden). Try importing cookies. Original error: {error}",
                  { error: errorMsg },
                );
            errorMsg = errorText.message;
          } else if (
            siteErrorMsg.includes("429") ||
            siteErrorMsg.includes("Too Many Requests") ||
            siteErrorMsg.includes("rate limit") ||
            rateLimitDetected
          ) {
            errorText = uiMessage(
              "Rate limiting detected (429). Please wait a few minutes before trying again. Error: {error}",
              { error: errorMsg },
            );
            errorMsg = errorText.message;
          } else if (siteErrorMsg.includes("Did not get any data blocks")) {
            errorText = null;
            errorMsg = tr("There was a network error. Please check your internet connection and try again.");
          }

          logger.error(
            `[${itemId}] yt-dlp failed (code ${code}). Error: ${errorMsg}`,
          );
          reject(
            withToolOutput(
              createClassifiedError({
                code: undefined,
                hasCookies: sentSiteCookies,
                message: errorMsg.substring(0, 400),
                ...(errorText && errorText.message.length <= 400
                  ? { messageKey: errorText.messageKey, messageVars: errorText.messageVars }
                  : {}),
                stderr: stderrData,
                siteKey,
              }),
              stderrData,
              // Nothing was being fetched yet when it stopped before this line.
              /\[download\] (?:Destination:|Resuming)/.test(stdoutData) ? "download" : "info",
            ),
          );
        }
      });
    });
  }

  async function runFFmpegCommand(
    clientId,
    ffmpegArgs,
    itemId,
    itemProcInfoRef,
  ) {
    // This conversion keeps this FFmpeg version until it exits.
    const tools = leaseTools();
    const releaseToolSlot = tools.release;

    return new Promise((resolve, reject) => {
      const currentProcInfo = itemProcInfoRef || activeProcesses.get(itemId);
      if (currentProcInfo?.cancelled) {
        releaseToolSlot();
        return reject(
          new Error(
            `[${itemId}] Conversion cancelled before ffmpeg process start.`,
          ),
        );
      }

      sendMessageToClient(clientId, {
        type: "status",
        message: tr("Starting conversion..."),
        itemId,
      });
      const ffmpegProc = spawn(tools.ffmpeg, ffmpegArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      releaseOnExit(ffmpegProc, releaseToolSlot);

      if (currentProcInfo) currentProcInfo.ffmpegProc = ffmpegProc;
      else if (itemProcInfoRef && typeof itemProcInfoRef === "object")
        itemProcInfoRef.ffmpegProc = ffmpegProc;

      let ffmpegStderr = "";
      ffmpegProc.stderr.setEncoding("utf8");
      ffmpegProc.stderr.on("data", (data) => {
        ffmpegStderr += data;
      });

      ffmpegProc.on("error", (error) => {
        logger.error(
          `[${itemId}] ffmpeg spawn error using ${tools.ffmpeg}: ${error.message}`,
        );
        if (currentProcInfo) currentProcInfo.ffmpegProc = null;
        if (!itemProcInfoRef) activeProcesses.delete(itemId);
        reject(
          new Error(
            `ffmpeg process failed to start (${tools.ffmpeg}): ${error.message}`,
          ),
        );
      });

      ffmpegProc.on("close", (code) => {
        if (currentProcInfo) currentProcInfo.ffmpegProc = null;

        if (currentProcInfo?.cancelled) {
          return reject(new Error(`Conversion cancelled for item ${itemId}`));
        }
        if (code === 0) {
          sendMessageToClient(clientId, {
            type: "status",
            message: tr("Conversion complete."),
            itemId,
          });
          resolve();
        } else {
          logger.error(
            `[${itemId}] ffmpeg exited with code ${code}. Full stderr:\n${ffmpegStderr}`,
          );
          reject(
            withToolOutput(
              new Error(
                `ffmpeg conversion failed (code ${code}). Details: ${ffmpegStderr.trim().slice(-200)}`,
              ),
              ffmpegStderr,
              "convert",
            ),
          );
        }
      });
    });
  }

  // ==================== DIAGNOSTICS ====================
  const diagnosticsContext = {
    appInfo: { version: readAppVersion() },
    paths: {
      logFile: LOG_FILE,
      dataRoot: writableDataRoot,
      downloadDir: DOWNLOAD_DIR,
      cookiesPath: getCookiesFilePath(env.USER_DATA_PATH || fallbackUserDataRoot),
    },
    executables: {
      get ytdlp() {
        return ytdlpExecutable;
      },
      get ffmpeg() {
        return ffmpegExecutable;
      },
      get ffprobe() {
        return ffprobeExecutable;
      },
      node: nodeExecutable,
    },
    getToolVersion,
    getLastUpdateCheck,
    state: {
      clients,
      activeProcesses,
      downloadQueue,
      pausedDownloads,
      scheduledDownloads,
      failedDownloads,
    },
    toolVersions: () =>
      [ytdlpTool, ffmpegTool].map((tool) => {
        const active = tool.get();
        const folder = active.folder;
        return {
          name: tool.name,
          version: active.version,
          source: active.source,
          path: active.path,
          runningProcesses: folder && tool.store ? tool.store.leaseCount(folder) : null,
        };
      }),
    isAutoUpdateEnabled: () =>
      clientAutoUpdateSettings.size ? wsHub.hasAnyClientAutoUpdateEnabled() : null,
  };

  // ==================== HTTP ROUTES ====================
  registerSubscriptionRoutes(app, { subscriptionService, logger });
  registerApiRoutes(app, {
    gracefulShutdown,
    checkAndUpdateTools,
    getToolVersion,
    getLastUpdateCheck,
    setLastUpdateCheck,
    getExecutables: () => ({ ytdlp: ytdlpExecutable, ffmpeg: ffmpegExecutable }),
    getVideoInfo,
    historyIndex,
    getRecoverableDownloads,
    getScheduledDownloads,
    createScheduledDownload,
    deleteScheduledDownload,
    getFailedDownloads,
    retryFailedDownload: queueFailedDownloadRetry,
    retryAllFailedDownloads,
    dismissDownloadItem,
    previewPlaylist,
    getDownloadRequestsInFlight: answerDownloadsInFlight,
    collectDiagnostics: (options) => collectDiagnostics(diagnosticsContext, options),
    getCookieHealth: async () => {
      const now = Date.now();
      const cookiesPath = diagnosticsContext.paths.cookiesPath;
      const health = summarizeCookieHealth(await inspectCookies(cookiesPath, now), now);
      let text = "";
      try { text = await fs.promises.readFile(cookiesPath, "utf8"); } catch (_) { /* none saved */ }
      return { ...health, sites: summarizeCookieSites(text, now) };
    },
    sendProblemReport: (report) =>
      sendProblemReport({
        ...report,
        appVersion: readAppVersion(),
        channel: process.env.GVL_APP_PACKAGED === "1" ? detectInstallChannel() : "dev",
      }),
    usageTelemetry,
    logger: logger,
  });

  // ==================== SERVER START & GRACEFUL SHUTDOWN ====================
  server.listen(PORT, "127.0.0.1", async () => {
    logger.info(`Backend server running on http://127.0.0.1:${PORT}`);
    logger.info(`Downloads will be saved to: ${DOWNLOAD_DIR}`);

    // Auto-check for tool updates on server start (after clients have a chance to connect)
    setTimeout(async () => {
      try {
        // Wait a bit longer for client to connect and send preferences
        await new Promise((resolve) => setTimeout(resolve, 2000));

        if (wsHub.hasAnyClientAutoUpdateEnabled()) {
          logger.info(
            "🚀 Server started, checking for tool updates (auto-update enabled)...",
          );
          await checkAndUpdateTools(false, true);
        } else {
          logger.info(
            "🚀 Server started, auto-update disabled by user preference",
          );
        }
      } catch (error) {
        logger.error("❌ Error during startup tool check:", error);
      }
    }, 7000);

    // Set up periodic auto-update checks (every 24 hours)
    function startPeriodicAutoUpdate() {
      // Clear any existing interval
      if (autoUpdateInterval) {
        clearInterval(autoUpdateInterval);
      }

      // Check every 24 hours (24 * 60 * 60 * 1000 ms)
      autoUpdateInterval = setInterval(
        async () => {
          try {
            if (wsHub.hasAnyClientAutoUpdateEnabled()) {
              logger.info(
                "🔄 Periodic auto-update check for tools (24h interval)...",
              );
              await checkAndUpdateTools(false, true);
            }
          } catch (error) {
            logger.error("❌ Error during periodic auto-update check:", error);
          }
        },
        24 * 60 * 60 * 1000,
      );

      logger.info("✅ Periodic auto-update checks started (every 24 hours)");
    }

    startPeriodicAutoUpdate();

    subscriptionService.start().catch((error) => {
      logger.error("[Subscriptions] Could not start the checker:", error);
    });

    if (process.send) {
      logger.info("Sending server_ready message to parent process...");
      process.send({ type: "server_ready", port: PORT, serverToken });
    }

    // Only for someone who starts the server by hand. The app and the test
    // scripts start it as a child process and open their own window.
    if (!process.send && !process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE) {
      await open(`http://127.0.0.1:${PORT}`);
    }

    setTimeout(() => {
      logger.info("WebSocket server should be ready now");
      if (!pLimit)
        logger.warn(
          "p-limit module not loaded yet. Concurrency limiters will be initialized once it loads.",
        );
      else {
        logger.info(`Using yt-dlp executable: ${ytdlpExecutable}`);
        logger.info(`Using ffmpeg executable: ${ffmpegExecutable}`);
      }

      wsHub.broadcast({ type: "ready", message: tr("Backend server is ready.") });
    }, 500);
  });

  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);

  function gracefulShutdown() {
    logger.info("Received shutdown signal. Closing server and cleaning up...");

    // Clear auto-update interval
    if (autoUpdateInterval) {
      clearInterval(autoUpdateInterval);
      autoUpdateInterval = null;
      logger.info("Auto-update interval cleared");
    }

    subscriptionService.stop();

    for (const [, timer] of scheduledDownloadTimers.entries()) {
      clearTimeout(timer);
    }
    scheduledDownloadTimers.clear();

    const shutdownSnapshotPromise = snapshotRecoverableDownloadsForShutdown().catch(
      (error) => {
        logger.error(
          "Failed to snapshot recoverable downloads on shutdown:",
          error,
        );
      },
    );

    wss.clients.forEach((clientWs) => {
      const clientEntry = Array.from(clients.entries()).find(
        ([id, cws]) => cws === clientWs,
      );
      if (clientEntry) {
        sendMessageToClient(clientEntry[0], {
          type: "status",
          message: tr("Server is shutting down..."),
        });
      }
      clientWs.terminate();
    });

    const usageTelemetryShutdown = usageTelemetry.shutdown().catch(() => {});

    server.close(async () => {
      logger.info("HTTP server closed.");
      await shutdownSnapshotPromise;
      await usageTelemetryShutdown;
      activeProcesses.forEach((procInfo, itemId) => {
        logger.info(
          `Terminating active processes for item: ${itemId} during shutdown.`,
        );
        procInfo.cancelled = true;
        markDirty();
        if (
          procInfo.ytdlpProc &&
          procInfo.ytdlpProc.pid &&
          !procInfo.ytdlpProc.killed
        ) {
          terminateProcessTree(procInfo.ytdlpProc.pid);
        }
        if (
          procInfo.ffmpegProc &&
          procInfo.ffmpegProc.pid &&
          !procInfo.ffmpegProc.killed
        ) {
          terminateProcessTree(procInfo.ffmpegProc.pid);
        }
      });
      logger.info("Cleanup complete. Exiting.");
      process.exit(0);
    });

    setTimeout(() => {
      logger.error("Graceful shutdown timed out. Forcing exit.");
      process.exit(1);
    }, 10000);
  }
})();
