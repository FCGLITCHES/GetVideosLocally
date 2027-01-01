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
const MANIFEST = JSON.parse(fs.readFileSync(path.join(EXTENSION, "manifest.json"), "utf8"));
const { firefoxManifest } = require("../scripts/build-extension.js");
const KEY = "ab".repeat(32);
const PAGE = "https://videos.example/watch?v=1";

function event() {
  const listeners = [];
  return { addListener: (listener) => listeners.push(listener), listeners };
}

// `app(request)` answers one request as the app would, or throws when the
// app is closed.
const ALL_SITES = ["https://*/*", "http://*/*"];

// `access` is how the browser's "allow on all sites?" question gets answered:
// "allow", "deny", or "no-question" when the browser refuses to show it.
// `firefox` runs the worker as Firefox does: its pages live at moz-extension://.
// `setupPage` is how the extension's setup page answers a message: an answer, or "closed".
function startWorker({ storage = {}, app, access = "deny", allowed = [], cookies = [], firefox = false, setupPage = { ok: true } }) {
  const opened = [];
  const framed = [];
  const posts = [];
  const cookiePosts = [];
  const questions = [];
  const dataQuestions = [];
  const badges = [];
  const titles = [];
  const alarms = new Set();
  const store = { ...storage };
  const granted = new Set(allowed);
  const permissionEvents = { onAdded: event(), onRemoved: event() };
  const chrome = {
    i18n: { getMessage: (name) => name },
    storage: {
      local: {
        get: async (defaults) => ({ ...defaults, ...store }),
        set: async (values) => {
          Object.assign(store, values);
          for (const listener of chrome.storage.onChanged.listeners) listener({}, "local");
        },
      },
      onChanged: event(),
    },
    tabs: {
      query: async () => [{ id: 7, url: PAGE }],
      update: async (_id, { url }) => { opened.push(url); },
      create: async ({ url }) => { opened.push(url); },
      sendMessage: async (id, message) => {
        if (setupPage === "closed") throw new Error("Could not establish connection. Receiving end does not exist.");
        framed.push({ id, ...message });
        return setupPage;
      },
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async ({ text }) => { if (text) badges.push(text); },
      setTitle: async ({ title }) => { titles.push(title); },
    },
    commands: { onCommand: event() },
    permissions: {
      // Kinds of data (Firefox) are kept next to the sites, as "data:<kind>".
      contains: async ({ origins = [], data_collection: kinds = [] }) => kinds.every((kind) => granted.has(`data:${kind}`)) &&
        (ALL_SITES.every((origin) => granted.has(origin)) || origins.every((origin) => granted.has(origin))),
      remove: async ({ origins = [], data_collection: kinds = [] }) => {
        for (const origin of origins) granted.delete(origin);
        for (const kind of kinds) granted.delete(`data:${kind}`);
        for (const listener of permissionEvents.onRemoved.listeners) listener({ origins, data_collection: kinds });
        return true;
      },
      request: async ({ origins, data_collection: kinds }) => {
        questions.push([...origins]);
        dataQuestions.push(kinds ? [...kinds] : null);
        if (access === "no-question") throw new Error("This function must be called during a user gesture");
        if (access !== "allow") return false;
        for (const origin of origins) granted.add(origin);
        for (const kind of kinds || []) granted.add(`data:${kind}`);
        for (const listener of permissionEvents.onAdded.listeners) listener({ origins });
        return true;
      },
      ...permissionEvents,
    },
    cookies: { getAll: async ({ domain }) => cookies.filter((cookie) => cookie.domain.endsWith(domain)), onChanged: event() },
    alarms: {
      create: (name) => { alarms.add(name); },
      clear: async (name) => alarms.delete(name),
      onAlarm: event(),
    },
    contextMenus: { removeAll: (done) => done(), create: () => {}, onClicked: event() },
    runtime: {
      id: "extension-id",
      getURL: (file) => (firefox ? `moz-extension://0f3d2c1b/${file}` : file),
      // Only the Firefox build lists kinds of data in its manifest.
      getManifest: () => (firefox ? firefoxManifest(MANIFEST) : MANIFEST),
      onInstalled: event(), onStartup: event(),
      onMessage: event(),
      onConnect: event(),
    },
  };
  const fetch = async (address, options = {}) => {
    const url = new URL(address);
    const request = {
      path: url.pathname,
      port: Number(url.port),
      nonce: url.searchParams.get("nonce"),
      key: (options.headers?.Authorization || "").replace(/^Bearer /, "") || null,
      body: options.body ? JSON.parse(options.body) : null,
    };
    if (request.path === "/extension/download") posts.push(request.body);
    if (request.path === "/extension/cookies") cookiePosts.push(request.body);
    const { status = 200, data = {} } = await app(request);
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
    // Short waits pass at once, so the tests do not sit through real seconds.
    // Long ones (giving up on an unanswered question) keep their length.
    setTimeout: (callback, ms) => (ms > 5000 ? setTimeout(callback, ms).unref() : setImmediate(callback)),
    console,
  };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  for (const file of ["common.js", "background.js"]) {
    vm.runInContext(fs.readFileSync(path.join(EXTENSION, file), "utf8"), sandbox, { filename: file });
  }
  // `tab` is the page that asks, when it is a tab and not the popup.
  const send = (message, tab) => new Promise((resolve) => {
    // The answer comes from the worker's own context; copy it into this one.
    chrome.runtime.onMessage.listeners[0](message, { id: "extension-id", ...(tab ? { tab } : {}) }, (answer) => resolve(JSON.parse(JSON.stringify(answer))));
  });
  // A right-click on a link, as the browser reports it.
  const rightClick = (linkUrl) => chrome.contextMenus.onClicked.listeners[0]({ linkUrl, pageUrl: "https://videos.example/" });
  // A popup that opens, and closes when the returned function is called.
  const openPopup = () => {
    const port = { onDisconnect: event() };
    chrome.runtime.onConnect.listeners[0](port);
    return () => port.onDisconnect.listeners.forEach((listener) => listener(port));
  };
  // The keyboard shortcut, pressed on a page.
  const shortcut = (command, url = PAGE) => chrome.commands.onCommand.listeners[0](command, { id: 7, url });
  // An alarm going off, as when the browser wakes the worker up.
  const alarm = (name) => chrome.alarms.onAlarm.listeners[0]({ name });
  // What the worker has saved, copied out of its own context.
  const saved = () => JSON.parse(JSON.stringify(store));
  // The person takes a permission back in the browser's own settings.
  const takeBack = (permissions) => chrome.permissions.remove(permissions);
  // The browser has just updated the extension.
  const update = () => chrome.runtime.onInstalled.listeners[0]({ reason: "update" });
  return { send, rightClick, shortcut, alarm, alarms, openPopup, takeBack, update, dataQuestions, opened, framed, posts, cookiePosts, questions, badges, titles, store, saved };
}

