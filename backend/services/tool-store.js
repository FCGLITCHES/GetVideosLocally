"use strict";

// Versioned tool folders.
//
// A tool binary is never replaced in place. Each version lives in its own
// folder, for example tools/yt-dlp/2026.12.01/yt-dlp.exe, and one small
// manifest, tools/yt-dlp/current.json, says which folder is current.
//
// An update downloads into a new folder that nothing points at yet, checks
// the hash and test-runs it there, then rewrites the manifest in one atomic
// rename. A download that is already running keeps the path it started with,
// so nothing ever waits for downloads to finish. On Windows this also avoids
// renaming over a running (locked) exe, and Defender never scans a file the
// app is about to run while it is half written.
//
// The cost is cleanup. Each process the app starts holds a lease on the
// folder it was started from, and a sweep deletes an old folder only when no
// lease holds it. On Windows the sweep also skips a folder while any file in
// it cannot be opened for writing, which is the case while a process (even
// one this app did not start) runs it; that folder is tried again on a later
// sweep. (Windows does allow renaming a folder that holds a running exe, so
// a failed rename is not a usable "in use" signal.)

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { computeSha256 } = require("./ffmpeg-update-security");

const MANIFEST_NAME = "current.json";
const SAFE_NAME = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const RETRYABLE_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function compareToolVersions(a, b) {
  const pa = String(a || "").split(/[.-]/).map((part) => parseInt(part, 10) || 0);
  const pb = String(b || "").split(/[.-]/).map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff < 0 ? -1 : 1;
  }
  return 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Antivirus scanners and indexers hold new files open for a moment; renames
// and deletes that hit them are retried briefly.
async function retryFs(operation, { attempts = 8, delayMs = 150 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (attempt >= attempts || !RETRYABLE_FS_CODES.has(error.code)) throw error;
      await sleep(delayMs * attempt);
    }
  }
}

// The first file in a folder that some process still has open in a way that
// blocks writing (on Windows: a running exe, or a scanner holding it).
// Opening with "r+" neither creates nor truncates anything.
function fileInUse(folderDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(folderDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const entryPath = path.join(folderDir, entry.name);
    if (entry.isDirectory()) {
      const nested = fileInUse(entryPath);
      if (nested) return path.join(entry.name, nested);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      fs.closeSync(fs.openSync(entryPath, "r+"));
    } catch (error) {
      if (RETRYABLE_FS_CODES.has(error.code)) return entry.name;
    }
  }
  return null;
}

function folderNameFor(version) {
  const name = String(version || "").replace(/[^0-9A-Za-z._-]/g, "_").replace(/^[._-]+/, "").slice(0, 48);
  if (!name) throw new Error(`Unusable tool version: ${version}`);
  return name;
}

