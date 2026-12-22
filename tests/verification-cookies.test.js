const test = require("node:test");
const assert = require("node:assert/strict");
const {
  browserUserAgent,
  cookieMatchesHosts,
  createCookieReset,
  mergeCookiesText,
  normalizeVerificationUrl,
  toNetscapeCookieLine,
} = require("../backend/utils/verification-cookies");

test("a failed cookie clear blocks verification until a retry succeeds", async () => {
  let failures = 1;
  let clears = 0;
  const cookieReset = createCookieReset(async () => {
    clears += 1;
    if (failures > 0) { failures -= 1; throw new Error("busy"); }
  });
  assert.equal(await cookieReset.ensureReset(), true, "nothing pending before an import");
  assert.equal(clears, 0);
  assert.equal(await cookieReset.reset(), false, "the import reports the failed clear");
  assert.equal(cookieReset.isPending(), true);
  assert.equal(await cookieReset.ensureReset(), true, "the next verification retries the clear");
  assert.equal(clears, 2);
  assert.equal(cookieReset.isPending(), false);
});

test("a failed cookie clear is still pending after a restart", async () => {
  let marked = false;
  const store = { read: () => marked, write: (value) => { marked = value; } };
  const beforeRestart = createCookieReset(async () => { throw new Error("busy"); }, store);
  assert.equal(await beforeRestart.reset(), false);
  assert.equal(marked, true, "the failed clear is recorded");

  let clears = 0;
  const afterRestart = createCookieReset(async () => { clears += 1; }, store);
  assert.equal(afterRestart.isPending(), true, "the new session starts pending");
  assert.equal(await afterRestart.ensureReset(), true);
  assert.equal(clears, 1, "the clear is retried before any export");
  assert.equal(marked, false);
});

test("a clear interrupted before it finishes stays recorded", async () => {
  let marked = false;
  const store = { read: () => marked, write: (value) => { marked = value; } };
  const cookieReset = createCookieReset(() => new Promise(() => {}), store);
  cookieReset.reset();
  assert.equal(marked, true, "marked before the clear starts, so a crash leaves it pending");
});

test("an import cannot go ahead when its marker cannot be recorded", () => {
  const cookieReset = createCookieReset(async () => {}, {
    read: () => false,
    write: () => { throw new Error("read-only folder"); },
  });
  assert.throws(() => cookieReset.markPending(), /read-only folder/);
});

test("a crash right after an import still leaves the clear pending", async () => {
  let marked = false;
  const store = { read: () => marked, write: (value) => { marked = value; } };
  createCookieReset(async () => {}, store).markPending();
  // The app stops here, after cookies.txt is written and before the clear runs.
  let clears = 0;
  const afterRestart = createCookieReset(async () => { clears += 1; }, store);
  assert.equal(afterRestart.isPending(), true);
  assert.equal(await afterRestart.ensureReset(), true);
  assert.equal(clears, 1);
});

test("the cookie import records its marker before it writes cookies.txt", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "electron-main.js"), "utf8");
  const handler = source.slice(source.indexOf("ipcMain.handle('save-cookies-txt'"));
  const marked = handler.indexOf("markPending()");
  const written = handler.indexOf("fs.writeFileSync(cookiesPath");
  assert.ok(marked > 0 && written > 0 && marked < written);
});

test("an import during a verification export makes that export stale", async () => {
  const cookieReset = createCookieReset(async () => {});
  let releaseRead;
  const pausedRead = new Promise((resolve) => { releaseRead = resolve; });
  const exportRun = cookieReset.beginExport();
  const reading = pausedRead.then((oldCookies) => ({ oldCookies, current: exportRun.isCurrent() }));
  // An import completes while the cookie read is paused.
  cookieReset.markPending();
  await cookieReset.reset();
  releaseRead([{ name: "sid", value: "old" }]);
  const { current } = await reading;
  assert.equal(current, false, "the old cookies are not exported over the import");
  assert.equal(cookieReset.beginExport().isCurrent(), true, "a later export can go ahead");
});

