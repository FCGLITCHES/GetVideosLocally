#!/usr/bin/env node
"use strict";

// Pseudo right-to-left check.
//
// Runs the real server, opens the app in Chrome with a made-up right-to-left
// language built from the English strings, and takes screenshots of the main
// screens. Every English string is wrapped in RIGHT-TO-LEFT OVERRIDE, so it
// reads backwards on screen: text that still reads forwards never went
// through t() and would stay English in every language. No real translation
// is needed, so new screens can be checked the day they are written.
//
// It fails when:
//   - the page scrolls sideways, or something visible sits off screen
//     (a layout that was not mirrored), or
//   - visible text was not translated (a hard-coded string).
//
// Usage: node scripts/pseudo-rtl-check.js [out dir]
// Env:   PW_CHANNEL (default "chrome") or PW_EXE (a Chrome/Chromium binary).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { fork } = require("child_process");

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.resolve(process.argv[2] || path.join(ROOT, "pseudo-rtl-shots"));
const RLO = "‮";
const PDF = "‬";
// Shown as is in every language: names, formats and units.
const UNTRANSLATED_OK = [
  /^GetVideosLocally$/,
  /^(yt-dlp|FFmpeg|FFprobe|Node(\.js)?|Electron|YouTube|TikTok|Vimeo|GitHub|Chromium|Ko-fi)$/i,
  // Browser names, and the site shown in the extension's drawing.
  /^(Chrome|Edge|Brave|Opera|Vivaldi|Firefox|youtube\.com)$/i,
  /^(MP4|MKV|WEBM|MOV|AVI|MP3|M4A|FLAC|WAV|OPUS|AAC|OGG|HLS|HDR|SDR|AV1|VP9|H\.?264|H\.?265|HEVC|SRT|VTT|ASS)$/i,
  /^\d+\s?(K|p|fps|kbps|Kbps|Mbps|MB\/s|KB\/s|MB|GB|KB|%)?$/,
  /^[\d.,:\s/·×x-]+$/,
  /^https?:\/\//,
  /^[A-Z]:[\\/]|^\/|^~[\\/]/,
];

// The made-up language: every English string reads backwards and right to
// left. {placeholders} and <tags> are kept outside the override so they still
// work.
function pseudoText(text) {
  return String(text)
    .split(/(\{\w+\}|<[^>]+>)/)
    .map((part) => (!part || /^(\{\w+\}|<[^>]+>)$/.test(part) ? part : `${RLO}${part}${PDF}`))
    .join("");
}

function buildPseudoLocale(code) {
  const english = JSON.parse(fs.readFileSync(path.join(ROOT, "i18n", "en.json"), "utf8"));
  const messages = {};
  for (const [key, value] of Object.entries(english)) {
    if (key.startsWith("_")) continue;
    messages[key] =
      value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([form, text]) => [form, pseudoText(text)]))
        : pseudoText(typeof value === "string" ? value : key);
  }
  return `(function (r) { (r.GVL_LOCALES = r.GVL_LOCALES || {})[${JSON.stringify(code)}] = ${JSON.stringify(messages)}; })(self);`;
}

// Followed channels for the Following list, served in place of the real
// (empty) list. Names are user data and stay as they are.
function followingSeed(now = Date.now()) {
  const hoursAgo = (hours) => new Date(now - hours * 60 * 60 * 1000).toISOString();
  return [
    { id: "qa-follow-1", url: "https://www.youtube.com/@qa-reports/videos", title: "قناة التقارير الأسبوعية", site: "youtube", kind: "channel", paused: false, checking: false, checkEveryHours: 6, lastCheckedAt: hoursAgo(2), lastResult: { ok: true, newCount: 3 } },
    { id: "qa-follow-2", url: "https://www.youtube.com/@qa-long/videos", title: "A much longer channel name that will not fit on one line at the narrowest window size (Official)", site: "youtube", kind: "channel", paused: true, checking: false, checkEveryHours: 24, lastCheckedAt: hoursAgo(30), lastResult: { ok: true, newCount: 0 } },
    { id: "qa-follow-3", url: "https://www.youtube.com/playlist?list=PLqa", title: "Weekly Reports (2026)", site: "youtube", kind: "playlist", paused: false, checking: false, checkEveryHours: 6, lastCheckedAt: hoursAgo(0.5), lastResult: { ok: false, newCount: 0, error: "HTTP Error 429: Too Many Requests" } },
  ];
}

// The Following list holds followingSeed() in this browser context.
async function routeFollowing(context) {
  await context.route("**/api/subscriptions", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: followingSeed() }) }) : route.continue(),
  );
}

