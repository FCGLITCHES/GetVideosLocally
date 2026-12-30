"use strict";

// Reddit gives a post's data only to people who are signed in, so yt-dlp can no
// longer read an ordinary post link without a Reddit sign-in. The page Reddit
// serves to websites that embed a post is still open to everyone, and it names
// the post's video. This module reads that page and hands yt-dlp the video's
// own address, which needs no sign-in.
//
// When the page does not name a video (a community that turned embeds off, a
// removed post), nothing changes: yt-dlp gets the link as it was given, with
// any sign-in the person saved.

const { publicLookup, checkPageUrl, decodeEntities, readPage } = require("./page-picture");
const { tr } = require("../utils/ui-message");
const https = require("https");

const TIMEOUT_MS = 7000;
const KEEP_FOUND_MS = 30 * 60 * 1000;
// A post that could not be read is asked for again soon: a retry must be able
// to find it.
const KEEP_MISSING_MS = 20 * 1000;
const MAX_KEPT = 200;
const POST_ID = "[a-z0-9]{4,12}";
const VIDEO_ID = "[a-z0-9]{8,20}";

function isRedditHost(host) {
  return host === "reddit.com" || host.endsWith(".reddit.com") || host === "redd.it" || host.endsWith(".redd.it");
}

function parseLink(value) {
  if (typeof value !== "string") return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) return null;
  return isRedditHost(parsed.hostname.toLowerCase()) ? parsed : null;
}

// What a Reddit link names: { post, community }, { video }, { share } or null.
// A community, an account or a search page is none of these and stays with yt-dlp.
function readRedditLink(value) {
  const parsed = parseLink(value);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;
  let match;
  if (host === "v.redd.it") {
    match = new RegExp(`^/(${VIDEO_ID})(?:/|$)`, "i").exec(pathname);
    // A manifest or a file inside the video's folder is an address of its own.
    return match && /^\/[^/]+\/?$/.test(pathname) ? { video: match[1].toLowerCase() } : null;
  }
  if (host === "redd.it" || host === "www.redd.it") {
    match = new RegExp(`^/(${POST_ID})/?$`, "i").exec(pathname);
    return match ? { post: match[1].toLowerCase(), community: "" } : null;
  }
  if (host.endsWith(".redd.it")) return null;
  match = new RegExp(`^/(?:(r|u|user)/([\\w-]{2,40})/)?comments/(${POST_ID})(?:/|$)`, "i").exec(pathname);
  if (match) {
    return { post: match[3].toLowerCase(), community: match[1]?.toLowerCase() === "r" ? match[2] : "" };
  }
  match = new RegExp(`^/gallery/(${POST_ID})/?$`, "i").exec(pathname);
  if (match) return { post: match[1].toLowerCase(), community: "" };
  match = new RegExp(`^/video/(${VIDEO_ID})/?$`, "i").exec(pathname);
  if (match) return { video: match[1].toLowerCase() };
  match = /^\/(?:r|u|user)\/[\w-]{2,40}\/s\/\w{4,20}\/?$/i.exec(pathname);
  if (match) return { share: `https://www.reddit.com${match[0]}` };
  return null;
}

const videoAddress = (id) => `https://v.redd.it/${id}/DASHPlaylist.mpd`;

function plainText(value) {
  return decodeEntities(String(value || "").replace(/<[^>]*>/g, ""))
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

// The post an embed page shows, or null when it does not show the one asked for.
// -> { kind: "video", address, title, author, picture, date }
//  | { kind: "link", address }        the post only points to another site
//  | { kind: "picture" }              a photo or a gallery
function readEmbedPage(html, postId) {
  const text = String(html || "");
  const data = /<shreddit-screenview-data\b[^>]*?\bdata="([^"]{1,20000})"/.exec(text);
  if (!data) return null;
  let post;
  try {
    post = JSON.parse(decodeEntities(data[1])).post;
  } catch {
    return null;
  }
  if (!post || post.id !== `t3_${postId}` || typeof post.url !== "string") return null;

  const named = readRedditLink(post.url);
  if (named?.video) {
    const created = new Date(Number(post.created_timestamp));
    const author = /https:\/\/www\.reddit\.com\/user\/([\w-]{2,30})/.exec(text);
    const poster = /<shreddit-player\b[^>]*?\bposter="([^"]{1,2000})"/.exec(text);
    const picture = poster ? parseLink(decodeEntities(poster[1])) : null;
    return {
      kind: "video",
      address: videoAddress(named.video),
      title: plainText(/<h1\b[^>]*>([\s\S]{1,2000}?)<\/h1>/.exec(text)?.[1]),
      author: author ? author[1] : "",
      picture: picture?.protocol === "https:" ? picture.href : "",
      date: Number.isFinite(created.getTime()) && post.created_timestamp ? created.toISOString().slice(0, 10).replace(/-/g, "") : "",
    };
  }
  if (post.type === "image" || post.type === "gallery") return { kind: "picture" };
  // Another site's video, for example YouTube. An address that names a machine
  // on the local network is dropped here; findPost also looks the name up.
  const outside = checkPageUrl(post.url);
  return outside && !isRedditHost(outside.hostname.toLowerCase()) ? { kind: "link", address: outside.href } : null;
}

