"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.join(__dirname, "..");
const rendererSource = fs.readFileSync(path.join(projectRoot, "script.js"), "utf8");
const cookiesHtml = fs.readFileSync(path.join(projectRoot, "public", "cookies.html"), "utf8");

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, signature);
  return source.slice(start, source.indexOf("\n    }\r\n", start) + 7);
}

test("an unreadable cookies file is reported before the saved sites", () => {
  const describe = functionBody(rendererSource, "function describeCookieHealth(health)");
  const invalid = describe.indexOf("health?.status === 'invalid'");
  const siteCount = describe.indexOf("if (!sites.length)");
  assert.ok(invalid > 0 && siteCount > invalid);
});

test("dismissing the expiry warning remembers the warning that was shown", () => {
  const show = functionBody(rendererSource, "function showCookieExpiryHelp(site)");
  assert.match(show, /shownCookieWarningKey = cookieSiteWarningKey\(site\);/);
  const remember = functionBody(rendererSource, "function rememberCookieWarningDismissed()");
  assert.match(remember, /localStorage\.setItem\(COOKIE_WARNING_DISMISSED_KEY, shownCookieWarningKey\)/);
  assert.doesNotMatch(remember, /cookieWarningKey\(cookieHealth\)/);
});

test("a batch with an empty file imports nothing, so it never clears the saved sites", () => {
  const handler = cookiesHtml.slice(cookiesHtml.indexOf("async function handleUploadedFiles("));
  const emptyCheck = handler.indexOf("texts.some((text) => !text)");
  const firstImport = handler.indexOf("await importCookies(");
  assert.ok(emptyCheck > 0 && firstImport > emptyCheck);
});
