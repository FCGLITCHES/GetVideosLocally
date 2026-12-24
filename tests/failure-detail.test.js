const test = require("node:test");
const assert = require("node:assert/strict");
const {
  DETAILS,
  HINTS,
  STAGES,
  VOCABULARY,
  describeFailure,
  maskWords,
  withToolOutput,
} = require("../backend/services/failure-detail");
const { createClassifiedError } = require("../backend/services/error-classifier");

const ytdlp = (line, warnings = "") => {
  const stderr = `${warnings}${warnings ? "\n" : ""}${line}`;
  return withToolOutput(createClassifiedError({ message: line.slice(0, 400), stderr }), stderr, "info");
};

test("yt-dlp's own errors get the exact cause", () => {
  const cases = [
    ["ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.", "bot_check", "auth"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm your age. This video may be inappropriate for some users.", "age_restricted", "auth"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Private video. Sign in if you've been granted access to this video", "private_video", "auth"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Join this channel to get access to members-only content like this video, and other exclusive perks.", "members_only", "auth"],
    ["ERROR: [Instagram] C1abcDEF: Requested content is not available, rate-limit reached or login required. Use --cookies", "login_required", "auth"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. This video is no longer available because the YouTube account associated with this video has been terminated.", "video_removed", "download"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Video unavailable", "video_unavailable", "download"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. The uploader has not made this video available in your country", "geo_blocked", "download"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Premieres in 5 hours", "live_not_started", "download"],
    ["ERROR: [youtube] dQw4w9WgXcQ: Requested format is not available. Use --list-formats for a list of available formats", "format_unavailable", "download"],
    ["ERROR: Unsupported URL: https://example.com/some/page", "unsupported_url", "download"],
    ["ERROR: [generic] Unable to download webpage: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)", "http_403", "auth"],
    ["ERROR: [vimeo] 998877: Unable to download JSON metadata: HTTP Error 404: Not Found", "http_404", "download"],
    ["ERROR: [vimeo] 998877: Unable to download webpage: HTTP Error 503: Service Unavailable", "http_5xx", "network"],
    ["ERROR: unable to download video data: HTTP Error 403: Forbidden", "stream_403", "download"],
    ["ERROR: [TikTok] 7123: Unable to download webpage: [WinError 10054] An existing connection was forcibly closed by the remote host", "connection_reset", "network"],
    ["ERROR: [x] 7123: Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed>", "dns_failed", "network"],
    ["ERROR: [x] 1: Unable to download webpage: [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate", "tls_failed", "network"],
    ["ERROR: unable to open for writing: [Errno 13] Permission denied: 'C:\\Users\\me\\Videos\\a.mp4.part'", "file_access_denied", "download"],
    ["ERROR: Unable to rename file: [WinError 32] The process cannot access the file because it is being used by another process", "file_locked", "download"],
    ["ERROR: Postprocessing: Conversion failed!", "merge_failed", "tooling"],
    ["ERROR: Postprocessing: ffprobe and ffmpeg not found. Please install or provide the path using --ffmpeg-location", "ffmpeg_missing", "tooling"],
    ["ERROR: [SomeSite] 42: This video is DRM protected", "drm_protected", "download"],
    ["ERROR: [SomeSite] 42: Unable to extract video data; please report this issue on the tracker", "extract_failed", "download"],
  ];
  for (const [line, detail, category] of cases) {
    const failure = describeFailure(ytdlp(line));
    assert.equal(failure.detail, detail, line);
    assert.equal(failure.category, category, line);
    assert.equal(failure.stage, "info");
  }
});

test("a video ID that looks like an HTTP code is not one", () => {
  assert.equal(describeFailure(ytdlp("ERROR: [vimeo] 429403: Unable to extract info")).detail, "extract_failed");
  assert.equal(describeFailure(ytdlp("ERROR: Unsupported URL: https://a.example/captcha/drm")).detail, "unsupported_url");
});

test("the app's advice around an error does not hide the error", () => {
  const error = createClassifiedError({
    message: "Authentication failed despite cookies. Your cookies may be expired or invalid. Original error: ERROR: [x] 1: Unable to download webpage: HTTP Error 403: Forbidden",
  });
  assert.equal(describeFailure(error).detail, "http_403");
});

test("a yt-dlp warning behind the error is sent as a hint", () => {
  const failure = describeFailure(ytdlp(
    "ERROR: [youtube] dQw4w9WgXcQ: Requested format is not available",
    "WARNING: [youtube] dQw4w9WgXcQ: n challenge solving failed: Some formats may be missing",
  ));
  assert.equal(failure.detail, "format_unavailable");
  assert.equal(failure.hint, "js_challenge");
  assert.equal(describeFailure(ytdlp(
    "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot",
    "WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser",
  )).hint, "cookies_rotated");
});

test("FFmpeg's last lines decide a conversion failure", () => {
  const failed = (tail) => describeFailure(withToolOutput(
    new Error("ffmpeg conversion failed (code 1). Details: ffmpeg version 8"),
    `ffmpeg version 8 --enable-gnutls\n  configuration: timeout\n${"frame= 100 fps=30\n".repeat(4)}${tail}`,
    "convert",
  ));
  assert.equal(failed("av_interleaved_write_frame(): No space left on device").detail, "disk_full");
  const generic = failed("My Holiday Film: something odd happened to the encoder");
  assert.equal(generic.detail, "ffmpeg_failed");
  assert.equal(generic.stage, "convert");
  assert.doesNotMatch(generic.words, /holiday|film/i);
});

test("errors in the app itself, and the stage of a failure, are told apart", () => {
  assert.equal(describeFailure(new TypeError("Cannot read properties of undefined (reading 'id')"), { fallbackStage: "finish" }).detail, "app_error");
  assert.deepEqual(describeFailure(new TypeError("Enter a valid HTTP or HTTPS video URL."), { stage: "link" }), {
    detail: "invalid_url", category: "download", stage: "link",
  });
  assert.equal(describeFailure(ytdlp("ERROR: Unsupported URL: x"), { stage: "playlist" }).stage, "playlist");
  assert.equal(describeFailure(undefined).detail, "unrecognised");
});

test("an unrecognised failure sends known technical words and nothing else", () => {
  const failure = describeFailure(ytdlp(
    "ERROR: [SecretSite] abc123: Server said 'Anna Birthday' for /home/anna/Videos/party.mp4 at https://secret.example/v/1?token=abc code 77",
  ));
  assert.equal(failure.detail, "unrecognised");
  assert.equal(failure.category, "unknown");
  assert.match(failure.words, /server \* for/);
  assert.match(failure.words, /code 77/);
  assert.doesNotMatch(JSON.stringify(failure), /anna|birthday|party|secret|abc123|token=/i);
  for (const word of failure.words.split(" ")) {
    assert.ok(word === "*" || VOCABULARY.has(word) || /^\d{1,5}$/.test(word), word);
  }
  assert.equal(maskWords("Überraschung für Jürgen"), null, "nothing known, nothing sent");
  assert.equal(maskWords("call 0612345678 now error 12345"), "* error *", "numbers only count as codes");
});

test("labels are unique and safe to store", () => {
  for (const list of [DETAILS, HINTS, STAGES]) {
    assert.equal(new Set(list).size, list.length);
    for (const label of list) assert.match(label, /^[a-z0-9_]{2,40}$/);
  }
});

test("attached tool output stays out of logs and messages", () => {
  const error = withToolOutput(new Error("x"), "secret output", "download");
  assert.doesNotMatch(JSON.stringify(error), /secret/);
  assert.doesNotMatch(require("node:util").inspect(error), /secret output/);
});
