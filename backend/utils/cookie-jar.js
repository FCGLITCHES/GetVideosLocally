"use strict";

// One cookies.txt holds the sign-ins for every site. yt-dlp reads it for each
// download and only sends a site its own cookies, so cookies for YouTube,
// Reddit and any other site can live side by side.
//
// An import replaces the cookies of the sites it contains and keeps every
// other site, so importing Reddit cookies no longer wipes a YouTube sign-in.
// Sites are grouped by family: a YouTube export also carries google.com
// cookies, and both belong to the one YouTube sign-in.

const HEADER = "# Netscape HTTP Cookie File";

// Sites whose sign-in cookie is known. When the first of these expires, the
// sign-in is gone, so it sets the date shown to the user. A site that is not
// listed is still saved and used; the app just cannot tell when it expires.
const KNOWN_SITES = [
  { id: "youtube", label: "YouTube", domains: ["youtube.com", "google.com", "youtu.be"], login: ["SID", "__Secure-1PSID", "__Secure-3PSID", "LOGIN_INFO"] },
  { id: "reddit", label: "Reddit", domains: ["reddit.com", "redd.it"], login: ["reddit_session"] },
  { id: "instagram", label: "Instagram", domains: ["instagram.com"], login: ["sessionid"] },
  { id: "facebook", label: "Facebook", domains: ["facebook.com", "fb.watch"], login: ["c_user"] },
  { id: "x", label: "X", domains: ["x.com", "twitter.com"], login: ["auth_token"] },
  { id: "tiktok", label: "TikTok", domains: ["tiktok.com"], login: ["sessionid"] },
  { id: "twitch", label: "Twitch", domains: ["twitch.tv"], login: ["auth-token"] },
  { id: "patreon", label: "Patreon", domains: ["patreon.com"], login: ["session_id"] },
  { id: "bilibili", label: "Bilibili", domains: ["bilibili.com"], login: ["SESSDATA"] },
  { id: "niconico", label: "Niconico", domains: ["nicovideo.jp"], login: ["user_session"] },
  { id: "vimeo", label: "Vimeo", domains: ["vimeo.com"], login: [] },
  { id: "dailymotion", label: "Dailymotion", domains: ["dailymotion.com"], login: [] },
  { id: "soundcloud", label: "SoundCloud", domains: ["soundcloud.com"], login: [] },
];

const EXPIRY_WARNING_MS = 3 * 24 * 60 * 60 * 1000;
// Second-level labels that are part of a country suffix (example.co.uk).
const SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "ne", "or", "go", "gob", "nic"]);

// Addresses where every name under them is somebody else's site: shared
// hosting, page builders, home addresses. foo.github.io and bar.github.io have
// nothing to do with each other, so each is a site of its own. From the
// private section of the Public Suffix List; "*." stands for any one name.
// Keep in step with SHARED_HOSTS in browser-extension/common.js.
const SHARED_HOSTS = new Set([
  "appspot.com", "*.r.appspot.com", "blogspot.com", "web.app", "firebaseapp.com", "cloudfunctions.net", "*.run.app", "translate.goog",
  "github.io", "githubusercontent.com", "gitlab.io", "codeberg.page", "srht.site",
  "netlify.app", "vercel.app", "vercel.dev", "now.sh", "pages.dev", "workers.dev", "r2.dev", "trycloudflare.com",
  "herokuapp.com", "fly.dev", "onrender.com", "up.railway.app", "deno.dev", "surge.sh", "csb.app",
  "repl.co", "replit.app", "*.replit.dev", "hf.space", "streamlit.app", "lovable.app", "bolt.host",
  "azurewebsites.net", "azurestaticapps.net", "web.core.windows.net", "blob.core.windows.net",
  "cloudfront.net", "s3.amazonaws.com", "ondigitalocean.app", "*.digitaloceanspaces.com",
  "wixsite.com", "wixstudio.com", "myshopify.com", "webflow.io", "framer.app", "framer.website", "framer.media",
  "carrd.co", "square.site", "bubbleapps.io", "notion.site", "gitbook.io", "readthedocs.io",
  "pythonanywhere.com", "yolasite.com", "altervista.org",
  "ngrok.io", "ngrok.app", "ngrok-free.app",
  "duckdns.org", "ddns.net", "hopto.org", "zapto.org", "no-ip.org", "dyndns.org", "synology.me", "myqnapcloud.com",
  "is-a.dev", "eu.org", "pp.ua",
]);

// How many labels at the end of a host make up a shared address; 0 for none.
function sharedHostLength(labels) {
  for (let count = Math.min(labels.length, 4); count >= 2; count -= 1) {
    const tail = labels.slice(-count);
    if (SHARED_HOSTS.has(tail.join(".")) || SHARED_HOSTS.has(`*.${tail.slice(1).join(".")}`)) return count;
  }
  return 0;
}