const SIGN_IN = [{ domain: ".videos.example", path: "/", name: "session", value: "abc", secure: true }];
// The app as it answers a browser it knows.
const knownApp = (request) => (request.path === "/extension/hello" ? hello(request) : { data: { ok: true, status: "saved", site: "videos.example" } });

// What the app's /extension/hello says for a browser it knows. `features`
// is what a newer app adds; an older app sends none.
function hello(request, { connected = true, features } = {}) {
  const keyHash = crypto.createHash("sha256").update(String(request.key)).digest("hex");
  const known = connected && request.key === KEY;
  return {
    data: {
      app: "GetVideosLocally",
      ...(features ? { features } : {}),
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
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, opened: true, queued: true });
  assert.deepEqual(worker.opened, ["getvideoslocally://open"]);
  await until(() => worker.badges.includes("✓"));
  assert.deepEqual(worker.posts, [{ url: PAGE, kind: "video" }, { url: PAGE, kind: "video" }]);
  // The link itself was never put in a getvideoslocally:// address.
  assert.deepEqual(worker.opened, ["getvideoslocally://open"]);
  // Nothing is left waiting, and nothing keeps looking for the app.
  await until(() => worker.saved().queue.length === 0 && !worker.alarms.has("flush"));
});

// An app that stays closed until `open()` is called, then knows this browser.
function closedApp({ features } = {}) {
  let isOpen = false;
  const app = (request) => {
    if (!isOpen) throw new TypeError("Failed to fetch");
    if (request.path === "/extension/hello") return hello(request, { features });
    return { data: { ok: true } };
  };
  return { app, open: () => { isOpen = true; } };
}

test("links sent while the app is closed wait, and all go once it opens", async () => {
  const { app, open } = closedApp();
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app });
  const second = "https://clips.example/watch/2";
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, opened: true, queued: true });
  assert.deepEqual(await worker.send({ type: "send", url: second, kind: "audio" }), { ok: true, opened: true, queued: true });
  // The same link twice is kept once.
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  assert.deepEqual(worker.saved().queue.map((item) => [item.url, item.kind]), [[second, "audio"], [PAGE, "video"]]);
  // Only the first waiting link asked the browser to open the app.
  assert.deepEqual(worker.opened, ["getvideoslocally://open"]);
  assert.equal((await worker.send({ type: "status" })).queued, 2);
  assert.ok(worker.badges.includes("2"));
  assert.ok(worker.alarms.has("flush"));

  // Much later the app opens; the alarm that wakes the worker sends them.
  await until(() => worker.posts.length === 0);
  open();
  worker.alarm("flush");
  await until(() => worker.posts.length === 2);
  assert.deepEqual(worker.posts, [{ url: second, kind: "audio" }, { url: PAGE, kind: "video" }]);
  await until(() => worker.saved().queue.length === 0 && !worker.alarms.has("flush"));
});

test("waiting links can be cleared, and old ones are dropped", async () => {
  const { app, open } = closedApp();
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app });
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  assert.deepEqual(await worker.send({ type: "clear-queue" }), { ok: true, queued: 0 });
  assert.deepEqual(worker.saved().queue, []);
  assert.ok(!worker.alarms.has("flush"));

  // A link from eight days ago is not started out of the blue.
  const old = startWorker({
    storage: { key: KEY, port: 9875, queue: [{ url: PAGE, kind: "video", at: Date.now() - 8 * 24 * 60 * 60 * 1000 }] },
    app,
  });
  open();
  assert.deepEqual(await old.send({ type: "refresh" }), { ok: true, queued: 0 });
  assert.deepEqual(old.posts, []);
  assert.deepEqual(old.saved().queue, []);
});

