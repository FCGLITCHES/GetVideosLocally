"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { followTarget, canFollow, followStatusText, followSiteName, followSiteIcon, followIsChannel, followTitle, followState, followTags } = require("../public/subscription-links");
const { parseRecentEntries, pickCollectionImage } = require("../backend/services/playlist-service");
const {
  createSubscriptionService,
  readyEntries,
  unseenEntries,
  mergeSeenIds,
  isDue,
  nextCheckAt,
  dueSubscriptions,
  msUntilNextDue,
  listingUrls,
  listsNewestFirst,
  STARTUP_DELAY_MS,
} = require("../backend/services/subscription-service");

const HOUR = 60 * 60 * 1000;
const CHANNEL = "https://www.youtube.com/@example";
const CHANNEL_VIDEOS = "https://www.youtube.com/@example/videos";

const silentLogger = { info() {}, warn() {}, error() {}, log() {} };

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-subscriptions-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "subscriptions.json");
}

function video(id, extra = {}) {
  return { id, url: `https://www.youtube.com/watch?v=${id}`, liveStatus: "not_live", title: `Video ${id}`, ...extra };
}

// A clock whose timers run only when the test moves time on.
function fakeClock(start = Date.UTC(2026, 11, 1, 12)) {
  let current = start;
  const timers = [];
  return {
    timers,
    now: () => current,
    setTimer(fn, ms) {
      const timer = { fn, at: current + ms, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      const index = timers.indexOf(timer);
      if (index >= 0) timers.splice(index, 1);
    },
    advance(ms) {
      current += ms;
      for (const timer of timers.filter((t) => t.at <= current).sort((a, b) => a.at - b.at)) {
        this.clearTimer(timer);
        timer.fn();
      }
    },
  };
}

// A yt-dlp stand-in: what each listing URL shows, changed by the test.
function fakeLister(listings = {}) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  return {
    listings,
    calls,
    get maxActive() {
      return maxActive;
    },
    fail: null,
    image: null,
    async list({ url, limit }) {
      calls.push({ url, limit });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      if (this.fail) throw this.fail;
      return { entries: (this.listings[url] || []).slice(0, limit), title: "Example Channel", isCollection: true, image: this.image };
    },
  };
}

function makeService({ filePath = tempFile(), lister = fakeLister(), clock = fakeClock(), queue = [], failQueue = null, sleeps = [] } = {}) {
  const service = createSubscriptionService({
    filePath,
    listEntries: (request) => lister.list(request),
    queueDownload: async (subscription, entry) => {
      if (failQueue && failQueue(entry)) throw new Error("queue is not ready");
      queue.push({ subscriptionId: subscription.id, id: entry.id, url: entry.url, format: subscription.format, quality: subscription.quality, folder: subscription.downloadFolder });
      return `item_${entry.id}`;
    },
    now: clock.now,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (timer) => clock.clearTimer(timer),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    logger: silentLogger,
  });
  return { service, lister, clock, queue, filePath, sleeps };
}

const followRequest = (extra = {}) => ({
  url: CHANNEL,
  format: "mp4",
  quality: "1080",
  downloadFolder: "D:\\Videos",
  clientId: "client_1",
  settings: { embedThumbnail: true },
  ...extra,
});

// ---------- Links ----------

test("a YouTube channel root, handle, ID or custom name follows its Videos tab", () => {
  const cases = [
    ["https://www.youtube.com/@example", "https://www.youtube.com/@example/videos"],
    ["https://youtube.com/@example/featured", "https://www.youtube.com/@example/videos"],
    ["https://m.youtube.com/@example/videos?view=0", "https://www.youtube.com/@example/videos"],
    ["https://www.youtube.com/channel/UC1234567890abcdefghijkl", "https://www.youtube.com/channel/UC1234567890abcdefghijkl/videos"],
    ["https://www.youtube.com/channel/UC1234567890abcdefghijkl/playlists", "https://www.youtube.com/channel/UC1234567890abcdefghijkl/videos"],
    ["https://www.youtube.com/c/SomeName", "https://www.youtube.com/c/SomeName/videos"],
    ["https://www.youtube.com/user/oldname/", "https://www.youtube.com/user/oldname/videos"],
  ];
  for (const [input, expected] of cases) {
    const target = followTarget(input);
    assert.equal(target?.url, expected, input);
    assert.equal(target.kind, "channel");
    assert.equal(target.site, "youtube");
  }
  assert.equal(followTarget("https://www.youtube.com/@example/shorts").url, "https://www.youtube.com/@example/shorts");
});

test("a playlist link, alone or next to a video, follows the playlist", () => {
  assert.deepEqual(followTarget("https://www.youtube.com/playlist?list=PLabc_123"), {
    url: "https://www.youtube.com/playlist?list=PLabc_123", kind: "playlist", site: "youtube", tab: null,
  });
  assert.equal(followTarget("https://www.youtube.com/watch?v=abcdefghijk&list=PLabc_123&index=4").url,
    "https://www.youtube.com/playlist?list=PLabc_123");
  assert.equal(followTarget("https://youtu.be/abcdefghijk?list=PLabc_123").url, "https://www.youtube.com/playlist?list=PLabc_123");
});

