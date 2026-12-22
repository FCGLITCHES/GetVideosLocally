"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  hasCookiesForUrl,
  hasOnlySignedOutCookies,
  mergeCookieImport,
  mergeRunCookies,
  parseCookieRows,
  registrableDomain,
  removeCookieSite,
  siteForUrl,
  summarizeCookieSites,
  withoutSignedOutSessions,
} = require("../backend/utils/cookie-jar");

const NOW = Date.UTC(2026, 11, 12);
const DAY = 24 * 60 * 60;
const future = (days) => String(Math.floor(NOW / 1000) + days * DAY);
const row = (domain, name, value, expires = future(300)) =>
  [domain, "TRUE", "/", "TRUE", expires, name, value].join("\t");
const file = (...rows) => `# Netscape HTTP Cookie File\n${rows.join("\n")}\n`;

const YOUTUBE = file(row(".youtube.com", "SID", "yt1"), row(".google.com", "SID", "g1"), row(".youtube.com", "PREF", "p"));
const REDDIT = file(row(".reddit.com", "reddit_session", "r1"), row(".reddit.com", "token_v2", "t"));

test("sites are grouped by family and registrable domain", () => {
  assert.equal(siteForUrl("https://www.youtube.com/watch?v=x").id, "youtube");
  assert.equal(siteForUrl("https://accounts.google.com/").id, "youtube");
  assert.equal(siteForUrl("https://old.reddit.com/r/videos").id, "reddit");
  assert.equal(siteForUrl("https://v.redd.it/abc").id, "reddit");
  assert.equal(siteForUrl("https://twitter.com/a").id, "x");
  assert.equal(registrableDomain("player.bbc.co.uk"), "bbc.co.uk");
  assert.equal(siteForUrl("https://media.example.org/v").id, "example.org");
  assert.equal(siteForUrl("not a url"), null);
});

test("importing Reddit cookies keeps the saved YouTube sign-in", () => {
  const { text, sites } = mergeCookieImport(YOUTUBE, REDDIT);
  assert.deepEqual(sites, ["reddit"]);
  const names = parseCookieRows(text).map((entry) => `${entry.siteId}:${entry.name}`);
  assert.deepEqual(names.sort(), ["reddit:reddit_session", "reddit:token_v2", "youtube:PREF", "youtube:SID", "youtube:SID"].sort());
  assert.ok(text.startsWith("# Netscape HTTP Cookie File\n"));
});

test("importing a site again replaces only that site, including its google.com cookies", () => {
  const saved = mergeCookieImport(YOUTUBE, REDDIT).text;
  const fresh = file(row(".youtube.com", "SID", "yt2"));
  const { text } = mergeCookieImport(saved, fresh);
  const rows = parseCookieRows(text);
  assert.deepEqual(rows.filter((entry) => entry.siteId === "youtube").map((entry) => entry.line.split("\t")[6]), ["yt2"]);
  assert.equal(rows.filter((entry) => entry.siteId === "reddit").length, 2);
});

test("removing a site keeps the others; removing the last leaves an empty file", () => {
  const saved = mergeCookieImport(YOUTUBE, REDDIT).text;
  const withoutYoutube = removeCookieSite(saved, "youtube");
  assert.equal(withoutYoutube.removed, 3);
  assert.deepEqual(summarizeCookieSites(withoutYoutube.text, NOW).map((site) => site.id), ["reddit"]);
  assert.equal(removeCookieSite(withoutYoutube.text, "reddit").text, "");
});

test("hasCookiesForUrl matches the site being downloaded", () => {
  assert.equal(hasCookiesForUrl(REDDIT, "https://www.reddit.com/r/x/comments/1"), true);
  assert.equal(hasCookiesForUrl(REDDIT, "https://www.youtube.com/watch?v=1"), false);
});

test("each site reports its own sign-in state", () => {
  const text = [
    file(row(".youtube.com", "SID", "a", future(1))),
    file(row(".reddit.com", "reddit_session", "b", future(60))),
    file(row(".instagram.com", "csrftoken", "c")),
    file(row(".vimeo.com", "vuid", "d")),
    file(row(".x.com", "auth_token", "e", String(Math.floor(NOW / 1000) - DAY))),
    file(row(".tiktok.com", "sessionid", "f", "0")),
  ].reduce((saved, next) => mergeCookieImport(saved, next).text, "");
  const byId = Object.fromEntries(summarizeCookieSites(text, NOW).map((site) => [site.id, site]));
  assert.equal(byId.youtube.status, "expiring");
  assert.equal(byId.reddit.status, "valid");
  assert.equal(byId.reddit.expiresAt, (Math.floor(NOW / 1000) + 60 * DAY) * 1000);
  assert.equal(byId.instagram.status, "no-login");
  assert.equal(byId.vimeo.status, "saved");
  assert.equal(byId.vimeo.count, 1);
  assert.equal(byId.x.status, "expired");
  assert.equal(byId.tiktok.status, "session");
  // Names and values never leave the module.
  assert.doesNotMatch(JSON.stringify(byId), /auth_token|reddit_session|"a"|vuid/);
});