function registrableDomain(host) {
  const labels = String(host || "").toLowerCase().replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
  // An IP address is its own site: 192.168.1.5 and 10.0.1.5 are different.
  if (labels.length > 2 && labels.every((label) => /^\d+$/.test(label))) return labels.join(".");
  const shared = sharedHostLength(labels);
  if (shared) return labels.slice(-(shared + 1)).join(".");
  if (labels.length <= 2) return labels.join(".");
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  const take = tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join(".");
}

// The site a cookie domain or page host belongs to: { id, label, login }.
function siteForHost(host) {
  const domain = registrableDomain(host);
  if (!domain) return null;
  const known = KNOWN_SITES.find((site) => site.domains.includes(domain));
  if (known) return known;
  return { id: domain, label: domain, domains: [domain], login: [] };
}

function siteForUrl(url) {
  try {
    return siteForHost(new URL(url).hostname);
  } catch (_) {
    return null;
  }
}

function isRowLine(line) {
  return Boolean(line.trim()) && (!line.startsWith("#") || line.startsWith("#HttpOnly_"));
}

// The cookie rows of a cookies.txt, in file order. Malformed rows are dropped.
function parseCookieRows(text) {
  const rows = [];
  for (const line of String(text || "").replace(/^﻿/, "").split(/\r?\n/)) {
    if (!isRowLine(line)) continue;
    const fields = line.replace(/^#HttpOnly_/, "").split("\t");
    if (fields.length !== 7 || !fields[0] || !fields[5]) continue;
    const host = fields[0].replace(/^\./, "").toLowerCase();
    const site = siteForHost(host);
    if (!site) continue;
    rows.push({
      line,
      host,
      path: fields[2],
      expires: Number(fields[4]) || 0,
      name: fields[5],
      siteId: site.id,
      key: `${host}\t${fields[2]}\t${fields[5]}`,
    });
  }
  return rows;
}

function serializeRows(rows) {
  return rows.length ? `${HEADER}\n\n${rows.map((row) => row.line).join("\n")}\n` : "";
}

function dedupe(rows) {
  const byKey = new Map();
  for (const row of rows) {
    byKey.delete(row.key);
    byKey.set(row.key, row);
  }
  return [...byKey.values()];
}

// Adds an imported cookies.txt to the saved one. Every site in the import
// replaces that site's saved cookies; all other sites are kept.
function mergeCookieImport(existingText, importedText) {
  const imported = parseCookieRows(importedText);
  const replaced = new Set(imported.map((row) => row.siteId));
  const kept = parseCookieRows(existingText).filter((row) => !replaced.has(row.siteId));
  const rows = dedupe([...kept, ...imported]);
  return { text: serializeRows(rows), sites: [...replaced] };
}

// The saved cookies without one site.
function removeCookieSite(text, siteId) {
  const rows = parseCookieRows(text);
  const kept = rows.filter((row) => row.siteId !== siteId);
  return { text: serializeRows(kept), removed: rows.length - kept.length };
}

function hasCookiesForUrl(text, url) {
  const site = siteForUrl(url);
  return Boolean(site) && parseCookieRows(text).some((row) => row.siteId === site.id);
}

// YouTube answers a download that carries signed-out YouTube cookies (left by
// visiting it without signing in) as if a sign-in had been rejected, while
// the same download without them can work. Those cookies are left out.
const SIGNED_OUT_UNUSED = new Set(["youtube"]);

function isSignInCookie(site, name, expires, now) {
  return site.login.includes(name) && (!expires || expires * 1000 > now);
}

// True when the saved cookies for this link's site hold no sign-in, on a
// site whose signed-out cookies do more harm than good.
function hasOnlySignedOutCookies(text, url, now = Date.now()) {
  const site = siteForUrl(url);
  if (!site || !SIGNED_OUT_UNUSED.has(site.id)) return false;
  const rows = parseCookieRows(text).filter((row) => row.siteId === site.id);
  return rows.length > 0 && !rows.some((row) => isSignInCookie(site, row.name, row.expires, now));
}

// The cookies of a browser session without the sites above when that session
// is not signed in to them. Each cookie has a domain, name and expiry date
// (seconds, or none for a session cookie).
function withoutSignedOutSessions(cookies, now = Date.now()) {
  const list = Array.isArray(cookies) ? cookies : [];
  const siteOf = (cookie) => siteForHost(String(cookie?.domain || "").replace(/^\./, ""));
  const signedIn = new Set();
  for (const cookie of list) {
    const site = siteOf(cookie);
    if (site && SIGNED_OUT_UNUSED.has(site.id)
      && isSignInCookie(site, cookie.name, cookie.session ? 0 : Number(cookie.expirationDate) || 0, now)) {
      signedIn.add(site.id);
    }
  }
  return list.filter((cookie) => {
    const site = siteOf(cookie);
    return !site || !SIGNED_OUT_UNUSED.has(site.id) || signedIn.has(site.id);
  });
}

// Each site's saved cookie lines, in a stable order, to tell whether a site
// changed between two versions of the file.
function siteSnapshots(rows) {
  const bySite = new Map();
  for (const row of rows) {
    if (!bySite.has(row.siteId)) bySite.set(row.siteId, []);
    bySite.get(row.siteId).push(row.line);
  }
  return new Map([...bySite].map(([id, lines]) => [id, lines.sort().join("\n")]));
}

// yt-dlp writes its cookie jar back when it exits. Each run gets its own copy
// (base) of the saved file; afterwards the cookies yt-dlp changed in that copy
// (run) are written to the saved file (current), but only for sites the saved
// file still holds exactly as the run started with them. A site that was
// imported again, removed or updated by another run meanwhile keeps what it
// has now, so an old run never mixes its cookies into a newer sign-in.
// Returns null when nothing changes.
function mergeRunCookies(baseText, runText, currentText) {
  const baseRows = parseCookieRows(baseText);
  const base = new Map(baseRows.map((row) => [row.key, row.line]));
  const current = parseCookieRows(currentText);
  if (!current.length && baseRows.length) return null;
  const currentByKey = new Map(current.map((row) => [row.key, row]));
  const baseSites = siteSnapshots(baseRows);
  const currentSites = siteSnapshots(current);
  let changed = false;
  const additions = [];
  for (const row of parseCookieRows(runText)) {
    const before = base.get(row.key);
    if (before === row.line) continue;
    if (baseSites.get(row.siteId) !== currentSites.get(row.siteId)) continue;
    const now = currentByKey.get(row.key);
    if ((now ? now.line : undefined) !== before) continue;
    if (now) {
      now.line = row.line;
    } else {
      additions.push(row);
    }
    changed = true;
  }
  return changed ? serializeRows([...current, ...additions]) : null;
}

function loginState(rows, names, nowSec) {
  const states = names
    .map((name) => {
      const matching = rows.filter((row) => row.name === name);
      if (!matching.length) return null;
      const best = matching.reduce((a, b) => (a.expires === 0 || (b.expires !== 0 && a.expires >= b.expires) ? a : b));
      return best.expires === 0 ? { state: "session" } : { state: best.expires < nowSec ? "expired" : "valid", expires: best.expires };
    })
    .filter(Boolean);
  return states;
}

// One entry per saved site, for the settings screen and the cookies window.
// status: valid | expiring | expired | session | no-login | saved
// Only states, dates and counts: never cookie names or values.
function summarizeCookieSites(text, now = Date.now()) {
  const nowSec = now / 1000;
  const groups = new Map();
  for (const row of parseCookieRows(text)) {
    if (!groups.has(row.siteId)) groups.set(row.siteId, []);
    groups.get(row.siteId).push(row);
  }
  const sites = [];
  for (const [id, rows] of groups) {
    const site = KNOWN_SITES.find((entry) => entry.id === id) || { id, label: id, login: [] };
    const entry = { id, label: site.label, count: rows.length, known: site.login.length > 0 };
    if (site.login.length) {
      const login = loginState(rows, site.login, nowSec);
      const valid = login.filter((state) => state.state === "valid");
      if (!login.length) {
        entry.status = "no-login";
      } else if (valid.length) {
        const expiresAt = Math.min(...valid.map((state) => state.expires)) * 1000;
        entry.status = expiresAt - now <= EXPIRY_WARNING_MS ? "expiring" : "valid";
        entry.expiresAt = expiresAt;
      } else if (login.some((state) => state.state === "session")) {
        entry.status = "session";
      } else {
        entry.status = "expired";
        entry.expiresAt = Math.max(...login.map((state) => state.expires)) * 1000;
      }
    } else {
      // Without a known sign-in cookie there is no expiry to report.
      entry.status = "saved";
    }
    sites.push(entry);
  }
  return sites.sort((a, b) => a.label.localeCompare(b.label));
}

module.exports = {
  KNOWN_SITES,
  hasCookiesForUrl,
  hasOnlySignedOutCookies,
  mergeCookieImport,
  mergeRunCookies,
  parseCookieRows,
  registrableDomain,
  SHARED_HOSTS,
  removeCookieSite,
  siteForHost,
  siteForUrl,
  summarizeCookieSites,
  withoutSignedOutSessions,
};
