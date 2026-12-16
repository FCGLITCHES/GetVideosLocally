"use strict";

// Chrome loads this as a service worker; Firefox loads common.js first.
if (typeof importScripts === "function" && typeof self.GVL === "undefined") importScripts("common.js");

const { PORTS, isWebPage, originsFor, registrableDomain } = self.GVL;
const msg = (name, substitutions) => chrome.i18n.getMessage(name, substitutions) || name;
const APP_LINK = "getvideoslocally://";

// ---------- Small helpers ----------

function randomHex(bytes) {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return [...values].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  return new Uint8Array(hex.match(/../g).map((pair) => parseInt(pair, 16)));
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(keyHex, text) {
  const key = await crypto.subtle.importKey("raw", hexToBytes(keyHex), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(signature)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getState() {
  return chrome.storage.local.get({ key: null, port: null, pendingKey: null, pendingAt: 0, syncSites: [] });
}

function detectBrowser() {
  const brands = navigator.userAgentData?.brands?.map((brand) => brand.brand) || [];
  for (const name of ["Microsoft Edge", "Brave", "Opera", "Vivaldi", "Google Chrome"]) {
    if (brands.includes(name)) return name.replace(/^Google /, "").replace(/^Microsoft /, "");
  }
  if (/Firefox\//.test(navigator.userAgent)) return "Firefox";
  return "Chromium";
}

// ---------- Talking to the app ----------

async function callApp(port, path, { method = "GET", key = null, body = undefined, timeout = 4000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/extension${path}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(timeout),
  });
  let data = null;
  try { data = await response.json(); } catch (_) { /* not JSON */ }
  return { status: response.status, data };
}

// Finds the app on its ports. With a key, an answer only counts as connected
// when the app proves it holds that key's pairing, so cookies never go to
// some other program that happens to use the same port.
async function findApp(keyOverride) {
  const state = await getState();
  const key = keyOverride || state.key;
  const order = state.port ? [state.port, ...PORTS.filter((port) => port !== state.port)] : PORTS;
  let running = null;
  for (const port of order) {
    try {
      const nonce = randomHex(16);
      const { data } = await callApp(port, `/hello?nonce=${nonce}`, { key, timeout: 1200 });
      if (data?.app !== "GetVideosLocally") continue;
      if (key && data.connected && data.proof === (await hmacHex(await sha256Hex(key), nonce))) {
        if (port !== state.port) await chrome.storage.local.set({ port });
        return { running: true, connected: true, port, key };
      }
      running = running || { running: true, connected: false, port };
    } catch (_) {
      // Nothing is listening on this port.
    }
  }
  return running || { running: false, connected: false };
}

// Hands a getvideoslocally:// link to the system. Opening it in the current
// tab shows the browser's "Open GetVideosLocally?" prompt and leaves the page
// where it is. `tabId` is the extension's own setup page when it asks.
async function openAppLink(link, tabId) {
  if (tabId !== undefined) {
    await chrome.tabs.update(tabId, { url: link });
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id !== undefined && isWebPage(tab.url || "")) {
    await chrome.tabs.update(tab.id, { url: link });
  } else {
    await chrome.tabs.create({ url: link });
  }
}

async function flashBadge(text) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#e11d2e" });
    await chrome.action.setBadgeText({ text });
    setTimeout(() => chrome.action.setBadgeText({ text: "" }).catch(() => {}), 2500);
  } catch (_) {
    // Badges are a nicety.
  }
}

// ---------- Sign-ins ----------

async function isSyncOn(domain) {
  const { syncSites } = await getState();
  if (!syncSites.includes(domain)) return false;
  return chrome.permissions.contains({ origins: originsFor(domain) });
}

// Sends one site's current cookies to the app, which replaces that site's
// saved sign-in with them. Only for sites the person turned on.
async function pushSignIn(domain, app) {
  if (!domain || !(await isSyncOn(domain))) return { ok: false, reason: "off" };
  const target = app || (await findApp());
  if (!target.connected) return { ok: false, reason: "not-connected" };
  const cookies = (await chrome.cookies.getAll({ domain })).map((cookie) => ({
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    session: cookie.session,
    expirationDate: cookie.expirationDate,
    name: cookie.name,
    value: cookie.value,
  }));
  if (!cookies.length) return { ok: false, reason: "no-cookies" };
  const { status, data } = await callApp(target.port, "/cookies", {
    method: "POST",
    key: target.key,
    body: { url: `https://${domain}/`, cookies },
  });
  return status === 200 ? { ok: true, status: data?.status, site: data?.site } : { ok: false, reason: "failed" };
}

// A changed cookie of a synced site sends that site again, at most every 30 s.
chrome.cookies.onChanged.addListener(({ cookie }) => {
  const domain = registrableDomain(String(cookie.domain || "").replace(/^\./, ""));
  void getState().then(({ syncSites }) => {
    if (syncSites.includes(domain)) chrome.alarms.create(`sync:${domain}`, { when: Date.now() + 30000 });
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith("sync:")) void pushSignIn(alarm.name.slice(5)).catch(() => {});
});

// ---------- Sending links ----------

const downloadLink = (url, kind) =>
  `${APP_LINK}download?url=${encodeURIComponent(url)}&kind=${kind === "audio" ? "audio" : "video"}`;

// Posts a link to the connected app. Null means the app is not ready for it
// yet (it is starting, or its window has not loaded).
async function postLink(app, url, kind, { freshen = true } = {}) {
  // Freshen the site's sign-in first, so the download uses the current one.
  if (freshen) await pushSignIn(registrableDomain(new URL(url).hostname), app).catch(() => {});
  const { status, data } = await callApp(app.port, "/download", { method: "POST", key: app.key, body: { url, kind } });
  if (status === 200) {
    void flashBadge("✓");
    return { ok: true, sent: true };
  }
  if (status === 403) return { ok: false, reason: "blocked", error: data?.error };
  return null;
}

// The app was closed or still starting when the link was sent: keeps asking
// until it answers, then sends the link, so the download starts by itself.
// Each check touches extension storage, which keeps this worker alive.
async function sendWhenReady(url, kind) {
  const deadline = Date.now() + 90000;
  let freshen = true;
  while (Date.now() < deadline) {
    await sleep(1000);
    const app = await findApp();
    if (app.connected) {
      const result = await postLink(app, url, kind, { freshen }).catch(() => null);
      if (result) return result;
      freshen = false;
    } else if (app.running) {
      // The app no longer knows this browser: give it the link to fill in.
      await openAppLink(downloadLink(url, kind));
      return { ok: true, opened: true };
    }
  }
  void flashBadge("!");
  return { ok: false, reason: "timeout" };
}

async function sendLink(url, kind) {
  if (!isWebPage(url)) return { ok: false, reason: "not-web" };
  const app = await findApp();
  if (app.connected) {
    const result = await postLink(app, url, kind);
    if (result) return result;
  }
  const { key } = await getState();
  if (key && (app.connected || !app.running)) {
    // Connected before: open the app and send the link once it is up.
    await openAppLink(`${APP_LINK}open`);
    void sendWhenReady(url, kind).catch(() => {});
    return { ok: true, opened: true };
  }
  // Not connected: the app opens with the link filled in.
  await openAppLink(downloadLink(url, kind));
  return { ok: true, opened: true };
}

// ---------- Connecting ----------

let connecting = null;

// Asks the app to trust a new key, then waits for the person to confirm in
// the app. Each check touches extension storage, which keeps this worker
// alive while it waits.
function connect(tabId) {
  if (connecting) return connecting;
  connecting = (async () => {
    const pendingKey = randomHex(32);
    await chrome.storage.local.set({ pendingKey, pendingAt: Date.now() });
    await openAppLink(`${APP_LINK}connect?key=${pendingKey}&browser=${encodeURIComponent(detectBrowser())}`, tabId);
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await sleep(1000);
      const { pendingKey: stillPending } = await getState();
      if (stillPending !== pendingKey) return { ok: false };
      const app = await findApp(pendingKey);
      if (app.connected) {
        await chrome.storage.local.set({ key: pendingKey, port: app.port, pendingKey: null });
        // Sites already turned on get their sign-in sent right away.
        const { syncSites } = await getState();
        for (const domain of syncSites) await pushSignIn(domain, app).catch(() => {});
        return { ok: true };
      }
    }
    await chrome.storage.local.set({ pendingKey: null });
    return { ok: false, reason: "timeout" };
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

// ---------- Menus and popup messages ----------

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    const pages = ["http://*/*", "https://*/*"];
    // One item for links and players together. A thumbnail that plays on
    // hover (YouTube's home page) is both a link and a video, and two items
    // there let people pick the one that sent the home page instead.
    chrome.contextMenus.create({ id: "gvl-link", title: msg("actionTitle"), contexts: ["link", "video", "audio"], documentUrlPatterns: pages });
    chrome.contextMenus.create({ id: "gvl-page", title: msg("menuDownloadPage"), contexts: ["page"], documentUrlPatterns: pages });
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  createMenus();
  // First install: open the setup page that walks through pinning and connecting.
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
});
chrome.runtime.onStartup?.addListener(createMenus);

chrome.contextMenus.onClicked.addListener((info) => {
  // A video inside a link is that link's video. A video on its own is usually
  // a stream piece or a blob, so the page it plays on is what the app can download.
  const url = isWebPage(info.linkUrl) ? info.linkUrl : info.pageUrl;
  const kind = info.mediaType === "audio" ? "audio" : "video";
  void sendLink(url, kind).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  const work = {
    status: async () => {
      const [app, state] = await Promise.all([findApp(), getState()]);
      return { running: app.running, connected: app.connected, connecting: Boolean(state.pendingKey) && Date.now() - state.pendingAt < 150000, hasKey: Boolean(state.key), syncSites: state.syncSites };
    },
    send: () => sendLink(message.url, message.kind),
    connect: () => connect(sender.tab?.id),
    "open-app": async () => {
      await openAppLink(`${APP_LINK}open`);
      return { ok: true };
    },
    "set-sync": async () => {
      const { syncSites } = await getState();
      const next = syncSites.filter((domain) => domain !== message.domain);
      if (message.enabled) next.push(message.domain);
      await chrome.storage.local.set({ syncSites: next });
      if (!message.enabled) {
        await chrome.permissions.remove({ origins: originsFor(message.domain) }).catch(() => {});
        return { ok: true };
      }
      return pushSignIn(message.domain);
    },
  }[message?.type];
  if (!work) return false;
  work().then(reply, (error) => reply({ ok: false, reason: "error", error: String(error?.message || error) }));
  return true;
});
