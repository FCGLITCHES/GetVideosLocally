"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  SPONSORBLOCK_REMOVE_CATEGORIES,
  buildSponsorBlockArgs,
  hasSponsorBlockArgs,
  isInfoOnlyYtDlpArgs,
  isYouTubeUrl,
  normalizeSponsorBlockMode,
  stripSponsorBlockArgs,
} = require("../backend/config/download-config");
const {
  ERROR_CODES,
  classifyRuntimeError,
  isSponsorBlockApiFailure,
  withoutSponsorBlockLines,
} = require("../backend/services/error-classifier");

const projectRoot = path.join(__dirname, "..");
const serverSource = fs.readFileSync(path.join(projectRoot, "server.js"), "utf8");
const rendererSource = fs.readFileSync(path.join(projectRoot, "script.js"), "utf8");
const indexHtml = fs.readFileSync(path.join(projectRoot, "index.html"), "utf8");

const YOUTUBE_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const VIDEO_ARGS = ["-f", "bv*+ba/b", "--merge-output-format", "mp4", "-o", "out.mp4", YOUTUBE_URL];
const AUDIO_ARGS = ["--extract-audio", "--audio-format", "mp3", "--no-playlist", "-o", "out.%(ext)s", YOUTUBE_URL];

function argsFor(mode, { videoUrl = YOUTUBE_URL, baseArgs = VIDEO_ARGS } = {}) {
  return buildSponsorBlockArgs({ settings: { sponsorBlockMode: mode }, videoUrl, baseArgs });
}

test("keep adds no SponsorBlock args, and it is the default", () => {
  assert.deepEqual(argsFor("keep"), []);
  assert.deepEqual(buildSponsorBlockArgs({ settings: {}, videoUrl: YOUTUBE_URL, baseArgs: VIDEO_ARGS }), []);
  assert.deepEqual(buildSponsorBlockArgs({ videoUrl: YOUTUBE_URL }), []);
  assert.deepEqual(buildSponsorBlockArgs(), []);
});

test("unknown or tampered modes fall back to keep", () => {
  assert.equal(normalizeSponsorBlockMode(undefined), "keep");
  assert.equal(normalizeSponsorBlockMode("all"), "keep");
  assert.equal(normalizeSponsorBlockMode("--exec rm"), "keep");
  assert.equal(normalizeSponsorBlockMode(" Remove "), "remove");
  assert.deepEqual(argsFor("--sponsorblock-api"), []);
});

test("mark as chapters marks every category", () => {
  assert.deepEqual(argsFor("mark"), ["--sponsorblock-mark", "all"]);
  assert.deepEqual(argsFor("mark", { baseArgs: AUDIO_ARGS }), ["--sponsorblock-mark", "all"]);
});

test("cut out removes sponsor reads, self-promotion and interaction reminders", () => {
  assert.equal(SPONSORBLOCK_REMOVE_CATEGORIES, "sponsor,selfpromo,interaction");
  assert.deepEqual(argsFor("remove"), ["--sponsorblock-remove", "sponsor,selfpromo,interaction"]);
  assert.deepEqual(argsFor("remove", { baseArgs: AUDIO_ARGS }), ["--sponsorblock-remove", "sponsor,selfpromo,interaction"]);
});

test("only YouTube addresses get SponsorBlock", () => {
  for (const url of [
    YOUTUBE_URL,
    "https://youtube.com/shorts/abc123",
    "https://youtu.be/jNQXAC9IVRw",
    "https://m.youtube.com/watch?v=jNQXAC9IVRw",
    "https://music.youtube.com/watch?v=jNQXAC9IVRw",
    "https://www.youtube-nocookie.com/embed/jNQXAC9IVRw",
    "https://www.youtube.com/watch?v=jNQXAC9IVRw&list=PL123",
  ]) {
    assert.equal(isYouTubeUrl(url), true, url);
    assert.deepEqual(argsFor("remove", { videoUrl: url }), ["--sponsorblock-remove", "sponsor,selfpromo,interaction"], url);
  }
  for (const url of [
    "https://vimeo.com/123",
    "https://www.instagram.com/reel/abc/",
    "https://notyoutube.com/watch?v=x",
    "https://example.com/?u=https://www.youtube.com/watch?v=x",
    "not a url",
    "",
  ]) {
    assert.equal(isYouTubeUrl(url), false, url);
    assert.deepEqual(argsFor("remove", { videoUrl: url }), [], url);
    assert.deepEqual(argsFor("mark", { videoUrl: url }), [], url);
  }
});

