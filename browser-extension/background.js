"use strict";

// Chrome loads this as a service worker; Firefox loads common.js first.
if (typeof importScripts === "function" && typeof self.GVL === "undefined") importScripts("common.js");

const { ALL_SITES, AUDIO_TYPES, PORTS, VIDEO_TYPES, appKeepsApart, isSharedHost, isTurnedOff, isWebPage, originsFor, registrableDomain, signInAccess } = self.GVL;
const msg = (name, substitutions) => chrome.i18n.getMessage(name, substitutions) || name;
const APP_LINK = "getvideoslocally://";
// Firefox, where the extension's own pages live at moz-extension://.
const IS_FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");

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

// syncSites: sites whose sign-in is kept up to date. syncAll: the person
// allowed every site, so a site joins that list when they download from it.
// syncOff: sites they turned off. syncAsked: the one-time question was asked.
// quality: the video quality picked in the popup for an app older than 3.4
// ("" leaves it to the app). choices: Smart download as the app last reported
// it. picked: the file type and quality last picked in the popup.
// qualityMoved: an old quality pick was handed to the app.
// queue: links waiting for the app to open. features: what the app last said
// it understands. watching: downloads are being followed on the toolbar button.
const STATE_DEFAULTS = {
  key: null, port: null, pendingKey: null, pendingAt: 0,
  syncSites: [], syncAll: false, syncOff: [], syncAsked: false,
  quality: "", queue: [], features: [], watching: false,
  choices: null, picked: null, qualityMoved: false,
};

// The last state read, so a click or a cookie change can be answered without
// waiting for storage.
let lastState = null;

async function getState() {
  lastState = await chrome.storage.local.get(STATE_DEFAULTS);
  return lastState;
}

chrome.storage.onChanged.addListener(() => void getState().catch(() => {}));
void getState().catch(() => {});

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
  // Every port is asked at once. Firefox takes over a second to give up on a
  // port nothing listens on, and one port after another kept the popup
  // waiting ten seconds whenever the app was closed.
  const probes = order.map(async (port) => {
    try {
      const nonce = randomHex(16);
      const { data } = await callApp(port, `/hello?nonce=${nonce}`, { key, timeout: 1200 });
      if (data?.app !== "GetVideosLocally") return null;
      const connected = Boolean(key && data.connected && data.proof === (await hmacHex(await sha256Hex(key), nonce)));
      return { port, connected, data };
    } catch (_) {
      // Nothing is listening on this port.
      return null;
    }
  });
  // The connected app is the answer as soon as it speaks. A browser with no
  // key yet cannot be connected, so any running app will do.
  const first = await new Promise((resolve) => {
    let left = probes.length;
    for (const probe of probes) {
      void probe.then((answer) => {
        if (answer && (answer.connected || !key)) resolve(answer);
        left -= 1;
        if (!left) resolve(null);
      });
    }
  });
  if (first?.connected) {
    const { port, data } = first;
    // Older apps send no list: they take links and sign-ins only.
    const features = Array.isArray(data.features) ? data.features.filter((name) => typeof name === "string").slice(0, 20) : [];
    const changes = {};
    if (port !== state.port) changes.port = port;
    if (features.join() !== (state.features || []).join()) changes.features = features;
    let choices = features.includes("choices") ? cleanChoices(data.choices) : null;
    // Before 1.3 a quality picked here went with every video. That is now the
    // app's own setting, so the pick moves there once and keeps working.
    // It has no place there while the app asks each time or saves sound only:
    // then it becomes the pick in the popup's menus.
    if (choices && !state.qualityMoved && cleanQuality(state.quality)) {
      if (choices.smart && VIDEO_TYPES.includes(choices.format)) {
        const moved = await changeChoices({ port, key }, { quality: state.quality }).catch(() => null);
        if (moved) {
          choices = moved;
          changes.qualityMoved = true;
        }
      } else {
        if (!cleanPick(state.picked)) changes.picked = cleanPick({ format: "mp4", quality: state.quality });
        changes.qualityMoved = true;
      }
    }
    if (JSON.stringify(choices) !== JSON.stringify(state.choices)) changes.choices = choices;
    if (Object.keys(changes).length) await chrome.storage.local.set(changes);
    return { running: true, connected: true, port, key, features, choices };
  }
  // Not connected: the first port, in order, where the app answered.
  const running = first || (await Promise.all(probes)).find(Boolean);
  return running ? { running: true, connected: false, port: running.port } : { running: false, connected: false };
}

