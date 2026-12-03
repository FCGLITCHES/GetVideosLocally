const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const AdmZip = require("adm-zip");

const {
  computeSha256,
  downloadFile,
  installFfmpegRelease,
  parseFfmpegVersion,
} = require("../backend/services/ffmpeg-update-security");
const { createManagedTool } = require("../backend/services/tool-store");

test("FFmpeg download rejects insecure URLs and destination stream errors", async () => {
  const root = makeTempDir("gvl-ffmpeg-stream-");
  try {
    await assert.rejects(downloadFile("http://example.test/update.zip", path.join(root, "update.zip")), /HTTPS/);
    const https = require("https");
    const { EventEmitter } = require("events");
    const originalGet = https.get;
    https.get = () => {
      const request = new EventEmitter();
      request.destroy = () => {};
      request.setTimeout = () => {};
      return request;
    };
    try {
      await assert.rejects(downloadFile("https://example.test/update.zip", path.join(root, "missing", "update.zip")), { code: "ENOENT" });
    } finally { https.get = originalGet; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("FFmpeg download follows relative HTTPS redirects and rejects a downgrade", async () => {
  const root = makeTempDir("gvl-ffmpeg-redirect-");
  const https = require("https");
  const { EventEmitter } = require("events");
  const { PassThrough } = require("stream");
  const originalGet = https.get;
  const visited = [];
  https.get = (url, callback) => {
    visited.push(url.href);
    const request = new EventEmitter(); request.destroy = () => {}; request.setTimeout = () => {};
    process.nextTick(() => {
      const response = new PassThrough();
      response.statusCode = 302;
      response.headers = { location: visited.length === 1 ? "/second.zip" : "http://example.test/unsafe.zip" };
      callback(response); response.end();
    });
    return request;
  };
  try {
    await assert.rejects(downloadFile("https://example.test/start.zip", path.join(root, "update.zip")), /HTTPS/);
    assert.deepEqual(visited, ["https://example.test/start.zip", "https://example.test/second.zip"]);
  } finally { https.get = originalGet; fs.rmSync(root, { recursive: true, force: true }); }
});

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFfmpegZip(zipPath, contentPrefix = "new") {
  const zip = new AdmZip();
  zip.addFile(
    "ffmpeg-9.9/bin/ffmpeg.exe",
    Buffer.from(`${contentPrefix}-ffmpeg`),
  );
  zip.addFile(
    "ffmpeg-9.9/bin/ffprobe.exe",
    Buffer.from(`${contentPrefix}-ffprobe`),
  );
  zip.addFile(
    "ffmpeg-9.9/bin/ffplay.exe",
    Buffer.from(`${contentPrefix}-ffplay`),
  );
  zip.writeZip(zipPath);
}

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
}

// The bundled FFmpeg plus an empty tool store, as on a fresh install.
async function ffmpegFixture(t) {
  const root = makeTempDir("gvl-ffmpeg-store-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundled = path.join(root, "bin", "ffmpeg.exe");
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, "old-ffmpeg");
  fs.writeFileSync(path.join(root, "bin", "ffprobe.exe"), "old-ffprobe");
  const tool = await createManagedTool({
    name: "ffmpeg",
    mainFile: "ffmpeg.exe",
    rootDir: path.join(root, "tools"),
    bundledPath: bundled,
    versionOf: async () => "8.1",
    logger: silentLogger(),
  });
  await tool.init();
  const zipPath = path.join(root, "release.zip");
  createFfmpegZip(zipPath);
  const fromZip = async (url, destination) => fs.copyFileSync(zipPath, destination);
  return { root, bundled, tool, zipPath, fromZip, storeDir: path.join(root, "tools", "ffmpeg") };
}

test("a trusted release installs ffmpeg and ffprobe into their own folder", async (t) => {
  const { bundled, tool, zipPath, fromZip, storeDir } = await ffmpegFixture(t);
  const running = tool.lease(); // a conversion already running on the bundled FFmpeg
  const tested = [];
  const result = await installFfmpegRelease({
    tool,
    downloadUrl: "https://example.test/ffmpeg.zip",
    version: "9.9",
    manifest: { "9.9": await computeSha256(zipPath) },
    testFFmpegWorking: async (ffmpegPath) => {
      tested.push(ffmpegPath);
      return true;
    },
    downloader: fromZip,
    logger: silentLogger(),
  });
  assert.equal(result.success, true, result.error);
  const folder = path.join(storeDir, "9.9");
  assert.deepEqual(fs.readdirSync(folder).sort(), ["ffmpeg.exe", "ffprobe.exe"], "no archive or ffplay left behind");
  assert.equal(fs.readFileSync(path.join(folder, "ffmpeg.exe"), "utf8"), "new-ffmpeg");
  assert.deepEqual(tested, [path.join(folder, "ffmpeg.exe")], "the new FFmpeg is test-run where it will live");
  assert.equal(fs.readFileSync(bundled, "utf8"), "old-ffmpeg");
  assert.equal(running.path, bundled);
  assert.equal(tool.get().path, path.join(folder, "ffmpeg.exe"));
  running.release();
});

test("a mismatched archive hash changes nothing", async (t) => {
  const { bundled, tool, fromZip, storeDir } = await ffmpegFixture(t);
  const result = await installFfmpegRelease({
    tool,
    downloadUrl: "https://example.test/ffmpeg.zip",
    version: "9.9",
    manifest: { "9.9": "0".repeat(64) },
    testFFmpegWorking: async () => assert.fail("an unverified build is never run"),
    downloader: fromZip,
    logger: silentLogger(),
  });
  assert.equal(result.success, false);
  assert.equal(result.error, "Checksum verification failed");
  assert.equal(result.expectedChecksum, "0".repeat(64));
  assert.equal(tool.get().path, bundled);
  assert.deepEqual(fs.readdirSync(storeDir), []);
});

test("a version missing from the trust manifest is not downloaded", async (t) => {
  const { tool } = await ffmpegFixture(t);
  const result = await installFfmpegRelease({
    tool,
    downloadUrl: "https://example.test/ffmpeg.zip",
    version: "9.9",
    manifest: {},
    testFFmpegWorking: async () => true,
    downloader: async () => assert.fail("nothing should download"),
    logger: silentLogger(),
  });
  assert.equal(result.success, false);
  assert.equal(result.skippedBeforeDownload, true);
});

test("an archive without ffprobe is refused", async (t) => {
  const { bundled, tool, root, storeDir } = await ffmpegFixture(t);
  const partial = path.join(root, "partial.zip");
  const zip = new AdmZip();
  zip.addFile("ffmpeg-9.9/bin/ffmpeg.exe", Buffer.from("new-ffmpeg"));
  zip.writeZip(partial);
  const result = await installFfmpegRelease({
    tool,
    downloadUrl: "https://example.test/ffmpeg.zip",
    version: "9.9",
    manifest: { "9.9": await computeSha256(partial) },
    testFFmpegWorking: async () => true,
    downloader: async (url, destination) => fs.copyFileSync(partial, destination),
    logger: silentLogger(),
  });
  assert.equal(result.success, false);
  assert.match(result.error, /both FFmpeg and FFprobe/);
  assert.equal(tool.get().path, bundled);
  assert.deepEqual(fs.readdirSync(storeDir), []);
});

test("an FFmpeg that fails its test run never becomes current", async (t) => {
  const { bundled, tool, zipPath, fromZip, storeDir } = await ffmpegFixture(t);
  const result = await installFfmpegRelease({
    tool,
    downloadUrl: "https://example.test/ffmpeg.zip",
    version: "9.9",
    manifest: { "9.9": await computeSha256(zipPath) },
    testFFmpegWorking: async () => false,
    downloader: fromZip,
    logger: silentLogger(),
  });
  assert.equal(result.success, false);
  assert.match(result.error, /did not run/);
  assert.equal(tool.get().path, bundled);
  assert.deepEqual(fs.readdirSync(storeDir), []);
});

test("a failed download leaves the current FFmpeg in use", async (t) => {
  const { bundled, tool, zipPath, storeDir } = await ffmpegFixture(t);
  const result = await installFfmpegRelease({
    tool,
    downloadUrl: "https://example.test/ffmpeg.zip",
    version: "9.9",
    manifest: { "9.9": await computeSha256(zipPath) },
    testFFmpegWorking: async () => true,
    downloader: async () => {
      throw new Error("network down");
    },
    logger: silentLogger(),
  });
  assert.equal(result.success, false);
  assert.match(result.error, /network down/);
  assert.equal(tool.get().path, bundled);
  assert.deepEqual(fs.readdirSync(storeDir), []);
});

test("FFmpeg version numbers are read from -version output", () => {
  assert.equal(parseFfmpegVersion("ffmpeg version 8.1.1-essentials_build-www.gyan.dev Copyright"), "8.1.1");
  assert.equal(parseFfmpegVersion("ffmpeg version n8.0 Copyright"), "8.0");
  assert.equal(parseFfmpegVersion("ffmpeg version N-121503-gabc Copyright"), null);
});