test("info-only and metadata calls never get SponsorBlock", () => {
  for (const infoArgs of [
    ["--print", "title", YOUTUBE_URL],
    ["--print-json", "--skip-download", YOUTUBE_URL],
    ["--flat-playlist", "-J", YOUTUBE_URL],
    ["--dump-json", YOUTUBE_URL],
    ["-j", YOUTUBE_URL],
    ["--simulate", YOUTUBE_URL],
    ["--print=%(id)s", YOUTUBE_URL],
  ]) {
    assert.equal(isInfoOnlyYtDlpArgs(infoArgs), true, infoArgs.join(" "));
    assert.deepEqual(argsFor("remove", { baseArgs: infoArgs }), [], infoArgs.join(" "));
    assert.deepEqual(argsFor("mark", { baseArgs: infoArgs }), [], infoArgs.join(" "));
  }
  assert.equal(isInfoOnlyYtDlpArgs(VIDEO_ARGS), false);
  assert.equal(isInfoOnlyYtDlpArgs(AUDIO_ARGS), false);
});

test("SponsorBlock args can be found and stripped for a rerun", () => {
  const withRemove = [...VIDEO_ARGS.slice(0, -1), "--sponsorblock-remove", "sponsor,selfpromo,interaction", YOUTUBE_URL];
  const withMark = ["--sponsorblock-mark", "all", ...AUDIO_ARGS];
  assert.equal(hasSponsorBlockArgs(withRemove), true);
  assert.equal(hasSponsorBlockArgs(withMark), true);
  assert.equal(hasSponsorBlockArgs(VIDEO_ARGS), false);
  assert.deepEqual(stripSponsorBlockArgs(withRemove), VIDEO_ARGS);
  assert.deepEqual(stripSponsorBlockArgs(withMark), AUDIO_ARGS);
  assert.deepEqual(stripSponsorBlockArgs(VIDEO_ARGS), VIDEO_ARGS);
});

// Real yt-dlp 2026.12.06 output with an unreachable SponsorBlock API.
const UNREACHABLE_STDERR = [
  "WARNING: Unable to communicate with SponsorBlock API: [WinError 10061] No connection could be made because the target machine actively refused it. Retrying (1/1)...",
  "ERROR: Preprocessing: Unable to communicate with SponsorBlock API: [WinError 10061] No connection could be made because the target machine actively refused it",
].join("\n");

test("an unreachable SponsorBlock API is its own error, not a site failure", () => {
  assert.equal(isSponsorBlockApiFailure(UNREACHABLE_STDERR), true);
  const classification = classifyRuntimeError({
    message: "ERROR: Preprocessing: Unable to communicate with SponsorBlock API: HTTP Error 429: Too Many Requests",
    stderr: UNREACHABLE_STDERR,
    siteKey: "youtube",
  });
  assert.equal(classification.code, ERROR_CODES.sponsorBlockUnavailable);
  assert.equal(classification.shouldBackoff, false);
  assert.equal(classification.shouldOpenCircuit, false);
});

test("SponsorBlock warnings never read as YouTube rate limiting or a cookie problem", () => {
  // The SponsorBlock retry succeeded; a different error stopped the run.
  const stderr = [
    "WARNING: Unable to communicate with SponsorBlock API: HTTP Error 429: Too Many Requests. Retrying (1/3)...",
    "WARNING: Unable to communicate with SponsorBlock API: HTTP Error 403: Forbidden. Retrying (2/3)...",
    "ERROR: Postprocessing: Conversion failed!",
  ].join("\n");
  assert.equal(isSponsorBlockApiFailure(stderr), false);
  const classification = classifyRuntimeError({ message: "ERROR: Postprocessing: Conversion failed!", stderr, siteKey: "youtube", hasCookies: true });
  assert.notEqual(classification.code, ERROR_CODES.rateLimited);
  assert.notEqual(classification.code, ERROR_CODES.cookieExpired);
  assert.notEqual(classification.code, ERROR_CODES.sponsorBlockUnavailable);
  assert.equal(classification.shouldBackoff, false);

  assert.equal(
    withoutSponsorBlockLines("[SponsorBlock] Found 2 segments in the SponsorBlock database\n[ModifyChapters] Removing chapters from \"a.mp4\"\nERROR: real"),
    "ERROR: real",
  );
});

