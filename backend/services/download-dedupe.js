"use strict";

// Two downloads of one video can start at the same moment, for example from
// the browser's right-click menu and then the extension popup. Before these
// helpers, both picked the same file name because neither had finished a file
// yet, and one job renamed or merged the other's half-written pieces
// (WinError 32, "Postprocessing: Conversion failed!").

const path = require("path");

const AUDIO_FORMATS = new Set(["mp3", "wav", "m4a", "opus", "flac", "aac", "ogg"]);

// Holds the file name each running download writes to, so a second download
// of the same title gets "Title (1)" even while the first has only temp files.
function createOutputNameReservations({ isLive }) {
  const owners = new Map();
  const keyOf = (dir, base) => path.resolve(dir, base).toLowerCase();

  return {
    isTaken(dir, base, itemId) {
      const key = keyOf(dir, base);
      const owner = owners.get(key);
      if (!owner || owner === itemId) return false;
      if (isLive(owner)) return true;
      owners.delete(key);
      return false;
    },
    reserve(dir, base, itemId) {
      owners.set(keyOf(dir, base), itemId);
    },
    size() {
      return owners.size;
    },
  };
}

// The same video can arrive as different addresses (youtu.be, shorts, extra
// tracking parameters), so YouTube links compare by video id.
function videoKey(url) {
  if (typeof url !== "string") return "";
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch (_) {
    return url.trim();
  }
  const host = parsed.hostname.replace(/^(www|m|music)\./, "").toLowerCase();
  let id = "";
  if (host === "youtu.be") id = parsed.pathname.split("/")[1] || "";
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = parsed.searchParams.get("v") || "";
    const match = parsed.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/);
    if (!id && match) id = match[1];
  }
  if (id && !parsed.searchParams.get("list")) return `youtube:${id}`;
  parsed.hash = "";
  return `${host}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}`;
}

function kindOfFormat(format) {
  return AUDIO_FORMATS.has(String(format || "").toLowerCase()) ? "audio" : "video";
}

// Returns the id of a queued or running download of the same video and kind,
// so a link sent twice from the browser is not downloaded twice at once.
function findMatchingDownload(jobs, url, kind) {
  const wanted = videoKey(url);
  if (!wanted) return null;
  for (const [itemId, job] of jobs) {
    if (!job || job.cancelled) continue;
    const jobUrl = job.videoUrl || job.itemData?.videoUrl;
    const jobFormat = job.format || job.itemData?.format;
    if (videoKey(jobUrl) === wanted && kindOfFormat(jobFormat) === kind) {
      return { itemId, title: job.title || job.itemData?.title || "" };
    }
  }
  return null;
}

module.exports = {
  createOutputNameReservations,
  findMatchingDownload,
  kindOfFormat,
  videoKey,
};
