"use strict";

// Runs the extension's background worker against a pretend browser and a
// pretend app, to check where a link goes in each situation.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const EXTENSION = path.join(__dirname, "..", "browser-extension");
const KEY = "ab".repeat(32);
const PAGE = "https://videos.example/watch?v=1";

function event() {
  const listeners = [];
  return { addListener: (listener) => listeners.push(listener), listeners };
}

// `app(request)` answers one request as the app would, or throws when the
// app is closed.
function startWorker({ storage = {}, app }) {
  const opened = [];
  const posts = [];
  const badges = [];
  const store = { ...storage };
  const chrome = {
    i18n: { getMessage: (name) => name },
    storage: {
      local: {
        get: async (defaults) => ({ ...defaults, ...store }),
        set: async (values) => { Object.assign(store, values); },
      },
    },
    tabs: {
      query: async () => [{ id: 7, url: PAGE }],
      update: async (_id, { url }) => { opened.push(url); },
      create: async ({ url }) => { opened.push(url); },
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async ({ text }) => { if (text) badges.push(text); },
    },
    permissions: { contains: async () => false, remove: async () => true },
    cookies: { getAll: async () => [], onChanged: event() },
    alarms: { create: () => {}, onAlarm: event() },
    contextMenus: { removeAll: (done) => done(), create: () => {}, onClicked: event() },
    runtime: { id: "extension-id", getURL: (file) => file, onInstalled: event(), onStartup: event(), onMessage: event() },
  };
  const fetch = async (address, options = {}) => {
    const url = new URL(address);
    const request = {
      path: url.pathname,
      nonce: url.searchParams.get("nonce"),
      key: (options.headers?.Authorization || "").replace(/^Bearer /, "") || null,
      body: options.body ? JSON.parse(options.body) : null,
    };
    if (request.path === "/extension/download") posts.push(request.body);
    const { status = 200, data = {} } = app(request);
    return { status, json: async () => data };
  };
  const sandbox = {
    chrome,
    fetch,
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    AbortSignal,
    navigator: { userAgent: "", userAgentData: { brands: [{ brand: "Google Chrome" }] } },
    // Waits pass at once, so the tests do not sit through real seconds.
    setTimeout: (callback) => setImmediate(callback),
    console,
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const file of ["common.js", "background.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXTENSION, file), "utf8"), sandbox, { filename: file });
  }
  const send = (message) => new Promise((resolve) => {
    // The answer comes from the worker's own context; copy it into this one.
    chrome.runtime.onMessage.listeners[0](message, { id: "extension-id" }, (answer) => resolve(JSON.parse(JSON.stringify(answer))));
  });
  return { send, opened, posts, badges, store };
}

// What the app's /extension/hello says for a browser it knows.
function hello(request, { connected = true } = {}) {
  const keyHash = crypto.createHash("sha256").update(String(request.key)).digest("hex");
  const known = connected && request.key === KEY;
  return {
    data: {
      app: "GetVideosLocally",
      connected: known,
      proof: known ? crypto.createHmac("sha256", Buffer.from(keyHash, "hex")).update(request.nonce).digest("hex") : undefined,
    },
  };
}

async function until(check) {
  for (let turn = 0; turn < 5000 && !check(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(check(), "the worker never got there");
}

test("a link goes straight to the connected app, without opening anything", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => (request.path === "/extension/hello" ? hello(request) : { data: { ok: true } }),
  });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "audio" }), { ok: true, sent: true });
  assert.deepEqual(worker.posts, [{ url: PAGE, kind: "audio" }]);
  assert.deepEqual(worker.opened, []);
});

test("with the app closed, a connected browser opens it and the download then starts by itself", async () => {
  let helloCalls = 0;
  let downloadCalls = 0;
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => {
      if (request.path === "/extension/hello") {
        helloCalls += 1;
        // Closed for the first rounds of ten ports each, then running.
        if (helloCalls <= 30) throw new TypeError("Failed to fetch");
        return hello(request);
      }
      downloadCalls += 1;
      // Its window is still loading on the first try.
      return downloadCalls === 1 ? { status: 503, data: { error: "The app window is not ready." } } : { data: { ok: true } };
    },
  });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, opened: true });
  assert.deepEqual(worker.opened, ["getvideoslocally://open"]);
  await until(() => worker.badges.includes("✓"));
  assert.deepEqual(worker.posts, [{ url: PAGE, kind: "video" }, { url: PAGE, kind: "video" }]);
  // The link itself was never put in a getvideoslocally:// address.
  assert.deepEqual(worker.opened, ["getvideoslocally://open"]);
});

test("a browser that is not connected opens the app with the link filled in", async () => {
  const worker = startWorker({ app: () => { throw new TypeError("Failed to fetch"); } });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, opened: true });
  assert.deepEqual(worker.opened, [`getvideoslocally://download?url=${encodeURIComponent(PAGE)}&kind=video`]);
  assert.deepEqual(worker.posts, []);
});

test("when the app has forgotten this browser, the link is filled in instead", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => hello(request, { connected: false }),
  });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, opened: true });
  assert.deepEqual(worker.opened, [`getvideoslocally://download?url=${encodeURIComponent(PAGE)}&kind=video`]);
  assert.deepEqual(worker.posts, []);
});

test("a site blocked in the app is reported, not opened", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => (request.path === "/extension/hello" ? hello(request) : { status: 403, data: { error: "This site is blocked in the app." } }),
  });
  const result = await worker.send({ type: "send", url: PAGE, kind: "video" });
  assert.equal(result.reason, "blocked");
  assert.deepEqual(worker.opened, []);
});

test("the popup shows the extension's own version", () => {
  const popup = fs.readFileSync(path.join(EXTENSION, "popup.js"), "utf8");
  const page = fs.readFileSync(path.join(EXTENSION, "popup.html"), "utf8");
  assert.match(page, /id="version"/);
  assert.match(popup, /\$\("version"\)\.textContent = `v\$\{chrome\.runtime\.getManifest\(\)\.version\}`/);
});