// yt-dlp options that give the video its post's name, account and date. The
// video's own address says none of them, and yt-dlp would call it "DASHPlaylist".
function describeArgs(post, link) {
  const args = [];
  const set = (field, value) => {
    if (value) args.push("--parse-metadata", `${value.replace(/%/g, "%%").replace(/:/g, "\\:")}:%(${field})s`);
  };
  // The replacement is a Python one, where only a backslash is special.
  args.push("--replace-in-metadata", "title", "(?s)^.*$", (post.title || "Reddit video").replace(/\\/g, "\\\\"));
  set("uploader", post.author ? `u/${post.author}` : "");
  set("upload_date", post.date);
  set("thumbnail", post.picture);
  set("webpage_url", link);
  return args;
}

function noVideoError() {
  const message = tr("There is no video in this Reddit post, only pictures.");
  const error = new Error(message);
  error.classification = {
    category: "download",
    code: "NO_VIDEO",
    retryable: false,
    shouldBackoff: false,
    shouldOpenCircuit: false,
    userMessage: message,
  };
  return error;
}

function createRedditPosts({
  get = https.get,
  lookup = publicLookup,
  timeoutMs = TIMEOUT_MS,
  now = Date.now,
  logger = require("../utils/logger").logger,
} = {}) {
  const kept = new Map();
  const ask = (address, type) => readPage(new URL(address), { get, lookup, timeoutMs, type });

  // Whether a site's name leads to the public internet. The writer of a post
  // chose the link, so a name pointing into the local network is not followed.
  // yt-dlp connects by itself afterwards, as it does for any pasted link.
  function isPublicSite(address) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      lookup(new URL(address).hostname.replace(/^\[|\]$/g, ""), { all: true }, (error) => {
        clearTimeout(timer);
        resolve(!error);
      });
    });
  }

  async function findPost(named) {
    let target = named;
    if (target.share) {
      const { redirect } = await ask(target.share);
      const next = redirect ? new URL(redirect, target.share).href : "";
      target = readRedditLink(next);
      if (!target?.post) return null;
    }
    if (target.video) return { kind: "video", address: videoAddress(target.video) };
    // The page asks for a community's name but finds the post by its id, so a
    // link that does not name one still works.
    const address = `https://embed.reddit.com/r/${target.community || "reddit"}/comments/${target.post}/`;
    let page = await ask(address);
    if (page.html === undefined) page = await ask(address);
    const post = readEmbedPage(page.html, target.post);
    if (post?.kind === "link" && !(await isPublicSite(post.address))) return null;
    if (post?.kind === "video" && !post.title) {
      // Posts marked as adult show no title on the page; Reddit's embed
      // description still has it.
      const about = await ask(
        `https://www.reddit.com/oembed?url=${encodeURIComponent(`https://www.reddit.com/r/${target.community || "reddit"}/comments/${target.post}/`)}`,
        /json/i,
      );
      try {
        const description = JSON.parse(about.html);
        post.title = plainText(description.title);
        if (!post.author && /^[\w-]{2,30}$/.test(description.author_name || "")) post.author = description.author_name;
      } catch {
        // The video is still found; it is only named less well.
      }
    }
    return post;
  }

  // The post behind a link, or null for any other link and for a post that
  // could not be read. Never throws.
  function find(link) {
    const named = readRedditLink(link);
    if (!named) return Promise.resolve(null);
    const key = named.share || named.video || named.post;
    const known = kept.get(key);
    if (known && known.until > now()) return known.promise;
    const entry = { until: now() + KEEP_FOUND_MS };
    entry.promise = findPost(named)
      .catch(() => null)
      .then((post) => {
        if (!post) entry.until = now() + KEEP_MISSING_MS;
        logger.info(`[Reddit] ${key.replace(/^https:\/\//, "")}: ${post ? post.kind : "not readable without a sign-in"}`);
        return post;
      });
    kept.delete(key);
    kept.set(key, entry);
    while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
    return entry.promise;
  }

  // The link to download: the other site's address when a post only points to
  // one, and otherwise the link as it was given.
  async function followLink(link) {
    const post = await find(link);
    return post?.kind === "link" ? post.address : link;
  }

  // The same yt-dlp options, reading the post's video instead of the post.
  async function forYtDlp(args) {
    const at = args.findIndex((arg) => readRedditLink(arg));
    if (at === -1) return args;
    const link = args[at];
    const post = await find(link);
    if (post?.kind === "picture") throw noVideoError();
    if (post?.kind !== "video") return args;
    // The address goes first: the runner takes the first argument that looks
    // like a link as the one being read, and a post's title can start with one.
    return [...args.slice(0, at), post.address, ...describeArgs(post, link), ...args.slice(at + 1)];
  }

  return { find, followLink, forYtDlp };
}

module.exports = { createRedditPosts, readEmbedPage, readRedditLink };
