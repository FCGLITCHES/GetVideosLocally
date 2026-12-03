"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.join(__dirname, "..");
const historyView = require("../public/history-view.js");

const DAY = 24 * 60 * 60 * 1000;
const now = new Date(2026, 11, 3, 15, 0, 0);
const ago = (days) => new Date(now.getTime() - days * DAY).toISOString();
const names = (items) => items.map((item) => item.name);

const items = [
  { name: "Video 10", size: "884.6 MB", mtime: ago(3), type: "youtubeSingles" },
  { name: "video 2", size: "1.12 GB", mtime: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(), type: "youtubeSingles" },
  { name: "Apple", size: "512 KB", mtime: ago(20), type: "youtubeSingles" },
  { name: "banana", size: "N/A", mtime: ago(60), type: "youtubeSingles" },
];

test("sizes are compared in bytes, whatever unit they are written in", () => {
  assert.equal(historyView.sizeToBytes("1.12 GB") > historyView.sizeToBytes("884.6 MB"), true);
  assert.equal(historyView.sizeToBytes("1 KB"), 1024);
  assert.equal(historyView.sizeToBytes("0 Bytes"), 0);
  assert.equal(historyView.sizeToBytes("N/A"), 0);
  assert.equal(historyView.sizeToBytes(undefined), 0);
  assert.equal(historyView.sizeToBytes(2048), 2048);
  assert.equal(historyView.formatBytes(historyView.sizeToBytes("1.12 GB")), "1.12 GB");
});

test("File Size puts the largest download first", () => {
  assert.deepEqual(names(historyView.sortItems(items, "size")), ["video 2", "Video 10", "Apple", "banana"]);
});

test("Newest First and Oldest First follow the download date", () => {
  assert.deepEqual(names(historyView.sortItems(items, "newest")), ["video 2", "Video 10", "Apple", "banana"]);
  assert.deepEqual(names(historyView.sortItems(items, "oldest")), ["banana", "Apple", "Video 10", "video 2"]);
});

test("Name A-Z ignores capitals and reads numbers as numbers", () => {
  assert.deepEqual(names(historyView.sortItems(items, "name")), ["Apple", "banana", "video 2", "Video 10"]);
  assert.doesNotThrow(() => historyView.sortItems([{ mtime: ago(1) }, ...items], "name"));
});

test("sorting leaves the stored history untouched", () => {
  const before = names(items);
  historyView.sortItems(items, "size");
  assert.deepEqual(names(items), before);
});

test("the time filter keeps only downloads inside its window", () => {
  assert.deepEqual(names(historyView.filterByTime(items, "all", now)), names(items));
  assert.deepEqual(names(historyView.filterByTime(items, "today", now)), ["video 2"]);
  assert.deepEqual(names(historyView.filterByTime(items, "week", now)), ["Video 10", "video 2"]);
  assert.deepEqual(names(historyView.filterByTime(items, "month", now)), ["Video 10", "video 2", "Apple"]);
  assert.deepEqual(historyView.filterByTime([{ name: "no date" }], "month", now), []);
});

test("playlist folders are placed by their own title, size and dates", () => {
  const video = (name, playlistId, playlistTitle, size, days) => ({
    name, size, mtime: ago(days), type: "youtubePlaylists",
    isPlaylistItem: true, playlistId, playlistTitle, folder: "D:/Videos",
  });
  const history = [
    video("Zebra clip", "p1", "Alpha playlist", "100 MB", 1),
    video("Aardvark clip", "p2", "Zulu playlist", "900 MB", 10),
    video("Middle clip", "p1", "Alpha playlist", "200 MB", 40),
    video("Other clip", "p2", "Zulu playlist", "1.5 GB", 5),
    { name: "Single", size: "5 MB", mtime: ago(2), type: "youtubeSingles" },
  ];
  const view = (sort) => historyView.groupPlaylists(historyView.sortItems(history, sort), sort, "Playlist");

  assert.deepEqual(names(view("name").folders), ["Alpha playlist", "Zulu playlist"]);
  assert.deepEqual(names(view("size").folders), ["Zulu playlist", "Alpha playlist"]);
  assert.deepEqual(names(view("newest").folders), ["Alpha playlist", "Zulu playlist"]);
  assert.deepEqual(names(view("oldest").folders), ["Alpha playlist", "Zulu playlist"]);

  const bySize = view("size");
  assert.equal(bySize.folders[0].size, "2.38 GB");
  assert.deepEqual(names(bySize.folders[0].videos), ["Other clip", "Aardvark clip"]);
  assert.deepEqual(names(bySize.singles), ["Single"]);
  // The folder always shows its most recent download, whatever the order.
  for (const sort of ["newest", "oldest", "name", "size"]) {
    const alpha = view(sort).folders.find((folder) => folder.playlistId === "p1");
    assert.equal(alpha.mtime, ago(1));
  }
});

test("the History tab sorts and filters through the shared module", () => {
  const page = fs.readFileSync(path.join(projectRoot, "index.html"), "utf8");
  assert.ok(
    page.indexOf("/public/history-view.js") < page.indexOf('<script src="script.js">'),
    "the history module loads before the app script",
  );
  const source = fs.readFileSync(path.join(projectRoot, "script.js"), "utf8");
  assert.match(source, /gvlHistoryView\.sortItems\(items, currentSort\)/);
  assert.match(source, /gvlHistoryView\.filterByTime\(items, currentTimeFilter\)/);
  assert.doesNotMatch(source, /parseFloat\(a\.size\)/);
  assert.match(source, /renderToken !== historyRenderToken/);
});
