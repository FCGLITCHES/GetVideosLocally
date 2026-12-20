"use strict";

// Followed channels and playlists ("subscriptions").
//
// Each subscription remembers the IDs of the uploads it has already seen. A
// check lists the newest uploads (a flat listing: one cheap request, no
// per-video lookups), and every ID it has not seen goes into the normal
// download queue, exactly as if the user had pasted the link. So queue limits,
// pause and resume, retry, history and notifications all work as usual.
//
// Checks run one at a time, never in parallel, with a pause between them. A
// failed check is recorded and tried again at the next interval; it never
// throws out of the checker.

const { randomUUID } = require("crypto");
const { readJsonFile, writeJsonAtomic } = require("../utils/json-file");
const { tr, uiMessage, uiException } = require("../utils/ui-message");
const { followTarget, followIsChannel } = require("../../public/subscription-links");

const FILE_VERSION = 1;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_CHECK_EVERY_HOURS = 6;
const CHECK_EVERY_HOURS_CHOICES = [1, 3, 6, 12, 24];
const DOWNLOAD_LATEST_CHOICES = [0, 3, 10];
// Newest uploads read per check. A channel lists newest first, so 30 covers
// any channel that uploads fewer than 30 videos between two checks.
const CHANNEL_LIST_LIMIT = 30;
// A playlist lists in its own order and often adds new videos at the end.
const PLAYLIST_LIST_LIMIT = 500;
// Seen IDs kept per subscription beyond the ones the last listing showed.
const SEEN_ID_LIMIT = 3000;
const STARTUP_DELAY_MS = 60 * 1000;
// A downloaded count that could not be written is written again after this
// long, a few times, so a restart does not lose it.
const SAVE_RETRY_MS = 30 * 1000;
const SAVE_RETRY_LIMIT = 5;
const BETWEEN_CHECKS_MS = 15 * 1000;
// The longest a timer waits before the due list is looked at again.
const MAX_TIMER_MS = HOUR_MS;
const SUPPORTED_FORMATS = ["mp3", "wav", "m4a", "opus", "flac", "mp4", "mkv", "mov", "webm"];
const MAX_SETTINGS_BYTES = 20000;
// Live streams in progress, scheduled streams and premieres, and streams still
// being processed. They are left unseen, so they download once they are
// ordinary videos.
const NOT_READY_LIVE_STATUSES = new Set(["is_live", "is_upcoming", "post_live"]);

function clampChoice(value, choices, fallback) {
  const number = Number(value);
  return choices.includes(number) ? number : fallback;
}

// A picture address worth keeping: a web address of a sensible length.
function cleanImage(value) {
  return typeof value === "string" && /^https:\/\//i.test(value) && value.length <= 2000 ? value : null;
}

function shortError(error) {
  return String(error?.message || error || "Unknown error").split("\n")[0].slice(0, 300);
}

// The listing URLs a subscription reads: the channel's Videos tab, plus its
// Shorts tab when Shorts are on.
function listingUrls(subscription) {
  if (subscription.kind === "channel" && subscription.site === "youtube" && subscription.includeShorts) {
    const shorts = subscription.url.replace(/\/videos$/, "/shorts");
    if (shorts !== subscription.url) return [subscription.url, shorts];
  }
  return [subscription.url];
}

function listLimit(subscription) {
  return subscription.kind === "channel" ? CHANNEL_LIST_LIMIT : PLAYLIST_LIST_LIMIT;
}

// Entries that can be downloaded now: no live or upcoming streams, and no
// Shorts unless they were asked for.
function readyEntries(entries, { includeShorts = false } = {}) {
  const seen = new Set();
  return (entries || []).filter((entry) => {
    const id = entry && typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || seen.has(id)) return false;
    if (NOT_READY_LIVE_STATUSES.has(entry.liveStatus)) return false;
    if (!includeShorts && /\/shorts\//i.test(entry.url || "")) return false;
    seen.add(id);
    return true;
  });
}

// Entries the subscription has not seen, in listing order.
function unseenEntries(entries, seenIds) {
  const seen = new Set(seenIds || []);
  return entries.filter((entry) => !seen.has(entry.id));
}

// The seen list after a check: every ID the listing showed (so nothing still
// listed can ever come back as new), then older ones up to the limit.
function mergeSeenIds(previous, listedIds, limit = SEEN_ID_LIMIT) {
  const listed = [...new Set(listedIds)];
  const listedSet = new Set(listed);
  const older = (previous || []).filter((id) => !listedSet.has(id));
  return [...listed, ...older].slice(0, Math.max(limit, listed.length));
}

