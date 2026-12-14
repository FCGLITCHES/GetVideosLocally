"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const https = require("https");
const AdmZip = require("adm-zip");
const { spawn } = require("child_process");

const FFMPEG_BINARIES = ["ffmpeg.exe", "ffprobe.exe"];

function loadFfmpegChecksumManifest(manifestPath, logger = console) {
  try {
    if (!fs.existsSync(manifestPath)) {
      logger.warn?.(
        "[ffmpeg-update] ffmpeg-checksums.json not found; unlisted versions will not auto-update",
      );
      return {};
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    delete manifest._comment;
    return manifest;
  } catch (error) {
    logger.warn?.(
      "[ffmpeg-update] Could not load ffmpeg checksums manifest:",
      error.message,
    );
    return {};
  }
}

function getManifestChecksum(manifest, version) {
  const checksum = manifest[version];
  if (typeof checksum !== "string" || !/^[a-f0-9]{64}$/i.test(checksum)) {
    return null;
  }
  return checksum.toLowerCase();
}

async function computeSha256(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function downloadFile(downloadUrl, destinationPath) {
  await new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destinationPath);
    let activeRequest;
    let settled = false;

    const cleanup = (error) => {
      if (settled) return;
      settled = true;
      activeRequest?.destroy();
      file.destroy();
      reject(error);
    };
    file.on("error", cleanup);
    file.on("finish", () => file.close((error) => {
      if (error) return cleanup(error);
      if (!settled) { settled = true; resolve(); }
    }));

    const requestUrl = (currentUrl, redirectCount = 0) => {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        cleanup(new Error("Tool updates require an HTTPS URL without credentials"));
        return;
      }
      const request = activeRequest = https.get(parsed, (response) => {
        response.on("error", cleanup);
        response.on("aborted", () => cleanup(new Error("Download interrupted")));
        if (
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          response.resume();
          if (redirectCount >= 5) {
            cleanup(new Error("Too many redirects while downloading an update"));
            return;
          }
          try {
            requestUrl(new URL(response.headers.location, parsed), redirectCount + 1);
          } catch (error) { cleanup(error); }
          return;
        }

        if (response.statusCode !== 200) {
          response.resume();
          cleanup(
            new Error(`Download failed with HTTP ${response.statusCode}`),
          );
          return;
        }

        response.pipe(file);
      });

      request.on("error", cleanup);
      request.setTimeout(120000, () => {
        request.destroy();
        cleanup(new Error("Download timed out"));
      });
    };

    try { requestUrl(downloadUrl); } catch (error) { cleanup(error); }
  });
}

// Install a Windows FFmpeg release into its own folder in the tool store:
// download the archive there, check it against the trust manifest, unpack
// ffmpeg.exe and ffprobe.exe, test-run the new ffmpeg, then make the folder
// current. Running jobs keep the FFmpeg they started with.
async function installFfmpegRelease({
  tool,
  downloadUrl,
  version,
  manifest,
  testFFmpegWorking,
  logger = console,
  downloader = downloadFile,
}) {
  const expectedChecksum = getManifestChecksum(manifest, version);
  if (!expectedChecksum) {
    return {
      success: false,
      error: `Version ${version} is not in the trust manifest - update the app first`,
      skippedBeforeDownload: true,
    };
  }

  try {
    const installed = await tool.install({
      version,
      populate: async (folder) => {
        const zipPath = path.join(folder, "ffmpeg-essentials.zip");
        logger.info?.(`Downloading FFmpeg ${version} from ${downloadUrl}...`);
        await downloader(downloadUrl, zipPath);
        const computedHash = await computeSha256(zipPath);
        if (computedHash !== expectedChecksum) {
          const error = new Error("Checksum verification failed");
          error.details = { expectedChecksum, computedHash };
          throw error;
        }
        const extractedFiles = extractFfmpegBinariesToStage(zipPath, folder);
        fs.rmSync(zipPath, { force: true });
        if (!FFMPEG_BINARIES.every((name) => extractedFiles.includes(name))) {
          throw new Error("Archive must contain both FFmpeg and FFprobe");
        }
      },
      verify: async (ffmpegPath) => {
        if (!(await testFFmpegWorking(ffmpegPath))) {
          throw new Error("The new FFmpeg did not run; the current one stays in use");
        }
      },
    });
    return { success: true, version: installed.version, path: installed.path, extractedFiles: [...FFMPEG_BINARIES] };
  } catch (error) {
    return { success: false, error: error.message, ...(error.details || {}) };
  }
}

function extractFfmpegBinariesToStage(zipPath, stageDir) {
  const zip = new AdmZip(zipPath);
  const extractedFiles = [];

  for (const entry of zip.getEntries()) {
    const entryName = entry.entryName;
    const baseName = path.basename(entryName);
    if (FFMPEG_BINARIES.includes(baseName) && entryName.includes("/bin/")) {
      if (extractedFiles.includes(baseName)) throw new Error(`Duplicate binary in archive: ${baseName}`);
      fs.writeFileSync(path.join(stageDir, baseName), entry.getData());
      extractedFiles.push(baseName);
    }
  }

  return extractedFiles;
}

// "ffmpeg version 8.1.1-essentials_build-www.gyan.dev ..." -> "8.1.1"; null
// when the build has no release number (for example a git snapshot).
function parseFfmpegVersion(output) {
  const match = String(output || "").match(/ffmpeg version\s+n?(\d+(?:\.\d+)+)/i);
  return match ? match[1] : null;
}

function readFfmpegVersion(executable, { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let proc;
    try {
      proc = spawn(executable, ["-version"], { stdio: ["ignore", "pipe", "pipe"], timeout, windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    proc.on("error", () => resolve(null));
    proc.on("close", () => resolve(parseFfmpegVersion(output)));
  });
}

// GyanD publishes each release as <tag>/ffmpeg-<tag>-essentials_build.zip.
function ffmpegReleaseUrl(version) {
  return `https://github.com/GyanD/codexffmpeg/releases/download/${version}/ffmpeg-${version}-essentials_build.zip`;
}

function compareReleaseVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

// Which FFmpeg to install. The newest release is used when its checksum is in
// the trust manifest. A newer release that has not been vetted yet is not an
// error: the newest vetted release above the current one is used instead, or
// nothing when the current one is already the newest vetted release.
function pickTrustedFfmpegUpdate({ currentVersion, latestVersion, latestUrl, manifest }) {
  const isNewer = (version) =>
    !/^\d+(\.\d+)*$/.test(String(currentVersion || "")) || compareReleaseVersions(version, currentVersion) > 0;
  if (getManifestChecksum(manifest, latestVersion)) {
    return isNewer(latestVersion) ? { version: latestVersion, downloadUrl: latestUrl } : null;
  }
  const vetted = Object.keys(manifest || {})
    .filter((version) => /^\d+(\.\d+)*$/.test(version) && getManifestChecksum(manifest, version))
    .filter((version) => compareReleaseVersions(version, latestVersion) <= 0 && isNewer(version))
    .sort(compareReleaseVersions);
  const version = vetted.pop();
  return version ? { version, downloadUrl: ffmpegReleaseUrl(version) } : null;
}

module.exports = {
  pickTrustedFfmpegUpdate,
  ffmpegReleaseUrl,
  parseFfmpegVersion,
  readFfmpegVersion,
  computeSha256,
  downloadFile,
  getManifestChecksum,
  extractFfmpegBinariesToStage,
  installFfmpegRelease,
  loadFfmpegChecksumManifest,
};
