"use strict";

const { tr, uiMessage } = require("../utils/ui-message");

const {
  detectSiteKeyFromUrl,
  getSiteDownloadProfile,
} = require("../config/download-config");
const { readJsonFile, writeJsonAtomic } = require("../utils/json-file");
const { assertMediaUrl } = require("../utils/media-url");

const CACHE_VERSION = 1;

// "?" keeps entries whose live status the flat listing does not know.
const RECENT_ENTRIES_MATCH_FILTER =
  "live_status!=?is_live & live_status!=?is_upcoming & live_status!=?post_live";
// Title comes last: it is the only field that may hold a tab.
const RECENT_ENTRIES_TEMPLATE = [
  "%(id)s",
  "%(webpage_url,url|)s",
  "%(live_status|)s",
  "%(playlist_id|)s",
  "%(playlist_uploader,playlist_channel,channel,uploader|)s",
  "%(playlist_title|)s",
  // When the video went up, where a quick listing knows it.
  "%(release_timestamp,timestamp|)s",
  "%(title|)s",
].join("\t");
// Printed once per listing, after the entries: the pictures of the channel or
// playlist itself. The marker can never be a video ID.
const COLLECTION_MARKER = "#collection";
const RECENT_COLLECTION_TEMPLATE = `playlist:${COLLECTION_MARKER}\t%(thumbnails)j`;
const MAX_IMAGE_URL_LENGTH = 2000;

function cleanField(value) {
  const text = String(value || "").trim();
  return text === "NA" ? "" : text;
}

// The picture shown beside a followed channel or playlist, or null. A channel
// lists wide banners and a square picture; only the square one is used.
function pickCollectionImage(thumbnails, { isChannel = false } = {}) {
  const usable = (Array.isArray(thumbnails) ? thumbnails : []).filter(
    (item) =>
      item &&
      typeof item.url === "string" &&
      /^https:\/\//i.test(item.url) &&
      item.url.length <= MAX_IMAGE_URL_LENGTH,
  );
  const width = (item) => (Number.isFinite(item.width) ? item.width : 0);
  const byWidth = (items) => [...items].sort((a, b) => width(a) - width(b));
  let chosen;
  if (isChannel) {
    const squares = byWidth(usable.filter((item) => width(item) > 0 && item.width === item.height));
    chosen =
      squares.find((item) => width(item) >= 88) ||
      squares[squares.length - 1] ||
      usable.find((item) => item.id === "avatar_uncropped");
  } else {
    const sized = byWidth(usable.filter((item) => width(item) > 0));
    chosen = sized.find((item) => width(item) >= 240) || sized[sized.length - 1] || usable[0];
  }
  if (!chosen) return null;
  // Google's picture addresses carry their size; a small one is enough here.
  return /^https:\/\/yt3\.(?:googleusercontent|ggpht)\.com\//i.test(chosen.url)
    ? chosen.url.replace(/=s\d+(?=-|$)/, "=s176")
    : chosen.url;
}

// Reads the lines printed with RECENT_ENTRIES_TEMPLATE and RECENT_COLLECTION_TEMPLATE.
// -> { entries: [{ id, url, liveStatus, uploadedAt, title }], title, isCollection, image }
function parseRecentEntries(stdout, collectionUrl) {
  const isYouTube = detectSiteKeyFromUrl(collectionUrl) === "youtube";
  const entries = [];
  let uploader = "";
  let playlistTitle = "";
  let isCollection = false;
  let thumbnails = null;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (line.startsWith(`${COLLECTION_MARKER}\t`)) {
      try {
        thumbnails = JSON.parse(line.slice(COLLECTION_MARKER.length + 1));
      } catch {
        // The listing named no pictures.
      }
      continue;
    }
    if (!line.includes("\t")) continue;
    const [rawId, rawUrl, liveStatus, playlistId, rawUploader, rawPlaylistTitle, rawTime, ...titleParts] = line.split("\t");
    const id = cleanField(rawId);
    if (!id || /\s/.test(id)) continue;
    if (cleanField(playlistId)) isCollection = true;
    uploader = uploader || cleanField(rawUploader);
    playlistTitle = playlistTitle || cleanField(rawPlaylistTitle);
    const listedUrl = cleanField(rawUrl);
    const url = /^https?:\/\//i.test(listedUrl)
      ? listedUrl
      : isYouTube && /^[\w-]{11}$/.test(id)
        ? `https://www.youtube.com/watch?v=${id}`
        : null;
    const time = Number(cleanField(rawTime));
    entries.push({
      id,
      url,
      liveStatus: cleanField(liveStatus) || null,
      uploadedAt: Number.isFinite(time) && time > 0 ? time : null,
      title: cleanField(titleParts.join("\t")) || null,
    });
  }
  const isChannel = isYouTube && /\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/(?:videos|shorts|streams)$/i.test(collectionUrl);
  // A channel tab's playlist title reads "Name - Videos"; the channel name is better.
  const title = isChannel ? uploader || playlistTitle.replace(/\s+-\s+(Videos|Shorts|Live)$/i, "") : playlistTitle || uploader;
  return { entries, title: title || null, isCollection, image: pickCollectionImage(thumbnails, { isChannel }) };
}