test("the verification export checks for an import after its cookie read", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "electron-main.js"), "utf8");
  const fn = source.slice(source.indexOf("async function saveVerificationCookies"));
  const begun = fn.indexOf("beginExport()");
  const read = fn.indexOf("await verificationSession.cookies.get");
  const checked = fn.indexOf("exportRun.isCurrent()");
  const written = fn.indexOf("fs.writeFileSync(cookiesPath");
  assert.ok(begun > 0 && begun < read && read < checked && checked < written);
});

test("verification stays blocked while the clear keeps failing", async () => {
  const cookieReset = createCookieReset(async () => { throw new Error("locked"); });
  assert.equal(await cookieReset.reset(), false);
  assert.equal(await cookieReset.ensureReset(), false);
  assert.equal(cookieReset.isPending(), true);
});
const { isValidCookiesText } = require("../backend/utils/cookie-storage");
const { classifyRuntimeError, ERROR_CODES } = require("../backend/services/error-classifier");

const sessionCookie = {
  name: "sid",
  value: "abc",
  domain: ".example.com",
  hostOnly: false,
  path: "/",
  secure: true,
  httpOnly: true,
  session: false,
  expirationDate: 1900000000.75,
};

test("only plain web pages can be opened for verification", () => {
  assert.equal(normalizeVerificationUrl(" https://example.com/watch?v=1 "), "https://example.com/watch?v=1");
  assert.equal(normalizeVerificationUrl("http://example.com"), "http://example.com/");
  for (const value of [
    "file:///C:/Windows/win.ini",
    "javascript:alert(1)",
    "chrome://settings",
    "https://user:pass@example.com/",
    "not a link",
    "",
    null,
    `https://example.com/${"a".repeat(5000)}`,
  ]) {
    assert.equal(normalizeVerificationUrl(value), null, String(value).slice(0, 40));
  }
});

test("a browser cookie becomes one cookies.txt row", () => {
  assert.equal(
    toNetscapeCookieLine(sessionCookie),
    "#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1900000000\tsid\tabc",
  );
  assert.equal(
    toNetscapeCookieLine({ name: "pref", value: "", domain: "example.com", hostOnly: true, path: "/a", session: true }),
    "example.com\tFALSE\t/a\tFALSE\t0\tpref\t",
  );
});

test("cookies the file format cannot hold are skipped", () => {
  assert.equal(toNetscapeCookieLine({ name: "", value: "x", domain: "example.com", path: "/" }), null);
  assert.equal(toNetscapeCookieLine({ name: "a", value: "x\ty", domain: "example.com", path: "/" }), null);
  assert.equal(toNetscapeCookieLine({ name: "a", value: "x\nexample.org\tTRUE", domain: "example.com", path: "/" }), null);
  assert.equal(toNetscapeCookieLine({ name: "a", value: "x", domain: "", path: "/" }), null);
  assert.equal(toNetscapeCookieLine(null), null);
});

test("the saved session is a cookies file the app accepts", () => {
  const { added, text } = mergeCookiesText("", [sessionCookie, { name: "", value: "x", domain: "example.com" }]);
  assert.equal(added, 1);
  assert.ok(text.startsWith("# Netscape HTTP Cookie File\n"));
  assert.equal(isValidCookiesText(text), true);
});

test("imported cookies are kept and a newer cookie replaces the same one", () => {
  const existing = [
    "# Netscape HTTP Cookie File",
    "# exported by a browser extension",
    "",
    ".example.com\tTRUE\t/\tTRUE\t1800000000\tsid\told",
    ".other.example\tTRUE\t/\tFALSE\t1800000000\tkeep\tme",
    "",
  ].join("\r\n");
  const { added, text } = mergeCookiesText(existing, [sessionCookie]);
  const rows = text.trim().split("\n").filter((line) => line && !line.startsWith("# "));
  assert.equal(added, 1);
  assert.deepEqual(rows, [
    "#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1900000000\tsid\tabc",
    ".other.example\tTRUE\t/\tFALSE\t1800000000\tkeep\tme",
  ]);
  assert.equal(isValidCookiesText(text), true);
});