test("an old waiting link leaves storage even while the app stays closed", async () => {
  const { app } = closedApp();
  const fresh = { url: "https://clips.example/watch/2", kind: "video", at: Date.now() };
  const worker = startWorker({
    storage: { key: KEY, port: 9875, queue: [{ url: PAGE, kind: "video", at: Date.now() - 8 * 24 * 60 * 60 * 1000 }, fresh] },
    app,
  });
  assert.deepEqual(await worker.send({ type: "refresh" }), { ok: true, queued: 1 });
  assert.deepEqual(worker.saved().queue, [fresh]);
  assert.equal(worker.badges.at(-1), "1");
});

test("links cleared while others are being sent are not sent", async () => {
  const waiting = ["https://clips.example/watch/1", "https://clips.example/watch/2", "https://clips.example/watch/3"]
    .map((url, index) => ({ url, kind: "video", at: Date.now() - index }));
  let worker;
  let cleared;
  worker = startWorker({
    storage: { key: KEY, port: 9875, queue: waiting },
    app: (request) => {
      if (request.path === "/extension/hello") return hello(request);
      // The popup's Clear is pressed while the first link is on its way.
      if (request.path === "/extension/download" && !cleared) cleared = worker.send({ type: "clear-queue" });
      return { data: { ok: true } };
    },
  });
  await worker.send({ type: "refresh" });
  await cleared;
  assert.deepEqual(worker.posts, [{ url: waiting[0].url, kind: "video" }]);
  assert.deepEqual(worker.saved().queue, []);
});

test("a list cleared while the app is being looked for opens nothing", async () => {
  let worker;
  let cleared;
  worker = startWorker({
    storage: { key: KEY, port: 9875, queue: [{ url: PAGE, kind: "video", at: Date.now() }] },
    app: (request) => {
      // Clear is pressed while the app, which has forgotten this browser, answers.
      if (!cleared) cleared = worker.send({ type: "clear-queue" });
      return hello(request, { connected: false });
    },
  });
  await worker.send({ type: "refresh" });
  await cleared;
  assert.deepEqual(worker.opened, []);
  assert.deepEqual(worker.saved().queue, []);
});

test("a link cleared while its sign-in is being sent is not downloaded", async () => {
  let worker;
  let cleared;
  worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true, syncSites: ["videos.example"], queue: [{ url: PAGE, kind: "video", at: Date.now() }] },
    allowed: ALL_SITES,
    cookies: SIGN_IN,
    app: (request) => {
      if (request.path === "/extension/hello") return hello(request);
      if (request.path === "/extension/cookies" && !cleared) cleared = worker.send({ type: "clear-queue" });
      return { data: { ok: true } };
    },
  });
  await worker.send({ type: "refresh" });
  assert.ok(cleared, "the sign-in was sent first");
  await cleared;
  assert.deepEqual(worker.posts, []);
  assert.deepEqual(worker.saved().queue, []);
});

test("when the app has forgotten this browser, a waiting link is filled in instead", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, queue: [{ url: PAGE, kind: "video", at: Date.now() }] },
    app: (request) => hello(request, { connected: false }),
  });
  await worker.send({ type: "refresh" });
  assert.deepEqual(worker.opened, [`getvideoslocally://download?url=${encodeURIComponent(PAGE)}&kind=video`]);
  assert.deepEqual(worker.saved().queue, []);
});

test("the quality picked in the popup goes with every video, never with audio", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => (request.path === "/extension/hello" ? hello(request, { features: ["quality"] }) : { data: { ok: true } }),
  });
  assert.deepEqual(await worker.send({ type: "set-quality", quality: "720" }), { ok: true, quality: "720" });
  const status = await worker.send({ type: "status" });
  assert.equal(status.quality, "720");
  assert.deepEqual(status.features, ["quality"]);
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  await worker.send({ type: "send", url: PAGE, kind: "audio" });
  worker.rightClick("https://clips.example/watch/2");
  await until(() => worker.posts.length === 3);
  assert.deepEqual(worker.posts, [
    { url: PAGE, kind: "video", quality: "720" },
    { url: PAGE, kind: "audio" },
    { url: "https://clips.example/watch/2", kind: "video", quality: "720" },
  ]);
  // Anything but a known quality means "leave it to the app".
  assert.deepEqual(await worker.send({ type: "set-quality", quality: "9999; rm" }), { ok: true, quality: "" });
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  assert.deepEqual(worker.posts[3], { url: PAGE, kind: "video" });
});

test("a waiting link keeps the quality it was sent with", async () => {
  const { app, open } = closedApp({ features: ["quality"] });
  const worker = startWorker({ storage: { key: KEY, port: 9875, quality: "1080" }, app });
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  await worker.send({ type: "set-quality", quality: "" });
  open();
  worker.alarm("flush");
  await until(() => worker.posts.length === 1);
  assert.deepEqual(worker.posts, [{ url: PAGE, kind: "video", quality: "1080" }]);
});

test("the toolbar button shows how far the app's downloads are, then a tick", async () => {
  const answers = [
    { active: 0, queued: 0, percent: 0 },
    { active: 1, queued: 1, percent: 12.7 },
    { active: 2, queued: 0, percent: 64 },
    { active: 0, queued: 1, percent: 0 },
    { active: 1, queued: 0, percent: 100 },
  ];
  let asked = 0;
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => {
      if (request.path === "/extension/hello") return hello(request, { features: ["quality", "progress"] });
      if (request.path === "/extension/progress") {
        asked += 1;
        return { data: answers.shift() || { active: 0, queued: 0, percent: 0 } };
      }
      return { data: { ok: true } };
    },
  });
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  await until(() => worker.badges.filter((text) => text === "✓").length === 2);
  assert.deepEqual(worker.badges.filter((text) => text !== "✓"), ["12%", "64%", "…", "100%"]);
  assert.equal(worker.titles.at(-1), "actionTitle");
  assert.ok(worker.titles.includes("actionTitle · 64%"));
  // It stops asking once nothing is downloading, and stops waking the worker.
  await until(() => worker.saved().watching === false && !worker.alarms.has("progress"));
  const askedWhenDone = asked;
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked, askedWhenDone);
});

