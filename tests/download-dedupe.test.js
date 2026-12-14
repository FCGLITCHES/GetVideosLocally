"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {
  createOutputNameReservations,
  findMatchingDownload,
  kindOfFormat,
  videoKey,
} = require("../backend/services/download-dedupe");

test("two running downloads of one title never share a file name", () => {
  const live = new Set(["a", "b"]);
  const names = createOutputNameReservations({ isLive: (id) => live.has(id) });
  const dir = path.resolve("downloads");

  names.reserve(dir, "New bill", "a");
  assert.equal(names.isTaken(dir, "New bill", "b"), true);
  assert.equal(names.isTaken(dir, "new BILL", "b"), true, "Windows names ignore case");
  // The owner itself (a retry or resume of the same download) may reuse it.
  assert.equal(names.isTaken(dir, "New bill", "a"), false);
  assert.equal(names.isTaken(path.resolve("elsewhere"), "New bill", "b"), false);

  // Once the first download has ended, its name is free again.
  live.delete("a");
  assert.equal(names.isTaken(dir, "New bill", "b"), false);
  assert.equal(names.size(), 0);
});

test("the same YouTube video matches across address forms, other sites by page", () => {
  const id = "youtube:6eE9NeRA72s";
  assert.equal(videoKey("https://www.youtube.com/watch?v=6eE9NeRA72s&t=10s"), id);
  assert.equal(videoKey("https://youtu.be/6eE9NeRA72s?si=abc"), id);
  assert.equal(videoKey("https://m.youtube.com/shorts/6eE9NeRA72s"), id);
  assert.notEqual(videoKey("https://www.youtube.com/watch?v=6eE9NeRA72s&list=PL1"), id);
  assert.equal(videoKey("https://vimeo.com/1/#x"), videoKey("https://vimeo.com/1"));
  assert.notEqual(videoKey("https://vimeo.com/1"), videoKey("https://vimeo.com/2"));
});

test("a video link matches a running video download but not an audio one", () => {
  assert.equal(kindOfFormat("mp3"), "audio");
  assert.equal(kindOfFormat("mp4"), "video");
  const jobs = new Map([
    ["audio1", { videoUrl: "https://www.youtube.com/watch?v=6eE9NeRA72s", format: "mp3" }],
    ["gone", { videoUrl: "https://www.youtube.com/watch?v=6eE9NeRA72s", format: "mp4", cancelled: true }],
    ["video1", { itemData: { videoUrl: "https://youtu.be/6eE9NeRA72s", format: "mp4", title: "New bill" } }],
  ]);
  const url = "https://www.youtube.com/watch?v=6eE9NeRA72s";
  assert.deepEqual(findMatchingDownload(jobs, url, "video"), { itemId: "video1", title: "New bill" });
  assert.equal(findMatchingDownload(jobs, url, "audio").itemId, "audio1");
  assert.equal(findMatchingDownload(jobs, "https://www.youtube.com/watch?v=other", "video"), null);
});
