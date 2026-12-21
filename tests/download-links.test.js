const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractDownloadUrls,
  hasSeveralLinks,
  normalizeUrlFieldText,
  mergePastedLinks,
  batchPlaylistAction,
  browserPlaylistAction,
  isYouTubeListingPage,
  withBrowserLink,
  withoutStartedLinks,
} = require("../public/download-links");

test("links are read from any mix of lines, spaces and separators", () => {
  const text = "https://a.example/watch?v=1\r\nhttps://b.example/v/2,  https://c.example/3;\n\nnot a link";
  assert.deepEqual(extractDownloadUrls(text), [
    "https://a.example/watch?v=1",
    "https://b.example/v/2",
    "https://c.example/3",
  ]);
});

test("a repeated link is queued once and the order is kept", () => {
  assert.deepEqual(
    extractDownloadUrls("https://a.example/1 https://b.example/2 https://a.example/1"),
    ["https://a.example/1", "https://b.example/2"],
  );
});

test("only web links count", () => {
  assert.deepEqual(extractDownloadUrls("file:///C:/video.mp4 javascript:alert(1) ftp://x.example/a"), []);
  assert.deepEqual(extractDownloadUrls(""), []);
  assert.deepEqual(extractDownloadUrls(null), []);
});

test("a single link or plain text is left as typed", () => {
  assert.equal(normalizeUrlFieldText("  https://a.example/1  "), "https://a.example/1");
  assert.equal(normalizeUrlFieldText("half typed"), "half typed");
});

test("several links become one line the single-line field can hold", () => {
  assert.equal(
    normalizeUrlFieldText("https://a.example/1\nhttps://b.example/2"),
    "https://a.example/1 https://b.example/2",
  );
});

test("pasting a list replaces the selection and keeps what was already there", () => {
  const current = "https://a.example/1";
  assert.equal(
    mergePastedLinks(current, "https://b.example/2\nhttps://c.example/3", current.length, current.length),
    "https://a.example/1 https://b.example/2 https://c.example/3",
  );
  assert.equal(
    mergePastedLinks(current, "https://b.example/2\nhttps://c.example/3", 0, current.length),
    "https://b.example/2 https://c.example/3",
  );
});

test("pasting one link into an empty field is left to the browser", () => {
  assert.equal(mergePastedLinks("", "https://a.example/1", 0, 0), null);
});

test("a batch downloads whole playlists and channels but single videos from a playlist link", () => {
  assert.equal(batchPlaylistAction("https://www.youtube.com/playlist?list=PL123"), "full");
  assert.equal(batchPlaylistAction("https://www.youtube.com/@name/videos"), "full");
  assert.equal(batchPlaylistAction("https://www.youtube.com/channel/UC123"), "full");
  assert.equal(batchPlaylistAction("https://www.youtube.com/watch?v=abc&list=PL123"), "single");
  assert.equal(batchPlaylistAction("https://www.youtube.com/watch?v=abc"), "single");
  assert.equal(batchPlaylistAction("https://vimeo.com/12345"), "single");
  assert.equal(batchPlaylistAction("not a link"), "single");
});

test("the same link entered twice collapses into one link", () => {
  assert.equal(hasSeveralLinks("https://a.example/1 https://a.example/1"), true);
  assert.equal(hasSeveralLinks("https://a.example/1"), false);
  assert.equal(normalizeUrlFieldText("https://a.example/1\nhttps://a.example/1"), "https://a.example/1");
  assert.equal(mergePastedLinks("https://a.example/1", "https://a.example/1", 19, 19), "https://a.example/1");
});

test("short and Shorts video links with a list= parameter download one video", () => {
  assert.equal(batchPlaylistAction("https://youtu.be/abc?list=PL123"), "single");
  assert.equal(batchPlaylistAction("https://www.youtube.com/shorts/abc?list=PL123"), "single");
  assert.equal(batchPlaylistAction("https://m.youtube.com/playlist?list=PL123"), "full");
});

test("a video in a playlist sent from the browser follows the playlist choice in Settings", () => {
  const inList = "https://www.youtube.com/watch?v=abc&list=PL123";
  assert.equal(browserPlaylistAction(inList, "single"), "single");
  assert.equal(browserPlaylistAction(inList, "full"), "full");
  // YouTube's own endless mixes are not playlists.
  assert.equal(browserPlaylistAction("https://www.youtube.com/watch?v=abc&list=RDabc", "full"), "single");
  // A plain video stays a single video, and a playlist page stays a playlist.
  assert.equal(browserPlaylistAction("https://www.youtube.com/watch?v=abc", "full"), "single");
  assert.equal(browserPlaylistAction("https://www.youtube.com/playlist?list=PL123", "single"), "full");
  assert.equal(browserPlaylistAction("not a link", "full"), "single");
});

test("YouTube's home page, search and feeds are not videos to download", () => {
  for (const url of ["https://www.youtube.com/", "https://www.youtube.com", "https://m.youtube.com/?app=m",
    "https://www.youtube.com/results?search_query=cats", "https://www.youtube.com/feed/subscriptions"]) {
    assert.equal(isYouTubeListingPage(url), true, url);
  }
  for (const url of ["https://www.youtube.com/watch?v=abc", "https://www.youtube.com/shorts/abc",
    "https://www.youtube.com/@channel", "https://www.youtube.com/playlist?list=PL1", "https://youtu.be/abc",
    "https://vimeo.com/", "not a link"]) {
    assert.equal(isYouTubeListingPage(url), false, url);
  }
});

test("links sent from the browser collect in the field instead of replacing it", () => {
  const a = "https://www.youtube.com/watch?v=a";
  const b = "https://www.tiktok.com/@x/video/1";
  assert.deepEqual(withBrowserLink("", a), [a]);
  assert.deepEqual(withBrowserLink(a, b), [a, b]);
  assert.deepEqual(withBrowserLink(`${a} ${b}`, a), [a, b]);
  // Words without a link (a half-typed search) are replaced.
  assert.deepEqual(withBrowserLink("cat videos", b), [b]);
});

test("a finished batch leaves only links that did not start or arrived meanwhile", () => {
  const a = "https://www.youtube.com/watch?v=a";
  const b = "https://www.youtube.com/watch?v=b";
  const c = "https://www.tiktok.com/@x/video/1";
  assert.equal(withoutStartedLinks(`${a} ${b}`, [a, b]), "");
  assert.equal(withoutStartedLinks(`${a} ${b}`, [a]), b);
  // C came from the browser while A and B were being sent.
  assert.equal(withoutStartedLinks(`${a} ${b} ${c}`, [a, b]), c);
  // The field was replaced with other links: left alone.
  assert.equal(withoutStartedLinks(c, [a, b]), null);
  assert.equal(withoutStartedLinks(`${a} ${b}`, []), null);
});
