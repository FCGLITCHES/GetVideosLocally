const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  compareReleaseVersions,
  fetchLatestRelease,
  parseChecksumList,
  updateYtDlpTool,
} = require("../backend/services/ytdlp-updater");
const { createManagedTool } = require("../backend/services/tool-store");

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const release = {
  version: "2026.11.02",
  assetName: "yt-dlp.exe",
  assetUrl: "https://example.test/yt-dlp.exe",
  sumsUrl: "https://example.test/SHA2-256SUMS",
};

// The fake binary "reports" whatever version is written inside it.
const versionFromContents = async (file) => {
  const match = fs.readFileSync(file, "utf8").match(/v(\d{4}\.\d{2}\.\d{2})/);
  return match ? match[1] : null;
};

const quiet = { info() {}, warn() {}, error() {} };

// The bundled yt-dlp plus an empty tool store, as on a fresh install.
async function fixture(t, bundledText = "bundled v2026.10.21") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-ytdlp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bundled = path.join(dir, "bin", "yt-dlp.exe");
  fs.mkdirSync(path.dirname(bundled));
  fs.writeFileSync(bundled, bundledText);
  const tool = await createManagedTool({
    name: "yt-dlp",
    mainFile: "yt-dlp.exe",
    rootDir: path.join(dir, "tools"),
    bundledPath: bundled,
    versionOf: versionFromContents,
    logger: quiet,
  });
  await tool.init();
  return { dir, bundled, tool };
}

function fakeDownloader(files) {
  return async (url, destination) => {
    if (!(url in files)) throw new Error(`unexpected ${url}`);
    fs.writeFileSync(destination, files[url]);
  };
}


test("release metadata picks the platform asset and checksum list", async () => {
  const info = await fetchLatestRelease({
    platform: "win32",
    getJson: async () => ({
      tag_name: "2026.11.02",
      assets: [
        { name: "yt-dlp", browser_download_url: "https://x/yt-dlp" },
        { name: "yt-dlp.exe", browser_download_url: "https://x/yt-dlp.exe" },
        { name: "SHA2-256SUMS", browser_download_url: "https://x/SHA2-256SUMS" },
      ],
    }),
  });
  assert.equal(info.version, "2026.11.02");
  assert.equal(info.assetUrl, "https://x/yt-dlp.exe");
  await assert.rejects(
    fetchLatestRelease({ getJson: async () => ({ tag_name: "nightly", assets: [] }) }),
    /Unexpected yt-dlp release tag/,
  );
});

test("checksum list parsing and version ordering", () => {
  const list = `${"a".repeat(64)}  yt-dlp\n${"b".repeat(64)}  yt-dlp.exe\n`;
  assert.equal(parseChecksumList(list, "yt-dlp.exe"), "b".repeat(64));
  assert.equal(parseChecksumList(list, "yt-dlp_macos"), null);
  assert.equal(compareReleaseVersions("2026.10.21", "2026.11.02"), -1);
  assert.equal(compareReleaseVersions("2026.10.21.1", "2026.10.21"), 1);
  assert.equal(compareReleaseVersions("2026.10.21", "2026.10.21"), 0);
});

test("an up-to-date yt-dlp downloads nothing", async (t) => {
  const { tool } = await fixture(t, "bundled v2026.11.02");
  const result = await updateYtDlpTool({
    tool,
    getRelease: async () => release,
    downloader: async () => assert.fail("nothing should download"),
    logger: quiet,
  });
  assert.equal(result.upToDate, true);
});

test("a verified release goes into its own folder and the bundled copy is never touched", async (t) => {
  const { dir, bundled, tool } = await fixture(t);
  const running = tool.lease(); // a download already running on the bundled copy
  const binary = "new-binary v2026.11.02";
  const result = await updateYtDlpTool({
    tool,
    platform: "win32",
    getRelease: async () => release,
    downloader: fakeDownloader({
      [release.sumsUrl]: `${sha(binary)}  yt-dlp.exe
`,
      [release.assetUrl]: binary,
    }),
    versionOf: versionFromContents,
    logger: quiet,
  });
  assert.equal(result.upToDate, false);
  assert.equal(result.sha256, sha(binary));
  assert.equal(result.path, path.join(dir, "tools", "yt-dlp", "2026.11.02", "yt-dlp.exe"));
  assert.deepEqual(fs.readdirSync(path.dirname(result.path)), ["yt-dlp.exe"], "the checksum list is not kept");
  assert.equal(fs.readFileSync(bundled, "utf8"), "bundled v2026.10.21");
  assert.equal(running.path, bundled);
  assert.equal(tool.lease().path, result.path, "new processes start the new version");
  running.release();
});

test("a tampered download never becomes current", async (t) => {
  const { dir, bundled, tool } = await fixture(t);
  await assert.rejects(
    updateYtDlpTool({
      tool,
      platform: "win32",
      getRelease: async () => release,
      downloader: fakeDownloader({
        [release.sumsUrl]: `${sha("the real one")}  yt-dlp.exe
`,
        [release.assetUrl]: "something else v2026.11.02",
      }),
      versionOf: versionFromContents,
      logger: quiet,
    }),
    /Checksum mismatch/,
  );
  assert.equal(tool.get().path, bundled);
  assert.deepEqual(fs.readdirSync(path.join(dir, "tools", "yt-dlp")), []);
});

test("a release missing from the checksum list is refused", async (t) => {
  const { tool, bundled } = await fixture(t);
  await assert.rejects(
    updateYtDlpTool({
      tool,
      platform: "win32",
      getRelease: async () => release,
      downloader: fakeDownloader({ [release.sumsUrl]: `${"a".repeat(64)}  yt-dlp_linux
` }),
      versionOf: versionFromContents,
      logger: quiet,
    }),
    /no entry for yt-dlp.exe/,
  );
  assert.equal(tool.get().path, bundled);
});

test("a new yt-dlp that fails its test run never becomes current", async (t) => {
  const { tool, bundled } = await fixture(t);
  const binary = "broken build v2026.01.01";
  await assert.rejects(
    updateYtDlpTool({
      tool,
      platform: "win32",
      getRelease: async () => release,
      downloader: fakeDownloader({
        [release.sumsUrl]: `${sha(binary)}  yt-dlp.exe
`,
        [release.assetUrl]: binary,
      }),
      versionOf: versionFromContents,
      logger: quiet,
    }),
    /reported version 2026.01.01, expected 2026.11.02/,
  );
  assert.equal(tool.get().path, bundled);
});

test("Linux and macOS store yt-dlp under its plain name and make it executable", { skip: process.platform === "win32" && "file modes" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-ytdlp-posix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bundled = path.join(dir, "yt-dlp");
  fs.writeFileSync(bundled, "bundled v2026.10.21");
  const tool = await createManagedTool({ name: "yt-dlp", mainFile: "yt-dlp", rootDir: path.join(dir, "tools"), bundledPath: bundled, versionOf: versionFromContents, logger: quiet });
  await tool.init();
  const linuxRelease = { ...release, assetName: "yt-dlp_linux" };
  const binary = "linux v2026.11.02";
  const result = await updateYtDlpTool({
    tool,
    platform: "linux",
    getRelease: async () => linuxRelease,
    downloader: fakeDownloader({ [release.sumsUrl]: `${sha(binary)}  yt-dlp_linux
`, [release.assetUrl]: binary }),
    versionOf: versionFromContents,
    logger: quiet,
  });
  assert.equal(path.basename(result.path), "yt-dlp");
  assert.ok(fs.statSync(result.path).mode & 0o111);
});
