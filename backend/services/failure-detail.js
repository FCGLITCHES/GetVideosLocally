"use strict";

// Names the exact cause of a failed download for the anonymous usage
// statistics and the diagnostics report.
//
// Nothing here returns the error text itself. A failure becomes a fixed label
// (DETAILS), an optional second label for the yt-dlp warning behind it
// (HINTS), and, when no label fits or the label is a broad one, the technical
// words of the message that are in VOCABULARY. Every other word becomes "*", so a link, title,
// file name or user name cannot pass through.

const MAX_TEXT = 40000;
const MAX_WORDS = 24;
// Labels that cover many causes, so the masked words are sent along with them.
const BROAD = new Set(["app_error", "extract_failed", "ffmpeg_failed", "merge_failed", "page_download_failed", "unrecognised", "ytdlp_crash", "ytdlp_exit"]);
const UNRECOGNISED = "unrecognised";

// [label, error category, pattern]. The first match wins, so a specific cause
// comes before the general wording it is often wrapped in. Patterns run on
// text from cleanErrorText(): no links, no folder paths and no video IDs.
const RULES = [
  ["circuit_open", "rate_limit", /yt_circuit_open|circuit is open|rate-limit protection is active/],
  ["sponsorblock_unreachable", "network", /unable to communicate with sponsorblock api/],
  // Sign-in and access
  ["bot_check", "auth", /confirm you.?re not a (?:bot|robot)/],
  ["age_restricted", "auth", /confirm your age|age.?restricted|inappropriate for some users|age verification/],
  ["members_only", "auth", /members.only|join this channel|subscriber.only|only available (?:to|for) (?:\S+ )?(?:members|subscribers|patrons)/],
  ["payment_required", "auth", /requires payment|premium (?:members|users|account|subscription)|purchase|paid (?:content|video)|http error 402/],
  ["private_video", "auth", /private video|video is private|(?:post|account|profile|playlist) is private|private (?:post|account|playlist)/],
  ["cloudflare_challenge", "auth", /cloudflare/],
  ["captcha", "auth", /captcha|not a (?:bot|robot)|anti-bot/],
  ["cookies_invalid_file", "cookies", /invalid netscape|cookiejar\.loaderror|no valid cookies|not look like a netscape|cookies file found but appears invalid/],
  ["cookies_expired", "cookies", /cookies? (?:is|are|has|have|appears?|may)\b.{0,40}(?:no longer valid|expired|invalid)|cookie session was rejected/],
  ["login_required", "auth", /log.?in (?:is )?required|requires authentication|authentication is required|logged.in|log in to|sign in to|account username missing|registered users|use --cookies|--username and --password/],
  // The media itself
  ["drm_protected", "download", /\bdrm\b/],
  ["geo_blocked", "download", /geo.?restrict|(?:in|from|for) your (?:country|region|location)|blocked it in/],
  ["live_not_started", "download", /premieres in|premiere will begin|live event will begin|has not (?:yet )?started|not yet started|will begin (?:in|shortly)|is (?:currently )?offline/],
  ["live_ended", "download", /live (?:event|stream) (?:has )?ended|live stream recording is not available/],
  ["impersonation_needed", "tooling", /impersonat/],
  ["unsupported_url", "download", /unsupported url|no suitable (?:infoextractor|extractor)/],
  ["invalid_url", "download", /not a valid url|invalid url|enter a valid http/],
  // Files and disk
  ["disk_full", "download", /no space left|enospc|disk (?:is )?full|not enough space/],
  ["file_locked", "download", /being used by another process|winerror 32\b|\bebusy\b/],
  ["bad_filename", "download", /file name too long|filename too long|winerror 123\b|winerror 206\b|errno 22\b|enametoolong/],
  ["antivirus_blocked", "tooling", /winerror 225\b|contains a virus|potentially unwanted software/],
  ["tool_blocked", "tooling", /spawn (?:\S+ )?(?:eperm|eacces|unknown)|blocked by (?:group policy|your administrator)/],
  ["tool_missing", "tooling", /spawn (?:\S+ )?enoent|process failed to start|not recognized as an internal/],
  ["ffmpeg_missing", "tooling", /ffmpeg (?:is |was )?not (?:found|installed)|ffprobe (?:and ffmpeg )?not found|ffmpeg-location .* does not exist/],
  ["file_access_denied", "download", /\beperm\b|\beacces\b|permission denied|access is denied|winerror 5\b/],
  ["folder_missing", "download", /winerror 3\b|cannot find the path|\benoent\b|no such file or directory|unable to create directory/],
  ["output_missing", "download", /output file (?:was )?not (?:found|created)|final file not found|download missing/],
  ["output_empty", "download", /file is empty|download empty|is 0 bytes/],
  ["output_unreadable", "download", /no readable media streams/],
  ["rename_failed", "download", /unable to rename/],
  // Tools
  ["tool_replaced", "tooling", /decompressing data|incorrect header check|bad magic number|pyz archive|zipimport|zlib\.error/],
  ["js_challenge", "tooling", /challenge solving failed|signature solving failed|signature extraction failed|challenge solver/],
  ["js_runtime_missing", "tooling", /no supported javascript runtime|js runtimes: none/],
  ["tool_arguments", "tooling", /no such option|unrecognized arguments|invalid .* specified|usage: yt-dlp/],
  ["photo_failed", "download", /could not load photo|sound of this tiktok photo/],
  ["subtitles_failed", "download", /unable to download (?:video )?subtitles/],
  ["merge_failed", "tooling", /(?<!ffmpeg )conversion failed|could not write header|could not find tag for codec|error opening output/],
  ["ffmpeg_failed", "tooling", /ffmpeg (?:exited|conversion)|postprocessing:|preprocessing:|invalid data found when processing/],
  // Formats
  ["only_images", "download", /only images are available/],
  ["format_unavailable", "download", /requested format is not available/],
  ["no_formats", "download", /no video formats/],
  ["no_media_found", "download", /no video could be found|no media found|there is no video|does not contain (?:a|any) video|no video (?:found )?in this/],
  ["playlist_empty", "download", /no playlist items|playlist does not exist|playlist is empty/],
  // HTTP answers
  ["stream_403", "download", /unable to download video data: http error 403|media stream was refused|fragment .{0,80}http error 403/],
  ["rate_limited", "rate_limit", /http error 429|too many requests|rate.?limit/],
  ["http_401", "auth", /http error 401|401:? unauthorized/],
  ["http_403", "auth", /http error 403|403:? forbidden|\(403/],
  ["http_404", "download", /http error 404|404:? not found/],
  ["http_410", "download", /http error 410/],
  ["http_5xx", "network", /http error 5\d\d/],
  ["http_4xx", "download", /http error 4\d\d/],
  // Connection
  ["proxy_failed", "network", /proxy/],
  ["dns_failed", "network", /getaddrinfo|enotfound|name resolution|failed to resolve|nodename nor servname|name or service not known/],
  ["tls_failed", "network", /certificate|\bssl\b|\[ssl:|tlsv1/],
  ["connection_refused", "network", /econnrefused|connection refused|actively refused|winerror 10061\b/],
  ["connection_reset", "network", /econnreset|connection (?:was )?(?:reset|aborted)|forcibly closed|remote end closed|winerror 1005[34]\b/],
  ["timed_out", "network", /timed out|timeout|etimedout|winerror 10060\b/],
  ["offline", "network", /network is unreachable|no route to host|enetunreach|winerror 1005[01]\b|there was a network error/],
  ["incomplete_download", "network", /did not get any data blocks|bytes read|more expected|incompleteread|content too short|fragment not found|unable to continue/],
  // The site or yt-dlp
  ["video_removed", "download", /has been removed|been deleted|no longer (?:available|exists)|(?:account|channel).{0,40}(?:terminated|suspended|closed)|does not exist/],
  ["video_unavailable", "download", /(?:video|content|post|media|story|this) (?:is |isn.?t |are )?(?:currently )?(?:not available|unavailable|available anymore)|video unavailable/],
  ["page_download_failed", "network", /unable to download (?:web ?page|json|api page|m3u8|mpd|xml|\S+ (?:webpage|json|page|metadata))/],
  ["bad_json", "download", /failed to parse json|jsondecodeerror|expecting value/],
  ["extract_failed", "download", /unable to extract|unable to find/],
  ["ytdlp_crash", "tooling", /traceback \(most recent|(?:key|index|type|attribute|value|assertion|unboundlocal|recursion|unicode\w*)error|please report this issue/],
  ["ytdlp_exit", "tooling", /yt-dlp exited with code/],
  ["saved_state", "state", /unexpected token|state_corrupt|failed to load history index/],
];

// yt-dlp warnings that explain an error printed after them, such as a failed
// JavaScript challenge before "Requested format is not available".
const HINT_RULES = [
  ["cookies_rotated", /cookies are no longer valid|cookies have been rotated/],
  ["js_runtime_missing", /no supported javascript runtime|js runtimes: none/],
  ["js_challenge", /challenge solving failed|signature solving failed|signature extraction failed/],
  ["po_token", /po token/],
  ["sabr", /\bsabr\b/],
  ["impersonation", /impersonat/],
  ["ytdlp_outdated", /yt-dlp version .{0,60}is older than/],
  ["ffmpeg_missing", /ffmpeg (?:is |was )?not (?:found|installed)|ffmpeg not found/],
];

const DETAILS = Object.freeze([
  ...RULES.map(([id]) => id),
  "app_error",
  UNRECOGNISED,
]);
const HINTS = Object.freeze(HINT_RULES.map(([id]) => id));
const CATEGORY_BY_DETAIL = new Map(RULES.map(([id, category]) => [id, category]));
CATEGORY_BY_DETAIL.set("app_error", "state");

// Where a download was when it failed.
const STAGES = Object.freeze([
  "link", // the link was turned away before anything ran
  "playlist", // reading a playlist
  "info", // reading the video's details
  "download", // fetching the media
  "convert", // FFmpeg run by the app
  "finish", // checking and moving the finished file
]);

// Words that may be sent for a failure no rule recognises. Technical words
// only: nothing that names a site, a person or a video's subject. The website
// keeps the same list (server/app-failure.ts) and masks any word not on it.
const VOCABULARY = new Set(`
a about access account after all already an and api argument at attempt audio available bad be because been before
blocked body broken but by bytes cannot cause channel check client closed code codec column command config connect
connection container content cookies corrupt could couldnt country create data date decode denied device did directory disabled
disk does doesnt download downloaded downloading duration embed empty encoded encoding end error errors exceeded
exception exist exists exit exited expected expired extension extract extracting extraction extractor failed
failure fetch field file filename files filter find finished folder for format formats found fragment from get
given got handle has have header headers host http https id in index info information input installed internal
invalid is it item items javascript json key length limit line link list live load loading local location login
long lookup manifest match maximum media memory merge metadata method missing module more must name network new no
non none not nothing null number object of on only open operation option options or os other out output page
parameter parse parser password path permission playback player playlist plugin port post postprocessor process
processing program protected protocol provided python quality range read reading received redirect refused
region remote removed request requested require required requires resolution response result retries retry returned
run running script segment selected server session set sign signature signed site size socket some source specified start
started status stop stopped storage stream streams string subtitle subtitles success support supported system
temporary than that the this thread thumbnail time timestamp to token too tool type unable undefined unexpected
unknown unsupported until update upload url use used user using valid value variable verification verify version
video videos was webpage website when while window with without write writing wrong you your
ffmpeg ffprobe yt-dlp ytdlp node windows errno winerror oserror ioerror runtimeerror typeerror referenceerror
syntaxerror rangeerror keyerror valueerror attributeerror indexerror extractorerror downloaderror
postprocessingerror httperror urlerror transporterror requesterror unicodeerror utf-8 utf8 ascii mp4 mp3 mkv webm
m4a mov wav opus flac hls dash m3u8 mpd aac h264 h265 hevc av1 vp9 moov atom
`.trim().split(/\s+/));

// Lower-cased error text without what could name the user's video or files:
// links, folder paths and yt-dlp's "[site] video-id:" prefix (an ID
// can also contain "403" and look like an HTTP error).
function cleanErrorText(value) {
  return String(value || "")
    .slice(0, MAX_TEXT)
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\[[\w:.+-]+\]\s+[^\s:]+:\s/g, " ")
    .replace(/(?:[a-z]:)?[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])+[^\s:;,"']*/gi, " ")
    .toLowerCase();
}

const errorLines = (text) =>
  String(text || "").split(/\r?\n/).filter((line) => /\berror:/i.test(line)).join("\n");
const warningLines = (text) =>
  String(text || "").split(/\r?\n/).filter((line) => /\bwarning:/i.test(line)).join("\n");

function matchDetail(text) {
  const cleaned = cleanErrorText(text);
  if (!cleaned.trim()) return null;
  return RULES.find(([, , pattern]) => pattern.test(cleaned))?.[0] || null;
}

function matchHint(text) {
  const cleaned = cleanErrorText(text);
  return HINT_RULES.find(([, pattern]) => pattern.test(cleaned))?.[0] || null;
}

// The message as known technical words, "*" for every other run of text.
// Numbers are kept only after a word that makes them an error code.
function maskWords(text) {
  const words = cleanErrorText(text)
    .replace(/"[^"]*"|“[^”]*”|`[^`]*`|(?<![a-z])'[^']*'(?![a-z])/g, " * ")
    .replace(/['’]/g, "")
    .match(/[\p{L}\p{N}][\p{L}\p{N}_-]*|\*/gu) || [];
  const out = [];
  for (const word of words) {
    const previous = out[out.length - 1];
    const known = VOCABULARY.has(word)
      || (/^\d{1,5}$/.test(word) && ["code", "errno", "winerror", "http"].includes(previous))
      || (/^\d{3}$/.test(word) && previous === "error" && out[out.length - 2] === "http");
    if (known) out.push(word);
    else if (previous !== "*") out.push("*");
    if (out.length >= MAX_WORDS) break;
  }
  return out.some((word) => word !== "*") ? out.join(" ") : null;
}

// error.toolOutput is yt-dlp's or FFmpeg's own output and error.failureStage
// where it ran; the runners in server.js attach both.
// `stage` overrides where the error says it happened, `fallbackStage` fills in
// for an error that does not say.
function describeFailure(error, { stage, fallbackStage } = {}) {
  const message = String(error?.message || "");
  const output = String(error?.toolOutput || "");
  // The app wraps some errors in its own advice; the tool's own wording says
  // more, so it is read first.
  const own = message.includes("Original error:")
    ? message.slice(message.indexOf("Original error:") + 15)
    : message;
  const failureStage = stage || error?.failureStage || fallbackStage;
  // FFmpeg prints no "ERROR:" lines; what went wrong is at the end.
  const reported = failureStage === "convert"
    ? output.trim().split(/\r?\n/).slice(-3).join("\n")
    : errorLines(output);
  let detail = matchDetail(reported) || matchDetail(own) || matchDetail(message) || null;
  const bug = ["TypeError", "ReferenceError", "RangeError", "SyntaxError"].includes(error?.name);
  if (!detail && !output) detail = bug ? "app_error" : null;
  if (!detail && output) detail = matchDetail(output);
  detail = detail || UNRECOGNISED;
  const hint = matchHint(warningLines(output));
  return {
    detail,
    category: CATEGORY_BY_DETAIL.get(detail) || "unknown",
    ...(hint && hint !== detail ? { hint } : {}),
    ...(STAGES.includes(failureStage) ? { stage: failureStage } : {}),
    ...(BROAD.has(detail)
      ? { words: maskWords(reported || own) }
      : {}),
  };
}

// Attaches tool output for describeFailure. Not enumerable, so logging or
// sending the error does not repeat it.
function withToolOutput(error, output, stage) {
  Object.defineProperty(error, "toolOutput", { value: String(output || "").slice(-MAX_TEXT), configurable: true });
  Object.defineProperty(error, "failureStage", { value: stage, configurable: true });
  return error;
}

module.exports = {
  DETAILS,
  HINTS,
  STAGES,
  UNRECOGNISED,
  VOCABULARY,
  cleanErrorText,
  describeFailure,
  maskWords,
  withToolOutput,
};