// Whether a listing runs newest first. The upload times decide when the
// listing gives them (TikTok, Kick and Odysee do). Without them, a channel, or
// an account on another site, is taken to list newest first, and a playlist to
// list in its own order, which runs old to new.
function listsNewestFirst(subscription, entries) {
  let newerFirst = 0;
  let olderFirst = 0;
  let previous = null;
  for (const entry of entries || []) {
    const time = entry?.uploadedAt;
    if (!Number.isFinite(time)) continue;
    if (previous !== null && time < previous) newerFirst += 1;
    if (previous !== null && time > previous) olderFirst += 1;
    previous = time;
  }
  if (newerFirst !== olderFirst) return newerFirst > olderFirst;
  return subscription.kind === "channel" || followIsChannel(subscription);
}

// Downloads start oldest first.
function inDownloadOrder(entries, newestFirst) {
  return newestFirst ? [...entries].reverse() : [...entries];
}

// The newest `count` entries, for "Also download the latest N now".
function latestEntries(entries, count, newestFirst) {
  if (count <= 0) return [];
  return newestFirst ? entries.slice(0, count) : entries.slice(-count);
}

function nextCheckAt(subscription) {
  if (subscription.paused) return null;
  const last = Date.parse(subscription.lastCheckedAt || "");
  if (!Number.isFinite(last)) return Date.parse(subscription.createdAt || "") || 0;
  return last + subscription.checkEveryHours * HOUR_MS;
}

function isDue(subscription, nowMs) {
  return !subscription.paused && nextCheckAt(subscription) <= nowMs;
}

// Due subscriptions, the longest overdue first.
function dueSubscriptions(subscriptions, nowMs) {
  return subscriptions
    .filter((subscription) => isDue(subscription, nowMs))
    .sort((a, b) => nextCheckAt(a) - nextCheckAt(b));
}

// How long until the next subscription is due, or null when none will be.
function msUntilNextDue(subscriptions, nowMs) {
  const times = subscriptions.map(nextCheckAt).filter((time) => time !== null);
  if (!times.length) return null;
  return Math.max(0, Math.min(...times) - nowMs);
}

function cleanSettings(settings) {
  const copy = { ...(settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {}) };
  for (const key of [
    "url", "clientId", "format", "quality", "downloadFolder", "playlistAction", "selectedPlaylistItems",
    "scheduledFor", "previewTitle", "checkEveryHours", "includeShorts", "downloadLatest", "concurrency",
    "followId",
  ]) {
    delete copy[key];
  }
  if (Buffer.byteLength(JSON.stringify(copy)) > MAX_SETTINGS_BYTES) {
    throw new TypeError(tr("These download settings are too large to save."));
  }
  return copy;
}

// Finished downloads so far. Lists saved by 3.3.2 and earlier counted every
// video sent to download instead; that number is kept as the starting point.
function storedDownloadCount(raw) {
  const count = Number.isFinite(raw.totalDownloaded) ? raw.totalDownloaded : raw.totalQueued;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function normalizeStored(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.url !== "string") return null;
  return {
    id: raw.id,
    url: raw.url,
    sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : raw.url,
    title: typeof raw.title === "string" && raw.title ? raw.title : raw.url,
    image: cleanImage(raw.image),
    site: typeof raw.site === "string" ? raw.site : null,
    kind: raw.kind === "channel" ? "channel" : "playlist",
    format: SUPPORTED_FORMATS.includes(raw.format) ? raw.format : "mp4",
    quality: typeof raw.quality === "string" ? raw.quality : "highest",
    downloadFolder: typeof raw.downloadFolder === "string" ? raw.downloadFolder : "",
    settings: raw.settings && typeof raw.settings === "object" ? raw.settings : {},
    includeShorts: raw.includeShorts === true,
    checkEveryHours: clampChoice(raw.checkEveryHours, CHECK_EVERY_HOURS_CHOICES, DEFAULT_CHECK_EVERY_HOURS),
    clientId: typeof raw.clientId === "string" ? raw.clientId : null,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
    lastCheckedAt: typeof raw.lastCheckedAt === "string" ? raw.lastCheckedAt : null,
    lastResult: raw.lastResult && typeof raw.lastResult === "object" ? raw.lastResult : null,
    paused: raw.paused === true,
    baselineDone: raw.baselineDone !== false,
    seenIds: Array.isArray(raw.seenIds) ? raw.seenIds.filter((id) => typeof id === "string") : [],
    totalDownloaded: storedDownloadCount(raw),
  };
}

