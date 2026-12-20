"use strict";

// Some links name a post in a form yt-dlp has no reader for. Each is turned
// into the address of the same post that yt-dlp does understand, before the
// link is looked up or downloaded.

const { tiktokVideoAddress } = require("./tiktok-photo");

// A LinkedIn link copied while a post is open over the feed, for example
// "/feed/?highlightedUpdateUrn=urn:li:activity:123", is the address of the
// feed page; the post is named only after the question mark. It becomes the
// post's own address. Any other value comes back unchanged.
function linkedinPostAddress(value) {
  if (typeof value !== "string") return value;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    return value;
  }
  // Only a plain web link is rewritten; anything else stays as it is, so it
  // is refused the same way as before.
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return value;
  const host = parsed.hostname.toLowerCase();
  if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) return value;
  // "/feed/update/..." is already a post's own address.
  if (!/^\/feed(?:\/(?!update\/)|$)/.test(parsed.pathname)) return value;
  const named = parsed.searchParams.get("highlightedUpdateUrn") || parsed.searchParams.get("highlightedUpdateUrns") || "";
  const post = named.split(",")[0].trim().match(/^urn:li:activity:(\d{1,25})$/);
  return post ? `https://www.linkedin.com/feed/update/urn:li:activity:${post[1]}/` : value;
}

// The address to hand to yt-dlp for a link a person gave.
function postAddress(value) {
  return linkedinPostAddress(tiktokVideoAddress(value));
}

module.exports = { linkedinPostAddress, postAddress };