test("an app too old to report progress is never asked for it", async () => {
  let asked = 0;
  const worker = startWorker({
    storage: { key: KEY, port: 9875 },
    app: (request) => {
      if (request.path === "/extension/progress") asked += 1;
      return request.path === "/extension/hello" ? hello(request) : { data: { ok: true } };
    },
  });
  await worker.send({ type: "send", url: PAGE, kind: "video" });
  await worker.send({ type: "refresh" });
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked, 0);
  assert.deepEqual((await worker.send({ type: "status" })).features, []);
});

test("the keyboard shortcut downloads the page in view", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875, syncAsked: true }, app: knownApp });
  worker.shortcut("download-video");
  worker.shortcut("download-audio", "https://clips.example/watch/2");
  await until(() => worker.posts.length === 2);
  assert.deepEqual(worker.posts.map((post) => [post.url, post.kind]).sort(), [["https://clips.example/watch/2", "audio"], [PAGE, "video"]].sort());
  // A browser page has nothing to download: a "!" and no link.
  worker.shortcut("download-video", "chrome://extensions/");
  await until(() => worker.badges.includes("!"));
  assert.equal(worker.posts.length, 2);
  assert.deepEqual(worker.questions, []);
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

test("the first right-click asks once for sign-ins on every site, then keeps that site up to date", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app: knownApp, access: "allow", cookies: SIGN_IN });
  await until(() => worker.store.key === KEY && worker.questions.length === 0);
  worker.rightClick(PAGE);
  await until(() => worker.posts.length === 1);
  assert.deepEqual(worker.questions, [ALL_SITES]);
  assert.equal(worker.store.syncAsked, true);
  assert.equal(worker.store.syncAll, true);
  // The sign-in went before the link, so the download uses it.
  assert.equal(worker.cookiePosts.length, 1);
  assert.equal(worker.cookiePosts[0].url, "https://videos.example/");
  assert.deepEqual(worker.cookiePosts[0].cookies.map((cookie) => cookie.name), ["session"]);
  assert.deepEqual(worker.saved().syncSites, ["videos.example"]);

  // The next download does not ask again.
  worker.rightClick(PAGE);
  await until(() => worker.posts.length === 2);
  assert.equal(worker.questions.length, 1);
});

test("saying no is remembered: the download goes ahead and no sign-in is sent", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app: knownApp, access: "deny", cookies: SIGN_IN });
  worker.rightClick(PAGE);
  await until(() => worker.posts.length === 1);
  worker.rightClick(PAGE);
  await until(() => worker.posts.length === 2);
  assert.equal(worker.questions.length, 1);
  assert.equal(worker.store.syncAll, false);
  assert.deepEqual(worker.cookiePosts, []);
});

test("when the browser will not show the question from a right-click, the download still goes and the popup can ask later", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app: knownApp, access: "no-question", cookies: SIGN_IN });
  worker.rightClick(PAGE);
  await until(() => worker.posts.length === 1);
  assert.notEqual(worker.store.syncAsked, true);
  assert.equal((await worker.send({ type: "status" })).syncAsked, false);
});

test("a browser that is not connected is not asked about sign-ins", async () => {
  const worker = startWorker({ app: () => { throw new TypeError("Failed to fetch"); }, access: "allow" });
  worker.rightClick(PAGE);
  await until(() => worker.opened.length === 1);
  assert.deepEqual(worker.questions, []);
});

test("the popup's first download waits for the answer to the sign-in question", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app: knownApp, allowed: ALL_SITES, cookies: SIGN_IN });
  worker.openPopup();
  const sending = worker.send({ type: "send", url: PAGE, kind: "video", afterAccess: true });
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(worker.posts, []);
  assert.deepEqual(await worker.send({ type: "sync-all", granted: true }), { ok: true, syncAll: true });
  assert.deepEqual(await sending, { ok: true, sent: true });
  assert.equal(worker.cookiePosts.length, 1);
  const status = await worker.send({ type: "status" });
  assert.equal(status.syncAll, true);
  assert.equal(status.syncAsked, true);
});

test("a popup that closes without an answer does not hold the download back", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app: knownApp });
  const closePopup = worker.openPopup();
  const sending = worker.send({ type: "send", url: PAGE, kind: "video", afterAccess: true });
  closePopup();
  assert.deepEqual(await sending, { ok: true, sent: true });
  assert.deepEqual(worker.cookiePosts, []);
});

test("with every site allowed, a site that was turned off is not sent", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true, syncSites: ["videos.example"] },
    app: knownApp,
    allowed: ALL_SITES,
    cookies: SIGN_IN,
  });
  assert.deepEqual(await worker.send({ type: "set-sync", domain: "videos.example", enabled: false }), { ok: true });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, sent: true });
  assert.deepEqual(worker.cookiePosts, []);
  // Turning it back on sends it again.
  assert.equal((await worker.send({ type: "set-sync", domain: "videos.example", enabled: true })).ok, true);
  assert.equal(worker.cookiePosts.length, 1);
  assert.deepEqual(worker.saved().syncOff, []);
});

