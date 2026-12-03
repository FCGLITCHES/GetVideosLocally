"use strict";

// yt-dlp updates.
//
// `yt-dlp -U` rewrites its own executable in place, which crashes any other
// yt-dlp process still reading from it. Instead each release goes into its
// own folder in the tool store (see tool-store.js): downloaded, checked
// against the release's SHA2-256SUMS and test-run there, then made current
// by flipping the store's manifest. Running downloads keep the version they
// started with.

const fs = require("fs");
const https = require("https");
const path = require("path");
const { spawn } = require("child_process");
const { computeSha256, downloadFile } = require("./ffmpeg-update-security");

const RELEASE_API_PATH = "/repos/yt-dlp/yt-dlp/releases/latest";

function assetNameForPlatform(platform = process.platform) {
  if (platform === "win32") return "yt-dlp.exe";
  if (platform === "darwin") return "yt-dlp_macos";
  return "yt-dlp_linux";
}

function fetchJson(hostname, requestPath, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname,
        path: requestPath,
        headers: {
          "User-Agent": "GetVideosLocally-App",
          Accept: "application/vnd.github+json",
        },
        timeout,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`GitHub API returned HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (error) {
            reject(new Error(`Failed to parse GitHub API response: ${error.message}`));
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("GitHub API request timed out"));
    });
  });
}

async function fetchLatestRelease({ platform = process.platform, getJson = fetchJson } = {}) {
  const release = await getJson("api.github.com", RELEASE_API_PATH);
  const tag = String(release?.tag_name || "").replace(/^v/, "");
  if (!/^\d{4}\.\d{2}\.\d{2}(\.\d+)?$/.test(tag)) {
    throw new Error(`Unexpected yt-dlp release tag: ${release?.tag_name}`);
  }
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const assetName = assetNameForPlatform(platform);
  const asset = assets.find((entry) => entry.name === assetName);
  const sums = assets.find((entry) => entry.name === "SHA2-256SUMS");
  if (!asset || !sums) {
    throw new Error(`yt-dlp ${tag} release is missing ${asset ? "SHA2-256SUMS" : assetName}`);
  }
  return {
    version: tag,
    assetName,
    assetUrl: asset.browser_download_url,
    sumsUrl: sums.browser_download_url,
  };
}

function parseChecksumList(text, fileName) {
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (match && match[2].trim() === fileName) return match[1].toLowerCase();
  }
  return null;
}

// "2026.10.21" < "2026.10.21.1" < "2026.11.02"
function compareReleaseVersions(a, b) {
  const pa = String(a).split(".").map((part) => parseInt(part, 10) || 0);
  const pb = String(b).split(".").map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function extractVersion(output) {
  const match = String(output || "").match(/\d{4}\.\d{2}\.\d{2}(?:\.\d+)?/);
  return match ? match[0] : null;
}

function readBinaryVersion(executable, { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let proc;
    try {
      proc = spawn(executable, ["--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout,
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    proc.stdout.on("data", (chunk) => (output += chunk));
    proc.stderr.on("data", (chunk) => (output += chunk));
    proc.on("error", () => resolve(null));
    proc.on("close", (code) => resolve(code === 0 ? extractVersion(output) : null));
  });
}

// Download, verify and test-run the latest release in a new version folder,
// then make it current. Resolves without downloading anything when the
// running version is already the latest.
async function updateYtDlpTool({
  tool,
  platform = process.platform,
  getRelease = fetchLatestRelease,
  downloader = downloadFile,
  versionOf = readBinaryVersion,
  logger = console,
}) {
  const release = await getRelease({ platform });
  const current = extractVersion(await tool.version());
  if (current && compareReleaseVersions(current, release.version) >= 0) {
    return { upToDate: true, version: current, latestVersion: release.version };
  }

  const fileName = platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
  let sha256 = null;
  const installed = await tool.install({
    version: release.version,
    populate: async (folder) => {
      const sumsPath = path.join(folder, "SHA2-256SUMS");
      await downloader(release.sumsUrl, sumsPath);
      const expected = parseChecksumList(fs.readFileSync(sumsPath, "utf8"), release.assetName);
      fs.rmSync(sumsPath, { force: true });
      if (!expected) throw new Error(`SHA2-256SUMS has no entry for ${release.assetName}`);

      logger.info?.(`📥 Downloading yt-dlp ${release.version} into its own folder...`);
      const target = path.join(folder, fileName);
      await downloader(release.assetUrl, target);
      sha256 = await computeSha256(target);
      if (sha256 !== expected) {
        throw new Error(`Checksum mismatch for yt-dlp ${release.version} (expected ${expected}, got ${sha256})`);
      }
      if (platform !== "win32") fs.chmodSync(target, 0o755);
    },
    verify: async (executable) => {
      const reported = await versionOf(executable);
      if (reported !== release.version) {
        throw new Error(`New yt-dlp reported version ${reported || "nothing"}, expected ${release.version}`);
      }
    },
  });
  return { upToDate: false, version: installed.version, previousVersion: current, sha256, path: installed.path };
}

module.exports = {
  assetNameForPlatform,
  compareReleaseVersions,
  extractVersion,
  fetchLatestRelease,
  parseChecksumList,
  readBinaryVersion,
  updateYtDlpTool,
};
