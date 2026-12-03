const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  createToolStore,
  createManagedTool,
  compareToolVersions,
  fileInUse,
} = require("../backend/services/tool-store");

const quiet = { info() {}, warn() {}, error() {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-tools-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const writeTool = (text) => async (folder) => fs.writeFileSync(path.join(folder, "tool.exe"), text);
const folders = (store) =>
  fs.readdirSync(store.dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

test("an install lands in its own folder and the manifest names it", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  assert.equal(store.load(), null);

  const { current } = await store.install({ version: "2026.12.01", populate: writeTool("v1") });
  assert.equal(current.folder, "2026.12.01");
  assert.equal(current.path, path.join(store.dir, "2026.12.01", "tool.exe"));
  const manifest = JSON.parse(fs.readFileSync(store.manifestPath, "utf8"));
  assert.equal(manifest.version, "2026.12.01");
  assert.equal(manifest.files["tool.exe"].size, 2);
  assert.match(manifest.files["tool.exe"].sha256, /^[a-f0-9]{64}$/);

  // A fresh start reads the same version back.
  const again = createToolStore({ rootDir: path.dirname(store.dir), name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  assert.equal(again.load().version, "2026.12.01");
});

test("a running process keeps its version through an update; the old folder goes once it exits", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  await store.install({ version: "2026.12.01", populate: writeTool("v1") });
  const release = store.lease(store.getCurrent().folder);
  const runningPath = store.getCurrent().path;

  await store.install({ version: "2026.12.02", populate: writeTool("v2") });
  assert.equal(store.getCurrent().version, "2026.12.02");
  // Nothing waited, and the running copy is untouched.
  assert.equal(fs.readFileSync(runningPath, "utf8"), "v1");
  assert.deepEqual(folders(store), ["2026.12.01", "2026.12.02"]);

  release();
  release(); // idempotent
  await tick();
  assert.deepEqual(folders(store), ["2026.12.02"]);
});

test("two processes on the old version both have to exit before it is removed", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "ffmpeg", mainFile: "tool.exe", logger: quiet });
  await store.install({ version: "8.1", populate: writeTool("old") });
  const first = store.lease("8.1");
  const second = store.lease("8.1");
  await store.install({ version: "8.1.1", populate: writeTool("new") });
  first();
  await tick();
  assert.deepEqual(folders(store), ["8.1", "8.1.1"]);
  second();
  await tick();
  assert.deepEqual(folders(store), ["8.1.1"]);
});

test("a download that fails its hash check changes nothing", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  await store.install({ version: "2026.12.01", populate: writeTool("v1") });
  const manifestBefore = fs.readFileSync(store.manifestPath, "utf8");

  await assert.rejects(
    store.install({
      version: "2026.12.02",
      populate: async (folder) => {
        fs.writeFileSync(path.join(folder, "tool.exe"), "tampered");
        throw new Error("Checksum mismatch");
      },
    }),
    /Checksum mismatch/,
  );
  assert.equal(store.getCurrent().version, "2026.12.01");
  assert.equal(fs.readFileSync(store.manifestPath, "utf8"), manifestBefore);
  assert.deepEqual(folders(store), ["2026.12.01"]);
});

test("a new version that fails its test run never becomes current", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  await store.install({ version: "2026.12.01", populate: writeTool("v1") });
  await assert.rejects(
    store.install({
      version: "2026.12.02",
      populate: writeTool("v2"),
      verify: async () => {
        throw new Error("did not run");
      },
    }),
    /did not run/,
  );
  assert.equal(store.getCurrent().version, "2026.12.01");
  assert.deepEqual(folders(store), ["2026.12.01"]);
});

test("leftovers from an interrupted install are swept on the next start", async (t) => {
  const root = tempRoot(t);
  const store = createToolStore({ rootDir: root, name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  await store.install({ version: "2026.12.01", populate: writeTool("v1") });
  // A crash after the download but before the flip, and one mid-flip.
  fs.mkdirSync(path.join(store.dir, "2026.12.02"));
  fs.writeFileSync(path.join(store.dir, "2026.12.02", "tool.exe"), "half");
  fs.writeFileSync(`${store.manifestPath}.123.abcd.tmp`, "{");

  const restarted = createToolStore({ rootDir: root, name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  assert.equal(restarted.load().version, "2026.12.01");
  const { removed } = restarted.sweep();
  assert.deepEqual(removed, ["2026.12.02"]);
  assert.deepEqual(fs.readdirSync(store.dir).sort(), ["2026.12.01", "current.json"]);
});

test("a manifest whose files are gone or changed is ignored", async (t) => {
  const root = tempRoot(t);
  const store = createToolStore({ rootDir: root, name: "ffmpeg", mainFile: "tool.exe", logger: quiet });
  const { current } = await store.install({ version: "8.1", populate: writeTool("ffmpeg") });

  fs.writeFileSync(current.path, "truncated? no, longer");
  assert.equal(createToolStore({ rootDir: root, name: "ffmpeg", mainFile: "tool.exe", logger: quiet }).load(), null);
  fs.rmSync(current.path);
  assert.equal(createToolStore({ rootDir: root, name: "ffmpeg", mainFile: "tool.exe", logger: quiet }).load(), null);
  fs.writeFileSync(store.manifestPath, '{"version":"8.1","folder":"../../escape","files":{}}');
  assert.equal(createToolStore({ rootDir: root, name: "ffmpeg", mainFile: "tool.exe", logger: quiet }).load(), null);
});

test("installing a version whose old folder is still in use picks a new folder", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "yt-dlp", mainFile: "tool.exe", logger: quiet });
  await store.install({ version: "2026.12.01", populate: writeTool("a") });
  const release = store.lease("2026.12.01");
  await store.install({ version: "2026.12.02", populate: writeTool("b") });
  // Same version again (for example after the folder was damaged).
  const { current } = await store.install({ version: "2026.12.01", populate: writeTool("c") });
  assert.equal(current.folder, "2026.12.01-2");
  assert.equal(fs.readFileSync(path.join(store.dir, "2026.12.01", "tool.exe"), "utf8"), "a");
  release();
});

test("the manifest flip retries while a scanner holds the file, then gives up cleanly", async (t) => {
  const store = createToolStore({ rootDir: tempRoot(t), name: "yt-dlp", mainFile: "tool.exe", logger: quiet, retryDelayMs: 1 });
  await store.install({ version: "2026.12.01", populate: writeTool("v1") });
  const rename = fs.renameSync;
  let refusals = 2;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (String(to) === store.manifestPath && refusals-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(from, to);
  });
  await store.install({ version: "2026.12.02", populate: writeTool("v2") });
  assert.equal(store.getCurrent().version, "2026.12.02");

  refusals = Infinity;
  const before = fs.readFileSync(store.manifestPath, "utf8");
  await assert.rejects(store.install({ version: "2026.12.03", populate: writeTool("v3") }), /busy/);
  assert.equal(fs.readFileSync(store.manifestPath, "utf8"), before);
  assert.equal(store.getCurrent().version, "2026.12.02");
  assert.ok(!fs.readdirSync(store.dir).some((name) => name.endsWith(".tmp")));
  assert.ok(!fs.existsSync(path.join(store.dir, "2026.12.03")));
});

