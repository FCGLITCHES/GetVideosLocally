"use strict";

// The GetVideosLocally browser extension talks to the app over these routes,
// on 127.0.0.1 only.
//
// Connecting: the extension makes a random key and opens
// getvideoslocally://connect?key=... The app asks the person to confirm, then
// stores only the key's SHA-256 (extension-pairings.json in app data). After
// that, every request carries the key.
//
// The extension also checks that it is talking to this app and not to some
// other program on the same port: /hello answers a nonce with an HMAC keyed by
// the stored hash, which only an app that holds the pairing can compute. The
// extension sends cookies only after that check.
//
// Web pages cannot use these routes: browsers send a page's own origin, and
// only browser-extension origins are accepted.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { isValidToken } = require("../middleware/auth");
const { mergeCookieImport, siteForHost, siteForUrl, summarizeCookieSites } = require("../utils/cookie-jar");
const { toNetscapeCookieLine } = require("../utils/verification-cookies");

const PAIRINGS_FILE = "extension-pairings.json";
const EXTENSION_ORIGIN = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\/[0-9a-z-]{8,64}$/i;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const MAX_COOKIES = 3000;
// What this app understands beyond links and sign-ins, so the extension
// only offers what works: a video quality with a link, download progress, and
// sites on a shared hosting address kept apart (foo.github.io is its own site).
// "choices": it tells the extension about Smart download and takes a file type
// with a link.
const FEATURES = ["quality", "progress", "shared-hosts", "choices"];
// Video heights the extension's quality buttons may ask for.
const VIDEO_QUALITIES = new Set(["4320", "2160", "1440", "1080", "720", "480", "360"]);
// File types the extension may ask for, with the qualities of each kind.
const VIDEO_FORMATS = new Set(["mp4", "mkv", "mov", "webm"]);
const AUDIO_FORMATS = new Set(["mp3", "wav", "m4a", "opus", "flac"]);
const AUDIO_QUALITIES = new Set(["320", "256", "192", "128"]);

// A file type and quality the app knows, or null. "highest" is the best there is.
function cleanChoice(format, quality) {
  const name = String(format || "");
  const isAudio = AUDIO_FORMATS.has(name);
  if (!isAudio && !VIDEO_FORMATS.has(name)) return null;
  const known = isAudio ? AUDIO_QUALITIES : VIDEO_QUALITIES;
  return { format: name, quality: known.has(String(quality)) ? String(quality) : "highest" };
}

// What the app's window says about links from the browser: whether Smart
// download is on, and the file type and quality it uses. Null if it makes no sense.
function cleanBrowserChoices(value) {
  const choice = cleanChoice(value?.format, value?.quality);
  return choice && typeof value.smart === "boolean" ? { smart: value.smart, ...choice } : null;
}

function hashKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex");
}

function pairingsPath(userDataPath) {
  return path.join(userDataPath, PAIRINGS_FILE);
}

function readPairings(userDataPath) {
  try {
    const list = JSON.parse(fs.readFileSync(pairingsPath(userDataPath), "utf8"));
    return Array.isArray(list) ? list.filter((entry) => entry && typeof entry.keyHash === "string") : [];
  } catch (_) {
    return [];
  }
}

