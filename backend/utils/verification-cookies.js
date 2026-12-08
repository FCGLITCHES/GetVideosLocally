"use strict";

// The verification window lets the user pass a site's own bot check or sign-in
// inside the app. Its session cookies are then written to cookies.txt (Netscape
// format) so yt-dlp can continue with that same session.

const HEADER = "# Netscape HTTP Cookie File";

// Only web pages can be opened for verification.
function normalizeVerificationUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch (_) {
    return null;
  }
}

// One cookies.txt row for an Electron cookie, or null when it cannot be stored
// (the format has no way to escape tabs or line breaks).
function toNetscapeCookieLine(cookie) {
  if (!cookie || typeof cookie.name !== "string" || !cookie.name) return null;
  const domainName = String(cookie.domain || "").replace(/^\./, "");
  const value = String(cookie.value ?? "");
  const cookiePath = String(cookie.path || "/");
  if (!domainName || !cookiePath.startsWith("/")) return null;
  if ([domainName, cookiePath, cookie.name, value].some((field) => /[\t\r\n]/.test(field))) return null;
  const includeSubdomains = cookie.hostOnly === false || String(cookie.domain || "").startsWith(".");
  const expires = cookie.session || !Number.isFinite(cookie.expirationDate)
    ? 0
    : Math.max(0, Math.floor(cookie.expirationDate));
  return [
    `${cookie.httpOnly ? "#HttpOnly_" : ""}${includeSubdomains ? "." : ""}${domainName}`,
    includeSubdomains ? "TRUE" : "FALSE",
    cookiePath,
    cookie.secure ? "TRUE" : "FALSE",
    String(expires),
    cookie.name,
    value,
  ].join("\t");
}

function cookieRowKey(line) {
  const fields = line.replace(/^#HttpOnly_/, "").split("\t");
  if (fields.length !== 7) return null;
  return `${fields[0].replace(/^\./, "").toLowerCase()}\t${fields[2]}\t${fields[5]}`;
}

// Adds the window's cookies to an existing cookies.txt. A cookie with the same
// site, path and name is replaced; everything else the user imported is kept.
function mergeCookiesText(existingText, cookies) {
  const rows = new Map();
  for (const line of String(existingText || "").replace(/^﻿/, "").split(/\r?\n/)) {
    if (!line.trim() || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
    const key = cookieRowKey(line);
    if (key) rows.set(key, line);
  }
  let added = 0;
  for (const cookie of cookies || []) {
    const line = toNetscapeCookieLine(cookie);
    if (!line) continue;
    rows.set(cookieRowKey(line), line);
    added += 1;
  }
  return { added, text: rows.size ? `${HEADER}\n\n${[...rows.values()].join("\n")}\n` : "" };
}

// True when a cookie belongs to one of the hosts the window visited, so sites
// from an earlier verification are not written again on a later one.
function cookieMatchesHosts(cookie, hosts) {
  const domainName = String(cookie?.domain || "").replace(/^\./, "").toLowerCase();
  if (!domainName) return false;
  for (const host of hosts || []) {
    const name = String(host || "").toLowerCase();
    if (name === domainName || name.endsWith(`.${domainName}`)) return true;
  }
  return false;
}

// Chromium's own user agent without the Electron and app tokens, so the site
// sees the browser engine the window really is.
function browserUserAgent(userAgent, appName) {
  const tokens = ["Electron", appName].filter(Boolean)
    .map((name) => String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return String(userAgent || "")
    .replace(new RegExp(`\\s(?:${tokens.join("|")})/\\S+`, "gi"), "")
    .trim();
}

// Tracks whether the verification window's stored cookies still need to be
// cleared. A failed clear stays pending, and the next verification retries it
// before any cookies from that store can be exported again. `store` keeps the
// pending flag across restarts: it is marked before each clear and unmarked
// only after the clear succeeds, so a failure or a crash leaves it marked.
function createCookieReset(clear, store = {}) {
  let pending = false;
  try { pending = Boolean(store.read?.()); } catch (_) { pending = false; }
  function setPending(value) {
    pending = value;
    try { store.write?.(value); } catch (error) {
      console.warn("Could not record the verification cookie state:", error?.message || error);
    }
  }
  async function reset() {
    setPending(true);
    try {
      await clear();
      setPending(false);
      return true;
    } catch (error) {
      console.warn("Could not clear verification window cookies:", error?.message || error);
      return false;
    }
  }
  // Called before an import is written. Unlike setPending, a failure to record
  // the marker is thrown, so the import stops instead of running unprotected.
  let imports = 0;
  function markPending() {
    store.write?.(true);
    pending = true;
    imports += 1;
  }
  // An export captures this before it reads the store. If an import lands while
  // the read is in flight, the cookies it read predate the import: drop them.
  function beginExport() {
    const startedAt = imports;
    return { isCurrent: () => imports === startedAt && !pending };
  }
  return {
    beginExport,
    markPending,
    reset,
    ensureReset: () => (pending ? reset() : Promise.resolve(true)),
    isPending: () => pending,
  };
}

module.exports = {
  browserUserAgent,
  cookieMatchesHosts,
  createCookieReset,
  mergeCookiesText,
  normalizeVerificationUrl,
  toNetscapeCookieLine,
};
