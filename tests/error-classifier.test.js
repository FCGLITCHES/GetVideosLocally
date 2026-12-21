const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { classifyRuntimeError, ERROR_CODES } = require("../backend/services/error-classifier");

test("media stream 403 is not blamed on imported cookies", () => {
  const result = classifyRuntimeError({
    message:
      "The media stream was refused by the site (HTTP 403). Original error: ERROR: unable to download video data: HTTP Error 403: Forbidden",
    hasCookies: true,
    siteKey: "youtube",
  });
  assert.equal(result.code, ERROR_CODES.streamForbidden);
  assert.doesNotMatch(result.userMessage, /expired/i);
});

test("sign-in challenges with cookies still report expired cookies", () => {
  const result = classifyRuntimeError({
    message: "Sign in to confirm you're not a bot",
    hasCookies: true,
    siteKey: "youtube",
  });
  assert.equal(result.code, ERROR_CODES.cookieExpired);
  assert.match(result.userMessage, /saved cookie session was rejected/i);
});

test("rotated YouTube sessions explain that saving does not prove account access", () => {
  const result = classifyRuntimeError({
    message: "The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.",
    hasCookies: true,
    siteKey: "youtube",
  });
  assert.equal(result.code, ERROR_CODES.cookieExpired);
  assert.match(result.userMessage, /Export fresh cookies and retry/);
});

test("rejected sessions get specific recovery guidance before generic login help", () => {
  const renderer = fs.readFileSync(path.join(__dirname, "..", "script.js"), "utf8");
  const context = {};
  vm.runInNewContext(renderer.slice(renderer.indexOf("    function buildFailureHelpConfig("), renderer.indexOf("    function showFailureHelp(")) + ";this.build = buildFailureHelpConfig;", context);
  const result = context.build("The saved cookie session was rejected. Export fresh cookies and retry.");
  assert.equal(result.id, "cookies_rejected");
  assert.equal(result.actionLabel, "Import Fresh Cookies");
  assert.match(result.description, /file was found and used/);
});

test("youtube stream 403 retries once through the HLS fallback", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /function buildYouTubeHlsFallbackArgs\(baseArgs\)/);
  assert.match(server, /code === "STREAM_FORBIDDEN"/);
  assert.match(server, /youtube:player_client=default,web_safari/);
  assert.match(server, /b\[protocol\*=m3u8\]/);
});

test("a yt-dlp binary swapped mid-run is a retryable tooling error", () => {
  const result = classifyRuntimeError({
    message: "ERROR: Error -3 while decompressing data: incorrect header check",
    siteKey: "youtube",
  });
  assert.equal(result.code, ERROR_CODES.toolReplaced);
  assert.equal(result.category, "tooling");
  assert.equal(result.retryable, true);
});

function loadFailureHelp() {
  const renderer = fs.readFileSync(path.join(__dirname, "..", "script.js"), "utf8");
  const start = renderer.indexOf("    function buildFailureHelpConfig(");
  const end = renderer.indexOf("    function showFailureHelp(", start);
  const context = {};
  vm.runInNewContext(`${renderer.slice(start, end)}; this.build = buildFailureHelpConfig;`, context);
  return context.build;
}

test("the bot-check help opens the verification window before generic login help", () => {
  const build = loadFailureHelp();
  const { userMessage } = classifyRuntimeError({
    message: "ERROR: Unable to download webpage: got a captcha page",
    hasCookies: false,
    siteKey: "generic",
  });
  const help = build(userMessage);
  assert.equal(help.id, "bot_check");
  assert.equal(typeof help.action, "function");
  assert.equal(build("This video is private").id, "private_video");
});

test("YouTube's network block gets its own help, with no verification window", () => {
  const build = loadFailureHelp();
  const { userMessage } = classifyRuntimeError({
    message: "ERROR: [youtube] abc: Sign in to confirm you're not a bot.",
    hasCookies: false,
    siteKey: "youtube",
  });
  const help = build(userMessage);
  assert.equal(help.id, "youtube_blocked");
  assert.match(help.steps.join(" "), /VPN/);
  assert.equal(typeof help.action, "function");
  assert.doesNotMatch(help.action.toString(), /openVerificationFlow/);
});
