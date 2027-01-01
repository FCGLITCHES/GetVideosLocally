const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CAUSE_GROUPS, SIGN_IN_GROUPS, causeGroup, describe } = require("../public/failure-help");
const { describeFailure } = require("../backend/services/failure-detail");
const { classifyRuntimeError } = require("../backend/services/error-classifier");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("every kind of failure has a title, a line and a button that does something", () => {
  const script = read("script.js");
  const causes = read("backend/services/failure-detail.js");
  for (const [group, list] of Object.entries(CAUSE_GROUPS)) {
    for (const cause of list) {
      assert.ok(causes.includes(`["${cause}"`), `${cause} is a cause the app really reports`);
      assert.equal(describe(cause, "").id, group);
    }
    const help = describe(list[0], "", { site: "YouTube" });
    assert.ok(help.title && help.description && help.actionLabel, group);
    assert.doesNotMatch(`${help.title} ${help.description}`, /\{|yt-dlp|cookie|HTTP/i, `${group} uses plain words`);
    assert.match(script, new RegExp(`\\b${help.action}: \\(\\) =>`), `${help.action} is handled`);
  }
  assert.equal(describe("", "something odd").id, "generic");
});

test("YouTube's bot question leads to the sign-in steps, with or without a cause", () => {
  const error = new Error("ERROR: [youtube] abc: Sign in to confirm you're not a bot.");
  const { userMessage } = classifyRuntimeError({ message: error.message, hasCookies: false, siteKey: "youtube" });
  assert.equal(causeGroup(describeFailure(error).detail, userMessage), "bot_check");
  assert.equal(causeGroup("", userMessage), "bot_check", "a failure saved by an older version");
  const help = describe("bot_check", userMessage, { site: "YouTube" });
  assert.equal(help.action, "sign_in");
  assert.match(help.title, /^YouTube/);
});

test("a sign-in that was turned down asks for a new one", () => {
  const { userMessage } = classifyRuntimeError({ message: "Sign in to confirm you're not a bot", hasCookies: true, siteKey: "youtube" });
  for (const cause of ["bot_check", "cookies_expired", ""]) {
    assert.equal(describe(cause, userMessage).id, "sign_in_expired");
  }
});

test("a captcha on another site opens the check, not the sign-in steps", () => {
  const { userMessage } = classifyRuntimeError({ message: "ERROR: Unable to download webpage: got a captcha page", hasCookies: false, siteKey: "generic" });
  const help = describe("", userMessage);
  assert.equal(help.id, "site_check");
  assert.equal(help.action, "verify");
  assert.equal(SIGN_IN_GROUPS.has(help.id), false);
});

test("a disk, folder or quality problem offers the setting that fixes it", () => {
  assert.equal(describe("disk_full", "").action, "choose_folder");
  assert.equal(describe("file_access_denied", "").action, "choose_folder");
  assert.equal(describe("format_unavailable", "").action, "choose_quality");
  assert.equal(describe("tool_replaced", "").action, "update_tools");
});

test("WAV files are not asked to hold a picture, which would fail the download", () => {
  assert.match(read("server.js"), /if \(format !== "wav"\) audioArgs\.push\("--embed-thumbnail"\)/);
});
