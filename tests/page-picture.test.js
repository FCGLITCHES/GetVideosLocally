"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { findPagePicture, pictureFromHtml, isPublicAddress, checkPageUrl } = require("../backend/services/page-picture");

test("the page's og:image is the picture, whichever way round the tag is written", () => {
  const url = "https://www.twitch.tv/nasa/videos";
  assert.equal(
    pictureFromHtml('<head><meta property="og:image" content="https://cdn.example.com/a-300x300.png"/></head>', url),
    "https://cdn.example.com/a-300x300.png",
  );
  assert.equal(
    pictureFromHtml("<meta content='https://cdn.example.com/b.jpg?sig=1&amp;v=2' name='og:image'>", url),
    "https://cdn.example.com/b.jpg?sig=1&v=2",
  );
  assert.equal(pictureFromHtml('<meta name="twitter:image" content="/avatars/c.png">', url), "https://www.twitch.tv/avatars/c.png");
  // The size tags next to it are not the picture.
  assert.equal(pictureFromHtml('<meta property="og:image:width" content="300">', url), null);
});

test("a site icon, a plain http picture and a page with no picture give nothing", () => {
  const url = "https://space.bilibili.com/208259";
  assert.equal(pictureFromHtml('<meta property="og:image" content="//www.bilibili.com/favicon.ico" />', url), null);
  assert.equal(pictureFromHtml('<meta property="og:image" content="http://cdn.example.com/a.png">', url), null);
  assert.equal(pictureFromHtml('<meta property="og:image" content="javascript:alert(1)">', url), null);
  assert.equal(pictureFromHtml(`<meta property="og:image" content="https://cdn.example.com/${"a".repeat(2100)}">`, url), null);
  assert.equal(pictureFromHtml("<title>Dailymotion</title>", url), null);
  assert.equal(pictureFromHtml("", "not a link"), null);
});

test("a TikTok account's picture is read from the page's data", () => {
  const html = '<script>{"avatarLarger":"https:\\u002F\\u002Fp16.tiktokcdn.com\\u002Fbig.jpeg","avatarMedium":"https:\\u002F\\u002Fp16.tiktokcdn.com\\u002Fa~720:720.jpeg?x=1\\u0026y=2"}</script>';
  assert.equal(pictureFromHtml(html, "https://www.tiktok.com/@nasa"), "https://p16.tiktokcdn.com/a~720:720.jpeg?x=1&y=2");
  // The same words on another site's page mean nothing.
  assert.equal(pictureFromHtml(html, "https://example.com/@nasa"), null);
});

test("only addresses on the public internet are read", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "192.168.1.10", "172.20.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:192.168.1.10", "not an address", ""]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["8.8.8.8", "151.101.1.140", "2606:4700:4700::1111"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  assert.equal(checkPageUrl("http://example.com/@a"), null);
  assert.equal(checkPageUrl("https://user:pass@example.com/@a"), null);
  assert.equal(checkPageUrl("https://example.com:8443/@a"), null);
  assert.equal(checkPageUrl("https://127.0.0.1/@a"), null);
  assert.equal(checkPageUrl("https://[::1]/@a"), null);
  assert.equal(checkPageUrl("https://router/@a"), null);
  assert.equal(checkPageUrl("https://nas.local/@a"), null);
  assert.equal(checkPageUrl("https://www.tiktok.com/@nasa").hostname, "www.tiktok.com");
});

// A stand-in for https.get that answers from a table of pages.
function fakeGet(pages, seen = []) {
  return (url, options, onResponse) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    seen.push({ href: url.href, lookup: typeof options.lookup });
    setImmediate(() => {
      const page = pages[url.href];
      if (!page) return request.emit("error", new Error("no such page"));
      const response = new EventEmitter();
      response.statusCode = page.status || 200;
      response.headers = { "content-type": page.type || "text/html; charset=utf-8", ...(page.location ? { location: page.location } : {}) };
      response.resume = () => {};
      response.pipe = (stream) => stream;
      onResponse(response);
      if (page.body !== undefined) response.emit("data", Buffer.from(page.body));
      response.emit("end");
      return undefined;
    });
    return request;
  };
}