test("a site with no sign-in yet still joins the list, so signing in later is sent", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true },
    app: knownApp,
    allowed: ALL_SITES,
  });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, sent: true });
  assert.deepEqual(worker.cookiePosts, []);
  assert.deepEqual(worker.saved().syncSites, ["videos.example"]);
});

test("two downloads at once both keep their site on the list", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true },
    app: knownApp,
    allowed: ALL_SITES,
  });
  await Promise.all([
    worker.send({ type: "send", url: PAGE, kind: "video" }),
    worker.send({ type: "send", url: "https://clips.example/watch/2", kind: "video" }),
  ]);
  assert.deepEqual(worker.saved().syncSites.sort(), ["clips.example", "videos.example"]);
});

// A port nothing listens on: some browsers take a second or more to give up on it.
const never = () => new Promise(() => {});

test("the app is found on a later port without waiting for the dead ports before it", async () => {
  const worker = startWorker({
    storage: { key: KEY },
    app: (request) => (request.port === 9878 ? knownApp(request) : never()),
  });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, sent: true });
  assert.equal(worker.saved().port, 9878);
});

test("a browser that never connected sees a running app at once, whatever the other ports do", async () => {
  const worker = startWorker({
    app: (request) => (request.port === 9876 ? hello(request, { connected: false }) : never()),
  });
  const status = await worker.send({ type: "status" });
  assert.equal(status.running, true);
  assert.equal(status.connected, false);
});

test("a connected app wins over another copy that answers on an earlier port", async () => {
  const worker = startWorker({
    storage: { key: KEY },
    app: (request) => (request.path !== "/extension/hello" ? { data: { ok: true, status: "saved" } } : hello(request, { connected: request.port === 9877 })),
  });
  const status = await worker.send({ type: "status" });
  assert.equal(status.connected, true);
  assert.equal(worker.saved().port, 9877);
});

test("a copy that does not know this browser still counts as running, on the first port that answered", async () => {
  const worker = startWorker({
    storage: { key: KEY },
    app: (request) => {
      if (![9876, 9879].includes(request.port)) throw new TypeError("Failed to fetch");
      return hello(request, { connected: false });
    },
  });
  const status = await worker.send({ type: "status" });
  assert.deepEqual([status.running, status.connected], [true, false]);
});

// The app as it answers while a browser is being connected: it accepts the new key.
function acceptingApp(request) {
  if (request.path !== "/extension/hello") return { data: { ok: true } };
  const keyHash = crypto.createHash("sha256").update(String(request.key)).digest("hex");
  return {
    data: {
      app: "GetVideosLocally",
      connected: Boolean(request.key),
      proof: request.key ? crypto.createHmac("sha256", Buffer.from(keyHash, "hex")).update(request.nonce).digest("hex") : undefined,
    },
  };
}

test("Firefox: connecting opens the app's link in a frame of the setup page, which stays in place", async () => {
  const worker = startWorker({ firefox: true, app: acceptingApp });
  assert.deepEqual(await worker.send({ type: "connect" }, { id: 12 }), { ok: true });
  assert.equal(worker.framed.length, 1);
  assert.equal(worker.framed[0].id, 12);
  assert.equal(worker.framed[0].type, "open-app-link");
  assert.match(worker.framed[0].link, /^getvideoslocally:\/\/connect\?key=[0-9a-f]{64}&browser=/);
  assert.deepEqual(worker.opened, []);
  assert.equal(worker.saved().key.length, 64);
});

test("Firefox: when the setup page does not answer, connecting falls back to the tab itself", async () => {
  const worker = startWorker({ firefox: true, setupPage: "closed", app: acceptingApp });
  assert.deepEqual(await worker.send({ type: "connect" }, { id: 12 }), { ok: true });
  assert.equal(worker.opened.length, 1);
  assert.match(worker.opened[0], /^getvideoslocally:\/\/connect\?key=/);
});

test("other browsers connect by sending the setup page's tab to the app's link", async () => {
  const worker = startWorker({ app: acceptingApp });
  assert.deepEqual(await worker.send({ type: "connect" }, { id: 12 }), { ok: true });
  assert.deepEqual(worker.framed, []);
  assert.match(worker.opened[0], /^getvideoslocally:\/\/connect\?key=/);
});

test("Firefox: a browser that never connected gets the setup page, and the page in view is left alone", async () => {
  const worker = startWorker({ firefox: true, app: () => { throw new TypeError("NetworkError"); } });
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, opened: true, setup: true });
  assert.deepEqual(worker.opened, ["moz-extension://0f3d2c1b/welcome.html#connect"]);
  assert.deepEqual(worker.posts, []);
});

test("Firefox: a browser that connected before still opens the closed app and keeps the link", async () => {
  const worker = startWorker({ firefox: true, storage: { key: KEY, port: 9875 }, app: () => { throw new TypeError("NetworkError"); } });
  const answer = await worker.send({ type: "send", url: PAGE, kind: "video" });
  assert.equal(answer.queued, true);
  assert.deepEqual(worker.opened, ["getvideoslocally://open"]);
});