test("the app runs the newest of the store and the bundled copy", async (t) => {
  const root = tempRoot(t);
  const bundled = path.join(root, "bin", "tool.exe");
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, "bundled");
  let bundledVersion = "2026.11.01";
  let versionCalls = 0;
  const make = () =>
    createManagedTool({
      name: "yt-dlp",
      mainFile: "tool.exe",
      rootDir: path.join(root, "tools"),
      bundledPath: bundled,
      versionOf: async () => {
        versionCalls += 1;
        return bundledVersion;
      },
      logger: quiet,
    });

  const tool = await make();
  assert.equal((await tool.init()).source, "bundled");
  assert.equal(tool.lease().path, bundled);
  assert.equal(versionCalls, 0, "a fresh install starts without running the tool");
  assert.equal(await tool.version(), "2026.11.01");
  assert.equal(await tool.version(), "2026.11.01");
  assert.equal(versionCalls, 1, "read once when needed, then cached");

  await tool.install({ version: "2026.12.01", populate: writeTool("store") });
  assert.equal(tool.get().source, "store");
  assert.equal(tool.lease().version, "2026.12.01");

  // Restart: the bundled version comes from the cache, not another run.
  versionCalls = 0;
  const restarted = await make();
  assert.equal((await restarted.init()).source, "store");
  assert.equal(versionCalls, 0);

  // An app update ships a newer yt-dlp than the store holds.
  fs.writeFileSync(bundled, "bundled, newer and longer");
  bundledVersion = "2026.12.20";
  const afterAppUpdate = await make();
  assert.equal((await afterAppUpdate.init()).source, "bundled");
  assert.equal(versionCalls, 1);
});

test("a tool from the system PATH is used as is and never updated", async (t) => {
  const tool = await createManagedTool({
    name: "yt-dlp",
    mainFile: "yt-dlp",
    rootDir: tempRoot(t),
    bundledPath: "yt-dlp",
    updatable: false,
    versionOf: async () => assert.fail("not run for a PATH tool"),
    logger: quiet,
  });
  assert.equal((await tool.init()).path, "yt-dlp");
  assert.equal(tool.canUpdate, false);
  assert.doesNotThrow(() => tool.lease().release());
  await assert.rejects(tool.install({ version: "1", populate: async () => {} }), /not managed/);
});

test("version order", () => {
  assert.equal(compareToolVersions("2026.10.21", "2026.10.21.1"), -1);
  assert.equal(compareToolVersions("8.1.1", "8.1"), 1);
  assert.equal(compareToolVersions("2026.12.01", "2026.12.01"), 0);
});

test(
  "Windows: a folder whose exe is running is not removed, even without a lease",
  { skip: process.platform !== "win32" && "Windows file locking" },
  async (t) => {
    const store = createToolStore({ rootDir: tempRoot(t), name: "ping", mainFile: "ping.exe", logger: quiet });
    const ping = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "PING.EXE");
    await store.install({ version: "1.0", populate: async (folder) => fs.copyFileSync(ping, path.join(folder, "ping.exe")) });
    const oldExe = store.getCurrent().path;

    // A process this store did not lease, for example one left over from an
    // earlier session of the app.
    const child = spawn(oldExe, ["-n", "6", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => child.once("spawn", resolve));
    t.after(() => child.kill());

    await store.install({ version: "2.0", populate: async (folder) => fs.copyFileSync(ping, path.join(folder, "ping.exe")) });
    assert.equal(fileInUse(path.dirname(oldExe)), "ping.exe");
    assert.deepEqual(store.sweep().kept.sort(), ["1.0", "2.0"]);
    assert.ok(fs.existsSync(oldExe), "the running exe stays where it is");

    child.kill();
    await new Promise((resolve) => child.once("close", resolve));
    for (let i = 0; i < 20 && fs.existsSync(path.dirname(oldExe)); i += 1) {
      store.sweep();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(!fs.existsSync(path.dirname(oldExe)), "removed once it has exited");
    assert.deepEqual(folders(store), ["2.0"]);
  },
);