// What the app says about links from the browser: {smart, format, quality}.
function cleanChoices(value) {
  const picked = cleanPick(value);
  return picked && typeof value.smart === "boolean" ? { smart: value.smart, ...picked } : null;
}

// Changes the app's own Smart download setting. Null when it did not work.
async function changeChoices(app, change) {
  const { status, data } = await callApp(app.port, "/choices", { method: "POST", key: app.key, body: change });
  return status === 200 ? cleanChoices(data?.choices) : null;
}

// Hands a getvideoslocally:// link to the system. Opening it in the current
// tab shows the browser's "Open GetVideosLocally?" prompt and leaves the page
// where it is. `tabId` is the extension's own setup page when it asks.
async function openAppLink(link, tabId) {
  if (tabId !== undefined) {
    // Firefox shows a blank page in place of a tab sent to a link that no
    // program takes, which is the case until the app is installed. There the
    // setup page opens the link in a frame of its own and stays as it is.
    if (IS_FIREFOX) {
      const framed = await chrome.tabs.sendMessage(tabId, { type: "open-app-link", link }).catch(() => null);
      if (framed?.ok) return;
    }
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

// The toolbar button's badge. Three things use it, in this order of
// importance: download progress, links waiting for the app, a short ✓ or !.
let progressBadge = "";

async function setBadge(text) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#e11d2e" });
    await chrome.action.setBadgeText({ text });
  } catch (_) {
    // Badges are a nicety.
  }
}

// What the badge shows when nothing is flashing: progress, else how many
// links wait for the app, else nothing.
async function restBadge() {
  if (progressBadge) return setBadge(progressBadge);
  const { queue } = await getState();
  return setBadge(queue.length ? String(queue.length) : "");
}

async function flashBadge(text) {
  await setBadge(text);
  setTimeout(() => void restBadge().catch(() => {}), 2500);
}

// ---------- Sign-ins ----------

async function isSyncOn(domain) {
  // A shared address (github.io) is many people's sites, so it is never sent as one.
  if (isSharedHost(domain)) return false;
  const { syncSites, syncAll, syncOff } = await getState();
  if (isTurnedOff(domain, { syncSites, syncOff }) || !(syncAll || syncSites.includes(domain))) return false;
  return chrome.permissions.contains(signInAccess(originsFor(domain)));
}

// The saved site lists change one at a time, so two downloads at once do not
// undo each other. `change` gets the current lists and returns what to save.
let listChange = Promise.resolve();
function changeLists(change) {
  listChange = listChange.catch(() => {}).then(async () => {
    const { syncSites, syncOff } = await getState();
    const next = change({ syncSites, syncOff });
    if (next) await chrome.storage.local.set(next);
  });
  return listChange;
}

const rememberSite = (domain) =>
  changeLists(({ syncSites }) => (syncSites.includes(domain) ? null : { syncSites: [...syncSites, domain] }));

// Versions before 1.2.1 kept a whole shared address (github.io) as one site.
// Those entries leave the list of sites kept up to date; each site under the
// address joins again at its next download. An address that was turned off
// stays in syncOff, so its sites stay off (see isTurnedOff in common.js).
const forgetSharedHosts = () =>
  changeLists(({ syncSites }) => {
    const sites = syncSites.filter((domain) => !isSharedHost(domain));
    return sites.length === syncSites.length ? null : { syncSites: sites };
  });

// Keeps syncAll in step with what the browser really allows, also when the
// person changes the extension's site access in the browser's own settings.
async function refreshAllSites() {
  const allowed = await chrome.permissions.contains(signInAccess(ALL_SITES));
  const { syncAll } = await getState();
  if (allowed !== syncAll) await chrome.storage.local.set(allowed ? { syncAll: true, syncAsked: true } : { syncAll: false });
  return allowed;
}

chrome.permissions.onAdded.addListener(() => void refreshAllSites().catch(() => {}));
chrome.permissions.onRemoved.addListener(() => void refreshAllSites().catch(() => {}));

// The first download asks once for access to sign-ins on every site. A
// browser only shows that question straight from a click, so this starts
// with no waiting when the state is already known. When no question can be
// shown from here, the popup asks at its next download instead.
function askForSignInsOnce() {
  const ask = async (state) => {
    if (state.syncAsked || !state.key) return;
    let granted;
    try {
      granted = await chrome.permissions.request(signInAccess(ALL_SITES));
    } catch (_) {
      return;
    }
    await chrome.storage.local.set({ syncAsked: true, syncAll: Boolean(granted) });
  };
  const asking = lastState ? ask(lastState) : getState().then(ask);
  // An unanswered question does not hold the download back for ever.
  return Promise.race([asking.catch(() => {}), sleep(60000)]);
}

