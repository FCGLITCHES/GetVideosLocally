"use strict";

// Links that name a post in a form yt-dlp cannot read are turned into the
// post's own address first.

const assert = require("node:assert/strict");
const test = require("node:test");

const { linkedinPostAddress, postAddress } = require("../backend/services/post-address");

const POST = "https://www.linkedin.com/feed/update/urn:li:activity:7539951568494911488/";

test("a LinkedIn feed link becomes the address of the post it shows", () => {
  for (const feed of [
    "https://www.linkedin.com/feed/foryou/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488&highlightedUpdateType=REACTIONS_BY_YOUR_NETWORK&origin=inapp",
    "https://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://www.linkedin.com/feed?highlightedUpdateUrn=urn:li:activity:7539951568494911488",
    "https://linkedin.com/feed/?highlightedUpdateUrns=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://www.linkedin.com/feed/?highlightedUpdateUrns=urn%3Ali%3Aactivity%3A7539951568494911488%2Curn%3Ali%3Aactivity%3A1",
    "http://uk.linkedin.com/feed/following/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488#top",
  ]) {
    assert.equal(linkedinPostAddress(feed), POST, feed);
    assert.equal(postAddress(feed), POST, feed);
  }
});

test("other links are left alone", () => {
  for (const other of [
    POST,
    "https://www.linkedin.com/feed/update/urn:li:activity:1/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A2",
    "https://www.linkedin.com/posts/someone_a-title-activity-7539951568494911488-AbCd",
    "https://www.linkedin.com/feed/",
    "https://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3AugcPost%3A7539951568494911488",
    "https://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3Aabc",
    "https://www.linkedin.com/in/someone/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://notlinkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://example.com/?next=https://www.linkedin.com/feed/?highlightedUpdateUrn=urn:li:activity:1",
    "ftp://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://user:secret@www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://user@www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7539951568494911488",
    "https://vimeo.com/1084537",
    "dQw4w9WgXcQ",
    "",
    null,
    undefined,
    42,
  ]) {
    assert.equal(linkedinPostAddress(other), other);
    assert.equal(postAddress(other), other);
  }
});

test("a TikTok photo link is still read as the video form of the same post", () => {
  assert.equal(
    postAddress("https://www.tiktok.com/@some.user/photo/7718842511132740885?lang=en"),
    "https://www.tiktok.com/@some.user/video/7718842511132740885",
  );
});