function createPlaylistService({
  runYtDlpCommand,
  sendMessageToClient,
  cacheFilePath = null,
  logger = require("../utils/logger").logger,
}) {
  const playlistContextCache = new Map();
  const playlistProbeCache = new Map();
  const pendingPlaylistContext = new Map();
  const pendingPlaylistProbe = new Map();
  let persistTimer = null;

  function getPlaylistTtl(playlistUrl) {
    const siteKey = detectSiteKeyFromUrl(playlistUrl);
    const profile = getSiteDownloadProfile(siteKey);
    return profile.playlistCacheTtlMs;
  }

  async function loadCache() {
    if (!cacheFilePath) {
      return;
    }

    try {
      const raw = await readJsonFile(cacheFilePath, null);
      if (!raw || raw.version !== CACHE_VERSION) {
        return;
      }

      const now = Date.now();
      for (const entry of raw.contexts || []) {
        if (!entry?.url || !entry?.value || typeof entry.timestamp !== "number") {
          continue;
        }

        if (now - entry.timestamp < getPlaylistTtl(entry.url)) {
          playlistContextCache.set(entry.url, {
            timestamp: entry.timestamp,
            value: entry.value,
          });
        }
      }

      for (const entry of raw.probes || []) {
        if (!entry?.url || !entry?.value || typeof entry.timestamp !== "number") {
          continue;
        }

        if (now - entry.timestamp < getPlaylistTtl(entry.url)) {
          playlistProbeCache.set(entry.url, {
            timestamp: entry.timestamp,
            value: entry.value,
          });
        }
      }
    } catch (error) {
      logger.error("[PlaylistService] Failed to load cache:", error);
    }
  }

  function schedulePersist() {
    if (!cacheFilePath) {
      return;
    }

    clearTimeout(persistTimer);
    persistTimer = setTimeout(async () => {
      try {
        await writeJsonAtomic(cacheFilePath, {
          version: CACHE_VERSION,
          contexts: Array.from(playlistContextCache.entries()).map(
            ([url, entry]) => ({
              url,
              timestamp: entry.timestamp,
              value: entry.value,
            }),
          ),
          probes: Array.from(playlistProbeCache.entries()).map(
            ([url, entry]) => ({
              url,
              timestamp: entry.timestamp,
              value: entry.value,
            }),
          ),
        });
      } catch (error) {
        logger.error("[PlaylistService] Failed to persist cache:", error);
      }
    }, 100);
  }

  const ready = loadCache();

  function getCachedContext(playlistUrl) {
    const cached = playlistContextCache.get(playlistUrl);
    if (!cached) {
      return null;
    }

    if (Date.now() - cached.timestamp >= getPlaylistTtl(playlistUrl)) {
      playlistContextCache.delete(playlistUrl);
      schedulePersist();
      return null;
    }

    return cached.value;
  }

  function getCachedProbe(playlistUrl) {
    const cached = playlistProbeCache.get(playlistUrl);
    if (!cached) {
      return null;
    }

    if (Date.now() - cached.timestamp >= getPlaylistTtl(playlistUrl)) {
      playlistProbeCache.delete(playlistUrl);
      schedulePersist();
      return null;
    }

    return cached.value;
  }

  async function probeCollection(clientId, playlistUrl, playlistMetaId) {
    assertMediaUrl(playlistUrl);
    await ready;

    const cached = getCachedProbe(playlistUrl);
    if (cached) {
      return cached;
    }

    const pending = pendingPlaylistProbe.get(playlistUrl);
    if (pending) {
      return pending;
    }

    const requestPromise = (async () => {
      try {
        const { stdout } = await runYtDlpCommand(
          clientId,
          ["--flat-playlist", "--playlist-items", "1", "--dump-single-json", playlistUrl],
          `playlist_probe_${playlistMetaId}`,
          true,
        );
        const info = JSON.parse(stdout.trim());
        const value = {
          isPlaylist:
            info?._type === "playlist" ||
            (Array.isArray(info?.entries) && info.entries.length > 0),
          playlistTitle:
            info?.playlist_title || info?.title || info?.channel || null,
          siteKey: detectSiteKeyFromUrl(
            playlistUrl,
            info?.extractor_key || info?.extractor || null,
          ),
        };

        playlistProbeCache.set(playlistUrl, {
          timestamp: Date.now(),
          value,
        });
        schedulePersist();
        return value;
      } catch (error) {
        logger.error(
          `[${playlistMetaId}] Error probing playlist content: ${error.message}`,
        );
        const fallback = {
          isPlaylist: false,
          playlistTitle: null,
          siteKey: detectSiteKeyFromUrl(playlistUrl),
        };
        playlistProbeCache.set(playlistUrl, {
          timestamp: Date.now(),
          value: fallback,
        });
        schedulePersist();
        return fallback;
      } finally {
        pendingPlaylistProbe.delete(playlistUrl);
      }
    })();

    pendingPlaylistProbe.set(playlistUrl, requestPromise);
    return requestPromise;
  }

  async function fetchFreshPlaylistContext(clientId, playlistUrl, playlistMetaId) {
    const itemsArgs = [
      "--flat-playlist",
      "--print",
      "%(id)s\t%(title)s\t%(webpage_url,url)s\t%(thumbnails.-1.url,thumbnail|)s\t%(duration_string|)s",
      playlistUrl,
    ];
    const titleArgs = ["--flat-playlist", "--print", "%(playlist_title)s", playlistUrl];

    const [itemsResult, titleResult] = await Promise.all([
      runYtDlpCommand(
        clientId,
        itemsArgs,
        `playlist_info_${playlistMetaId}`,
        true,
      ),
      runYtDlpCommand(
        clientId,
        titleArgs,
        `playlist_title_${playlistMetaId}`,
        true,
      ),
    ]);

    const lines = itemsResult.stdout
      .trim()
      .split("\n")
      .filter((line) => line.trim() !== "" && line.includes("\t"));
    const items = lines.map((line) => {
      const parts = line.split("\t");
      return {
        id: parts[0],
        title: parts[1] || "Untitled Video",
        url: /^https?:\/\//i.test(parts[2] || "") ? parts[2] :
          (detectSiteKeyFromUrl(playlistUrl) === "youtube" ? `https://www.youtube.com/watch?v=${encodeURIComponent(parts[0])}` : null),
        thumbnail: /^https:\/\//i.test(parts[3] || "") ? parts[3].trim() : null,
        duration: (parts[4] || "").trim() || null,
      };
    });

    if (
      items.length === 0 &&
      itemsResult.stdout.trim() !== "" &&
      !itemsResult.stdout.toLowerCase().includes("error")
    ) {
      sendMessageToClient(clientId, {
        type: "status",
        itemId: playlistMetaId,
        message: tr(
          "Playlist seems empty or contains no downloadable video items.",
        ),
      });
    }

    return {
      items,
      siteKey: detectSiteKeyFromUrl(playlistUrl),
      title: titleResult.stdout.trim().split("\n")[0] || null,
    };
  }

  async function fetchPlaylistContext(clientId, playlistUrl, playlistMetaId) {
    assertMediaUrl(playlistUrl);
    await ready;

    const cached = getCachedContext(playlistUrl);
    if (cached) {
      return cached;
    }

    const pending = pendingPlaylistContext.get(playlistUrl);
    if (pending) {
      return pending;
    }

    const requestPromise = (async () => {
      try {
        const context = await fetchFreshPlaylistContext(
          clientId,
          playlistUrl,
          playlistMetaId,
        );
        playlistContextCache.set(playlistUrl, {
          timestamp: Date.now(),
          value: context,
        });
        playlistProbeCache.set(playlistUrl, {
          timestamp: Date.now(),
          value: {
            isPlaylist: context.items.length > 0,
            playlistTitle: context.title,
            siteKey: context.siteKey,
          },
        });
        schedulePersist();
        return context;
      } catch (error) {
        logger.error(
          `[${playlistMetaId}] Error fetching playlist context: ${error.message}`,
        );
        sendMessageToClient(clientId, {
          type: "error",
          ...uiMessage("Failed to get playlist items: {error}", {
            error: error.message.substring(0, 100),
          }),
          itemId: playlistMetaId,
        });
        throw error;
      } finally {
        pendingPlaylistContext.delete(playlistUrl);
      }
    })();

    pendingPlaylistContext.set(playlistUrl, requestPromise);
    return requestPromise;
  }

  // The newest entries of a channel or playlist for a followed link. Never
  // cached: a check must see an upload made a minute ago. Live and upcoming
  // streams are left out by yt-dlp's match filter.
  async function listRecentEntries(clientId, collectionUrl, { limit = 30, itemId = null } = {}) {
    assertMediaUrl(collectionUrl);
    await ready;
    const { stdout } = await runYtDlpCommand(
      clientId,
      [
        "--flat-playlist",
        "--playlist-end",
        String(Math.max(1, Math.floor(Number(limit) || 30))),
        "--match-filter",
        RECENT_ENTRIES_MATCH_FILTER,
        "--print",
        RECENT_ENTRIES_TEMPLATE,
        "--print",
        RECENT_COLLECTION_TEMPLATE,
        collectionUrl,
      ],
      itemId || `subscription_list_${Date.now()}`,
      true,
    );
    return parseRecentEntries(stdout, collectionUrl);
  }

  async function getPlaylistItems(clientId, playlistUrl, playlistMetaId) {
    const context = await fetchPlaylistContext(clientId, playlistUrl, playlistMetaId);
    return context.items;
  }

  async function getPlaylistTitle(clientId, playlistUrl, playlistMetaId) {
    const context = await fetchPlaylistContext(clientId, playlistUrl, playlistMetaId);
    return context.title;
  }

  return {
    fetchPlaylistContext,
    getPlaylistItems,
    getPlaylistTitle,
    listRecentEntries,
    probeCollection,
    ready,
  };
}

module.exports = {
  createPlaylistService,
  parseRecentEntries,
  pickCollectionImage,
};