test("the picture is found through a redirect, and every hop is checked", async () => {
  const seen = [];
  const get = fakeGet(
    {
      "https://example.com/nasa": { status: 301, location: "https://www.example.com/nasa/" },
      "https://www.example.com/nasa/": { body: '<meta property="og:image" content="https://cdn.example.com/nasa.png">' },
    },
    seen,
  );
  assert.equal(await findPagePicture("https://example.com/nasa", { get }), "https://cdn.example.com/nasa.png");
  assert.deepEqual(seen.map((item) => item.href), ["https://example.com/nasa", "https://www.example.com/nasa/"]);
  assert.ok(seen.every((item) => item.lookup === "function"), "each request resolves names through the public-only lookup");
});

test("a redirect to this computer, an error page, a file and a dead site all give nothing", async () => {
  const seen = [];
  const get = fakeGet(
    {
      "https://example.com/inside": { status: 302, location: "https://127.0.0.1/admin" },
      "https://example.com/plain": { status: 302, location: "http://example.com/plain" },
      "https://example.com/missing": { status: 404, body: '<meta property="og:image" content="https://cdn.example.com/x.png">' },
      "https://example.com/file": { type: "application/octet-stream", body: '<meta property="og:image" content="https://cdn.example.com/x.png">' },
      "https://example.com/loop": { status: 302, location: "https://example.com/loop" },
    },
    seen,
  );
  assert.equal(await findPagePicture("https://example.com/inside", { get }), null);
  assert.equal(await findPagePicture("https://example.com/plain", { get }), null);
  assert.equal(await findPagePicture("https://example.com/missing", { get }), null);
  assert.equal(await findPagePicture("https://example.com/file", { get }), null);
  assert.equal(await findPagePicture("https://example.com/gone", { get }), null);
  assert.ok(!seen.some((item) => item.href.includes("127.0.0.1")), "the inside address is never asked");
  const before = seen.length;
  assert.equal(await findPagePicture("https://example.com/loop", { get }), null);
  assert.equal(seen.length - before, 4, "a redirect loop stops after three hops");
  assert.equal(await findPagePicture("http://example.com/nasa", { get }), null);
  assert.equal(await findPagePicture(null, { get }), null);
});

test("an account's uploads page asks the account page first, and a site's own logo is not a picture", async () => {
  const seen = [];
  const get = fakeGet(
    {
      "https://www.twitch.tv/nasa": { body: '<meta property="og:image" content="https://static-cdn.jtvnw.net/jtv_user_pictures/nasa-profile_image-300x300.png">' },
      "https://www.twitch.tv/nasa/videos": { body: '<meta property="og:image" content="https://static-cdn.jtvnw.net/ttv-static-metadata/twitch_logo3.jpg">' },
      "https://example.com/quiet": { body: "<title>Nothing here</title>" },
      "https://example.com/quiet/videos": { body: '<meta property="og:image" content="https://cdn.example.com/uploads.jpg">' },
    },
    seen,
  );
  assert.equal(await findPagePicture("https://www.twitch.tv/nasa/videos", { get }), "https://static-cdn.jtvnw.net/jtv_user_pictures/nasa-profile_image-300x300.png");
  assert.deepEqual(seen.map((item) => item.href), ["https://www.twitch.tv/nasa"]);
  assert.equal(await findPagePicture("https://example.com/quiet/videos", { get }), "https://cdn.example.com/uploads.jpg");
  const url = "https://vimeo.com/channels/staffpicks";
  assert.equal(pictureFromHtml('<meta property="og:image" content="https://f.vimeocdn.com/cms/images/vimeo-logo-black.png">', url), null);
  assert.equal(pictureFromHtml('<meta property="og:image" content="https://static-cdn.jtvnw.net/ttv-static-metadata/twitch_logo3.jpg">', url), null);
  assert.equal(pictureFromHtml('<meta property="og:image" content="https://cdn.example.com/img/default-avatar.png">', url), null);
  // A word that only contains "logo" is still a picture.
  assert.equal(pictureFromHtml('<meta property="og:image" content="https://cdn.example.com/avatars/technology.jpg">', url), "https://cdn.example.com/avatars/technology.jpg");
});