test("nothing is written when the window left no cookies", () => {
  assert.deepEqual(mergeCookiesText("", []), { added: 0, text: "" });
});

test("the window identifies as the browser engine it is", () => {
  const userAgent =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) GetVideosLocally/3.2.14 Chrome/140.0.0.0 Electron/44.0.0 Safari/537.36";
  assert.equal(
    browserUserAgent(userAgent, "GetVideosLocally"),
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  );
});

test("a bot check without cookies asks the user to verify, not to import cookies", () => {
  for (const message of [
    "ERROR: Unable to download webpage: got a captcha page",
    "ERROR: [generic] The site is using an anti-bot challenge",
  ]) {
    const result = classifyRuntimeError({ message, hasCookies: false, siteKey: "youtube" });
    assert.equal(result.code, ERROR_CODES.verificationRequired, message);
    assert.match(result.userMessage, /verification window/i);
    assert.equal(result.retryable, false);
  }
});

test("YouTube's not-a-bot sign-in without cookies says the network is blocked, not to verify", () => {
  for (const message of [
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot.",
    "ERROR: [youtube] abc: Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser or --cookies for the authentication.",
  ]) {
    // Links from the main box carry the "youtube" site key whatever the site,
    // so the wording decides, not the key.
    for (const siteKey of ["youtube", "generic"]) {
      const result = classifyRuntimeError({ message, hasCookies: false, siteKey });
      assert.equal(result.code, ERROR_CODES.networkBlocked, message);
      assert.match(result.userMessage, /youtube is blocking downloads from your network/i);
      assert.doesNotMatch(result.userMessage, /verification window/i);
    }
  }
  // With a sign-in sent, YouTube rejected that sign-in.
  const signedIn = classifyRuntimeError({ message: "Sign in to confirm you're not a bot", hasCookies: true, siteKey: "youtube" });
  assert.equal(signedIn.code, ERROR_CODES.cookieExpired);
  // Its age check is a different sign-in request.
  const age = classifyRuntimeError({ message: "Sign in to confirm your age", hasCookies: false, siteKey: "youtube" });
  assert.equal(age.code, ERROR_CODES.authRequired);
});

test("a captcha page is a verification step even when cookies were imported", () => {
  const result = classifyRuntimeError({ message: "Blocked by a captcha page", hasCookies: true, siteKey: "generic" });
  assert.equal(result.code, ERROR_CODES.verificationRequired);
});

test("only cookies for the sites a verification window visited are exported", () => {
  const hosts = ["www.youtube.com", "accounts.google.com"];
  assert.equal(cookieMatchesHosts({ domain: ".youtube.com" }, hosts), true);
  assert.equal(cookieMatchesHosts({ domain: "www.youtube.com" }, hosts), true);
  assert.equal(cookieMatchesHosts({ domain: ".google.com" }, hosts), true);
  assert.equal(cookieMatchesHosts({ domain: ".example.com" }, hosts), false);
  assert.equal(cookieMatchesHosts({ domain: "tube.com" }, hosts), false);
  assert.equal(cookieMatchesHosts({ domain: "" }, hosts), false);
});

test("removing a site stops a verification export from writing it back", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "electron-main.js"), "utf8");
  const start = source.indexOf("ipcMain.handle('remove-cookie-site'");
  const handler = source.slice(start, source.indexOf("ipcMain.handle(", start + 1));
  const marked = handler.indexOf("getVerificationCookieReset().markPending()");
  const written = handler.indexOf("writeCookiesFile(");
  const cleared = handler.indexOf("await getVerificationCookieReset().reset()");
  assert.ok(marked > 0 && marked < written && written < cleared);
});