test("Firefox: the sign-in question also names the kind of data, and other browsers are asked for sites only", async () => {
  const firefox = startWorker({ firefox: true, storage: { key: KEY, port: 9875 }, app: knownApp, access: "allow", cookies: SIGN_IN });
  firefox.rightClick(PAGE);
  await until(() => firefox.cookiePosts.length === 1);
  assert.deepEqual(firefox.dataQuestions, [["authenticationInfo"]]);
  assert.equal(firefox.saved().syncAll, true);

  const other = startWorker({ storage: { key: KEY, port: 9875 }, app: knownApp, access: "allow", cookies: SIGN_IN });
  other.rightClick(PAGE);
  await until(() => other.cookiePosts.length === 1);
  assert.deepEqual(other.dataQuestions, [null]);
});

test("Firefox: when sign-in details are taken back in the browser, no sign-in is sent any more", async () => {
  const worker = startWorker({ firefox: true, storage: { key: KEY, port: 9875 }, app: knownApp, access: "allow", cookies: SIGN_IN });
  worker.rightClick(PAGE);
  await until(() => worker.cookiePosts.length === 1);
  await worker.takeBack({ data_collection: ["authenticationInfo"] });
  await until(() => worker.saved().syncAll === false);
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, sent: true });
  assert.equal(worker.cookiePosts.length, 1);
  assert.equal(worker.posts.length, 2);
});

test("the setup page only opens links to the app in its frame", () => {
  const page = fs.readFileSync(path.join(EXTENSION, "welcome.js"), "utf8");
  assert.match(page, /message\?\.type !== "open-app-link"/);
  assert.match(page, /startsWith\("getvideoslocally:\/\/"\)/);
});

test("the popup shows the extension's own version", () => {
  const popup = fs.readFileSync(path.join(EXTENSION, "popup.js"), "utf8");
  const page = fs.readFileSync(path.join(EXTENSION, "popup.html"), "utf8");
  assert.match(page, /id="download"/);
  assert.match(popup, /\$\("download"\)\.title = .*`v\$\{chrome\.runtime\.getManifest\(\)\.version\}`/);
});

// An app that keeps sites on a shared hosting address apart (3.3.3 and later).
const newApp = (request) => (request.path === "/extension/hello"
  ? hello(request, { features: ["quality", "progress", "shared-hosts"] })
  : { data: { ok: true, status: "saved", site: "mine.github.io" } });
const SHARED = [
  { domain: "mine.github.io", path: "/", name: "session", value: "mine", secure: true },
  { domain: "other.github.io", path: "/", name: "session", value: "theirs", secure: true },
];

test("on a shared hosting address, only the site being downloaded from sends its sign-in", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true },
    app: newApp,
    allowed: ALL_SITES,
    cookies: SHARED,
  });
  assert.deepEqual(await worker.send({ type: "send", url: "https://mine.github.io/video", kind: "video" }), { ok: true, sent: true });
  assert.equal(worker.cookiePosts.length, 1);
  assert.equal(worker.cookiePosts[0].url, "https://mine.github.io/");
  assert.deepEqual(worker.cookiePosts[0].cookies.map((cookie) => cookie.value), ["mine"]);
  assert.deepEqual(worker.saved().syncSites, ["mine.github.io"]);
});

test("an app too old to keep such sites apart gets the link, but no sign-in for them", async () => {
  // It would file mine.github.io under github.io and drop what it saved for other.github.io.
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true },
    app: knownApp,
    allowed: ALL_SITES,
    cookies: [...SHARED, ...SIGN_IN],
  });
  assert.deepEqual(await worker.send({ type: "send", url: "https://mine.github.io/video", kind: "video" }), { ok: true, sent: true });
  assert.deepEqual(worker.cookiePosts, []);
  // Any other site is sent as before.
  assert.deepEqual(await worker.send({ type: "send", url: PAGE, kind: "video" }), { ok: true, sent: true });
  assert.deepEqual(worker.cookiePosts.map((post) => post.url), ["https://videos.example/"]);
});

test("a whole shared address saved by an older version is never sent, and leaves the list on update", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true, syncSites: ["github.io", "videos.example"] },
    app: newApp,
    allowed: ALL_SITES,
    cookies: SHARED,
  });
  assert.equal((await worker.send({ type: "set-sync", domain: "github.io", enabled: true })).ok, false);
  assert.deepEqual(worker.cookiePosts, []);
  worker.update();
  await until(() => !worker.saved().syncSites.includes("github.io"));
  assert.deepEqual(worker.saved().syncSites, ["videos.example"]);
});

test("a shared address turned off before the update stays off for its sites, until one is turned on", async () => {
  const worker = startWorker({
    storage: { key: KEY, port: 9875, syncAll: true, syncAsked: true, syncOff: ["github.io"] },
    app: newApp,
    allowed: ALL_SITES,
    cookies: SHARED,
  });
  worker.update();
  assert.deepEqual(await worker.send({ type: "send", url: "https://mine.github.io/video", kind: "video" }), { ok: true, sent: true });
  assert.deepEqual(worker.cookiePosts, []);
  assert.deepEqual(worker.saved().syncOff, ["github.io"]);
  assert.deepEqual(worker.saved().syncSites || [], []);

  // Turned on by the person, in the popup: that one site is sent, the other still is not.
  assert.equal((await worker.send({ type: "set-sync", domain: "mine.github.io", enabled: true })).ok, true);
  assert.deepEqual(worker.cookiePosts.map((post) => post.cookies.map((cookie) => cookie.value)), [["mine"]]);
  assert.deepEqual(await worker.send({ type: "send", url: "https://other.github.io/video", kind: "video" }), { ok: true, sent: true });
  assert.equal(worker.cookiePosts.length, 1);
});