test("single videos, mixes and non-web links cannot be followed", () => {
  for (const link of [
    "https://www.youtube.com/watch?v=abcdefghijk",
    "https://youtu.be/abcdefghijk",
    "https://www.youtube.com/shorts/abcdefghijk",
    "https://www.youtube.com/watch?v=abcdefghijk&list=RDabcdefghijk",
    "https://www.youtube.com/",
    "ftp://example.com/list",
    "not a link",
    "",
  ]) {
    assert.equal(followTarget(link), null, link);
    assert.equal(canFollow(link), false, link);
  }
});

test("other sites are offered Follow only for links that look like a collection", () => {
  assert.equal(canFollow("https://vimeo.com/channels/staffpicks/videos"), true);
  assert.equal(canFollow("https://example.com/playlist/42"), true);
  assert.equal(canFollow("https://vimeo.com/123456"), false);
  assert.equal(followTarget("https://example.com/playlist/42#top").url, "https://example.com/playlist/42");
});

test("listing lines give entries, a channel name and whether the link is a collection", () => {
  const stdout = [
    "aaaaaaaaaaa\tNA\tnot_live\tUCx\tExample\tExample - Videos\tNA\tFirst",
    "bbbbbbbbbbb\thttps://www.youtube.com/watch?v=bbbbbbbbbbb\tis_upcoming\tUCx\tExample\tExample - Videos\t1797620067\tPremiere",
    "WARNING: something unrelated",
    "",
  ].join("\n");
  const parsed = parseRecentEntries(stdout, CHANNEL_VIDEOS);
  assert.equal(parsed.title, "Example");
  assert.equal(parsed.isCollection, true);
  assert.deepEqual(parsed.entries.map((entry) => [entry.id, entry.url, entry.liveStatus]), [
    ["aaaaaaaaaaa", "https://www.youtube.com/watch?v=aaaaaaaaaaa", "not_live"],
    ["bbbbbbbbbbb", "https://www.youtube.com/watch?v=bbbbbbbbbbb", "is_upcoming"],
  ]);
  // The upload time is kept where the listing knows it, and the title after it stays whole.
  assert.deepEqual(parsed.entries.map((entry) => [entry.uploadedAt, entry.title]), [[null, "First"], [1797620067, "Premiere"]]);
  const single = parseRecentEntries("v1\thttps://example.com/v/1\tNA\tNA\tSomeone\tNA\tNA\tA clip", "https://example.com/v/1");
  assert.equal(single.isCollection, false);
  assert.equal(single.entries[0].title, "A clip");
});

// ---------- Seen IDs ----------

test("live streams, premieres and (by default) Shorts are left out, and repeats count once", () => {
  const entries = [
    video("a"),
    video("live", { liveStatus: "is_live" }),
    video("soon", { liveStatus: "is_upcoming" }),
    video("processing", { liveStatus: "post_live" }),
    video("past", { liveStatus: "was_live" }),
    video("short", { url: "https://www.youtube.com/shorts/short" }),
    video("a"),
    { id: "", url: "x" },
  ];
  assert.deepEqual(readyEntries(entries).map((entry) => entry.id), ["a", "past"]);
  assert.deepEqual(readyEntries(entries, { includeShorts: true }).map((entry) => entry.id), ["a", "past", "short"]);
});

test("only unseen entries are new, and the seen list keeps everything still listed", () => {
  const entries = ["e", "d", "c", "b"].map((id) => video(id));
  assert.deepEqual(unseenEntries(entries, ["c", "b", "a"]).map((entry) => entry.id), ["e", "d"]);
  assert.deepEqual(mergeSeenIds(["c", "b", "a"], ["e", "d", "c", "b"]), ["e", "d", "c", "b", "a"]);
  // Past the limit the oldest go first, but never one the listing still shows.
  assert.deepEqual(mergeSeenIds(["x", "y", "z"], ["a", "b"], 3), ["a", "b", "x"]);
  assert.deepEqual(mergeSeenIds(["x"], ["a", "b", "c", "d"], 2), ["a", "b", "c", "d"]);
});

// ---------- Scheduling ----------

test("a subscription is due once its interval has passed, never while paused", () => {
  const now = Date.UTC(2026, 11, 1, 12);
  const checked = { checkEveryHours: 6, lastCheckedAt: new Date(now - 5 * HOUR).toISOString(), createdAt: new Date(now - 9 * HOUR).toISOString(), paused: false };
  assert.equal(isDue(checked, now), false);
  assert.equal(nextCheckAt(checked), now + HOUR);
  assert.equal(isDue(checked, now + HOUR), true);
  assert.equal(isDue({ ...checked, paused: true }, now + 10 * HOUR), false);
  assert.equal(nextCheckAt({ ...checked, paused: true }), null);
  assert.equal(isDue({ ...checked, lastCheckedAt: null }, now), true);

  const later = { ...checked, lastCheckedAt: new Date(now - 7 * HOUR).toISOString() };
  const earliest = { ...checked, lastCheckedAt: new Date(now - 30 * HOUR).toISOString() };
  assert.deepEqual(dueSubscriptions([checked, later, earliest], now), [earliest, later]);
  assert.equal(msUntilNextDue([checked], now), HOUR);
  assert.equal(msUntilNextDue([{ ...checked, paused: true }], now), null);
  assert.equal(msUntilNextDue([earliest], now), 0);
});