function writePairings(userDataPath, list) {
  const file = pairingsPath(userDataPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(list, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, file);
}

// A browser name as the extension reports it, kept short and plain.
function cleanBrowserName(value) {
  const name = String(value || "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40);
  return name || "Browser";
}

function isValidKey(key) {
  return typeof key === "string" && KEY_PATTERN.test(key);
}

function addPairing(userDataPath, key, browser, now = Date.now()) {
  if (!isValidKey(key)) throw new TypeError("Invalid extension key");
  const keyHash = hashKey(key);
  const list = readPairings(userDataPath).filter((entry) => entry.keyHash !== keyHash);
  const pairing = { id: crypto.randomBytes(8).toString("hex"), browser: cleanBrowserName(browser), keyHash, createdAt: now };
  list.push(pairing);
  writePairings(userDataPath, list);
  return publicPairing(pairing);
}

function removePairing(userDataPath, id) {
  const list = readPairings(userDataPath);
  const kept = list.filter((entry) => entry.id !== id);
  if (kept.length !== list.length) writePairings(userDataPath, kept);
  return list.length - kept.length;
}

function publicPairing(entry) {
  return { id: entry.id, browser: entry.browser, createdAt: entry.createdAt };
}

function listPairings(userDataPath) {
  return readPairings(userDataPath).map(publicPairing);
}

function findPairing(userDataPath, key) {
  if (!isValidKey(key)) return null;
  const keyHash = hashKey(key);
  return readPairings(userDataPath).find((entry) => isValidToken(entry.keyHash, keyHash)) || null;
}

// What the extension expects back for a nonce: HMAC-SHA256 keyed by sha256(key).
function proofFor(keyHash, nonce) {
  return crypto.createHmac("sha256", Buffer.from(keyHash, "hex")).update(String(nonce)).digest("hex");
}

function bearerKey(req) {
  const header = req.headers.authorization;
  return typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

function normalizePageUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const parsed = new URL(value.trim());
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch (_) {
    return null;
  }
}

// Netscape cookies.txt text for one site from chrome.cookies objects. Cookies
// of any other site are dropped, so the extension can only update the site
// the person chose.
function cookiesTextForSite(siteId, cookies) {
  const lines = [];
  for (const cookie of cookies) {
    const site = siteForHost(String(cookie?.domain || "").replace(/^\./, ""));
    if (!site || site.id !== siteId) continue;
    const line = toNetscapeCookieLine(cookie);
    if (line) lines.push(line);
  }
  return lines.length ? `# Netscape HTTP Cookie File\n${lines.join("\n")}\n` : "";
}

function createExtensionRouter({
  port,
  userDataPath,
  cookiesPath,
  appVersion,
  deliverLink,
  getProgress = () => ({ active: 0, queued: 0, percent: 0 }),
  getBrowserChoices = () => null,
  changeBrowserChoices = () => false,
  isBlockedUrl = () => false,
  onSignInSaved = () => {},
  limiter = (_req, _res, next) => next(),
  logger = console,
}) {
  const router = express.Router();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  router.use((req, res, next) => {
    const origin = req.headers.origin;
    // Chrome sends no Origin on an extension's GET, so a bare GET may only
    // say hello. Everything that acts must come from an extension origin.
    const helloWithoutOrigin = !origin && req.method === "GET" && req.path === "/hello";
    if (!allowedHosts.has(String(req.headers.host || "").toLowerCase()) ||
        (!helloWithoutOrigin && !EXTENSION_ORIGIN.test(origin || ""))) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });
  router.use(limiter);
  router.use(express.json({ limit: "2mb" }));

  // Identifies the app. With a key and a nonce it also proves it holds the
  // pairing, so the extension knows it is not talking to another program.
  router.get("/hello", (req, res) => {
    const pairing = findPairing(userDataPath, bearerKey(req));
    const nonce = typeof req.query.nonce === "string" && /^[0-9a-f]{32,128}$/.test(req.query.nonce) ? req.query.nonce : null;
    res.json({
      app: "GetVideosLocally",
      version: appVersion,
      features: FEATURES,
      connected: Boolean(pairing),
      proof: pairing && nonce ? proofFor(pairing.keyHash, nonce) : undefined,
      // Only a connected browser hears what the person chose.
      choices: pairing ? getBrowserChoices() || undefined : undefined,
    });
  });

  router.use((req, res, next) => {
    req.pairing = findPairing(userDataPath, bearerKey(req));
    if (!req.pairing) {
      return res.status(401).json({ error: "Not connected" });
    }
    return next();
  });

  router.post("/download", (req, res) => {
    const url = normalizePageUrl(req.body?.url);
    if (!url) return res.status(400).json({ error: "This page cannot be downloaded." });
    if (isBlockedUrl(url)) return res.status(403).json({ error: "This site is blocked in the app." });
    // A file type and quality picked in the popup: this download uses them
    // and starts right away, whatever Smart download is set to.
    const picked = cleanChoice(req.body?.format, req.body?.quality);
    if (picked) return deliver(req, res, { url, kind: AUDIO_FORMATS.has(picked.format) ? "audio" : "video", ...picked });
    const kind = req.body?.kind === "audio" ? "audio" : "video";
    // A quality picked in the extension's popup. Without one, the app's own
    // "Downloads from your browser" choices apply.
    const quality = kind === "video" && VIDEO_QUALITIES.has(String(req.body?.quality)) ? String(req.body.quality) : undefined;
    return deliver(req, res, { url, kind, ...(quality ? { quality } : {}) });
  });

  function deliver(req, res, link) {
    const delivered = deliverLink({ ...link, browser: req.pairing.browser || "" });
    if (!delivered) {
      return res.status(503).json({ error: "The app window is not ready." });
    }
    // "duplicate": the same video is already queued or downloading, so the
    // app shows that download instead of starting a second copy.
    const duplicate = delivered === "duplicate";
    logger.info?.(
      duplicate
        ? `[Extension] Received a ${link.kind} link that is already downloading.`
        : `[Extension] Received a ${link.kind} link from the browser extension.`,
    );
    return res.json(duplicate ? { ok: true, duplicate: true } : { ok: true });
  }

  // The popup's Smart download switch is the app's own setting, so the app's
  // window saves it. `quality` is the one picked in the popup before 1.3.
  router.post("/choices", (req, res) => {
    const smart = typeof req.body?.smart === "boolean" ? req.body.smart : undefined;
    const quality = VIDEO_QUALITIES.has(String(req.body?.quality)) ? String(req.body.quality) : undefined;
    if (smart === undefined && !quality) return res.status(400).json({ error: "Nothing to change." });
    const choices = changeBrowserChoices({ ...(smart === undefined ? {} : { smart }), ...(quality ? { quality } : {}) });
    if (!choices) return res.status(503).json({ error: "The app window is not ready." });
    return res.json({ ok: true, choices });
  });

  // How the app's downloads are doing, for the extension's toolbar button.
  // Numbers only: no titles, links or file names. A POST, because a browser
  // sends an extension's origin with a POST and not with a GET.
  router.post("/progress", (_req, res) => {
    const { active = 0, queued = 0, percent = 0 } = getProgress() || {};
    res.json({ active, queued, percent });
  });

  // Replaces the saved cookies of one site with the browser's current ones.
  router.post("/cookies", (req, res) => {
    const url = normalizePageUrl(req.body?.url);
    const site = url && siteForUrl(url);
    const cookies = req.body?.cookies;
    if (!site || !Array.isArray(cookies) || cookies.length > MAX_COOKIES) {
      return res.status(400).json({ error: "Send the cookies of one site." });
    }
    const imported = cookiesTextForSite(site.id, cookies);
    if (!imported) return res.json({ ok: true, saved: 0, site: site.label });
    try {
      let existing = "";
      try { existing = fs.readFileSync(cookiesPath, "utf8"); } catch (_) { /* first sign-in */ }
      const { text } = mergeCookieImport(existing, imported);
      fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
      const tempPath = `${cookiesPath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, text, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tempPath, cookiesPath);
      const summary = summarizeCookieSites(text).find((entry) => entry.id === site.id);
      logger.info?.(`[Extension] Updated the saved ${site.label} sign-in from the browser.`);
      onSignInSaved({ url: new URL(url).origin, status: summary?.status || "saved" });
      return res.json({ ok: true, site: site.label, status: summary?.status || "saved" });
    } catch (error) {
      logger.warn?.(`[Extension] Could not save cookies: ${error.message}`);
      return res.status(500).json({ error: "The app could not save the sign-in." });
    }
  });

  return router;
}

module.exports = {
  EXTENSION_ORIGIN,
  FEATURES,
  VIDEO_QUALITIES,
  addPairing,
  cleanBrowserChoices,
  cookiesTextForSite,
  createExtensionRouter,
  findPairing,
  hashKey,
  isValidKey,
  listPairings,
  proofFor,
  removePairing,
};