test("cookies yt-dlp changed during a run are carried back", () => {
  const base = mergeCookieImport(YOUTUBE, REDDIT).text;
  const run = base.replace("yt1", "yt1-rotated") + row(".youtube.com", "NEW", "n") + "\n";
  const merged = mergeRunCookies(base, run, base);
  assert.match(merged, /yt1-rotated/);
  assert.match(merged, /\tNEW\tn/);
  assert.match(merged, /reddit_session\tr1/);
});

test("a run never overwrites an import, a removed site or a cleared file", () => {
  const base = mergeCookieImport(YOUTUBE, REDDIT).text;
  const run = base.replace("yt1", "stale-rotation").replace("r1", "r1-rotated");

  // A fresh YouTube import landed while the run went on: the import wins.
  const imported = mergeCookieImport(base, file(row(".youtube.com", "SID", "fresh"))).text;
  const afterImport = mergeRunCookies(base, run, imported);
  assert.doesNotMatch(afterImport, /stale-rotation/);
  assert.match(afterImport, /\tSID\tfresh/);
  assert.match(afterImport, /r1-rotated/);

  // Reddit was removed meanwhile: it stays removed.
  const removed = removeCookieSite(base, "reddit").text;
  assert.doesNotMatch(mergeRunCookies(base, run, removed) || "", /reddit/);

  // Everything was cleared: nothing comes back.
  assert.equal(mergeRunCookies(base, run + row(".vimeo.com", "x", "y") + "\n", ""), null);

  // Nothing changed: nothing to write.
  assert.equal(mergeRunCookies(base, base, base), null);
});

test("IP address hosts keep their full address as the site", () => {
  assert.equal(registrableDomain("192.168.1.5"), "192.168.1.5");
  assert.equal(siteForUrl("http://10.0.1.5:8080/v").id, "10.0.1.5");
  const first = file(row("192.168.1.5", "session", "a"));
  const second = file(row("10.0.1.5", "session", "b"));
  const { text } = mergeCookieImport(mergeCookieImport("", first).text, second);
  assert.deepEqual(summarizeCookieSites(text, NOW).map((site) => site.id).sort(), ["10.0.1.5", "192.168.1.5"]);
});

test("an old run adds nothing to a site imported again while it ran", () => {
  const base = mergeCookieImport(YOUTUBE, REDDIT).text;
  const run = base + row(".youtube.com", "LOGIN_INFO", "old") + "\n" + row(".reddit.com", "NEW", "n") + "\n";
  const imported = mergeCookieImport(base, file(row(".youtube.com", "SID", "fresh"))).text;
  const merged = mergeRunCookies(base, run, imported);
  assert.doesNotMatch(merged, /LOGIN_INFO/);
  assert.match(merged, /\tSID\tfresh/);
  assert.match(merged, /\tNEW\tn/);
});

test("a site without a known sign-in cookie is just saved, even when its cookies expired", () => {
  const text = file(row(".vimeo.com", "vuid", "d", String(Math.floor(NOW / 1000) - DAY)));
  const [vimeo] = summarizeCookieSites(text, NOW);
  assert.equal(vimeo.status, "saved");
  assert.equal(vimeo.expiresAt, undefined);
});

test("sites on a shared hosting address are each their own site", () => {
  assert.equal(registrableDomain("foo.appspot.com"), "foo.appspot.com");
  assert.equal(registrableDomain("www.foo.github.io"), "foo.github.io");
  // "*." entries: the name before the address is part of it.
  assert.equal(registrableDomain("service-abc.a.run.app"), "service-abc.a.run.app");
  assert.equal(registrableDomain("github.io"), "github.io");
  assert.equal(siteForUrl("https://one.netlify.app/v").id, "one.netlify.app");

  const one = file(row("one.netlify.app", "session", "a"));
  const two = file(row("two.netlify.app", "session", "b"));
  const { text } = mergeCookieImport(mergeCookieImport("", one).text, two);
  assert.deepEqual(summarizeCookieSites(text, NOW).map((site) => site.id).sort(), ["one.netlify.app", "two.netlify.app"]);
  // Removing one leaves the other.
  assert.deepEqual(summarizeCookieSites(removeCookieSite(text, "one.netlify.app").text, NOW).map((site) => site.id), ["two.netlify.app"]);
  assert.equal(hasCookiesForUrl(text, "https://three.netlify.app/v"), false);
});