test("Shorts add the channel's Shorts tab to the listing", () => {
  assert.deepEqual(listingUrls({ url: CHANNEL_VIDEOS, kind: "channel", site: "youtube", includeShorts: false }), [CHANNEL_VIDEOS]);
  assert.deepEqual(listingUrls({ url: CHANNEL_VIDEOS, kind: "channel", site: "youtube", includeShorts: true }),
    [CHANNEL_VIDEOS, "https://www.youtube.com/@example/shorts"]);
});

// ---------- Following and checking ----------

test("following marks every current upload as seen and downloads nothing by default", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: ["c", "b", "a"].map((id) => video(id)) });
  const { service, queue } = makeService({ lister });
  const subscription = await service.follow(followRequest());
  assert.equal(subscription.url, CHANNEL_VIDEOS);
  assert.equal(subscription.title, "Example Channel");
  assert.equal(subscription.checkEveryHours, 6);
  assert.deepEqual(subscription.lastResult.newCount, 0);
  assert.equal(queue.length, 0);
  assert.deepEqual(lister.calls, [{ url: CHANNEL_VIDEOS, limit: 30 }]);
  assert.equal("seenIds" in subscription, false);
});

test("'also download the latest 3' queues the newest three, oldest first, with the chosen settings", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: ["e", "d", "c", "b", "a"].map((id) => video(id)) });
  const { service, queue } = makeService({ lister });
  await service.follow(followRequest({ downloadLatest: 3 }));
  assert.deepEqual(queue.map((item) => item.id), ["c", "d", "e"]);
  assert.deepEqual(queue[0], { subscriptionId: queue[0].subscriptionId, id: "c", url: "https://www.youtube.com/watch?v=c", format: "mp4", quality: "1080", folder: "D:\\Videos" });
  // An unexpected count falls back to none.
  const other = makeService({ lister: fakeLister({ "https://www.youtube.com/@other/videos": [video("z")] }) });
  await other.service.follow(followRequest({ url: "https://www.youtube.com/@other", downloadLatest: 7 }));
  assert.equal(other.queue.length, 0);
});

test("an account on another site lists newest first, a playlist oldest first, and upload times settle it", () => {
  const plain = (...ids) => ids.map((id) => ({ id }));
  const dated = (...times) => times.map((uploadedAt, index) => ({ id: `v${index}`, uploadedAt }));
  const tiktok = { kind: "playlist", site: null, url: "https://www.tiktok.com/@nasa" };
  const twitch = { kind: "playlist", site: null, url: "https://www.twitch.tv/nasa/videos" };
  const list = { kind: "playlist", site: null, url: "https://www.ted.com/playlists/171/the_most_popular_talks_of_all" };
  const youtubeList = { kind: "playlist", site: "youtube", url: "https://www.youtube.com/playlist?list=PL123" };
  const youtubeChannel = { kind: "channel", site: "youtube", url: CHANNEL_VIDEOS };
  // No upload times: the kind of link decides.
  assert.equal(listsNewestFirst(tiktok, plain("c", "b", "a")), true);
  assert.equal(listsNewestFirst(twitch, plain("c", "b", "a")), true);
  assert.equal(listsNewestFirst(youtubeChannel, plain("c", "b", "a")), true);
  assert.equal(listsNewestFirst(list, plain("a", "b", "c")), false);
  assert.equal(listsNewestFirst(youtubeList, plain("a", "b", "c")), false);
  // Upload times win over the kind of link, either way.
  assert.equal(listsNewestFirst(list, dated(300, 200, 100)), true);
  assert.equal(listsNewestFirst(tiktok, dated(100, 200, 300)), false);
  // One video out of place (a pinned one, say) does not flip the answer.
  assert.equal(listsNewestFirst(list, dated(50, 300, 200, 100)), true);
  // A single time, or times that say nothing, fall back to the kind of link.
  assert.equal(listsNewestFirst(tiktok, dated(100)), true);
  assert.equal(listsNewestFirst(list, dated(100, 100)), false);
});