// An app from 3.4 on: it says how Smart download is set and takes changes to it.
function smartApp(choices = { smart: true, format: "mp4", quality: "1080" }) {
  const changes = [];
  const app = (request) => {
    if (request.path === "/extension/choices") {
      changes.push(request.body);
      Object.assign(choices, request.body);
      return { data: { ok: true, choices: { ...choices } } };
    }
    if (request.path !== "/extension/hello") return { data: { ok: true } };
    const answer = hello(request, { features: ["quality", "choices"] });
    if (answer.data.connected) answer.data.choices = { ...choices };
    return answer;
  };
  return { app, changes };
}

test("the popup hears how Smart download is set and can switch it", async () => {
  const { app, changes } = smartApp();
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app });
  assert.deepEqual((await worker.send({ type: "status" })).choices, { smart: true, format: "mp4", quality: "1080" });
  assert.deepEqual(await worker.send({ type: "set-smart", smart: false }), { ok: true, choices: { smart: false, format: "mp4", quality: "1080" } });
  assert.deepEqual(changes, [{ smart: false }]);
  assert.equal(worker.saved().choices.smart, false);
});

test("a file type picked in the popup goes with that link; a right-click leaves it to the app", async () => {
  const worker = startWorker({ storage: { key: KEY, port: 9875 }, app: smartApp().app });
  await worker.send({ type: "send", url: PAGE, kind: "video", pick: { format: "mkv", quality: "1440" } });
  await worker.send({ type: "send", url: PAGE, kind: "video", pick: { format: "mp3", quality: "320" } });
  await worker.send({ type: "send", url: PAGE, kind: "video", pick: { format: "exe", quality: "1" } });
  worker.rightClick("https://clips.example/watch/2");
  await until(() => worker.posts.length === 4);
  assert.deepEqual(worker.posts, [
    { url: PAGE, kind: "video", format: "mkv", quality: "1440" },
    { url: PAGE, kind: "audio", format: "mp3", quality: "320" },
    { url: PAGE, kind: "video" },
    { url: "https://clips.example/watch/2", kind: "video" },
  ]);
});

test("a picked file type waits with its link while the app is closed", async () => {
  const { app } = smartApp();
  let closed = true;
  const worker = startWorker({
    storage: { key: KEY, port: 9875, features: ["quality", "choices"] },
    app: (request) => { if (closed) throw new Error("closed"); return app(request); },
  });
  await worker.send({ type: "send", url: PAGE, kind: "video", pick: { format: "webm", quality: "highest" } });
  closed = false;
  worker.alarm("flush");
  await until(() => worker.posts.length === 1);
  assert.deepEqual(worker.posts, [{ url: PAGE, kind: "video", format: "webm", quality: "highest" }]);
});

test("a quality picked before 1.3 moves to the app once", async () => {
  const { app, changes } = smartApp({ smart: true, format: "mp4", quality: "highest" });
  const worker = startWorker({ storage: { key: KEY, port: 9875, quality: "720" }, app });
  assert.equal((await worker.send({ type: "status" })).choices.quality, "720");
  await worker.send({ type: "status" });
  assert.deepEqual(changes, [{ quality: "720" }]);
});

// Runs page-video.js against a small pretend page.
function lookAt(address, { title = "", metas = {}, video = null, ld = null, links = [], posts = [], frames = [] } = {}) {
  const location = new URL(address);
  const element = video && {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 360 }), offsetWidth: 640, offsetHeight: 360, readyState: 0, ...video,
  };
  const document = {
    title, readyState: "complete",
    querySelector: (selector) => {
      const name = /meta\[property="([^"]+)"/.exec(selector)?.[1];
      return name && metas[name] ? { content: metas[name] } : null;
    },
    querySelectorAll: (selector) => {
      if (selector === "video") return element ? [element] : [];
      if (selector === "a[href]") return links;
      if (selector === "iframe") return frames;
      if (selector.startsWith("article")) return posts;
      return selector.startsWith("script") && ld ? [{ textContent: JSON.stringify(ld) }] : [];
    },
  };
  const source = fs.readFileSync(path.join(EXTENSION, "page-video.js"), "utf8");
  return { ...vm.runInNewContext(source, { document, location, URL, innerWidth: 1280, innerHeight: 800 }) };
}