// Sends one site's current cookies to the app, which replaces that site's
// saved sign-in with them. Only for sites the person turned on.
async function pushSignIn(domain, app) {
  if (!domain || !(await isSyncOn(domain))) return { ok: false, reason: "off" };
  // With every site allowed, a site joins the list at its first download,
  // signed in or not, so a later sign-in there is sent too.
  await rememberSite(domain);
  const target = app || (await findApp());
  if (!target.connected) return { ok: false, reason: "not-connected" };
  if (!appKeepsApart(domain, target.features)) return { ok: false, reason: "off" };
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
  const schedule = ({ syncSites, syncOff }) => {
    if (syncSites.includes(domain) && !syncOff.includes(domain)) chrome.alarms.create(`sync:${domain}`, { when: Date.now() + 30000 });
  };
  if (lastState) schedule(lastState);
  else void getState().then(schedule).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith("sync:")) void pushSignIn(alarm.name.slice(5)).catch(() => {});
  // These two wake the worker up again if the browser put it to sleep.
  else if (alarm.name === FLUSH_ALARM) void flushQueue().catch(() => {});
  else if (alarm.name === PROGRESS_ALARM) void resumeProgress().catch(() => {});
});

// ---------- Sending links ----------

const downloadLink = (url, kind) =>
  `${APP_LINK}download?url=${encodeURIComponent(url)}&kind=${kind === "audio" ? "audio" : "video"}`;

// Video heights the popup's quality buttons offer. Keep in step with
// VIDEO_QUALITIES in the app's backend/routes/extension-routes.js.
const QUALITIES = ["2160", "1080", "720", "480"];
const cleanQuality = (value) => (QUALITIES.includes(String(value)) ? String(value) : "");
// A file type and quality from the popup's two menus, or null.
function cleanPick(value) {
  const format = String(value?.format || "");
  if (!AUDIO_TYPES.includes(format) && !VIDEO_TYPES.includes(format)) return null;
  const quality = String(value.quality || "");
  return { format, quality: /^\d{3,4}$/.test(quality) ? quality : "highest" };
}

// Posts a link to the connected app. Null means the app is not ready for it
// yet (it is starting, or its window has not loaded). `quality` is a video
// height from the popup; an app too old to know it uses its own setting.
// `wanted` is asked just before the link goes out: a waiting link that was
// cleared in the meantime is not sent.
async function postLink(app, url, kind, { freshen = true, quality = "", pick = null, wanted = null } = {}) {
  // Freshen the site's sign-in first, so the download uses the current one.
  if (freshen) await pushSignIn(registrableDomain(new URL(url).hostname), app).catch(() => {});
  if (wanted && !(await wanted())) return { ok: false, dropped: true };
  const body = { url, kind, ...(pick || (kind === "video" && quality ? { quality } : {})) };
  const { status, data } = await callApp(app.port, "/download", { method: "POST", key: app.key, body });
  if (status === 200) {
    void flashBadge("✓");
    void watchProgress(app);
    return { ok: true, sent: true };
  }
  if (status === 403) return { ok: false, reason: "blocked", error: data?.error };
  return null;
}

// ---------- Links waiting for the app ----------

// A link sent while the app is closed or still starting is kept here, in the
// extension's own storage on this computer, and goes to the app as soon as it
// answers. So several links can be collected first, and none is lost when
// the browser puts this worker to sleep.
const FLUSH_ALARM = "flush";
const QUEUE_LIMIT = 50;
const QUEUE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const sameLink = (a, b) => a.url === b.url && a.kind === b.kind;
const pickOf = (item) => (item.format ? { format: item.format, quality: item.quality || "highest" } : null);

// The queue changes one step at a time, like the site lists above.
let queueChange = Promise.resolve();
function changeQueue(change) {
  queueChange = queueChange.catch(() => {}).then(async () => {
    const { queue } = await getState();
    const next = change(queue);
    if (next) await chrome.storage.local.set({ queue: next });
  });
  return queueChange;
}