test("on another site 'also download the latest 3' takes the newest three, and a check downloads new uploads oldest first", async () => {
  const account = "https://www.tiktok.com/@example";
  const clip = (id) => ({ id, url: `https://www.tiktok.com/@example/video/${id}`, liveStatus: null, title: `Clip ${id}` });
  const lister = fakeLister({ [account]: ["e", "d", "c", "b", "a"].map(clip) });
  const { service, queue } = makeService({ lister });
  const { id, kind } = await service.follow(followRequest({ url: account, downloadLatest: 3 }));
  assert.equal(kind, "playlist");
  assert.deepEqual(queue.map((item) => item.id), ["c", "d", "e"]);

  lister.listings[account] = ["g", "f", "e", "d", "c", "b", "a"].map(clip);
  await service.checkNow(id);
  assert.deepEqual(queue.map((item) => item.id), ["c", "d", "e", "f", "g"]);

  // A list on another site keeps its own order: the newest are at the end.
  const listUrl = "https://example.com/playlist/42";
  const other = makeService({ lister: fakeLister({ [listUrl]: ["a", "b", "c", "d"].map(clip) }) });
  await other.service.follow(followRequest({ url: listUrl, downloadLatest: 3 }));
  assert.deepEqual(other.queue.map((item) => item.id), ["b", "c", "d"]);
});

test("the downloaded number counts finished downloads, not videos sent to download", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: ["c", "b", "a"].map((id) => video(id)) });
  const { service, queue, filePath } = makeService({ lister });
  const { id } = await service.follow(followRequest({ downloadLatest: 3 }));
  assert.equal(queue.length, 3);
  assert.equal(service.list()[0].totalDownloaded, 0);

  // Two finish; the third fails or is cancelled and is never reported.
  assert.equal(await service.noteDownloaded(id), true);
  assert.equal(await service.noteDownloaded(id), true);
  assert.equal(service.list()[0].totalDownloaded, 2);
  // A download from something no longer followed changes nothing.
  assert.equal(await service.noteDownloaded("sub_gone"), false);
  assert.equal(await service.noteDownloaded(undefined), false);

  const reopened = makeService({ filePath, lister }).service;
  await reopened.ready;
  assert.equal(reopened.list()[0].totalDownloaded, 2);
});

test("a downloaded count that could not be written is written again shortly", async () => {
  const filePath = tempFile();
  const clock = fakeClock();
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  let failing = false;
  const { writeJsonAtomic } = require("../backend/utils/json-file");
  const service = createSubscriptionService({
    filePath,
    listEntries: (request) => lister.list(request),
    queueDownload: async () => "x",
    now: clock.now,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (timer) => clock.clearTimer(timer),
    logger: silentLogger,
    writeJson: async (...args) => {
      if (failing) throw new Error("disk is full");
      return writeJsonAtomic(...args);
    },
  });
  const { id } = await service.follow(followRequest());
  failing = true;
  assert.equal(await service.noteDownloaded(id), true);
  assert.equal(service.list()[0].totalDownloaded, 1);
  assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).subscriptions[0].totalDownloaded, 0);

  failing = false;
  clock.advance(30 * 1000);
  // The write goes to a real disk, which can be slow on a busy computer.
  const saved = () => JSON.parse(fs.readFileSync(filePath, "utf8")).subscriptions[0].totalDownloaded;
  for (let waited = 0; saved() !== 1 && waited < 5000; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(saved(), 1);
});

test("a list saved by an earlier version keeps the number it showed", async () => {
  const filePath = tempFile();
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, subscriptions: [
    { id: "sub_old", url: CHANNEL_VIDEOS, title: "Old", site: "youtube", kind: "channel", format: "mp4", totalQueued: 12 },
    { id: "sub_new", url: "https://www.youtube.com/@other/videos", title: "New", site: "youtube", kind: "channel", format: "mp4", totalQueued: 9, totalDownloaded: 4, createdAt: "2026-12-02T00:00:00.000Z" },
  ] }));
  const { service } = makeService({ filePath });
  await service.ready;
  assert.deepEqual(service.list().map((item) => [item.id, item.totalDownloaded]), [["sub_old", 12], ["sub_new", 4]]);
  assert.equal("totalQueued" in service.list()[0], false);
});

test("a check queues each new upload once and never again", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: ["b", "a"].map((id) => video(id)) });
  const { service, queue } = makeService({ lister });
  const { id } = await service.follow(followRequest());

  lister.listings[CHANNEL_VIDEOS] = ["d", "c", "b", "a"].map((x) => video(x));
  const first = await service.checkNow(id);
  assert.deepEqual(queue.map((item) => item.id), ["c", "d"]);
  assert.equal(first.lastResult.ok, true);
  assert.equal(first.lastResult.newCount, 2);

  const second = await service.checkNow(id);
  assert.equal(queue.length, 2);
  assert.equal(second.lastResult.newCount, 0);
});

test("a premiere is skipped while upcoming and downloaded once it is out", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("p", { liveStatus: "is_upcoming" }), video("a")] });
  const { service, queue } = makeService({ lister });
  const { id } = await service.follow(followRequest());
  await service.checkNow(id);
  assert.equal(queue.length, 0);
  lister.listings[CHANNEL_VIDEOS] = [video("p", { liveStatus: "was_live" }), video("a")];
  await service.checkNow(id);
  assert.deepEqual(queue.map((item) => item.id), ["p"]);
});

