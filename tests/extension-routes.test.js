"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const express = require("express");
const {
  addPairing,
  cleanBrowserChoices,
  createExtensionRouter,
  hashKey,
  listPairings,
  proofFor,
  removePairing,
} = require("../backend/routes/extension-routes");
const { parseCookieRows } = require("../backend/utils/cookie-jar");

const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const KEY = "a".repeat(64);

async function startApp(t, options = {}) {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-ext-"));
  const cookiesPath = path.join(userDataPath, "ytdlp-cookies", "cookies.txt");
  const delivered = [];
  const app = express();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  app.use("/extension", createExtensionRouter({
    port,
    userDataPath,
    cookiesPath,
    appVersion: "9.9.9",
    deliverLink: (link) => {
      delivered.push(link);
      if (options.windowReady === false) return false;
      return options.deliverResult || "started";
    },
    ...(options.getProgress ? { getProgress: options.getProgress } : {}),
    ...(options.onSignInSaved ? { onSignInSaved: options.onSignInSaved } : {}),
    ...(options.getBrowserChoices ? { getBrowserChoices: options.getBrowserChoices, changeBrowserChoices: options.changeBrowserChoices } : {}),
    isBlockedUrl: (url) => url.includes("blocked.example"),
    logger: { info() {}, warn() {} },
  }));
  t.after(() => {
    server.close();
    fs.rmSync(userDataPath, { recursive: true, force: true });
  });

  function request(method, route, { origin = ORIGIN, key, body, host } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request({
        host: "127.0.0.1",
        port,
        method,
        path: `/extension${route}`,
        headers: {
          Host: host || `127.0.0.1:${port}`,
          ...(origin ? { Origin: origin } : {}),
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
      });
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
  return { userDataPath, cookiesPath, delivered, request };
}

test("web pages, other hosts and requests without an origin are refused", async (t) => {
  const { request } = await startApp(t);
  assert.equal((await request("GET", "/hello", { origin: "https://evil.example" })).status, 403);
  // Chrome sends no Origin on an extension's GET: hello only, nothing else.
  assert.equal((await request("GET", "/hello", { origin: null })).status, 200);
  assert.equal((await request("POST", "/download", { origin: null, key: KEY, body: { url: "https://a.example/" } })).status, 403);
  assert.equal((await request("POST", "/cookies", { origin: "https://evil.example", key: KEY, body: {} })).status, 403);
  assert.equal((await request("GET", "/hello", { host: "attacker.example:80" })).status, 403);
  const ok = await request("GET", "/hello");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["access-control-allow-origin"], ORIGIN);
  assert.deepEqual({ app: ok.body.app, connected: ok.body.connected }, { app: "GetVideosLocally", connected: false });
});

test("an unpaired key can do nothing but say hello", async (t) => {
  const { request, delivered } = await startApp(t);
  const sent = await request("POST", "/download", { key: KEY, body: { url: "https://www.youtube.com/watch?v=1" } });
  assert.equal(sent.status, 401);
  assert.equal(delivered.length, 0);
});

test("a paired extension gets a proof only the app can make, and can send links", async (t) => {
  const { request, delivered, userDataPath } = await startApp(t);
  addPairing(userDataPath, KEY, "Chrome");
  const nonce = crypto.randomBytes(16).toString("hex");
  const hello = await request("GET", `/hello?nonce=${nonce}`, { key: KEY });
  assert.equal(hello.body.connected, true);
  assert.equal(hello.body.proof, proofFor(hashKey(KEY), nonce));

  const sent = await request("POST", "/download", { key: KEY, body: { url: "https://www.youtube.com/watch?v=1", kind: "audio" } });
  assert.equal(sent.status, 200);
  // The browser name lets the app show which browser sent the download.
  assert.deepEqual(delivered, [{ url: "https://www.youtube.com/watch?v=1", kind: "audio", browser: "Chrome" }]);

  assert.equal((await request("POST", "/download", { key: KEY, body: { url: "javascript:alert(1)" } })).status, 400);
  assert.equal((await request("POST", "/download", { key: KEY, body: { url: "https://blocked.example/v" } })).status, 403);
});

test("a video link can carry a quality from the popup; anything else is left to the app", async (t) => {
  const { request, delivered, userDataPath } = await startApp(t);
  addPairing(userDataPath, KEY, "Chrome");
  const url = "https://vimeo.com/1";
  for (const body of [
    { url, kind: "video", quality: "720" },
    { url, kind: "video", quality: 1080 },
    { url, kind: "audio", quality: "720" },
    { url, kind: "video", quality: "bestvideo[height<=720]" },
    { url, kind: "video" },
  ]) {
    assert.equal((await request("POST", "/download", { key: KEY, body })).status, 200);
  }
  assert.deepEqual(delivered, [
    { url, kind: "video", quality: "720", browser: "Chrome" },
    { url, kind: "video", quality: "1080", browser: "Chrome" },
    { url, kind: "audio", browser: "Chrome" },
    { url, kind: "video", browser: "Chrome" },
    { url, kind: "video", browser: "Chrome" },
  ]);
});

test("the app says what it understands and reports progress as numbers, to a paired extension only", async (t) => {
  const { request, userDataPath } = await startApp(t, { getProgress: () => ({ active: 2, queued: 1, percent: 37, title: "private.mp4" }) });
  assert.deepEqual((await request("GET", "/hello")).body.features, ["quality", "progress", "shared-hosts", "choices"]);
  assert.equal((await request("POST", "/progress", { key: KEY })).status, 401);
  addPairing(userDataPath, KEY, "Chrome");
  // Without an extension's origin nobody is answered, key or not. A browser
  // leaves the origin off an extension's GET, so progress is asked by POST.
  assert.equal((await request("POST", "/progress", { origin: null, key: KEY })).status, 403);
  assert.equal((await request("GET", "/progress", { origin: null, key: KEY })).status, 403);
  assert.equal((await request("POST", "/progress", { origin: "https://evil.example", key: KEY })).status, 403);
  const progress = await request("POST", "/progress", { key: KEY });
  assert.equal(progress.status, 200);
  assert.deepEqual(progress.body, { active: 2, queued: 1, percent: 37 });
});

test("overall progress is the average of the running downloads", () => {
  const { createDownloadProgress } = require("../backend/services/download-progress");
  const progress = createDownloadProgress();
  assert.deepEqual(progress.summary([], 0), { active: 0, queued: 0, percent: 0 });
  progress.note({ type: "progress", itemId: "a", percent: 50.9 });
  progress.note({ type: "progress", itemId: "b", percent: 250 });
  progress.note({ type: "status", itemId: "a", percent: 99 });
  progress.note({ type: "progress", itemId: "c" });
  // "c" is running but has not reported yet.
  assert.deepEqual(progress.summary(["a", "b", "c"], 2), { active: 3, queued: 2, percent: 50 });
  // A finished download is forgotten, so a retry starts from 0 again.
  assert.deepEqual(progress.summary(["a"], 0), { active: 1, queued: 0, percent: 50 });
  assert.deepEqual(progress.summary(["b"], 0), { active: 1, queued: 0, percent: 0 });
});

test("with no extension asking, the progress list stays small", () => {
  const { createDownloadProgress, MAX_TRACKED } = require("../backend/services/download-progress");
  const progress = createDownloadProgress();
  for (let index = 0; index < MAX_TRACKED + 50; index += 1) {
    progress.note({ type: "progress", itemId: `item-${index}`, percent: 40 });
  }
  // The oldest entries made room; the newest are still known.
  assert.deepEqual(progress.summary(["item-0"], 0), { active: 1, queued: 0, percent: 0 });
  progress.note({ type: "progress", itemId: `item-${MAX_TRACKED + 49}`, percent: 40 });
  assert.deepEqual(progress.summary([`item-${MAX_TRACKED + 49}`], 0), { active: 1, queued: 0, percent: 40 });
});

test("a link waits for the app window: 503 tells the extension to open the app instead", async (t) => {
  const { request, userDataPath } = await startApp(t, { windowReady: false });
  addPairing(userDataPath, KEY, "Firefox");
  assert.equal((await request("POST", "/download", { key: KEY, body: { url: "https://vimeo.com/1" } })).status, 503);
});

test("a link that is already downloading is answered as a duplicate, not refused", async (t) => {
  const { request, userDataPath } = await startApp(t, { deliverResult: "duplicate" });
  addPairing(userDataPath, KEY, "Brave");
  const sent = await request("POST", "/download", { key: KEY, body: { url: "https://www.youtube.com/watch?v=1" } });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body, { ok: true, duplicate: true });
});