test("the video on a page is found with its title, picture and length", () => {
  // YouTube changes page without new tags, so only the address counts there.
  assert.deepEqual(lookAt("https://www.youtube.com/watch?v=aqz-KE-bpKQ", {
    title: "(3) Big Buck Bunny - YouTube", video: { duration: 634.6 }, metas: { "og:image": "https://i.ytimg.com/vi/old/hq.jpg" },
  }), { found: true, loaded: true, title: "Big Buck Bunny", picture: "https://i.ytimg.com/vi/aqz-KE-bpKQ/mqdefault.jpg", duration: 635 });
  assert.equal(lookAt("https://www.youtube.com/", { video: {} }).found, false);

  const talk = lookAt("https://talks.example/talk/1", { title: "Talk | Talks", ld: { "@graph": [{ "@type": "VideoObject", name: "A talk", thumbnailUrl: ["/t.jpg"], duration: "PT1H2M3S" }] } });
  assert.deepEqual([talk.title, talk.picture, talk.duration], ["A talk", "https://talks.example/t.jpg", 3723]);

  // Tags left behind by the page before this one are not this video's.
  const moved = lookAt("https://clips.example/v/2", { title: "Second", video: { duration: 5 }, metas: { "og:url": "https://clips.example/v/1", "og:title": "First", "og:image": "https://clips.example/1.jpg" } });
  assert.deepEqual([moved.title, moved.picture], ["Second", ""]);

  // Plain "YouTube" is the page before the title of the video is there.
  assert.equal(lookAt("https://www.youtube.com/watch?v=aqz-KE-bpKQ", { title: "YouTube" }).title, "");

  // A feed's address names no video, and an article has none.
  assert.equal(lookAt("https://social.example/home", { video: {} }).found, false);
  assert.equal(lookAt("https://news.example/story", { title: "Story", metas: { "og:type": "article", "og:image": "https://news.example/1.jpg" } }).found, false);
});

test("a page with several videos answers with a list, each with its own address", () => {
  const box = (top) => ({ getBoundingClientRect: () => ({ left: 0, top, right: 320, bottom: top + 180 }), offsetWidth: 320, offsetHeight: 180 });
  const link = (href, { top = 0, image = "", time = "", title = "", wide = true } = {}) => ({
    ...box(top), ...(wide ? {} : { offsetHeight: 20 }), href, title, textContent: time || title, children: [], closest: () => null, getAttribute: () => null,
    querySelector: (selector) => (/img/.test(selector) && image ? { src: image, alt: "" } : null),
    querySelectorAll: (selector) => (selector === "img" && image ? [{ src: image, offsetWidth: 320 }] : []),
  });

  // A channel: a picture link and a title link per video, and links that are no video.
  const channel = lookAt("https://www.youtube.com/@someone/videos", { links: [
    link("https://www.youtube.com/watch?v=aqz-KE-bpKQ&list=abc", { image: "https://i.ytimg.com/a.jpg", time: "10:35", top: -900 }),
    link("https://www.youtube.com/watch?v=aqz-KE-bpKQ", { title: "Big Buck Bunny", wide: false }),
    link("https://www.youtube.com/watch?v=eRsGyueVLvQ", { image: "https://i.ytimg.com/b.jpg", time: "14:48", title: "Sintel", top: 100 }),
    link("https://www.youtube.com/@someone/about", { image: "https://i.ytimg.com/c.jpg", title: "About" }),
  ] });
  assert.deepEqual(JSON.parse(JSON.stringify(channel)), { found: true, loaded: true, at: 1, videos: [
    { url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", title: "Big Buck Bunny", picture: "https://i.ytimg.com/vi/aqz-KE-bpKQ/mqdefault.jpg", duration: 635 },
    { url: "https://www.youtube.com/watch?v=eRsGyueVLvQ", title: "Sintel", picture: "https://i.ytimg.com/vi/eRsGyueVLvQ/mqdefault.jpg", duration: 888 },
  ] });

  // An article with players from other sites in it. One alone is the page's own video.
  const frame = (src, title) => ({ ...box(0), offsetHeight: 200, src, title, dataset: {} });
  const article = lookAt("https://news.example/best", { title: "Best", frames: [frame("https://www.youtube.com/embed/aqz-KE-bpKQ?rel=0", "One"), frame("https://player.vimeo.com/video/1084537?h=1", "Two")] });
  assert.deepEqual([...article.videos].map((video) => video.url), ["https://www.youtube.com/watch?v=aqz-KE-bpKQ", "https://vimeo.com/1084537"]);
  assert.equal(lookAt("https://news.example/one", { title: "One", frames: [frame("https://www.youtube.com/embed/aqz-KE-bpKQ", "One")] }).videos, undefined);

  // A feed: only the posts that hold a video, each with the post's address.
  const post = (href, holds) => ({
    ...box(0), getAttribute: () => null,
    querySelector: (selector) => (/shreddit-player|^video$/.test(selector) ? (holds ? { getAttribute: () => "https://pics.example/p.jpg", poster: "", duration: 12 } : null)
      : selector === "a[href] time" ? { closest: () => ({ href }) } : /lang/.test(selector) ? { textContent: `Post ${href.slice(-1)}` } : null),
    querySelectorAll: () => [],
  });
  const feed = lookAt("https://social.example/home", { posts: [post("https://social.example/p/1", true), post("https://social.example/p/2", false), post("https://social.example/p/3", true)] });
  assert.deepEqual([...feed.videos].map((video) => [video.url, video.title, video.duration]), [["https://social.example/p/1", "Post 1", 12], ["https://social.example/p/3", "Post 3", 12]]);
});

test("an older quality pick becomes the popup's own when the app asks each time or saves sound", async () => {
  for (const choices of [{ smart: false, format: "mp4", quality: "highest" }, { smart: true, format: "mp3", quality: "highest" }]) {
    const { app, changes } = smartApp(choices);
    const worker = startWorker({ storage: { key: KEY, port: 9875, quality: "720" }, app });
    await worker.send({ type: "status" });
    const status = await worker.send({ type: "status" });
    assert.deepEqual(changes, []);
    assert.deepEqual({ ...status.picked }, { format: "mp4", quality: "720" });
  }
});