test("a failed check is recorded, never thrown, and the next check still works", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  const { service, queue } = makeService({ lister });
  const { id } = await service.follow(followRequest());
  lister.fail = new Error("HTTP Error 429: Too Many Requests\nmore detail");
  const failed = await service.checkNow(id);
  assert.equal(failed.lastResult.ok, false);
  assert.equal(failed.lastResult.error, "HTTP Error 429: Too Many Requests");
  assert.ok(failed.lastCheckedAt);

  lister.fail = null;
  lister.listings[CHANNEL_VIDEOS] = [video("b"), video("a")];
  const recovered = await service.checkNow(id);
  assert.equal(recovered.lastResult.ok, true);
  assert.deepEqual(queue.map((item) => item.id), ["b"]);
});

test("an upload that could not be queued stays new for the next check", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  let refuse = true;
  const { service, queue } = makeService({ lister, failQueue: (entry) => refuse && entry.id === "b" });
  const { id } = await service.follow(followRequest());
  lister.listings[CHANNEL_VIDEOS] = [video("b"), video("a")];
  const failed = await service.checkNow(id);
  assert.equal(failed.lastResult.ok, false);
  assert.equal(queue.length, 0);
  refuse = false;
  await service.checkNow(id);
  assert.deepEqual(queue.map((item) => item.id), ["b"]);
});

test("the same channel cannot be followed twice, and a single video cannot be followed", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  const { service } = makeService({ lister });
  await service.follow(followRequest());
  await assert.rejects(service.follow(followRequest({ url: "https://www.youtube.com/@example/featured" })), {
    messageKey: "You already follow this.",
  });
  await assert.rejects(service.follow(followRequest({ url: "https://www.youtube.com/watch?v=abcdefghijk" })), {
    messageKey: "Paste a link to a channel or playlist to follow it.",
  });
  await assert.rejects(service.follow(followRequest({ format: "exe" })), TypeError);

  const single = createSubscriptionService({
    filePath: tempFile(),
    listEntries: async () => ({ entries: [video("v1")], title: "A clip", isCollection: false }),
    queueDownload: async () => "x",
    logger: silentLogger,
  });
  await assert.rejects(single.follow(followRequest({ url: "https://example.com/videos/1" })), {
    messageKey: "This link is a single video. Paste a channel or playlist link to follow it.",
  });
  assert.equal(single.list().length, 0);
});

