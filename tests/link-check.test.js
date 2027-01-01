const test = require("node:test");
const assert = require("node:assert/strict");
const { checkLink, sameVideo, tidyLink } = require("../public/link-check");

test("links that open one video, a playlist or a profile are left alone", () => {
  for (const link of [
    "https://www.youtube.com/watch?v=jNQXAC9IVRw",
    "https://youtu.be/jNQXAC9IVRw?si=abc",
    "https://www.youtube.com/shorts/jNQXAC9IVRw",
    "https://www.youtube.com/playlist?list=PL123",
    "https://www.youtube.com/@NASA/videos",
    "https://www.youtube.com/watch?list=PL123",
    "https://www.tiktok.com/@nasa/video/7301234567890123456",
    "https://www.tiktok.com/@nasa",
    "https://www.tiktok.com/foryou?modal_id=7301234567890123456",
    "https://vm.tiktok.com/ZM123/",
    "https://www.instagram.com/reel/Cxyz/",
    "https://www.facebook.com/watch/?v=123",
    "https://x.com/nasa/status/123",
    "https://www.reddit.com/r/videos/comments/abc/title/",
    "https://vimeo.com/76979871",
    "https://example.com/",
    "http://localhost:8080/video.mp4",
    "http://nas:8080/video.mp4",
    "http://nas/video.mp4", "http://nas/?file=video.mp4",
    "a few words",
    "",
  ]) assert.equal(checkLink(link), null, link);
});

test("links that cannot work are caught before a download starts", () => {
  assert.deepEqual(checkLink("https://www.netflix.com/watch/1"), { id: "locked", site: "Netflix" });
  assert.deepEqual(checkLink("https://open.spotify.com/track/1"), { id: "locked", site: "Spotify" });
  for (const link of ["https://www.youtube.com/", "https://www.youtube.com/results?search_query=cats", "https://www.youtube.com/feed/subscriptions", "https://www.tiktok.com/foryou", "https://www.tiktok.com/foryou?modal_id=", "https://www.instagram.com/", "https://x.com/home", "https://www.reddit.com/", "https://vimeo.com/"]) {
    assert.equal(checkLink(link)?.id, "list", link);
  }
  for (const link of ["https://www.youtube.com/watch?v=jNQX", "https://www.youtube.com/watch", "https://youtu.be/", "https://youtu.be/?list=", "https://www.youtube.com/watch?list=", "https://www.youtube.com/shorts/", "https://youtube"]) {
    assert.equal(checkLink(link)?.id, "incomplete", link);
  }
});

test("lookalike addresses are not mistaken for the real site", () => {
  assert.equal(checkLink("https://notnetflix.com/watch/1"), null);
  assert.equal(checkLink("https://climax.com/video"), null);
});

test("copied text is cut down to its one link", () => {
  assert.equal(tidyLink("Watch this! https://youtu.be/jNQXAC9IVRw."), "https://youtu.be/jNQXAC9IVRw");
  assert.equal(tidyLink("youtube.com/watch?v=jNQXAC9IVRw"), "https://youtube.com/watch?v=jNQXAC9IVRw");
  assert.equal(tidyLink("https://a.com/1 https://b.com/2"), "https://a.com/1 https://b.com/2", "several links stay");
  assert.equal(tidyLink(" hello "), "hello");
  for (const link of ["https://example.com/John's-video.mp4", "https://example.com/v?title=John's"]) {
    assert.equal(tidyLink(link), link);
    assert.equal(tidyLink(`See '${link}'`), link);
  }
});

test("the same video is recognised however its link is written", () => {
  assert.ok(sameVideo("https://youtu.be/jNQXAC9IVRw?si=1", "https://www.youtube.com/watch?v=jNQXAC9IVRw&t=3"));
  assert.ok(sameVideo("https://www.tiktok.com/@a/video/1?is_from_webapp=1&_r=1", "https://tiktok.com/@a/video/1/"));
  assert.ok(!sameVideo("https://youtu.be/jNQXAC9IVRw", "https://youtu.be/aaaaaaaaaaa"));
  assert.ok(!sameVideo("https://www.facebook.com/watch/?v=123", "https://www.facebook.com/watch/?v=456"));
  assert.ok(!sameVideo("https://www.tiktok.com/foryou?modal_id=1", "https://www.tiktok.com/foryou?modal_id=2"));
  assert.ok(!sameVideo("", ""));
});