test("every download path applies the setting, and SponsorBlock failures rerun without it", () => {
  assert.match(serverSource, /audioArgs\.push\(\s*\.\.\.buildSponsorBlockArgs\(\{ settings, videoUrl, baseArgs: audioArgs \}\),/);
  assert.match(serverSource, /videoArgs\.push\(\s*\.\.\.buildSponsorBlockArgs\(\{ settings, videoUrl, baseArgs: videoArgs \}\),/);
  assert.match(serverSource, /ytdlpArgs\.push\(\s*\.\.\.buildSponsorBlockArgs\(\{\s*settings: settings \|\| \{\},\s*videoUrl,\s*baseArgs: ytdlpArgs,/);
  assert.match(serverSource, /classification\.code === ERROR_CODES\.sponsorBlockUnavailable &&\s*argsAfterSponsorBlock === baseArgs &&\s*hasSponsorBlockArgs\(baseArgs\)/);
  assert.match(serverSource, /argsAfterSponsorBlock = stripSponsorBlockArgs\(baseArgs\);/);
  assert.match(serverSource, /buildYouTubeHlsFallbackArgs\(argsAfterSponsorBlock\)/);
});

test("SponsorBlock output lines become plain status, and cutting replaces the frozen 100%", () => {
  assert.match(serverSource, /\[SponsorBlock\] Fetching SponsorBlock segments[\s\S]{0,200}tr\("Checking SponsorBlock for sponsor segments\.\.\."\)/);
  assert.match(serverSource, /\[ModifyChapters\] Removing chapters from[\s\S]{0,400}tr\("Removing sponsor segments\.\.\."\)[\s\S]{0,300}type: "progress",\s*itemId,\s*message: stageMessage,/);
  assert.match(serverSource, /const data = withoutSponsorBlockLines\(text\);/);
  assert.match(rendererSource, /if \(typeof percent !== 'number' && message\) \{\s*requestAnimationFrame/);
});

test("the Sponsor segments setting is offered, saved and restored like other download settings", () => {
  assert.match(
    indexHtml,
    /<label for="sponsorBlockMode"><span class="setting-label">Sponsor\s+segments<\/span><span class="setting-desc">Skip the sponsor reads in YouTube\s+videos, using SponsorBlock's community list\.<\/span><\/label>\s*<select id="sponsorBlockMode" class="select-field">\s*<option value="keep">Keep<\/option>\s*<option value="mark">Mark as chapters<\/option>\s*<option value="remove">Cut out<\/option>/,
  );
  assert.match(rendererSource, /sponsorBlockMode: 'keep',/);
  assert.match(
    rendererSource,
    /sponsorBlockMode: normalizeSponsorBlockMode\(sponsorBlockModeSelect \? sponsorBlockModeSelect\.value : userSettings\.sponsorBlockMode\),/,
  );
  assert.match(rendererSource, /sponsorBlockModeSelect\.value = normalizeSponsorBlockMode\(userSettings\.sponsorBlockMode\);/);
  // The download request carries every saved setting.
  assert.match(rendererSource, /\.\.\.userSettings,\s*preferHdr,/);
});

test("a real YouTube 429 next to a SponsorBlock failure still backs off", () => {
  const stderr = [
    "WARNING: [youtube] jNQXAC9IVRw: HTTP Error 429: Too Many Requests",
    ...UNREACHABLE_STDERR.split("\n"),
  ].join("\n");
  const classification = classifyRuntimeError({
    message: "ERROR: Preprocessing: Unable to communicate with SponsorBlock API",
    stderr,
    siteKey: "youtube",
  });
  assert.equal(classification.code, ERROR_CODES.rateLimited);
  assert.equal(classification.shouldBackoff, true);
});

test("the SponsorBlock-free rerun runs inside the YouTube retry loop", () => {
  const runner = serverSource.slice(
    serverSource.indexOf("async function runYtDlpCommand("),
    serverSource.indexOf("function buildYouTubeHlsFallbackArgs("),
  );
  const loopStart = runner.indexOf("while (attempt < maxAttempts)");
  const loopEnd = runner.indexOf("const fallbackArgs =");
  const strip = runner.indexOf("argsAfterSponsorBlock = stripSponsorBlockArgs(baseArgs);");
  assert.ok(loopStart > 0 && strip > loopStart && strip < loopEnd);
  assert.match(runner, /runSingleYtDlpCommand\(\s*clientId,\s*argsAfterSponsorBlock,/);
  assert.equal(runner.match(/runSingleYtDlpCommand\(/g).length, 2, "one loop run and the HLS fallback");
});

test("stderr is filtered one complete line at a time", () => {
  assert.match(serverSource, /stderrBuffer \+= chunk;\s*const lines = stderrBuffer\.split\(\/\\r\?\\n\/\);\s*stderrBuffer = lines\.pop\(\) \|\| "";/);
  assert.match(serverSource, /ytdlpProc\.stderr\.on\("end", \(\) => \{[\s\S]{0,120}inspectStderrLines\(rest\);/);
});