test("a listing that fails while following does not create a subscription", async () => {
  const lister = fakeLister();
  lister.fail = new Error("Unable to download webpage");
  const { service, filePath } = makeService({ lister });
  await assert.rejects(service.follow(followRequest()), /Unable to download webpage/);
  assert.equal(service.list().length, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test("pause, resume and unfollow update the list; unfollowing never queues or lists anything", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  const { service, queue } = makeService({ lister });
  const { id } = await service.follow(followRequest());
  assert.equal((await service.update(id, { paused: true })).paused, true);
  assert.equal(service.list()[0].nextCheckAt, null);
  assert.equal((await service.update(id, { paused: false, checkEveryHours: 24 })).checkEveryHours, 24);
  assert.equal((await service.update(id, { checkEveryHours: 5 })).checkEveryHours, 24);
  const calls = lister.calls.length;
  await service.unfollow(id);
  assert.equal(service.list().length, 0);
  assert.equal(lister.calls.length, calls);
  assert.equal(queue.length, 0);
  await assert.rejects(service.unfollow(id), { messageKey: "You no longer follow this." });
});

// ---------- Storage ----------

test("subscriptions and their seen uploads survive a restart", async () => {
  const filePath = tempFile();
  const lister = fakeLister({ [CHANNEL_VIDEOS]: ["b", "a"].map((id) => video(id)) });
  const first = makeService({ filePath, lister });
  const followed = await first.service.follow(followRequest({ checkEveryHours: 12 }));
  await first.service.update(followed.id, { paused: true });

  const stored = JSON.parse(fs.readFileSync(filePath, "utf8"));
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.subscriptions[0].seenIds, ["b", "a"]);
  assert.deepEqual(stored.subscriptions[0].settings, { embedThumbnail: true });

  const queue = [];
  const second = makeService({ filePath, lister, queue });
  await second.service.ready;
  const [reloaded] = second.service.list();
  assert.equal(reloaded.id, followed.id);
  assert.equal(reloaded.title, "Example Channel");
  assert.equal(reloaded.checkEveryHours, 12);
  assert.equal(reloaded.paused, true);
  assert.equal(reloaded.downloadFolder, "D:\\Videos");
  await second.service.update(followed.id, { paused: false });
  lister.listings[CHANNEL_VIDEOS] = ["c", "b", "a"].map((id) => video(id));
  await second.service.checkNow(followed.id);
  assert.deepEqual(queue.map((item) => item.id), ["c"]);
});

test("an unreadable file starts an empty list and is kept aside, not overwritten", async () => {
  const filePath = tempFile();
  fs.writeFileSync(filePath, "{ not json");
  const { service } = makeService({ filePath });
  await service.ready;
  assert.deepEqual(service.list(), []);
  const kept = fs.readdirSync(path.dirname(filePath)).find((name) => name.startsWith("subscriptions.json.unreadable-"));
  assert.ok(kept);
  assert.equal(fs.readFileSync(path.join(path.dirname(filePath), kept), "utf8"), "{ not json");
});

// ---------- The Following list's status line ----------

test("the status line says when the last check ran and what it found", () => {
  const fill = (text, vars = {}) => text.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
  const t = (text, vars) => fill(text, vars);
  t.plural = (count, one, other, vars) => fill(count === 1 ? one : other, { count, ...vars });
  t.lang = "en";
  const now = Date.UTC(2026, 11, 1, 12);
  const at = (hours) => new Date(now - hours * HOUR).toISOString();
  assert.equal(followStatusText({ lastCheckedAt: at(2), lastResult: { ok: true, newCount: 3 } }, now, t), "Checked 2 hours ago · 3 new");
  assert.equal(followStatusText({ lastCheckedAt: at(0), lastResult: { ok: true, newCount: 0 } }, now, t), "Checked just now · Nothing new");
  assert.equal(followStatusText({ lastCheckedAt: at(30), lastResult: { ok: false, error: "429" } }, now, t), "Could not check yesterday. Trying again later.");
  assert.equal(followStatusText({ paused: true, lastCheckedAt: at(1) }, now, t), "Paused");
  assert.equal(followStatusText({ checking: true }, now, t), "Checking for new videos…");
  assert.equal(followStatusText({ lastCheckedAt: null }, now, t), "Not checked yet");
  assert.equal(followSiteName({ site: "youtube", url: CHANNEL_VIDEOS }), "YouTube");
  assert.equal(followSiteName({ site: null, url: "https://www.vimeo.com/channels/x/videos" }), "Vimeo");
  assert.equal(followSiteName({ site: null, url: "https://video.example.org/c/x/videos" }), "video.example.org");
});

// ---------- The checker ----------

test("the checker starts a minute after startup, checks due subscriptions one at a time, then waits for the next interval", async () => {
  const filePath = tempFile();
  const clock = fakeClock();
  const listings = {};
  for (const name of ["one", "two", "three"]) listings[`https://www.youtube.com/@${name}/videos`] = [video(`${name}-a`)];
  const lister = fakeLister(listings);
  const sleeps = [];
  const { service, queue } = makeService({ filePath, lister, clock, sleeps });
  for (const name of ["one", "two", "three"]) await service.follow(followRequest({ url: `https://www.youtube.com/@${name}` }));
  lister.calls.length = 0;

  // Seven hours later the app starts: all three are due.
  clock.advance(7 * HOUR);
  for (const name of ["one", "two", "three"]) listings[`https://www.youtube.com/@${name}/videos`].unshift(video(`${name}-b`));
  await service.start();
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].ms, STARTUP_DELAY_MS);
  assert.equal(lister.calls.length, 0);

  clock.advance(STARTUP_DELAY_MS);
  await service.whenIdle();
  assert.equal(lister.calls.length, 3);
  assert.equal(lister.maxActive, 1, "checks never overlap");
  assert.equal(sleeps.length, 2, "a pause between checks");
  assert.deepEqual(queue.map((item) => item.id).sort(), ["one-b", "three-b", "two-b"]);

  // The next check is six hours away; the timer looks again within the hour.
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].ms, HOUR);
  assert.equal(service.list()[0].nextCheckAt, new Date(clock.now() + 6 * HOUR).toISOString());

  // Nothing is due an hour later; the timer only looks again.
  clock.advance(HOUR);
  await service.whenIdle();
  assert.equal(lister.calls.length, 3);

  clock.advance(5 * HOUR);
  await service.whenIdle();
  assert.equal(lister.calls.length, 6);
  service.stop();
  assert.equal(clock.timers.length, 0);
});

test("a paused subscription is skipped by the checker", async () => {
  const clock = fakeClock();
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  const { service } = makeService({ lister, clock });
  const { id } = await service.follow(followRequest());
  await service.update(id, { paused: true });
  lister.calls.length = 0;
  await service.start();
  clock.advance(48 * HOUR);
  await service.whenIdle();
  assert.equal(lister.calls.length, 0);
  service.stop();
});

test("asking to check while a check of the same subscription waits does not list twice", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  const { service } = makeService({ lister });
  const { id } = await service.follow(followRequest());
  lister.calls.length = 0;
  await Promise.all([service.checkNow(id), service.checkNow(id)]);
  assert.equal(lister.calls.length, 1);
});

// ---------- Pictures and tags in the Following list ----------