function createToolStore({ rootDir, name, mainFile, logger = console, retryDelayMs = 150 }) {
  if (!SAFE_NAME.test(name)) throw new Error(`Unusable tool name: ${name}`);
  if (!SAFE_NAME.test(mainFile)) throw new Error(`Unusable tool file name: ${mainFile}`);
  const dir = path.join(rootDir, name);
  const manifestPath = path.join(dir, MANIFEST_NAME);
  const leases = new Map(); // folder name -> number of running processes
  const building = new Set(); // folders an install is filling right now
  const writingManifests = new Set();
  let current = null;

  // A manifest is trusted only when every file it lists is still there at
  // the size it was installed with (antivirus quarantine or a manual delete
  // shows up here, and the app falls back to the bundled copy).
  function describe(manifest) {
    if (!manifest || typeof manifest !== "object") return null;
    const { version, folder, files } = manifest;
    if (typeof version !== "string" || !version || !SAFE_NAME.test(String(folder))) return null;
    if (!files || typeof files !== "object" || !files[mainFile]) return null;
    const folderDir = path.join(dir, folder);
    for (const [fileName, info] of Object.entries(files)) {
      if (!SAFE_NAME.test(fileName) || !/^[a-f0-9]{64}$/.test(String(info?.sha256))) return null;
      try {
        const stat = fs.statSync(path.join(folderDir, fileName));
        if (!stat.isFile() || stat.size !== info.size) return null;
      } catch {
        return null;
      }
    }
    return {
      version,
      folder,
      dir: folderDir,
      path: path.join(folderDir, mainFile),
      files,
      installedAt: manifest.installedAt || null,
    };
  }

  function load() {
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") logger.warn?.(`[tools] ${name}: unreadable ${MANIFEST_NAME} (${error.message})`);
    }
    current = describe(manifest);
    if (manifest && !current) logger.warn?.(`[tools] ${name}: ${MANIFEST_NAME} points at a missing or changed version; ignoring it`);
    return current;
  }

  async function writeManifest(manifest) {
    const tempPath = `${manifestPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    writingManifests.add(path.basename(tempPath));
    try {
      const fd = fs.openSync(tempPath, "w");
      try {
        fs.writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // The flip: one rename replaces the old manifest, so a crash leaves
      // either the old version or the new one current, never a mix.
      await retryFs(() => fs.renameSync(tempPath, manifestPath), { delayMs: retryDelayMs });
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Swept later.
      }
      throw error;
    } finally {
      writingManifests.delete(path.basename(tempPath));
    }
  }

  function freeFolder(version) {
    const base = folderNameFor(version);
    for (let n = 1; n < 1000; n += 1) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (!building.has(candidate) && !fs.existsSync(path.join(dir, candidate))) return candidate;
    }
    throw new Error(`No free folder for ${name} ${version}`);
  }

  // populate(folderPath) writes the new files and checks them against the
  // publisher's hashes; verify(mainPath) test-runs the new binary. Only then
  // does the manifest move.
  async function install({ version, populate, verify }) {
    fs.mkdirSync(dir, { recursive: true });
    sweep();
    const folder = freeFolder(version);
    const folderDir = path.join(dir, folder);
    building.add(folder);
    try {
      fs.mkdirSync(folderDir);
      await populate(folderDir);
      const files = {};
      for (const entry of fs.readdirSync(folderDir, { withFileTypes: true })) {
        if (!entry.isFile() || !SAFE_NAME.test(entry.name)) {
          throw new Error(`Unexpected item in the new ${name} folder: ${entry.name}`);
        }
        const filePath = path.join(folderDir, entry.name);
        files[entry.name] = { sha256: await computeSha256(filePath), size: fs.statSync(filePath).size };
      }
      if (!files[mainFile]) throw new Error(`The new ${name} folder has no ${mainFile}`);
      if (verify) await verify(path.join(folderDir, mainFile), folderDir);

      const manifest = { version, folder, files, installedAt: new Date().toISOString() };
      await writeManifest(manifest);
      const previous = current;
      current = describe(manifest);
      if (!current) throw new Error(`The new ${name} folder changed while it was being installed`);
      logger.info?.(`[tools] ${name} ${version} is current (${folderDir})`);
      return { current, previous };
    } catch (error) {
      building.delete(folder);
      removeFolder(folder);
      throw error;
    } finally {
      building.delete(folder);
    }
  }

  // Mark a folder as in use by one running process. The returned release is
  // safe to call more than once.
  function lease(folder) {
    if (!folder) return () => {};
    leases.set(folder, (leases.get(folder) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (leases.get(folder) || 1) - 1;
      if (left > 0) {
        leases.set(folder, left);
        return;
      }
      leases.delete(folder);
      // The last process on an old version just ended; its folder can go.
      if (folder !== current?.folder) setImmediate(() => sweep());
    };
  }

  function removeFolder(folder) {
    const folderDir = path.join(dir, folder);
    if (!fs.existsSync(folderDir)) return true;
    const busy = fileInUse(folderDir);
    if (busy) {
      logger.info?.(`[tools] ${name}: keeping ${folder} for now (${busy} is in use)`);
      return false;
    }
    // Move it out of the way first, so an interrupted delete never leaves a
    // half-emptied folder under a version name.
    let doomed = folderDir;
    if (!folder.startsWith(".trash-")) {
      doomed = path.join(dir, `.trash-${folder}-${crypto.randomBytes(3).toString("hex")}`);
      try {
        fs.renameSync(folderDir, doomed);
      } catch (error) {
        logger.info?.(`[tools] ${name}: keeping ${folder} for now (${error.code || error.message})`);
        return false;
      }
    }
    try {
      fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return true;
    } catch (error) {
      logger.info?.(`[tools] ${name}: ${path.basename(doomed)} will be removed later (${error.code || error.message})`);
      return false;
    }
  }

  // Delete every version folder that is not current, not being installed and
  // not used by a running process, plus leftovers from interrupted installs.
  function sweep() {
    const removed = [];
    const kept = [];
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { removed, kept };
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        if (entry.name.startsWith(`${MANIFEST_NAME}.`) && entry.name.endsWith(".tmp") && !writingManifests.has(entry.name)) {
          try {
            fs.rmSync(path.join(dir, entry.name), { force: true });
          } catch {
            // Next sweep.
          }
        }
        continue;
      }
      if (!entry.isDirectory()) continue;
      const folder = entry.name;
      if (folder === current?.folder || building.has(folder) || leases.has(folder)) {
        kept.push(folder);
        continue;
      }
      (removeFolder(folder) ? removed : kept).push(folder);
    }
    if (removed.length) logger.info?.(`[tools] ${name}: removed old ${removed.join(", ")}`);
    return { removed, kept };
  }

  return {
    name,
    dir,
    manifestPath,
    load,
    install,
    lease,
    sweep,
    getCurrent: () => current,
    leaseCount: (folder) => leases.get(folder) || 0,
  };
}

// The cached version of a binary outside the store (the copy bundled with the
// app), keyed by size and modified time so it is read again only after an app
// update changes the file.
async function cachedVersionOf(filePath, { cacheFile, versionOf, logger = console }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const signature = `${stat.size}:${Math.round(stat.mtimeMs)}`;
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(cacheFile, "utf8")) || {};
  } catch {
    cache = {};
  }
  const key = path.resolve(filePath);
  if (cache[key]?.signature === signature && cache[key].version) return cache[key].version;
  const version = await versionOf(filePath);
  if (version) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      cache[key] = { signature, version };
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
    } catch (error) {
      logger.warn?.(`[tools] could not cache the version of ${filePath}: ${error.message}`);
    }
  }
  return version;
}

// One tool as the app runs it: the newest of the store's current version and
// the copies outside the store (bundled with the app, or left by an earlier
// version of the app). Every process the app starts takes a lease, so the
// folder it runs from stays on disk until it exits.
async function createManagedTool({
  name,
  mainFile,
  rootDir,
  bundledPath,
  extraPaths = [],
  updatable = true,
  versionOf,
  logger = console,
  retryDelayMs,
}) {
  const store = updatable ? createToolStore({ rootDir, name, mainFile, logger, retryDelayMs }) : null;
  const cacheFile = path.join(rootDir, "outside-versions.json");
  let active = null;

  // Versions are only read (by running the tool once, then cached) when
  // there is something to compare, so a fresh install starts without it.
  async function outsideCandidates(hasStored) {
    const seen = new Set();
    const found = [];
    for (const candidate of [bundledPath, ...extraPaths]) {
      if (!candidate || !path.isAbsolute(candidate) || seen.has(path.resolve(candidate))) continue;
      seen.add(path.resolve(candidate));
      if (!fs.existsSync(candidate)) continue;
      found.push({ version: null, path: candidate, dir: path.dirname(candidate), folder: null, source: candidate === bundledPath ? "bundled" : "earlier copy" });
    }
    if (store && (hasStored || found.length > 1)) {
      for (const candidate of found) {
        candidate.version = await cachedVersionOf(candidate.path, { cacheFile, versionOf, logger });
      }
    }
    return found;
  }

  function fromStore(entry) {
    return entry && { version: entry.version, path: entry.path, dir: entry.dir, folder: entry.folder, source: "store" };
  }

  async function init() {
    const stored = fromStore(store?.load());
    const outside = await outsideCandidates(Boolean(stored));
    // The store wins ties and unknown versions: it was verified when installed.
    let best = stored;
    for (const candidate of outside) {
      if (!best) {
        best = candidate;
      } else if (candidate.version && best.version && compareToolVersions(candidate.version, best.version) > 0) {
        best = candidate;
      } else if (best.source !== "store" && candidate.version && !best.version) {
        best = candidate;
      }
    }
    active = best || { version: null, path: bundledPath || mainFile.replace(/\.exe$/i, ""), dir: null, folder: null, source: "system" };
    logger.info?.(`[tools] ${name}: running ${active.version || "unknown version"} from ${active.source} (${active.path})`);
    store?.sweep();
    return active;
  }

  // Take the current version for one process; call release when it exits.
  function lease() {
    const taken = active;
    const release = store && taken.source === "store" ? store.lease(taken.folder) : () => {};
    return { ...taken, release };
  }

  // The running version, read once (and cached) when it was not needed at
  // start, for example before the first update check on a fresh install.
  async function version() {
    if (active && !active.version && active.source !== "system") {
      const read = store ? await cachedVersionOf(active.path, { cacheFile, versionOf, logger }) : await versionOf(active.path);
      if (read && active.version === null) active = { ...active, version: read };
    }
    return active?.version || null;
  }

  async function install(options) {
    if (!store) throw new Error(`${name} is not managed by the app`);
    const { current } = await store.install(options);
    active = fromStore(current);
    store.sweep();
    return active;
  }

  return {
    name,
    store,
    init,
    lease,
    install,
    get: () => active,
    version,
    sweep: () => store?.sweep() || { removed: [], kept: [] },
    get canUpdate() {
      return Boolean(store);
    },
  };
}

module.exports = { createToolStore, createManagedTool, cachedVersionOf, compareToolVersions, fileInUse, folderNameFor, retryFs };