test("sign-in cookies replace only the page's own site and never another one", async (t) => {
  const saved = [];
  const { request, userDataPath, cookiesPath } = await startApp(t, { onSignInSaved: (entry) => saved.push(entry) });
  addPairing(userDataPath, KEY, "Edge");
  fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
  fs.writeFileSync(cookiesPath, "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tkeep\n.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\told\n");
  const cookie = (domain, name, value) => ({ domain, hostOnly: false, path: "/", secure: true, httpOnly: true, session: false, expirationDate: 4102444800, name, value });
  const result = await request("POST", "/cookies", {
    key: KEY,
    body: {
      url: "https://reddit.com/",
      cookies: [cookie(".reddit.com", "reddit_session", "new"), cookie(".youtube.com", "SID", "hijack")],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.site, "Reddit");
  const rows = parseCookieRows(fs.readFileSync(cookiesPath, "utf8")).map((row) => row.line.split("\t").slice(5).join("="));
  assert.deepEqual(rows.sort(), ["SID=keep", "reddit_session=new"]);
  assert.equal(saved.length, 1, "the window hears about it");
  assert.equal(saved[0].url, "https://reddit.com");
});

test("pairings store only a hash and can be removed", (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-pair-"));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  const pairing = addPairing(userDataPath, KEY, "Chrome<script>");
  assert.equal(pairing.browser, "Chromescript");
  const stored = fs.readFileSync(path.join(userDataPath, "extension-pairings.json"), "utf8");
  assert.doesNotMatch(stored, new RegExp(KEY));
  assert.equal(listPairings(userDataPath).length, 1);
  assert.equal(removePairing(userDataPath, pairing.id), 1);
  assert.deepEqual(listPairings(userDataPath), []);
  assert.throws(() => addPairing(userDataPath, "short", "Chrome"));
});

test("the extension tries the same ports the app may use, and ships for Chrome and Firefox", () => {
  const root = path.join(__dirname, "..");
  global.self = {};
  require(path.join(root, "browser-extension", "common.js"));
  const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
  const match = /EXTENSION_PORTS = Array\.from\(\{ length: (\d+) \}, \(_, index\) => (\d+) \+ index\)/.exec(server);
  assert.ok(match);
  assert.deepEqual(global.self.GVL.PORTS, Array.from({ length: Number(match[1]) }, (_, index) => Number(match[2]) + index));
  assert.equal(global.self.GVL.registrableDomain("www.bbc.co.uk"), "bbc.co.uk");
  delete global.self;

  const manifest = JSON.parse(fs.readFileSync(path.join(root, "browser-extension", "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  const messages = JSON.parse(fs.readFileSync(path.join(root, "browser-extension", "_locales", "en", "messages.json"), "utf8"));
  const used = new Set();
  // Both shortcuts are named, and only the main one takes a key by default.
  assert.deepEqual(Object.keys(manifest.commands), ["download-video", "download-audio"]);
  assert.equal(manifest.commands["download-video"].suggested_key.default, "Alt+Shift+D");
  for (const file of ["background.js", "popup.js", "popup.html", "manifest.json"]) {
    const text = fs.readFileSync(path.join(root, "browser-extension", file), "utf8");
    for (const found of text.matchAll(/msg\("(\w+)"|data-i18n="(\w+)"|__MSG_(\w+)__/g)) used.add(found[1] || found[2] || found[3]);
  }
  for (const name of used) assert.ok(messages[name], `missing message ${name}`);

  const { firefoxManifest } = require(path.join(root, "scripts", "build-extension.js"));
  const firefox = firefoxManifest(manifest);
  assert.deepEqual(firefox.background, { scripts: ["common.js", "background.js"] });
  assert.ok(firefox.browser_specific_settings.gecko.id);
  // Firefox shows the first at install (the page's link goes to the app) and
  // asks for the second together with access to the sites (their cookies).
  assert.deepEqual(firefox.browser_specific_settings.gecko.data_collection_permissions, {
    required: ["browsingActivity", "websiteContent"],
    optional: ["authenticationInfo"],
  });
  // The first Firefox that knows that list.
  assert.equal(firefox.browser_specific_settings.gecko.strict_min_version, "140.0");
  assert.equal(manifest.browser_specific_settings, undefined);
});

test("every extension language has the same messages and keeps its placeholders", () => {
  const dir = path.join(__dirname, "..", "browser-extension", "_locales");
  const english = JSON.parse(fs.readFileSync(path.join(dir, "en", "messages.json"), "utf8"));
  const names = Object.keys(english).sort();
  const locales = fs.readdirSync(dir);
  assert.ok(locales.length > 30);
  // Chrome refuses to load an extension with a locale folder it does not know.
  assert.ok(!locales.includes("ur") && !locales.includes("nb"));
  for (const locale of locales) {
    const messages = JSON.parse(fs.readFileSync(path.join(dir, locale, "messages.json"), "utf8"));
    assert.deepEqual(Object.keys(messages).sort(), names, locale);
    assert.equal(messages.extName.message, "GetVideosLocally", locale);
    assert.ok(messages.extDescription.message.length <= 132, `${locale} description too long`);
    for (const name of names) {
      for (const placeholder of Object.keys(english[name].placeholders || {})) {
        assert.ok(messages[name].message.includes(`$${placeholder.toUpperCase()}$`), `${locale}.${name}`);
        assert.deepEqual(messages[name].placeholders, english[name].placeholders, `${locale}.${name}`);
      }
    }
  }
});

test("a link can carry a file type, and only one the app knows", async (t) => {
  const { request, delivered, userDataPath } = await startApp(t);
  addPairing(userDataPath, KEY, "Chrome");
  const url = "https://vimeo.com/1";
  for (const body of [
    { url, kind: "video", format: "mkv", quality: "1440" },
    { url, kind: "video", format: "flac", quality: "1440" },
    { url, kind: "video", format: "exe", quality: "720" },
  ]) assert.equal((await request("POST", "/download", { key: KEY, body })).status, 200);
  assert.deepEqual(delivered, [
    { url, kind: "video", format: "mkv", quality: "1440", browser: "Chrome" },
    { url, kind: "audio", format: "flac", quality: "highest", browser: "Chrome" },
    { url, kind: "video", quality: "720", browser: "Chrome" },
  ]);
});

test("Smart download is shared with a connected browser, which can switch it", async (t) => {
  const choices = cleanBrowserChoices({ smart: true, format: "mp4", quality: "1080" });
  assert.equal(cleanBrowserChoices({ smart: "yes", format: "mp4" }), null);
  assert.equal(cleanBrowserChoices({ smart: true, format: "exe" }), null);
  const changes = [];
  let open = true;
  const { request, userDataPath } = await startApp(t, {
    getBrowserChoices: () => choices,
    changeBrowserChoices: (change) => { if (!open) return false; changes.push(change); return { ...choices, ...change }; },
  });
  assert.equal((await request("GET", "/hello")).body.choices, undefined);
  assert.equal((await request("POST", "/choices", { key: KEY, body: { smart: false } })).status, 401);
  addPairing(userDataPath, KEY, "Chrome");
  assert.deepEqual((await request("GET", "/hello", { key: KEY })).body.choices, choices);
  assert.deepEqual((await request("POST", "/choices", { key: KEY, body: { smart: false } })).body, { ok: true, choices: { ...choices, smart: false } });
  assert.equal((await request("POST", "/choices", { key: KEY, body: { smart: "off" } })).status, 400);
  open = false;
  assert.equal((await request("POST", "/choices", { key: KEY, body: { smart: true } })).status, 503);
  assert.deepEqual(changes, [{ smart: false }]);
});