const AVATAR = "https://yt3.googleusercontent.com/ytc/abc=s900-c-k-c0x00ffffff-no-rj";
const CHANNEL_PICTURES = [
  { id: "0", url: "https://yt3.googleusercontent.com/banner=w1060-fcrop64", width: 1060, height: 175 },
  { id: "banner_uncropped", url: "https://yt3.googleusercontent.com/banner=s0" },
  { id: "7", url: AVATAR, width: 900, height: 900 },
  { id: "avatar_uncropped", url: "https://yt3.googleusercontent.com/ytc/abc=s0" },
];

test("a channel shows its square picture, never a banner, and asks for a small copy", () => {
  assert.equal(pickCollectionImage(CHANNEL_PICTURES, { isChannel: true }), "https://yt3.googleusercontent.com/ytc/abc=s176-c-k-c0x00ffffff-no-rj");
  // Only banners: no picture, so the icon stays.
  assert.equal(pickCollectionImage(CHANNEL_PICTURES.slice(0, 2), { isChannel: true }), null);
  // No sizes given: the one named as the avatar, again as a small copy.
  assert.equal(pickCollectionImage([CHANNEL_PICTURES[1], CHANNEL_PICTURES[3]], { isChannel: true }), "https://yt3.googleusercontent.com/ytc/abc=s176");
});

test("a playlist shows a cover of a sensible size", () => {
  const covers = [
    { url: "https://i.ytimg.com/vi/x/small.jpg", width: 168, height: 94 },
    { url: "https://i.ytimg.com/vi/x/medium.jpg", width: 246, height: 138 },
    { url: "https://i.ytimg.com/vi/x/large.jpg", width: 336, height: 188 },
  ];
  assert.equal(pickCollectionImage(covers), "https://i.ytimg.com/vi/x/medium.jpg");
  assert.equal(pickCollectionImage(covers.slice(0, 1)), "https://i.ytimg.com/vi/x/small.jpg");
});

test("pictures that are not web addresses are ignored", () => {
  const junk = [
    { url: "javascript:alert(1)", width: 300, height: 300 },
    { url: "http://example.com/a.jpg", width: 300, height: 300 },
    { url: `https://example.com/${"a".repeat(2100)}`, width: 300, height: 300 },
    { width: 300, height: 300 },
    null,
  ];
  assert.equal(pickCollectionImage(junk, { isChannel: true }), null);
  assert.equal(pickCollectionImage(junk), null);
  assert.equal(pickCollectionImage("NA"), null);
  assert.equal(pickCollectionImage(undefined), null);
});

test("the listing reads the pictures line and it never counts as a video", () => {
  const stdout = [
    "aaaaaaaaaaa\tNA\tnot_live\tUC123\tExample\tExample - Videos\tNA\tFirst video",
    `#collection\t${JSON.stringify(CHANNEL_PICTURES)}`,
    "",
  ].join("\n");
  const parsed = parseRecentEntries(stdout, CHANNEL_VIDEOS);
  assert.deepEqual(parsed.entries.map((entry) => entry.id), ["aaaaaaaaaaa"]);
  assert.equal(parsed.image, "https://yt3.googleusercontent.com/ytc/abc=s176-c-k-c0x00ffffff-no-rj");
  // A site that lists no pictures prints "NA".
  const none = parseRecentEntries("aaaaaaaaaaa\tNA\tnot_live\tUC123\tExample\tExample - Videos\tNA\tFirst video\n#collection\tNA", CHANNEL_VIDEOS);
  assert.equal(none.image, null);
  assert.equal(none.entries.length, 1);
});

test("a followed channel keeps its picture, picks up a new one at a check, and still has it after a restart", async () => {
  const lister = fakeLister({ [CHANNEL_VIDEOS]: [video("a")] });
  lister.image = "https://example.com/first.jpg";
  const { service, filePath } = makeService({ lister });
  const followed = await service.follow(followRequest());
  assert.equal(followed.image, "https://example.com/first.jpg");

  lister.image = "https://example.com/second.jpg";
  assert.equal((await service.checkNow(followed.id)).image, "https://example.com/second.jpg");
  // A check that names no picture keeps the one it has; an address that is not https is not kept.
  lister.image = null;
  assert.equal((await service.checkNow(followed.id)).image, "https://example.com/second.jpg");
  lister.image = "http://example.com/plain.jpg";
  assert.equal((await service.checkNow(followed.id)).image, "https://example.com/second.jpg");

  const { service: restarted } = makeService({ filePath, lister });
  await restarted.ready;
  assert.equal(restarted.list()[0].image, "https://example.com/second.jpg");
});

test("a list saved before pictures existed opens with none", async () => {
  const filePath = tempFile();
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, subscriptions: [{ id: "sub_old", url: CHANNEL_VIDEOS, title: "Old", kind: "channel", site: "youtube", format: "mp4" }] }));
  const { service } = makeService({ filePath });
  await service.ready;
  assert.equal(service.list()[0].image, null);
});