// Adds a link and says whether it is the first one waiting.
async function enqueue(url, kind, quality, pick) {
  let first = false;
  await changeQueue((queue) => {
    first = queue.length === 0;
    const item = { url, kind, ...(pick || (quality ? { quality } : {})), at: Date.now() };
    return [...queue.filter((waiting) => !sameLink(waiting, item)), item].slice(-QUEUE_LIMIT);
  });
  chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 1 });
  void restBadge().catch(() => {});
  return first;
}

async function clearQueue() {
  await changeQueue((queue) => (queue.length ? [] : null));
  await chrome.alarms.clear(FLUSH_ALARM);
  await restBadge();
}

// Links whose sign-in was already freshened by this worker, so a window that
// takes a while to load is not sent the same cookies every second.
const freshened = new Set();

// Sends the waiting links if the app answers. Returns how many are left.
let flushing = null;
function flushQueue() {
  if (flushing) return flushing;
  flushing = (async () => {
    // Old links are removed from storage first, so they are neither counted
    // nor sent later.
    await changeQueue((queue) => {
      const kept = queue.filter((item) => Date.now() - item.at < QUEUE_MAX_AGE);
      return kept.length === queue.length ? null : kept;
    });
    const { queue: fresh } = await getState();
    if (!fresh.length) {
      // Nothing waits. Checked in step with the queue, so a link saved this
      // very moment keeps its alarm.
      await changeQueue((queue) => {
        if (!queue.length) void chrome.alarms.clear(FLUSH_ALARM);
        return null;
      });
      await restBadge();
      return (await getState()).queue.length;
    }
    const app = await findApp();
    if (!app.running) {
      await restBadge();
      return (await getState()).queue.length;
    }
    if (!app.connected) {
      // The app no longer knows this browser: give it the newest link to
      // fill in, and let the rest go. Taken in one step, so a list cleared
      // while the app was being looked for opens nothing.
      let newest = null;
      await changeQueue((queue) => {
        newest = queue[queue.length - 1] || null;
        return queue.length ? [] : null;
      });
      await chrome.alarms.clear(FLUSH_ALARM);
      await restBadge();
      if (newest) await openAppLink(downloadLink(newest.url, newest.kind));
      return 0;
    }
    let sent = 0;
    for (const item of fresh) {
      // Cleared in the popup while this was running: do not send it.
      const wanted = async () => (await getState()).queue.some((other) => sameLink(other, item) && other.at === item.at);
      if (!(await wanted())) continue;
      const mark = `${item.at}:${item.url}`;
      const result = await postLink(app, item.url, item.kind, { freshen: !freshened.has(mark), quality: item.quality, pick: pickOf(item), wanted }).catch(() => null);
      freshened.add(mark);
      // Not ready yet (its window is still loading): try again next round.
      if (!result) break;
      freshened.delete(mark);
      if (result.dropped) continue;
      if (result.sent) sent += 1;
      await changeQueue((waiting) => waiting.filter((other) => !(sameLink(other, item) && other.at === item.at)));
    }
    const { queue: left } = await getState();
    if (!left.length) await chrome.alarms.clear(FLUSH_ALARM);
    // A sent link flashes ✓ first; the badge settles by itself after that.
    if (!sent) await restBadge();
    return left.length;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

// Right after a link is saved, looks for the app every second for a minute
// and a half, so the download starts as soon as the app is up. After that
// the alarm looks once a minute. Each check touches extension storage, which
// keeps this worker alive.
let flushLoop = null;
function flushSoon() {
  if (flushLoop) return flushLoop;
  flushLoop = (async () => {
    for (let attempt = 0; attempt < 90; attempt += 1) {
      await sleep(1000);
      if ((await flushQueue().catch(() => 1)) === 0) return;
    }
  })().finally(() => {
    flushLoop = null;
  });
  return flushLoop;
}

// `picked` is a file type and quality from the popup. Without one the app's
// own Smart download choices apply; an app before 3.4 gets the quality alone.
async function sendLink(url, askedKind, picked) {
  if (!isWebPage(url)) return { ok: false, reason: "not-web" };
  const state = await getState();
  const app = await findApp();
  const features = app.features || state.features || [];
  const pick = features.includes("choices") ? cleanPick(picked) : null;
  const kind = pick ? (AUDIO_TYPES.includes(pick.format) ? "audio" : "video") : askedKind;
  const wanted = kind === "video" && !features.includes("choices") ? cleanQuality(state.quality) : "";
  if (app.connected) {
    const result = await postLink(app, url, kind, { quality: wanted, pick });
    if (result) return result;
  }
  if (state.key && (app.connected || !app.running)) {
    // Connected before: keep the link and open the app. Only the first
    // waiting link asks the browser to open it, so collecting more links
    // does not ask again each time.
    const first = await enqueue(url, kind, wanted, pick);
    if (first) await openAppLink(`${APP_LINK}open`);
    void flushSoon().catch(() => {});
    return { ok: true, opened: true, queued: true };
  }
  if (IS_FIREFOX && !state.key) {
    // Never connected, so the app may not be installed yet, and Firefox
    // would then swap the page in view for a blank one (see openAppLink).
    // The setup page is the next step either way.
    await chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html#connect") });
    return { ok: true, opened: true, setup: true };
  }
  // Not connected: the app opens with the link filled in.
  await openAppLink(downloadLink(url, kind));
  return { ok: true, opened: true };
}

// ---------- Progress on the toolbar button ----------

// After a link is sent, asks the app every two seconds how its downloads
// are doing and shows the overall percent on the toolbar button. The app
// answers with numbers only. Stops when nothing is downloading any more.
const PROGRESS_ALARM = "progress";
let watching = null;
let quietRounds = 0;

function watchProgress(knownApp) {
  // Someone asks again: a download was just sent, so wait for it from now on.
  quietRounds = 0;
  if (watching) return watching;
  let started = false;
  watching = (async () => {
    let app = knownApp || (await findApp());
    if (!app.connected || !app.features?.includes("progress")) return;
    started = true;
    await chrome.storage.local.set({ watching: true });
    chrome.alarms.create(PROGRESS_ALARM, { periodInMinutes: 0.5 });
    let seen = false;
    // A day of rounds at most; a download that long is followed in the app.
    for (let round = 0; round < 43200; round += 1) {
      await sleep(2000);
      let data = null;
      try {
        // A POST: the app only answers requests that carry the extension's
        // origin, and the browser leaves that off a GET.
        const answer = await callApp(app.port, "/progress", { method: "POST", key: app.key, timeout: 2000 });
        if (answer.status === 200) data = answer.data;
        else if (answer.status === 401) break;
      } catch (_) {
        // The app closed or moved to another port.
        app = await findApp();
        if (!app.connected) break;
        continue;
      }
      const active = Number(data?.active) || 0;
      const queued = Number(data?.queued) || 0;
      if (!active && !queued) {
        // A new download takes a moment to show up; a finished one is gone.
        quietRounds += 1;
        if (quietRounds >= (seen ? 2 : 5)) break;
        continue;
      }
      quietRounds = 0;
      seen = true;
      const percent = Math.min(100, Math.max(0, Math.floor(Number(data.percent) || 0)));
      progressBadge = active ? `${percent}%` : "…";
      await setBadge(progressBadge);
      await chrome.action.setTitle({ title: `${msg("actionTitle")} · ${progressBadge}` }).catch(() => {});
    }
    progressBadge = "";
    if (seen) {
      await chrome.action.setTitle({ title: msg("actionTitle") }).catch(() => {});
      await flashBadge("✓");
    }
  })().catch(() => {
    progressBadge = "";
  }).finally(async () => {
    watching = null;
    if (!started) return;
    await chrome.alarms.clear(PROGRESS_ALARM).catch(() => {});
    await chrome.storage.local.set({ watching: false }).catch(() => {});
  });
  return watching;
}

// The browser put the worker to sleep while downloads were being followed.
async function resumeProgress() {
  if (watching) return;
  const { watching: wasWatching } = await getState();
  if (wasWatching) {
    const app = await findApp();
    if (app.connected && app.features?.includes("progress")) return void watchProgress(app);
    await chrome.storage.local.set({ watching: false });
  }
  await chrome.alarms.clear(PROGRESS_ALARM);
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
  void refreshAllSites().catch(() => {});
  void forgetSharedHosts().catch(() => {});
  // First install: open the setup page that walks through pinning and connecting.
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
});
chrome.runtime.onStartup?.addListener(() => {
  createMenus();
  void refreshAllSites().catch(() => {});
});

// The popup's first download waits here for the answer to the sign-in
// question. A popup that closes counts as an answer, so nothing waits on it.
let accessWaiters = [];
function accessSettled() {
  for (const resolve of accessWaiters.splice(0)) resolve();
}
chrome.runtime.onConnect.addListener((port) => port.onDisconnect.addListener(accessSettled));

chrome.contextMenus.onClicked.addListener((info) => {
  // A video inside a link is that link's video. A video on its own is usually
  // a stream piece or a blob, so the page it plays on is what the app can download.
  const url = isWebPage(info.linkUrl) ? info.linkUrl : info.pageUrl;
  const kind = info.mediaType === "audio" ? "audio" : "video";
  void askForSignInsOnce().then(() => sendLink(url, kind)).catch(() => {});
});

// Keyboard shortcuts (the person can change them on the browser's
// extension-shortcuts page): download the page in view.
chrome.commands?.onCommand.addListener((command, tab) => {
  const kind = { "download-video": "video", "download-audio": "audio" }[command];
  if (!kind) return;
  const known = tab?.url || "";
  // The sign-in question may only open straight from the key press.
  const asked = known && !isWebPage(known) ? Promise.resolve() : askForSignInsOnce();
  void (async () => {
    const url = known || (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url || "";
    await asked;
    const result = await sendLink(url, kind);
    if (!result?.ok) void flashBadge("!");
  })().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  const work = {
    status: async () => {
      const [app, state] = await Promise.all([findApp(), getState()]);
      return {
        running: app.running,
        connected: app.connected,
        connecting: Boolean(state.pendingKey) && Date.now() - state.pendingAt < 150000,
        hasKey: Boolean(state.key),
        syncSites: state.syncSites,
        syncAll: state.syncAll,
        syncOff: state.syncOff,
        syncAsked: state.syncAsked,
        quality: cleanQuality(state.quality),
        choices: app.connected ? app.choices : state.choices,
        picked: cleanPick(state.picked),
        // What the app understands; remembered from last time while it is closed.
        features: app.features || state.features || [],
        queued: state.queue.length,
      };
    },
    // The popup opened: a good moment to send what is waiting and to pick
    // up downloads that are already running.
    refresh: async () => {
      const left = await flushQueue();
      void watchProgress();
      return { ok: true, queued: left };
    },
    "clear-queue": async () => {
      await clearQueue();
      return { ok: true, queued: 0 };
    },
    "set-quality": async () => {
      const quality = cleanQuality(message.quality);
      await chrome.storage.local.set({ quality });
      return { ok: true, quality };
    },
    // The Smart download switch: the app's setting, so the app has to be open.
    "set-smart": async () => {
      const app = await findApp();
      const choices = app.connected ? await changeChoices(app, { smart: message.smart === true }) : null;
      if (!choices) return { ok: false };
      await chrome.storage.local.set({ choices });
      return { ok: true, choices };
    },
    "set-pick": async () => {
      await chrome.storage.local.set({ picked: cleanPick(message.pick) });
      return { ok: true };
    },
    // For the bar in the popup while it stays open.
    progress: async () => ({ active: Boolean(watching), badge: progressBadge }),
    send: async () => {
      // The popup is asking the sign-in question: wait for its answer first.
      if (message.afterAccess) await Promise.race([new Promise((resolve) => accessWaiters.push(resolve)), sleep(60000)]);
      return sendLink(message.url, message.kind, message.pick);
    },
    // The popup's answer to the one-time sign-in question.
    "sync-all": async () => {
      const allowed = Boolean(message.granted) && (await chrome.permissions.contains(signInAccess(ALL_SITES)));
      await chrome.storage.local.set({ syncAsked: true, syncAll: allowed });
      accessSettled();
      return { ok: true, syncAll: allowed };
    },
    connect: () => connect(sender.tab?.id),
    "open-app": async () => {
      await openAppLink(`${APP_LINK}open`);
      return { ok: true };
    },
    "set-sync": async () => {
      if (isSharedHost(message.domain)) return { ok: false, reason: "off" };
      await changeLists(({ syncSites, syncOff }) => {
        const sites = syncSites.filter((domain) => domain !== message.domain);
        const off = syncOff.filter((domain) => domain !== message.domain);
        if (message.enabled) sites.push(message.domain);
        else off.push(message.domain);
        return { syncSites: sites, syncOff: off };
      });
      const { syncAll } = await getState();
      if (!message.enabled) {
        // A site allowed on its own gives that access back. Access to every
        // site stays, for the other sites; this one is just no longer sent.
        if (!syncAll) await chrome.permissions.remove({ origins: originsFor(message.domain) }).catch(() => {});
        return { ok: true };
      }
      return pushSignIn(message.domain);
    },
  }[message?.type];
  if (!work) return false;
  work().then(reply, (error) => reply({ ok: false, reason: "error", error: String(error?.message || error) }));
  return true;
});
