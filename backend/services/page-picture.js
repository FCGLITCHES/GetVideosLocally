"use strict";

// The picture a site shows for a channel or playlist page.
//
// yt-dlp names one only for YouTube. For any other site the page itself is
// read once: its "og:image" tag, which most sites set to the account's picture
// or the playlist's cover. Only the picture's address is kept; the window
// loads it like any other thumbnail.
const dns = require("dns");
const https = require("https");
const net = require("net");
const zlib = require("zlib");

const MAX_PAGE_BYTES = 1536 * 1024;
const MAX_IMAGE_URL_LENGTH = 2000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8000;
// The longest a whole search may take, redirects and second pages included. A
// slow site costs a follow its picture, never its check.
const TOTAL_BUDGET_MS = 12000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Addresses that are not on the public internet: this computer, the home or
// office network, and reserved ranges. A page there is never read.
const notPublic = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
]) {
  notPublic.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
]) {
  notPublic.addSubnet(address, prefix, "ipv6");
}

function isPublicAddress(address) {
  const text = String(address || "").replace(/^\[|\]$/g, "");
  const family = net.isIP(text);
  if (!family) return false;
  if (family === 4) return !notPublic.check(text, "ipv4");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  if (mapped) return !notPublic.check(mapped[1], "ipv4");
  if (/^::ffff:/i.test(text)) return false;
  return !notPublic.check(text, "ipv6");
}

// dns.lookup that refuses a name pointing anywhere but the public internet.
// It is handed to the request itself, so the address that was checked is the
// address that gets connected to.
function publicLookup(hostname, options, callback) {
  const done = typeof options === "function" ? options : callback;
  const settings = typeof options === "function" ? {} : options;
  dns.lookup(hostname, settings, (error, address, family) => {
    if (error) return done(error);
    const all = Array.isArray(address) ? address : [{ address, family }];
    if (!all.length || !all.every((item) => isPublicAddress(item.address))) {
      return done(Object.assign(new Error("Not a public address"), { code: "ENOTPUBLIC" }));
    }
    return done(null, address, family);
  });
}

// A numbered character, or nothing when the number names none.
function numbered(code) {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => numbered(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, digits) => numbered(Number(digits)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Every value the page gives for these names, in the order of the names.
function metaContents(html, names) {
  const tags = html.match(/<meta\b[^>]{0,4000}>/gi) || [];
  const values = [];
  for (const name of names) {
    for (const tag of tags) {
      const key = /\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag);
      if (!key || key[1].toLowerCase() !== name) continue;
      const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      const value = content ? decodeEntities(content[1] ?? content[2]).trim() : "";
      if (value) values.push(value);
    }
  }
  return values;
}

// TikTok sets no og:image on an account page; the picture is in the page's data.
function tiktokAvatar(html) {
  const found = /"avatarMedium"\s*:\s*("(?:[^"\\]|\\.){1,3000}")/.exec(html);
  if (!found) return "";
  try {
    return String(JSON.parse(found[1]));
  } catch {
    return "";
  }
}

function cleanPictureUrl(value, pageUrl) {
  if (!value) return null;
  let parsed;
  try {
    parsed = new URL(value, pageUrl);
  } catch {
    return null;
  }
  // The window loads this address, so it must be one the app itself would read:
  // https, no sign-in, the usual port, and not a machine on the local network.
  if (!checkPageUrl(parsed.href)) return null;
  // A site-wide icon or logo says nothing about the channel: some sites put
  // their own logo on every page that has no picture.
  const file = parsed.pathname.split("/").pop() || "";
  if (/favicon|\.ico$/i.test(parsed.pathname) || /(?:^|[-_.])logo(?:[-_.\d]|$)|placeholder|default[-_]?(?:avatar|image|og|share)/i.test(file)) return null;
  return parsed.href.length <= MAX_IMAGE_URL_LENGTH ? parsed.href : null;
}

// -> the picture's https address, or null.
function pictureFromHtml(html, pageUrl) {
  const text = String(html || "");
  let host = "";
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const candidates = [];
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) candidates.push(tiktokAvatar(text));
  // Each is tried in turn: a page may name its site icon first and the
  // account's picture second.
  candidates.push(...metaContents(text, ["og:image", "og:image:secure_url", "twitter:image", "twitter:image:src"]));
  for (const candidate of candidates) {
    const cleaned = cleanPictureUrl(candidate, pageUrl);
    if (cleaned) return cleaned;
  }
  return null;
}

function checkPageUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) return null;
  if (!net.isIP(host) && (!host.includes(".") || /\.(?:local|localhost|internal|lan|home)$/i.test(host))) return null;
  return parsed;
}

function unpack(response) {
  const encoding = String(response.headers["content-encoding"] || "").toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(zlib.createGunzip());
  if (encoding === "deflate") return response.pipe(zlib.createInflate());
  if (encoding === "br") return response.pipe(zlib.createBrotliDecompress());
  return response;
}

// Reads one page. -> { html } | { redirect } | {}
function readPage(parsed, { get, lookup, timeoutMs, type = /html/i }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const request = get(
      parsed,
      {
        lookup,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en",
          "Accept-Encoding": "gzip, deflate, br",
        },
      },
      (response) => {
        const status = response.statusCode || 0;
        // A body that is not wanted is dropped with its connection, not read.
        if (status >= 300 && status < 400 && response.headers.location) {
          finish({ redirect: response.headers.location });
          request.destroy();
          return undefined;
        }
        if (status !== 200 || !type.test(String(response.headers["content-type"] || ""))) {
          finish({});
          request.destroy();
          return undefined;
        }
        const chunks = [];
        let size = 0;
        let done = false;
        const body = unpack(response);
        const end = () => {
          if (done) return;
          done = true;
          finish({ html: Buffer.concat(chunks).toString("utf8") });
        };
        body.on("data", (chunk) => {
          if (done) return;
          chunks.push(chunk);
          size += chunk.length;
          // The tags wanted sit near the top; a huge page is cut, not refused.
          // Nothing more is read or unpacked after the cut.
          if (size >= MAX_PAGE_BYTES) {
            end();
            if (body !== response) body.destroy();
            request.destroy();
          }
        });
        body.on("end", end);
        body.on("error", end);
        return undefined;
      },
    );
    const timer = setTimeout(() => {
      request.destroy();
      finish({});
    }, timeoutMs);
    request.on("error", () => finish({}));
  });
}

// An account's list of uploads (".../name/videos") often carries the site's
// logo where the account page itself (".../name") carries the account's picture.
const UPLOADS_PAGE = /\/(?:videos|clips|tracks|shorts|streams|reposts|popular-tracks)\/?$/i;

function pagesToAsk(pageUrl) {
  const parsed = checkPageUrl(pageUrl);
  if (!parsed) return [];
  if (parsed.search || !UPLOADS_PAGE.test(parsed.pathname)) return [parsed.href];
  const account = new URL(parsed.href);
  account.pathname = account.pathname.replace(UPLOADS_PAGE, "") || "/";
  return account.pathname === "/" ? [parsed.href] : [account.href, parsed.href];
}

// The picture for a channel or playlist page, or null. Never throws: a follow
// works the same without a picture.
async function findPagePicture(pageUrl, options = {}) {
  let timer;
  const outOfTime = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), options.budgetMs ?? TOTAL_BUDGET_MS);
    timer.unref?.();
  });
  const search = (async () => {
    for (const page of pagesToAsk(pageUrl)) {
      const picture = await pictureOfPage(page, options);
      if (picture) return picture;
    }
    return null;
  })();
  try {
    return await Promise.race([search, outOfTime]);
  } finally {
    clearTimeout(timer);
  }
}

async function pictureOfPage(pageUrl, { get = https.get, lookup = publicLookup, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    let current = checkPageUrl(pageUrl);
    for (let hop = 0; current && hop <= MAX_REDIRECTS; hop += 1) {
      const page = await readPage(current, { get, lookup, timeoutMs });
      if (page.html !== undefined) return pictureFromHtml(page.html, current.href);
      if (!page.redirect) return null;
      let next;
      try {
        next = new URL(page.redirect, current).href;
      } catch {
        return null;
      }
      current = checkPageUrl(next);
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = { findPagePicture, pictureFromHtml, isPublicAddress, publicLookup, checkPageUrl, decodeEntities, readPage };