test("the app and the extension group addresses into sites the same way", () => {
  const { SHARED_HOSTS } = require("../backend/utils/cookie-jar");
  global.self = {};
  const common = require.resolve("../browser-extension/common.js");
  delete require.cache[common];
  require(common);
  const extension = global.self.GVL;
  delete global.self;
  assert.deepEqual([...extension.SHARED_HOSTS], [...SHARED_HOSTS]);
  for (const host of [
    "www.youtube.com", "player.bbc.co.uk", "foo.appspot.com", "a.b.github.io", "github.io", "x.y.r.appspot.com",
    "bucket.nyc3.digitaloceanspaces.com", "192.168.1.5", "localhost", "foo.pp.ua", "accounts.google.com",
  ]) {
    assert.equal(extension.registrableDomain(host), registrableDomain(host), host);
  }
  assert.equal(extension.isSharedHost("github.io"), true);
  assert.equal(extension.isSharedHost("foo.replit.dev"), true);
  assert.equal(extension.isSharedHost("foo.github.io"), false);
  assert.equal(extension.isSharedHost("youtube.com"), false);
  // "*.run.app": a.run.app is a region many sites sit under, so it is shared too.
  assert.equal(extension.isSharedHost("a.run.app"), true);
  assert.equal(extension.isSharedHost("service.a.run.app"), false);
  assert.equal(extension.sharedHostOf("www.foo.github.io"), "github.io");
  assert.equal(extension.sharedHostOf("www.youtube.com"), "");
  // An address turned off as one site before 1.2.1 keeps its sites off until one is turned on.
  assert.equal(extension.isTurnedOff("foo.github.io", { syncSites: [], syncOff: ["github.io"] }), true);
  assert.equal(extension.isTurnedOff("foo.github.io", { syncSites: ["foo.github.io"], syncOff: ["github.io"] }), false);
  assert.equal(extension.isTurnedOff("foo.github.io", { syncSites: ["foo.github.io"], syncOff: ["github.io", "foo.github.io"] }), true);
  assert.equal(extension.isTurnedOff("youtube.com", { syncSites: [], syncOff: ["github.io"] }), false);
  assert.equal(extension.appKeepsApart("foo.github.io", ["quality"]), false);
  assert.equal(extension.appKeepsApart("foo.github.io", ["shared-hosts"]), true);
  assert.equal(extension.appKeepsApart("youtube.com", []), true);
  // No site the app knows by name sits on a shared address.
  for (const host of ["youtube.com", "google.com", "youtu.be", "reddit.com", "redd.it", "instagram.com", "facebook.com", "fb.watch", "x.com", "twitter.com", "tiktok.com", "twitch.tv", "patreon.com", "bilibili.com", "nicovideo.jp", "vimeo.com", "dailymotion.com", "soundcloud.com"]) {
    assert.equal(registrableDomain(`www.${host}`), host, host);
  }
});

test("signed-out YouTube cookies are left out of YouTube downloads", () => {
  const signedOut = [row(".youtube.com", "VISITOR_INFO1_LIVE", "v"), row(".youtube.com", "YSC", "y")].join("\n");
  const watch = "https://www.youtube.com/watch?v=abc";
  assert.equal(hasOnlySignedOutCookies(signedOut, watch, NOW), true);
  // A sign-in kept anywhere in the YouTube family counts, on google.com too.
  assert.equal(hasOnlySignedOutCookies(`${signedOut}\n${row(".youtube.com", "LOGIN_INFO", "l")}`, watch, NOW), false);
  assert.equal(hasOnlySignedOutCookies(`${signedOut}\n${row(".google.com", "__Secure-3PSID", "s")}`, watch, NOW), false);
  // An expired sign-in is a signed-out session.
  assert.equal(hasOnlySignedOutCookies(`${signedOut}\n${row(".youtube.com", "LOGIN_INFO", "l", future(-1))}`, watch, NOW), true);
  // No YouTube cookies at all, or another site: nothing to leave out.
  assert.equal(hasOnlySignedOutCookies(row(".reddit.com", "loid", "x"), watch, NOW), false);
  assert.equal(hasOnlySignedOutCookies(row(".tiktok.com", "ttwid", "x"), "https://www.tiktok.com/@a/video/1", NOW), false);
  assert.equal(hasOnlySignedOutCookies(signedOut, "not a link", NOW), false);
});

test("a browser session's signed-out YouTube cookies are dropped, other sites kept", () => {
  const later = NOW / 1000 + 300 * DAY;
  const cookie = (domain, name, extra = {}) => ({ domain, name, value: "v", expirationDate: later, ...extra });
  const cloudflare = cookie(".example.com", "cf_clearance");
  const signedOut = [cookie(".youtube.com", "YSC"), cookie(".youtube.com", "VISITOR_INFO1_LIVE"), cloudflare];
  assert.deepEqual(withoutSignedOutSessions(signedOut, NOW).map((c) => c.name), ["cf_clearance"]);
  const signedIn = [...signedOut, cookie(".youtube.com", "LOGIN_INFO")];
  assert.equal(withoutSignedOutSessions(signedIn, NOW).length, 4);
  // A session cookie has no expiry date and still counts.
  assert.equal(withoutSignedOutSessions([cookie(".google.com", "SID", { session: true, expirationDate: undefined })], NOW).length, 1);
  assert.deepEqual(withoutSignedOutSessions([cookie(".youtube.com", "LOGIN_INFO", { expirationDate: NOW / 1000 - 10 })], NOW), []);
  assert.deepEqual(withoutSignedOutSessions(null, NOW), []);
});
