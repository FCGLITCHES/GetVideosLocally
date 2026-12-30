"use strict";

// TikTok photo posts: the link yt-dlp can read, the pictures found in
// TikTok's page, and the ffmpeg command that turns them into a video.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  MAX_PHOTOS,
  canvasSize,
  fetchPhotoPost,
  isTikTokPost,
  readPhotoPost,
  savePhotos,
  slideshowArgs,
  slideshowPlan,
  tiktokVideoAddress,
} = require("../backend/services/tiktok-photo");

const PHOTO_LINK = "https://www.tiktok.com/@some.user/photo/7718842511132740885";
const VIDEO_LINK = "https://www.tiktok.com/@some.user/video/7718842511132740885";

function page(item) {
  const data = { __DEFAULT_SCOPE__: { "webapp.video-detail": { itemInfo: { itemStruct: item } } } };
  return `<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(data)}</script></html>`;
}

const image = (name, width = 1080, height = 1920) => ({
  imageURL: { urlList: [`https://p16.tiktokcdn.example/${name}.jpeg`, `https://p19.tiktokcdn.example/${name}.jpeg`] },
  imageWidth: width,
  imageHeight: height,
});

test("a photo link is read as the video form of the same post; other links are left alone", () => {
  assert.equal(tiktokVideoAddress(PHOTO_LINK), VIDEO_LINK);
  assert.equal(tiktokVideoAddress(`${PHOTO_LINK}?is_from_webapp=1&lang=en`), VIDEO_LINK);
  assert.equal(tiktokVideoAddress("https://m.tiktok.com/@some.user/photo/123/"), "https://www.tiktok.com/@some.user/video/123");
  for (const other of [
    VIDEO_LINK,
    "https://www.tiktok.com/@some.user",
    "https://vm.tiktok.com/ZMabc123/",
    "https://www.youtube.com/watch?v=photo",
    "https://nottiktok.com/@some.user/photo/123",
    "https://example.com/?next=https://www.tiktok.com/@a/photo/1",
    "dQw4w9WgXcQ",
    "",
    null,
    undefined,
    42,
  ]) {
    assert.equal(tiktokVideoAddress(other), other);
  }
  assert.equal(isTikTokPost(VIDEO_LINK), true);
  assert.equal(isTikTokPost(PHOTO_LINK), false);
  assert.equal(isTikTokPost("https://www.tiktok.com/@some.user"), false);
  assert.equal(isTikTokPost("https://vimeo.com/@a/video/1"), false);
});

test("the pictures are read from TikTok's page, in order", () => {
  const post = readPhotoPost(page({ imagePost: { images: [image("one", 2160, 2032), image("two")] } }));
  assert.deepEqual(post, {
    photos: [
      { urls: ["https://p16.tiktokcdn.example/one.jpeg", "https://p19.tiktokcdn.example/one.jpeg"], width: 2160, height: 2032 },
      { urls: ["https://p16.tiktokcdn.example/two.jpeg", "https://p19.tiktokcdn.example/two.jpeg"], width: 1080, height: 1920 },
    ],
  });
});

test("a normal video, a broken page and odd picture addresses give no photo post", () => {
  assert.equal(readPhotoPost(page({ video: { duration: 12 } })), null);
  assert.equal(readPhotoPost(page({ imagePost: { images: [] } })), null);
  assert.equal(readPhotoPost("<html>blocked</html>"), null);
  assert.equal(readPhotoPost('<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{not json</script>'), null);
  assert.equal(readPhotoPost(null), null);
  // Only https addresses are fetched.
  const odd = { imageURL: { urlList: ["http://plain.example/a.jpg", "file:///c:/secret.jpg", 7] } };
  assert.equal(readPhotoPost(page({ imagePost: { images: [odd] } })), null);
  // No more pictures than TikTok allows in a post.
  const many = Array.from({ length: MAX_PHOTOS + 10 }, (_, index) => image(`p${index}`));
  assert.equal(readPhotoPost(page({ imagePost: { images: many } })).photos.length, MAX_PHOTOS);
});

test("the page is only fetched for a TikTok post, and a refusal means no photo post", async () => {
  const asked = [];
  const fetchPage = (status, body) => async (url) => {
    asked.push(url);
    return { ok: status === 200, status, text: async () => body };
  };
  const body = page({ imagePost: { images: [image("one")] } });
  assert.equal((await fetchPhotoPost(VIDEO_LINK, { fetch: fetchPage(200, body) })).photos.length, 1);
  assert.equal(await fetchPhotoPost(VIDEO_LINK, { fetch: fetchPage(403, body) }), null);
  assert.equal(await fetchPhotoPost("https://vimeo.com/123", { fetch: fetchPage(200, body) }), null);
  assert.deepEqual(asked, [VIDEO_LINK, VIDEO_LINK]);
});