function createSubscriptionService({
  filePath,
  // ({ url, limit, subscription }) -> { entries: [{ id, url, liveStatus, title }], title, isCollection, image }
  listEntries,
  // (subscription, entry) -> itemId; throws when the download could not be queued.
  // Whoever runs the download calls noteDownloaded(subscription.id) once its
  // file is saved.
  queueDownload,
  // (url) -> throws when the link may not be used (blocked site, bad address).
  checkUrl = () => {},
  onChange = () => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  startupDelayMs = STARTUP_DELAY_MS,
  betweenChecksMs = BETWEEN_CHECKS_MS,
  logger = require("../utils/logger").logger,
  writeJson = writeJsonAtomic,
}) {
  const subscriptions = new Map();
  let timer = null;
  let running = false;
  let stopped = true;
  // Checks run one after another on this chain.
  let chain = Promise.resolve();
  let tickPromise = null;
  const pendingChecks = new Map();
  const checking = new Set();

  const ready = (async () => {
    try {
      const raw = await readJsonFile(filePath, null);
      for (const entry of raw?.subscriptions || []) {
        const subscription = normalizeStored(entry);
        if (subscription) subscriptions.set(subscription.id, subscription);
      }
    } catch (error) {
      logger.error("[Subscriptions] Could not read the followed list:", error.message);
      // Kept aside rather than overwritten by the next save.
      const aside = `${filePath}.unreadable-${now()}`;
      await require("fs").promises.rename(filePath, aside).catch(() => {});
    }
  })();

  async function save() {
    await writeJson(filePath, {
      version: FILE_VERSION,
      subscriptions: Array.from(subscriptions.values()),
    });
  }

  let saveRetryTimer = null;
  function saveAgainSoon(triesLeft = SAVE_RETRY_LIMIT) {
    if (saveRetryTimer || triesLeft <= 0) return;
    saveRetryTimer = setTimer(async () => {
      saveRetryTimer = null;
      try {
        await save();
      } catch (error) {
        logger.error("[Subscriptions] Could not save the followed list:", error.message);
        saveAgainSoon(triesLeft - 1);
      }
    }, SAVE_RETRY_MS);
    saveRetryTimer?.unref?.();
  }

  function publicView(subscription) {
    const next = nextCheckAt(subscription);
    return {
      id: subscription.id,
      url: subscription.url,
      title: subscription.title,
      image: subscription.image,
      site: subscription.site,
      kind: subscription.kind,
      format: subscription.format,
      quality: subscription.quality,
      downloadFolder: subscription.downloadFolder,
      includeShorts: subscription.includeShorts,
      checkEveryHours: subscription.checkEveryHours,
      createdAt: subscription.createdAt,
      lastCheckedAt: subscription.lastCheckedAt,
      lastResult: subscription.lastResult,
      paused: subscription.paused,
      checking: checking.has(subscription.id),
      nextCheckAt: next === null ? null : new Date(next).toISOString(),
      totalDownloaded: subscription.totalDownloaded,
    };
  }

  function list() {
    return Array.from(subscriptions.values())
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map(publicView);
  }

  function changed() {
    try {
      onChange(list());
    } catch (error) {
      logger.warn("[Subscriptions] Change listener failed:", error.message);
    }
  }

  function getOrThrow(id) {
    const subscription = subscriptions.get(String(id));
    if (!subscription) throw uiException(uiMessage("You no longer follow this."));
    return subscription;
  }

  async function listAll(subscription) {
    const entries = [];
    let title = null;
    let image = null;
    let isCollection = false;
    for (const url of listingUrls(subscription)) {
      const result = await listEntries({ url, limit: listLimit(subscription), subscription });
      entries.push(...(result?.entries || []));
      title = title || result?.title || null;
      image = image || cleanImage(result?.image);
      isCollection = isCollection || result?.isCollection === true;
    }
    return { entries: readyEntries(entries, { includeShorts: subscription.includeShorts || subscription.url.endsWith("/shorts") }), title, image, isCollection, raw: entries };
  }

  // Queues entries one by one. Returns the IDs that made it into the queue; an
  // entry that did not stays unseen and is tried again at the next check.
  async function queueEntries(subscription, entries) {
    const queued = [];
    let lastError = null;
    for (const entry of entries) {
      try {
        await queueDownload(publicViewWithSettings(subscription), entry);
        queued.push(entry.id);
      } catch (error) {
        lastError = error;
        logger.warn(`[Subscriptions] Could not queue ${entry.id} from "${subscription.title}": ${shortError(error)}`);
      }
    }
    return { queued, lastError };
  }

  function publicViewWithSettings(subscription) {
    return { ...publicView(subscription), settings: subscription.settings, clientId: subscription.clientId };
  }

  async function follow(request = {}) {
    await ready;
    const target = followTarget(request.url);
    if (!target) {
      throw uiException(uiMessage("Paste a link to a channel or playlist to follow it."), TypeError);
    }
    checkUrl(target.url);
    if (!SUPPORTED_FORMATS.includes(request.format)) {
      throw new TypeError(tr("Select a supported download format."));
    }
    if (request.downloadFolder !== undefined && typeof request.downloadFolder !== "string") {
      throw new TypeError(tr("Download folder must be a path."));
    }
    const includeShorts = target.tab === "shorts" || request.includeShorts === true;
    const existing = Array.from(subscriptions.values()).find((item) => item.url === target.url);
    if (existing) {
      throw uiException(uiMessage("You already follow this."));
    }

    const createdAt = new Date(now()).toISOString();
    const subscription = {
      id: `sub_${randomUUID()}`,
      url: target.url,
      sourceUrl: String(request.url).trim(),
      title: target.url,
      image: null,
      site: target.site,
      kind: target.kind,
      format: request.format,
      quality: typeof request.quality === "string" && request.quality ? request.quality : "highest",
      downloadFolder: typeof request.downloadFolder === "string" ? request.downloadFolder : "",
      settings: cleanSettings(request.settings),
      includeShorts,
      checkEveryHours: clampChoice(request.checkEveryHours, CHECK_EVERY_HOURS_CHOICES, DEFAULT_CHECK_EVERY_HOURS),
      clientId: typeof request.clientId === "string" ? request.clientId : null,
      createdAt,
      lastCheckedAt: null,
      lastResult: null,
      paused: false,
      baselineDone: true,
      seenIds: [],
      totalDownloaded: 0,
    };

    // Everything already uploaded counts as seen, so only what comes after
    // following downloads. The first listing runs on the same chain as checks.
    const listing = await runExclusive(() => listAll(subscription));
    if (target.site !== "youtube" && !listing.isCollection && listing.raw.length > 0) {
      throw uiException(uiMessage("This link is a single video. Paste a channel or playlist link to follow it."), TypeError);
    }
    if (Array.from(subscriptions.values()).some((item) => item.url === target.url)) {
      throw uiException(uiMessage("You already follow this."));
    }
    subscription.title = listing.title || target.url;
    subscription.image = listing.image;
    subscription.seenIds = mergeSeenIds([], listing.entries.map((entry) => entry.id));
    subscription.lastCheckedAt = new Date(now()).toISOString();
    subscriptions.set(subscription.id, subscription);

    const latestCount = clampChoice(request.downloadLatest, DOWNLOAD_LATEST_CHOICES, 0);
    const newestFirst = listsNewestFirst(subscription, listing.entries);
    const latest = inDownloadOrder(latestEntries(listing.entries, latestCount, newestFirst), newestFirst);
    const { queued } = await queueEntries(subscription, latest);
    subscription.lastResult = { ok: true, newCount: queued.length, at: subscription.lastCheckedAt };
    await save();
    changed();
    schedule();
    return publicView(subscription);
  }

  async function update(id, changes = {}) {
    await ready;
    const subscription = getOrThrow(id);
    if (typeof changes.paused === "boolean") subscription.paused = changes.paused;
    if (changes.checkEveryHours !== undefined) {
      subscription.checkEveryHours = clampChoice(changes.checkEveryHours, CHECK_EVERY_HOURS_CHOICES, subscription.checkEveryHours);
    }
    await save();
    changed();
    schedule();
    return publicView(subscription);
  }

  // Stops following. Files already downloaded stay where they are.
  async function unfollow(id) {
    await ready;
    getOrThrow(id);
    subscriptions.delete(String(id));
    await save();
    changed();
    schedule();
    return { success: true, id: String(id) };
  }

  function runExclusive(task) {
    const run = chain.then(task, task);
    chain = run.catch(() => {});
    return run;
  }

  async function checkOne(id) {
    const subscription = subscriptions.get(id);
    if (!subscription) return null;
    checking.add(id);
    changed();
    let result;
    try {
      const listing = await listAll(subscription);
      if (!subscriptions.has(id)) return null; // unfollowed meanwhile
      // A channel that changed its picture shows the new one after a check.
      if (listing.image) subscription.image = listing.image;
      const listedIds = listing.entries.map((entry) => entry.id);
      if (!subscription.baselineDone) {
        subscription.seenIds = mergeSeenIds(subscription.seenIds, listedIds);
        subscription.baselineDone = true;
        result = { ok: true, newCount: 0 };
      } else {
        const fresh = inDownloadOrder(
          unseenEntries(listing.entries, subscription.seenIds),
          listsNewestFirst(subscription, listing.entries),
        );
        const { queued, lastError } = await queueEntries(subscription, fresh);
        const queuedSet = new Set(queued);
        const notQueued = new Set(fresh.map((entry) => entry.id).filter((entryId) => !queuedSet.has(entryId)));
        subscription.seenIds = mergeSeenIds(
          subscription.seenIds,
          listedIds.filter((entryId) => !notQueued.has(entryId)),
        );
        result = notQueued.size && !queued.length
          ? { ok: false, newCount: 0, error: shortError(lastError) }
          : { ok: true, newCount: queued.length };
      }
    } catch (error) {
      logger.warn(`[Subscriptions] Check failed for "${subscription.title}": ${shortError(error)}`);
      result = { ok: false, newCount: 0, error: shortError(error) };
    } finally {
      checking.delete(id);
    }
    if (!subscriptions.has(id)) return null;
    subscription.lastCheckedAt = new Date(now()).toISOString();
    subscription.lastResult = { ...result, at: subscription.lastCheckedAt };
    try {
      await save();
    } catch (error) {
      logger.error("[Subscriptions] Could not save the followed list:", error.message);
    }
    changed();
    return publicView(subscription);
  }

  // A download this subscription started has finished and its file is saved.
  // Failed and cancelled downloads never get here, so they are not counted.
  async function noteDownloaded(id) {
    await ready;
    const subscription = subscriptions.get(String(id || ""));
    if (!subscription) return false;
    subscription.totalDownloaded += 1;
    try {
      await save();
    } catch (error) {
      logger.error("[Subscriptions] Could not save the followed list:", error.message);
      saveAgainSoon();
    }
    changed();
    return true;
  }

  // Runs one check on the shared chain. Asking again while it waits returns
  // the same check.
  function check(id) {
    const key = String(id);
    if (pendingChecks.has(key)) return pendingChecks.get(key);
    const run = runExclusive(() => checkOne(key)).finally(() => pendingChecks.delete(key));
    pendingChecks.set(key, run);
    return run;
  }

  async function checkNow(id) {
    await ready;
    getOrThrow(id);
    const view = await check(id);
    schedule();
    return view || publicView(getOrThrow(id));
  }

  // Checks every due subscription, one at a time, with a pause between them.
  async function runDueChecks() {
    await ready;
    const due = dueSubscriptions(Array.from(subscriptions.values()), now());
    let first = true;
    for (const subscription of due) {
      if (stopped) break;
      if (!subscriptions.has(subscription.id) || !isDue(subscription, now())) continue;
      if (!first) await sleep(betweenChecksMs);
      first = false;
      if (stopped) break;
      try {
        await check(subscription.id);
      } catch (error) {
        logger.error("[Subscriptions] Unexpected check error:", error);
      }
    }
  }

  function tick() {
    timer = null;
    if (stopped || running) return tickPromise;
    running = true;
    tickPromise = runDueChecks()
      .catch((error) => logger.error("[Subscriptions] Checker error:", error))
      .finally(() => {
        running = false;
        schedule();
      });
    return tickPromise;
  }

  // Sets the timer for the next due subscription.
  function schedule(delayMs = null) {
    if (stopped || running) return;
    if (timer) clearTimer(timer);
    timer = null;
    const wait = delayMs ?? msUntilNextDue(Array.from(subscriptions.values()), now());
    if (wait === null) return;
    timer = setTimer(tick, Math.min(MAX_TIMER_MS, Math.max(1000, wait)));
    timer?.unref?.();
  }

  async function start() {
    await ready;
    stopped = false;
    // The first look comes a minute after startup, when the window has had
    // time to connect.
    schedule(startupDelayMs);
  }

  function stop() {
    stopped = true;
    if (timer) clearTimer(timer);
    timer = null;
    if (saveRetryTimer) clearTimer(saveRetryTimer);
    saveRetryTimer = null;
  }

  return {
    ready,
    list,
    follow,
    update,
    unfollow,
    checkNow,
    noteDownloaded,
    start,
    stop,
    // For tests.
    runDueChecks,
    whenIdle: () => tickPromise || Promise.resolve(),
  };
}

module.exports = {
  createSubscriptionService,
  readyEntries,
  unseenEntries,
  mergeSeenIds,
  nextCheckAt,
  isDue,
  dueSubscriptions,
  msUntilNextDue,
  listingUrls,
  listsNewestFirst,
  inDownloadOrder,
  latestEntries,
  CHECK_EVERY_HOURS_CHOICES,
  DOWNLOAD_LATEST_CHOICES,
  DEFAULT_CHECK_EVERY_HOURS,
  STARTUP_DELAY_MS,
};
