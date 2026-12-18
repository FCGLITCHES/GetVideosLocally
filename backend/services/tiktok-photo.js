"use strict";

// TikTok photo posts ("/photo/" links) are one or more pictures with a sound.
// yt-dlp has no reader for the "/photo/" address. Under the "/video/" form of
// the same address it finds the post, but offers the sound alone. This module
// finds the pictures, so a video can be made from them and the sound.

const fs = require("fs");
const path = require("path");

const BROWSER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_PHOTOS = 35;
const MAX_PHOTO_BYTES = 40 * 1024 * 1024;
const MIN_SECONDS_PER_PHOTO = 2.5;
const SECONDS_PER_PHOTO_WITHOUT_SOUND_LENGTH = 4;
const FRAME_RATE = 30;
const PHOTO_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
};

function tiktokPath(value, kind) {
  if (typeof value !== "string") return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "tiktok.com" && !host.endsWith(".tiktok.com")) return null;
  const match = parsed.pathname.match(/^\/(@[^/]+)\/(photo|video)\/(\d+)\/?$/);
  if (!match || match[2] !== kind) return null;
  return { user: match[1], id: match[3] };
}

// A "/photo/" link becomes the "/video/" form yt-dlp understands. Any other
// value comes back unchanged.
function tiktokVideoAddress(value) {
  const post = tiktokPath(value, "photo");
  return post ? `https://www.tiktok.com/${post.user}/video/${post.id}` : value;
}

function isTikTokPost(value) {
  return Boolean(tiktokPath(value, "video"));
}

// Reads the pictures of a photo post out of the page TikTok serves.
// Returns null when the page is not a photo post.
function readPhotoPost(html) {
  const script = String(html || "").match(
    /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/,
  );
  if (!script) return null;
  let item;
  try {
    item = JSON.parse(script[1]).__DEFAULT_SCOPE__["webapp.video-detail"].itemInfo.itemStruct;
  } catch (_) {
    return null;
  }
  const images = item?.imagePost?.images;
  if (!Array.isArray(images)) return null;
  const photos = [];
  for (const image of images.slice(0, MAX_PHOTOS)) {
    const urls = (Array.isArray(image?.imageURL?.urlList) ? image.imageURL.urlList : []).filter(
      (url) => typeof url === "string" && url.startsWith("https://"),
    );
    if (!urls.length) continue;
    photos.push({
      urls,
      width: Number(image.imageWidth) || 0,
      height: Number(image.imageHeight) || 0,
    });
  }
  return photos.length ? { photos } : null;
}

async function fetchPhotoPost(videoUrl, { fetch: fetchPage = fetch, timeoutMs = 20000 } = {}) {
  if (!isTikTokPost(videoUrl)) return null;
  const response = await fetchPage(videoUrl, {
    headers: { "User-Agent": BROWSER_AGENT, "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return null;
  return readPhotoPost(await response.text());
}

// Saves each picture into `dir` and returns the file paths, in order.
async function savePhotos(photos, dir, { fetch: fetchPhoto = fetch, timeoutMs = 30000 } = {}) {
  const saved = [];
  for (const [index, photo] of photos.entries()) {
    let file = null;
    let lastError = null;
    for (const url of photo.urls) {
      try {
        const response = await fetchPhoto(url, {
          headers: { "User-Agent": BROWSER_AGENT, Referer: "https://www.tiktok.com/" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const type = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        const extension = PHOTO_TYPES[type];
        if (!extension) throw new Error(`not a picture (${type || "unknown type"})`);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) throw new Error("unexpected picture size");
        file = path.join(dir, `photo-${String(index + 1).padStart(2, "0")}${extension}`);
        await fs.promises.writeFile(file, bytes);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!file) {
      throw new Error(`Could not load photo ${index + 1} of ${photos.length}: ${lastError?.message || "no address"}`);
    }
    saved.push(file);
  }
  return saved;
}

const even = (value) => Math.max(2, Math.round(value / 2) * 2);

// The frame every picture is fitted into: as large as the largest picture,
// but never beyond what the chosen quality allows (1080 → 1920 on the long
// side, since these posts are upright) and never beyond 2160.
function canvasSize(photos, targetHeight) {
  const wanted = Number(targetHeight) > 0 ? Number(targetHeight) : 1080;
  const cap = Math.min(2160, Math.max(426, Math.round((wanted * 16) / 9)));
  let width = Math.max(0, ...photos.map((photo) => photo.width || 0));
  let height = Math.max(0, ...photos.map((photo) => photo.height || 0));
  if (!width || !height) {
    width = 1080;
    height = 1920;
  }
  const scale = Math.min(1, cap / Math.max(width, height));
  return { width: even(width * scale), height: even(height * scale) };
}

// How long each picture shows. The pictures share the sound's length; with
// many pictures and a short sound each still gets a moment, and the sound
// repeats to cover them.
function slideshowPlan(count, soundSeconds) {
  const sound = Number.isFinite(soundSeconds) && soundSeconds > 0 ? soundSeconds : 0;
  if (!sound) {
    return {
      perPhoto: SECONDS_PER_PHOTO_WITHOUT_SOUND_LENGTH,
      total: SECONDS_PER_PHOTO_WITHOUT_SOUND_LENGTH * count,
      loopSound: true,
    };
  }
  const perPhoto = Math.max(MIN_SECONDS_PER_PHOTO, sound / count);
  const total = perPhoto * count;
  return { perPhoto, total, loopSound: total > sound + 0.05 };
}

function slideshowArgs({ photos, sound, output, container, size, plan, title }) {
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const photo of photos) {
    // Read slowly and repeat the frames afterwards: decoding and resizing the
    // same picture thirty times a second is most of the work otherwise.
    args.push("-loop", "1", "-framerate", "2", "-t", plan.perPhoto.toFixed(3), "-i", photo);
  }
  if (plan.loopSound) args.push("-stream_loop", "-1");
  args.push("-i", sound);

  const { width, height } = size;
  const fit =
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p,fps=${FRAME_RATE}`;
  const chains = photos.map((_, index) => `[${index}:v]${fit}[p${index}]`);
  let picture = "[p0]";
  if (photos.length > 1) {
    chains.push(`${photos.map((_, index) => `[p${index}]`).join("")}concat=n=${photos.length}:v=1:a=0[v]`);
    picture = "[v]";
  }
  args.push("-filter_complex", chains.join(";"), "-map", picture, "-map", `${photos.length}:a:0`);
  args.push("-t", plan.total.toFixed(3), "-r", String(FRAME_RATE));

  if (container === "webm") {
    args.push("-c:v", "libvpx-vp9", "-crf", "32", "-b:v", "0", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1");
    args.push("-c:a", "libopus", "-b:a", "128k");
  } else {
    args.push("-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-crf", "20", "-pix_fmt", "yuv420p");
    args.push("-c:a", "aac", "-b:a", "192k");
    if (container === "mp4" || container === "mov") args.push("-movflags", "+faststart");
  }
  if (title) args.push("-metadata", `title=${title}`);
  args.push(output);
  return args;
}

module.exports = {
  MAX_PHOTOS,
  canvasSize,
  fetchPhotoPost,
  isTikTokPost,
  readPhotoPost,
  savePhotos,
  slideshowArgs,
  slideshowPlan,
  tiktokVideoAddress,
};