// Puts a channel link in the URL field and picks "Follow", which shows the
// follow choices. A channel link starts no preview, so nothing is fetched.
async function openFollowChoices(page) {
  await page.fill("#youtubeUrl", "https://www.youtube.com/@qa-reports");
  await page.evaluate(() => {
    const select = document.getElementById("playlistAction");
    select.value = "follow";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForSelector("#followOptionsGroup", { state: "visible", timeout: 3000 });
  // Filling the field may scroll the window; the screen is checked from the top like the others.
  await page.evaluate(
    () =>
      new Promise((done) => {
        window.scrollTo({ top: 0, behavior: "instant" });
        window.dispatchEvent(new Event("scroll"));
        requestAnimationFrame(() => requestAnimationFrame(done));
      }),
  );
}

function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-pseudo-rtl-"));
  const port = String(9800 + Math.floor(Math.random() * 150));
  const server = fork(path.join(ROOT, "server.js"), [], {
    cwd: ROOT,
    env: { ...process.env, PORT: port, USER_DATA_PATH: dataDir, GVL_TELEMETRY: "0" },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  server.stderr.on("data", (chunk) => (stderr += chunk));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start in 60 s\n${stderr.slice(-2000)}`)), 60000);
    server.on("message", (message) => {
      if (message?.type === "server_ready") {
        clearTimeout(timer);
        resolve({ port: message.port || port, token: message.serverToken });
      }
    });
    server.on("exit", (code) => reject(new Error(`Server exited with code ${code}\n${stderr.slice(-2000)}`)));
  });
  const stop = () => {
    server.kill();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // Left in the temp folder.
    }
  };
  return { ready, stop };
}

// Runs in the page: layout and untranslated-text findings for what is visible.
function inspectPage({ rlo, allow }) {
  const allowed = allow.map((source) => new RegExp(source.source, source.flags));
  const visible = (element) => {
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const clippedByAncestor = (element) => {
    for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX !== "visible" || style.position === "fixed") return true;
    }
    return false;
  };
  const describe = (element) => {
    const id = element.id ? `#${element.id}` : "";
    const cls = typeof element.className === "string" && element.className.trim() ? `.${element.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
    return `${element.tagName.toLowerCase()}${id}${cls}`;
  };

  const offscreen = [];
  for (const element of document.body.querySelectorAll("*")) {
    if (!visible(element) || clippedByAncestor(element)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.right > innerWidth + 1 || rect.left < -1) {
      offscreen.push({ element: describe(element), left: Math.round(rect.left), right: Math.round(rect.right), width: innerWidth });
    }
  }

  const untranslated = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.replace(/\s+/g, " ").trim();
    if (!text || !/[A-Za-z]{2,}/.test(text) || text.includes(rlo)) continue;
    const parent = node.parentElement;
    if (!parent || !visible(parent) || parent.closest("script, style, noscript, code, kbd, [translate='no'], .notranslate")) continue;
    if (allowed.some((pattern) => pattern.test(text))) continue;
    untranslated.push({ text: text.slice(0, 80), element: describe(parent) });
  }

  return {
    dir: document.documentElement.dir,
    scrollsSideways: document.documentElement.scrollWidth > innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    offscreen: offscreen.slice(0, 20),
    untranslated,
  };
}

async function main() {
  let chromium;
  try {
    ({ chromium } = require("playwright-core"));
  } catch {
    console.error("playwright-core is not installed; run npm ci first.");
    process.exit(2);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const code = "he"; // a right-to-left language the app ships; its file is replaced
  const locale = buildPseudoLocale(code);
  const server = startServer();
  let browser;
  const report = { screens: [], failures: [] };
  try {
    const { port, token } = await server.ready;
    browser = await chromium.launch(
      process.env.PW_EXE ? { executablePath: process.env.PW_EXE, headless: true } : { channel: process.env.PW_CHANNEL || "chrome", headless: true },
    );

    for (const viewport of [{ width: 1280, height: 860 }, { width: 600, height: 860 }]) {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
      await context.addInitScript(({ language, serverToken, appVersion }) => {
        const set = (key, value) => localStorage.setItem(key, value);
        set("ytdUserSettings", JSON.stringify({ language, themePreset: "light", notificationSound: false, notificationPopup: false }));
        for (const key of ["ytdTutorialCompleted", "hasLaunchedBefore", "simplyytd_rights_confirmed", "gvlSetupHealthHasRun", "gvl.cookieWarningDismissed", "gvl.extensionIntroSeen"]) set(key, "true");
        // Skip the "what's new" and support popups: this check is about layout.
        set("gvl_lastSeenVersion", appVersion);
        set("gvl_supportPopupLastShownVersion", appVersion);
        window.electronAPI = {
          getServerToken: async () => serverToken,
          // The browser extension's guide and connect prompt are checked too.
          getExtensionInstallInfo: async () => ({ browsers: [{ id: "chrome", name: "Chrome", page: "chrome://extensions/" }, { id: "edge", name: "Edge", page: "edge://extensions/" }], folder: "C:\\Users\\you\\AppData\\Roaming\\GetVideosLocally\\browser-extension", storeUrl: null }),
          onExtensionConnectRequest: (callback) => { window.gvlQaConnectRequest = callback; },
          answerExtensionConnect: async () => true,
        };
      }, { language: code, serverToken: token, appVersion: require(path.join(ROOT, "package.json")).version });
      await routeFollowing(context);
      await context.route(`**/public/i18n/locales/${code}.js`, (route) =>
        route.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: locale }),
      );
      const page = await context.newPage();
      const pageErrors = [];
      page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 300)));
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
      await page.waitForSelector("#youtubeUrl", { timeout: 20000 });
      await page.evaluate(() => document.fonts.ready);
      // Close anything that opened by itself (a first-run or what's-new dialog).
      await page.keyboard.press("Escape");
      await page.waitForTimeout(800);

      // A control that another element covers is a finding too; the control is
      // then clicked directly so the remaining screens still get checked.
      const where = (name) => `${name} at ${viewport.width}px`;
      const click = async (name, selector) => {
        try {
          await page.click(selector, { timeout: 4000 });
        } catch (error) {
          const cover = /<([^>]+)>[^<]*from <([^>]+)>[^\n]*intercepts pointer events/.exec(error.message);
          report.failures.push(`${where(name)}: ${selector} cannot be clicked${cover ? ` (covered by <${cover[2].slice(0, 90)}>)` : ""}`);
          // A forced click would land on the covering element, so click the control itself.
          await page.$eval(selector, (element) => element.click());
        }
      };
      const screens = [
        { name: "downloads", open: async () => {} },
        { name: "follow", open: () => openFollowChoices(page) },
        { name: "history", open: () => click("history", "#historyTab") },
        { name: "settings-general", open: async () => { await click("settings-general", "#youtubeTab"); await click("settings-general", "#settingsBtn"); await page.waitForSelector("#settingsModal", { state: "visible" }); } },
        { name: "settings-downloads", open: () => click("settings-downloads", "#settingsTab-downloads") },
        { name: "settings-network", open: () => click("settings-network", "#settingsTab-network") },
        { name: "settings-advanced", open: () => click("settings-advanced", "#settingsTab-advanced") },
        { name: "settings-about", open: () => click("settings-about", "#settingsTab-about") },
        { name: "extension-intro", open: async () => { await page.keyboard.press("Escape"); await page.evaluate(() => window.gvlOpenExtensionGuide({ intro: true })); await page.waitForSelector("#extensionIntroView", { state: "visible" }); } },
        { name: "extension-steps", open: async () => { await click("extension-steps", "#extensionIntroStartBtn"); await page.waitForSelector("#extensionStepsView", { state: "visible" }); } },
        { name: "extension-connect", open: async () => { await page.keyboard.press("Escape"); await page.evaluate(() => window.gvlQaConnectRequest({ requestId: "qa", browser: "Chrome" })); await page.waitForSelector("#extensionConnectModal", { state: "visible" }); } },
        // The setup guide's first step, with the usage statistics small print.
        { name: "setup-welcome", open: async () => {
          await page.keyboard.press("Escape");
          await page.evaluate(() => window.openOnboarding());
          await page.waitForSelector("#onboardingContent .setup-title", { state: "visible" });
        } },
      ];
      for (const screen of screens) {
        await screen.open();
        await page.waitForTimeout(500);
        const file = `${screen.name}-${viewport.width}.png`;
        await page.screenshot({ path: path.join(OUT_DIR, file), fullPage: true });
        const found = await page.evaluate(inspectPage, {
          rlo: RLO,
          allow: UNTRANSLATED_OK.map((pattern) => ({ source: pattern.source, flags: pattern.flags })),
        });
        const entry = { screen: screen.name, width: viewport.width, screenshot: file, ...found };
        report.screens.push(entry);
        const place = where(screen.name);
        if (found.dir !== "rtl") report.failures.push(`${place}: the page is not right to left (dir="${found.dir}")`);
        if (found.scrollsSideways) report.failures.push(`${place}: the page scrolls sideways (${found.scrollWidth}px wide in a ${viewport.width}px window)`);
        for (const item of found.offscreen) report.failures.push(`${place}: ${item.element} is off screen (${item.left}..${item.right}px)`);
        for (const item of found.untranslated) report.failures.push(`${place}: not translated: "${item.text}" in ${item.element}`);
      }
      for (const error of pageErrors) report.failures.push(`page error at ${viewport.width}px: ${error}`);
      await context.close();
    }
  } finally {
    await browser?.close();
    server.stop();
  }

  report.failures = [...new Set(report.failures)];
  fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
  const summary = [
    "## Pseudo right-to-left check",
    "",
    `${report.screens.length} screens checked, ${report.failures.length} problem(s). Screenshots are in the workflow artifacts.`,
    ...(report.failures.length ? ["", ...report.failures.map((failure) => `- ${failure}`)] : []),
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  console.log(summary);
  process.exitCode = report.failures.length ? 1 : 0;
}

module.exports = { buildPseudoLocale, followingSeed, inspectPage, openFollowChoices, pseudoText, routeFollowing, startServer, UNTRANSLATED_OK };

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