test("each picture is saved from the first address that works", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-photo-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const answers = {
    "https://a.example/1": { status: 403 },
    "https://b.example/1": { status: 200, type: "image/jpeg", bytes: "one" },
    "https://a.example/2": { status: 200, type: "image/webp; charset=binary", bytes: "two" },
  };
  const fetchPhoto = async (url) => {
    const answer = answers[url];
    return {
      ok: answer.status === 200,
      status: answer.status,
      headers: { get: () => answer.type || "" },
      arrayBuffer: async () => Buffer.from(answer.bytes || ""),
    };
  };
  const saved = await savePhotos(
    [{ urls: ["https://a.example/1", "https://b.example/1"] }, { urls: ["https://a.example/2"] }],
    dir,
    { fetch: fetchPhoto },
  );
  assert.deepEqual(saved.map((file) => path.basename(file)), ["photo-01.jpg", "photo-02.webp"]);
  assert.equal(fs.readFileSync(saved[1], "utf8"), "two");

  // A web page where a picture should be is refused.
  answers["https://a.example/3"] = { status: 200, type: "text/html", bytes: "<html>" };
  await assert.rejects(
    savePhotos([{ urls: ["https://a.example/3"] }], dir, { fetch: fetchPhoto }),
    /Could not load photo 1 of 1/,
  );
});

test("the pictures share the sound's length, and a short sound repeats", () => {
  assert.deepEqual(slideshowPlan(1, 121), { perPhoto: 121, total: 121, loopSound: false });
  assert.deepEqual(slideshowPlan(3, 30), { perPhoto: 10, total: 30, loopSound: false });
  // Ten pictures and a five-second sound: each still gets 2.5 s.
  assert.deepEqual(slideshowPlan(10, 5), { perPhoto: 2.5, total: 25, loopSound: true });
  // The sound's length is unknown.
  assert.deepEqual(slideshowPlan(2, 0), { perPhoto: 4, total: 8, loopSound: true });
  assert.deepEqual(slideshowPlan(2, NaN), { perPhoto: 4, total: 8, loopSound: true });
});

test("the frame follows the largest picture and the chosen quality, with even sides", () => {
  const upright = [{ width: 2160, height: 3840 }];
  assert.deepEqual(canvasSize(upright, 4320), { width: 1216, height: 2160 });
  assert.deepEqual(canvasSize(upright, 1080), { width: 1080, height: 1920 });
  assert.deepEqual(canvasSize(upright, 720), { width: 720, height: 1280 });
  // Small pictures are not blown up.
  assert.deepEqual(canvasSize([{ width: 801, height: 601 }], 1080), { width: 802, height: 602 });
  // Mixed shapes: wide enough and tall enough for each.
  assert.deepEqual(canvasSize([{ width: 1080, height: 1920 }, { width: 1920, height: 1080 }], 1080), { width: 1920, height: 1920 });
  // Sizes missing from the page.
  assert.deepEqual(canvasSize([{ width: 0, height: 0 }], 1080), { width: 1080, height: 1920 });
});

test("the ffmpeg command joins every picture with the sound", () => {
  const one = slideshowArgs({
    photos: ["a.jpg"],
    sound: "sound.mp3",
    output: "out.mp4",
    container: "mp4",
    size: { width: 1080, height: 1920 },
    plan: slideshowPlan(1, 12),
    title: "A title",
  });
  assert.deepEqual(one.slice(0, 4), ["-y", "-hide_banner", "-loglevel", "error"]);
  assert.equal(one.filter((arg) => arg === "-loop").length, 1);
  assert.ok(!one.includes("-stream_loop"));
  assert.equal(one[one.indexOf("-map") + 1], "[p0]");
  assert.equal(one[one.lastIndexOf("-map") + 1], "1:a:0");
  assert.equal(one[one.lastIndexOf("-t") + 1], "12.000");
  assert.ok(one.includes("libx264") && one.includes("aac") && one.includes("+faststart"));
  assert.equal(one[one.indexOf("-metadata") + 1], "title=A title");
  assert.equal(one.at(-1), "out.mp4");

  const three = slideshowArgs({
    photos: ["a.jpg", "b.png", "c.webp"],
    sound: "sound.mp3",
    output: "out.webm",
    container: "webm",
    size: { width: 1920, height: 1920 },
    plan: slideshowPlan(3, 4),
  });
  assert.equal(three.filter((arg) => arg === "-loop").length, 3);
  // The sound repeats, and it is the input after the three pictures.
  assert.equal(three[three.indexOf("-stream_loop") + 2], "-i");
  assert.equal(three[three.indexOf("-stream_loop") + 3], "sound.mp3");
  assert.match(three[three.indexOf("-filter_complex") + 1], /\[p0\]\[p1\]\[p2\]concat=n=3:v=1:a=0\[v\]$/);
  assert.equal(three[three.indexOf("-map") + 1], "[v]");
  assert.equal(three[three.lastIndexOf("-map") + 1], "3:a:0");
  assert.ok(three.includes("libvpx-vp9") && three.includes("libopus"));
  assert.ok(!three.includes("-movflags") && !three.includes("-metadata"));
});

test("the server reads a photo link as a post and makes a video only when no video is offered", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /const videoUrl = await redditPosts\.followLink\(postAddress\(requestedUrl\)\);/);
  assert.match(server, /tiktokPhoto\.isTikTokPost\(videoUrl\) &&\s+videoInfo\.hasVideo !== true/);
  const metadata = fs.readFileSync(path.join(__dirname, "..", "backend", "services", "metadata-service.js"), "utf8");
  assert.match(metadata, /const videoUrl = postAddress\(requestedUrl\);/);
});