test("the tags say the format, the quality, how often it is checked and how many videos it downloaded", () => {
  const fill = (text, vars = {}) => text.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
  const t = (text, vars) => fill(text, vars);
  const texts = (subscription) => followTags(subscription, t).map((tag) => `${tag.kind}:${tag.text}`);
  assert.deepEqual(texts({ format: "mp4", quality: "2160", checkEveryHours: 6, totalDownloaded: 27 }), ["format:MP4", "quality:4K", "schedule:Every 6 hours", "total:Downloaded: 27"]);
  assert.deepEqual(texts({ format: "mkv", quality: "1080", checkEveryHours: 24, totalDownloaded: 0 }), ["format:MKV", "quality:1080p", "schedule:Once a day"]);
  assert.deepEqual(texts({ format: "mp3", quality: "320", checkEveryHours: 1 }), ["format:MP3", "quality:320 kbps", "schedule:Every hour"]);
  assert.deepEqual(texts({ format: "flac", quality: "highest", checkEveryHours: 3 }), ["format:FLAC", "quality:Best", "schedule:Every 3 hours"]);
  assert.deepEqual(texts({}), []);
});

test("the dot shows checking, paused, failed, new or nothing new", () => {
  assert.equal(followState({ checking: true, paused: true }), "checking");
  assert.equal(followState({ paused: true, lastResult: { ok: false } }), "paused");
  assert.equal(followState({ lastResult: { ok: false, error: "429" } }), "failed");
  assert.equal(followState({ lastResult: { ok: true, newCount: 2 } }), "new");
  assert.equal(followState({ lastResult: { ok: true, newCount: 0 } }), "ok");
  assert.equal(followState({}), "ok");
});

test("an account on another site reads as a channel, a list as a playlist", () => {
  const other = (url) => ({ url, kind: "playlist", site: null });
  for (const url of ["https://www.tiktok.com/@nasa", "https://www.twitch.tv/nasa/videos", "https://soundcloud.com/nasa", "https://kick.com/xqc/videos", "https://vimeo.com/user/123", "https://space.bilibili.com/208259"]) {
    assert.equal(followIsChannel(other(url)), true, url);
  }
  for (const url of ["https://soundcloud.com/nasa/sets/golden-record", "https://www.dailymotion.com/playlist/x6hynp", "https://www.ted.com/playlists/171/the_most_popular_talks_of_all", "https://example.org/watch?list=abc", "https://example.org/a/b/c"]) {
    assert.equal(followIsChannel(other(url)), false, url);
  }
  assert.equal(followIsChannel({ url: CHANNEL_VIDEOS, kind: "channel", site: "youtube" }), true);
  assert.equal(followIsChannel({ url: "https://www.youtube.com/playlist?list=PL1", kind: "playlist", site: "youtube" }), false);
});

test("a follow with no name from the site is named from its link", () => {
  const named = (url, title = url) => followTitle({ url, title, kind: "playlist", site: null });
  assert.equal(named("https://www.tiktok.com/@nasa", "NASA"), "NASA");
  assert.equal(named("https://www.tiktok.com/@nasa"), "@nasa");
  assert.equal(named("https://www.twitch.tv/nasa/videos"), "nasa");
  assert.equal(named("https://www.twitch.tv/nasa/videos", "nasa - All Videos sorted by Date"), "nasa");
  assert.equal(named("https://kick.com/xqc/videos", "xQc - Videos sorted by Date"), "xQc");
  assert.equal(named("https://soundcloud.com/nasa", "NASA (All)"), "NASA");
  assert.equal(named("https://soundcloud.com/nasa/sets/best", "Best (All)"), "Best (All)");
  assert.equal(named("https://soundcloud.com/nasa/sets/golden-record"), "golden record");
  assert.equal(named("https://www.ted.com/playlists/171/the_most_popular_talks_of_all"), "the most popular talks of all");
  assert.equal(named("https://space.bilibili.com/208259"), "space.bilibili.com");
  assert.equal(named("https://example.org/c/caf%C3%A9"), "café");
  // Names in other scripts count as names; a bare number still does not.
  assert.equal(named("https://example.org/c/%E6%97%A5%E6%9C%AC%E8%AA%9E"), "日本語");
  assert.equal(named("https://example.org/c/12345"), "example.org");
  assert.equal(followTitle({ url: "not a link", title: "" }), "not a link");
});

test("known sites show their name and logo, others their address and no logo", () => {
  const at = (url) => ({ url, kind: "playlist", site: null });
  assert.equal(followSiteName(at("https://www.tiktok.com/@nasa")), "TikTok");
  assert.equal(followSiteIcon(at("https://www.tiktok.com/@nasa")), "fa-tiktok");
  assert.equal(followSiteName(at("https://m.twitch.tv/nasa")), "Twitch");
  assert.equal(followSiteIcon(at("https://x.com/nasa")), "fa-x-twitter");
  assert.equal(followSiteName(at("https://kick.com/xqc")), "Kick");
  assert.equal(followSiteIcon(at("https://kick.com/xqc")), null);
  assert.equal(followSiteIcon(at("https://nottiktok.com/@nasa")), null);
  assert.equal(followSiteIcon({ url: CHANNEL_VIDEOS, kind: "channel", site: "youtube" }), "fa-youtube");
});
