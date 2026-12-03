"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const AdmZip = require("adm-zip");
const { execFileSync } = require("child_process");
const { fetchTools, loadManifest } = require("../scripts/fetch-tools");

const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
const quiet = () => {};

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-fetch-tools-"));
  const zip = new AdmZip();
  zip.addFile("pkg/bin/tool-a.exe", Buffer.from("tool a"));
  zip.addFile("pkg/bin/tool-b.exe", Buffer.from("tool b"));
  const zipBuffer = zip.toBuffer();
  const sources = {
    "https://example.test/pkg.zip": zipBuffer,
    "https://example.test/single.exe": Buffer.from("single"),
  };
  const manifest = {
    tools: [
      {
        name: "Pkg", version: "1", url: "https://example.test/pkg.zip", sha256: sha(zipBuffer),
        files: [
          { name: "tool-a.exe", entry: "pkg/bin/tool-a.exe", sha256: sha("tool a") },
          { name: "tool-b.exe", entry: "pkg/bin/tool-b.exe", sha256: sha("tool b") },
        ],
      },
      {
        name: "Single", version: "1", url: "https://example.test/single.exe", sha256: sha("single"),
        files: [{ name: "single.exe", sha256: sha("single") }],
      },
    ],
  };
  const requested = [];
  const downloader = async (url, dest) => {
    requested.push(url);
    fs.writeFileSync(dest, sources[url]);
  };
  return { dir, binDir: path.join(dir, "bin"), manifest, sources, downloader, requested };
}

const bundledNames = (platform) =>
  loadManifest(undefined, platform).tools.flatMap((tool) => tool.files.map((file) => file.name)).sort();

test("the real manifest pins https sources and every bundled binary", () => {
  assert.deepEqual(bundledNames("win32"), ["ffmpeg.exe", "ffprobe.exe", "node.exe", "yt-dlp.exe"]);
});

test("the real manifest pins the same four tools for Linux", () => {
  assert.deepEqual(bundledNames("linux"), ["ffmpeg", "ffprobe", "node", "yt-dlp"]);
  const linux = loadManifest(undefined, "linux").tools;
  const windows = loadManifest(undefined, "win32").tools;
  const version = (tools, name) => tools.find((tool) => tool.name === name).version;
  assert.equal(version(linux, "yt-dlp"), version(windows, "yt-dlp"));
  assert.equal(version(linux, "Node.js"), version(windows, "Node.js"));
  assert.deepEqual(bundledNames("darwin"), [], "no macOS tools are pinned yet");
});

test("only the tools for the build platform are fetched", async () => {
  const f = fixture();
  try {
    f.manifest.tools[0].platform = process.platform;
    f.manifest.tools[1].platform = process.platform === "win32" ? "linux" : "win32";
    const { toolsFor } = require("../scripts/fetch-tools");
    const manifest = { ...f.manifest, tools: toolsFor(f.manifest) };
    assert.deepEqual(await fetchTools({ ...f, manifest, log: quiet }), []);
    assert.deepEqual(f.requested, ["https://example.test/pkg.zip"]);
    assert.deepEqual(fs.readdirSync(f.binDir).sort(), ["tool-a.exe", "tool-b.exe"]);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a .tar.xz tool is unpacked, verified and made executable", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-fetch-tar-"));
  try {
    fs.mkdirSync(path.join(dir, "src", "pkg", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "pkg", "bin", "tool"), "linux tool");
    const archive = path.join(dir, "pkg.tar.xz");
    execFileSync("tar", ["-cJf", archive, "-C", path.join(dir, "src"), "pkg"]);
    const manifest = {
      tools: [{
        name: "Pkg", version: "1", archive: "tar.xz", url: "https://example.test/pkg.tar.xz",
        sha256: sha(fs.readFileSync(archive)),
        files: [{ name: "tool", entry: "pkg/bin/tool", sha256: sha("linux tool") }],
      }],
    };
    const binDir = path.join(dir, "bin");
    const downloader = async (url, dest) => fs.copyFileSync(archive, dest);
    assert.deepEqual(await fetchTools({ binDir, manifest, downloader, log: quiet }), []);
    assert.equal(fs.readFileSync(path.join(binDir, "tool"), "utf8"), "linux tool");
    assert.equal(fs.statSync(path.join(binDir, "tool")).mode & 0o111, 0o111);
    assert.deepEqual(fs.readdirSync(binDir), ["tool"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a partial fetch leaves every file of the tool executable", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  try {
    // tool-a is already in place with the right contents but cannot be run;
    // tool-b is missing, so only it is fetched.
    fs.mkdirSync(f.binDir, { recursive: true });
    fs.writeFileSync(path.join(f.binDir, "tool-a.exe"), "tool a", { mode: 0o644 });
    fs.chmodSync(path.join(f.binDir, "tool-a.exe"), 0o644);
    assert.deepEqual(await fetchTools({ ...f, log: quiet }), []);
    for (const name of ["tool-a.exe", "tool-b.exe", "single.exe"]) {
      assert.equal(fs.statSync(path.join(f.binDir, name)).mode & 0o111, 0o111, name);
    }
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("fetches, verifies and then skips tools that are already in place", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await fetchTools({ ...f, log: quiet }), []);
    assert.equal(fs.readFileSync(path.join(f.binDir, "tool-b.exe"), "utf8"), "tool b");
    assert.equal(f.requested.length, 2);
    assert.deepEqual(await fetchTools({ ...f, log: quiet }), []);
    assert.equal(f.requested.length, 2, "nothing is downloaded again");
    assert.deepEqual(fs.readdirSync(f.binDir).sort(), ["single.exe", "tool-a.exe", "tool-b.exe"]);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a tampered download is rejected and leaves bin untouched", async () => {
  const f = fixture();
  try {
    f.sources["https://example.test/single.exe"] = Buffer.from("evil");
    await assert.rejects(fetchTools({ ...f, log: quiet }), /Single: download sha256/);
    assert.equal(fs.existsSync(path.join(f.binDir, "single.exe")), false);
    assert.deepEqual(fs.readdirSync(f.binDir).filter((name) => name.startsWith(".fetch")), []);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("check mode reports stale and stray files without downloading", async () => {
  const f = fixture();
  try {
    await fetchTools({ ...f, log: quiet });
    fs.writeFileSync(path.join(f.binDir, "tool-a.exe"), "changed");
    fs.writeFileSync(path.join(f.binDir, "leftover.tmp"), "x");
    const problems = await fetchTools({ ...f, check: true, log: quiet });
    assert.deepEqual(problems, ["tool-a.exe", "unexpected bin/leftover.tmp"]);
    assert.equal(f.requested.length, 2);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
