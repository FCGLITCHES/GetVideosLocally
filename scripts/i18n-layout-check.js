#!/usr/bin/env node
"use strict";

// Layout check in every language the app ships.
//
// Runs the real server and opens the app in headless Chrome (no window on
// screen) at the narrowest window the app allows (580 px) and two wider ones.
// History holds files with mixed-direction names, such as
// "تقرير (2026)-v2.mp4", and the download list gets the same names through a
// mocked server message. On every screen it reports text that is clipped,
// overlapping, split mid-word, too small, too cramped or too faint (see
// layout-inspect.js), and it checks that:
//   - Tab visits the same controls in the same order as English, mirrored
//     across each row in right-to-left languages, and never lands on
//     something hidden;
//   - a file name reads in its own direction whatever the app's language is
//     (an Arabic name right to left, a Latin one left to right), and
//     selecting it and pressing Ctrl+C copies exactly the file name.
//
// Usage: node scripts/i18n-layout-check.js [out dir] [--lang=ar,he] [--width=580]
// Env:   PW_CHANNEL (default "chrome") or PW_EXE (a Chrome/Chromium binary).

const fs = require("fs");
const path = require("path");
const { startServer } = require("./pseudo-rtl-check");
const { inspectLayout, focusedElement, compareTabOrder } = require("./layout-inspect");

const ROOT = path.join(__dirname, "..");
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const OUT_DIR = path.resolve(args.find((a) => !a.startsWith("--")) || path.join(ROOT, "i18n-layout-shots"));
const WIDTHS = (flag("width") || "580,900,1280").split(",").map(Number);
const HEIGHT = 830; // the app's minimum window height
const APP_VERSION = require(path.join(ROOT, "package.json")).version;

const FILE_NAMES = [
  "تقرير (2026)-v2.mp4",
  "Report (2026)-v2.mp4",
  "مراجعة الربع الأول – Q1 [final] (v3).mkv",
  "A much longer video title that will not fit on one line at the narrowest window size (Official 4K Remaster) [2026].mp4",
];
// Text that may be shortened with "..." (user data with the full text in a tooltip).
const TRUNCATE_OK = [".history-title", ".item-title", ".history-folder-name", ".setting-path", "#downloadFolderPath"];

function languages() {
  const source = fs.readFileSync(path.join(ROOT, "public", "i18n", "languages.js"), "utf8");
  const list = [...source.matchAll(/\[\s*'([\w-]+)',\s*'[^']*',\s*'[^']*',\s*'[\w-]+',\s*'(ltr|rtl)'\s*\]/g)].map((m) => ({ code: m[1], dir: m[2] }));
  if (!list.length) throw new Error("Could not read the language list from public/i18n/languages.js");
  const only = flag("lang")?.split(",");
  return only ? list.filter((l) => l.code === "en" || only.includes(l.code)) : list;
}

function historySeed() {
  const folder = "C:\\Users\\qa\\Videos\\GetVideosLocally";
  return FILE_NAMES.map((name, i) => ({
    name,
    path: `${folder}\\${name}`,
    fullPath: `${folder}\\${name}`,
    folder,
    type: "youtubeSingles",
    size: `${(12.4 * (i + 1)).toFixed(1)} MB`,
    mtime: new Date(Date.UTC(2026, 10, 20 - i, 10, 30)).toISOString(),
    thumbnail: null,
  }));
}

// In the page: the order (left to right) in which an element draws the
// characters of its first line, and the order the same name takes when it
// stands alone and reads in its own direction (from its first letter), which
// is how a file name should look whatever the app's language.
function nameOrder(element) {
  const order = (el) => {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
    if (!node) return [];
    const range = document.createRange();
    const spots = [];
    const text = node.textContent;
    for (let i = 0; i < text.length; i++) {
      if (/\s/.test(text[i]) || (text.charCodeAt(i) & 0xfc00) === 0xdc00) continue;
      const end = (text.charCodeAt(i) & 0xfc00) === 0xd800 ? i + 2 : i + 1;
      range.setStart(node, i);
      range.setEnd(node, end);
      const rect = range.getClientRects()[0];
      if (rect && rect.width > 0) spots.push({ i, x: rect.left, top: Math.round(rect.top) });
    }
    const firstLine = Math.min(...spots.map((s) => s.top));
    return spots.filter((s) => s.top === firstLine).sort((a, b) => a.x - b.x).map((s) => s.i);
  };
  const shown = order(element);
  const alone = document.createElement("span");
  alone.dir = "auto";
  // Same text node content, so character positions line up with the element's.
  alone.textContent = [...element.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim())?.textContent || "";
  alone.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;unicode-bidi:isolate;inset-inline-start:0;top:0";
  element.parentElement.appendChild(alone);
  const onLine = new Set(shown);
  const expected = order(alone).filter((i) => onLine.has(i));
  alone.remove();
  return { shown: shown.join(","), expected: expected.join(",") };
}

async function walkTabOrder(page, limit = 70) {
  await page.evaluate(() => {
    document.activeElement?.blur?.();
    window.getSelection()?.removeAllRanges();
  });
  const stops = [];
  for (let i = 0; i < limit; i++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(focusedElement);
    if (!stop) {
      if (stops.length) break; // focus left the page: one full pass done
      continue;
    }
    if (stops.length && stop.key === stops[0].key) break;
    stops.push(stop);
  }
  return stops;
}

async function checkFileNames(page, selector) {
  const problems = [];
  for (const name of FILE_NAMES) {
    const handle = await page.evaluateHandle(
      ({ selector, name }) => [...document.querySelectorAll(selector)].find((el) => el.textContent.trim() === name || el.getAttribute("title") === name),
      { selector, name },
    );
    const element = handle.asElement();
    if (!element) {
      problems.push(`${selector}: "${name}" is not shown`);
      continue;
    }
    const shown = await element.evaluate((el) => el.textContent.trim());
    if (shown !== name) problems.push(`${selector}: shows ${JSON.stringify(shown)} instead of ${JSON.stringify(name)}`);
    const order = await element.evaluate(nameOrder);
    if (order.shown !== order.expected) {
      problems.push(`${selector}: "${name}" is drawn out of order (it should read in its own direction, as it does on its own)`);
    }
    // Select the name like a reader would. The selection text is what Chrome puts on the
    // clipboard as plain text; reading it here keeps the test off the real clipboard.
    const copied = await element.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    if (copied.trim() !== name) {
      const codes = [...copied].filter((c) => /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(c)).map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase()}`);
      problems.push(`${selector}: copying "${name}" gives ${JSON.stringify(copied)}${codes.length ? ` (hidden marks ${codes.join(" ")})` : ""}`);
    }
  }
  await page.evaluate(() => window.getSelection().removeAllRanges());
  return problems;
}

async function runLanguage(browser, port, token, language, width, english) {
  // bypassCSP only so the test can switch animations off (see below).
  const context = await browser.newContext({ viewport: { width, height: HEIGHT }, deviceScaleFactor: 1, bypassCSP: true });
  await context.addInitScript(
    ({ language, serverToken, appVersion, history }) => {
      if (sessionStorage.getItem("gvlQaSeeded")) return;
      sessionStorage.setItem("gvlQaSeeded", "1");
      const set = (key, value) => localStorage.setItem(key, value);
      set("ytdUserSettings", JSON.stringify({ language, themePreset: "light", notificationSound: false, notificationPopup: false }));
      for (const key of ["ytdTutorialCompleted", "hasLaunchedBefore", "simplyytd_rights_confirmed", "gvlSetupHealthHasRun", "gvl.cookieWarningDismissed"]) set(key, "true");
      set("gvl_lastSeenVersion", appVersion);
      set("gvl_supportPopupLastShownVersion", appVersion);
      set("activeDownloader", "youtube");
      set("ytdHistory", JSON.stringify(history));
      window.electronAPI = { getServerToken: async () => serverToken };
    },
    { language: language.code, serverToken: token, appVersion: APP_VERSION, history: historySeed() },
  );
  // The download list gets cards through the server's socket: add three.
  const sockets = [];
  await context.routeWebSocket(/.*/, (ws) => {
    ws.connectToServer();
    sockets.push(ws);
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 300)));
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
  await page.waitForSelector("#youtubeUrl", { timeout: 20000 });
  // Animations finish at once: what is visible (and so focusable) must not depend on timing.
  await page.addStyleTag({
    content: "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; }",
  });
  await page.evaluate(() => document.fonts.ready);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(600);
  for (let tries = 0; !sockets.length && tries < 20; tries++) await page.waitForTimeout(250);
  FILE_NAMES.forEach((title, i) => sockets[0]?.send(JSON.stringify({ type: "queued", itemId: `qa-${i}`, title, source: "youtube" })));
  await page.waitForTimeout(400);
  await page.evaluate(() => document.fonts.ready);

  const result = { lang: language.code, width, screens: [], failures: [], tab: {} };
  const where = (screen) => `${language.code} ${width}px ${screen}`;
  const click = async (selector) => {
    try {
      await page.click(selector, { timeout: 3000 });
    } catch {
      await page.$eval(selector, (el) => el.click());
    }
  };
  const screens = [
    { name: "downloads", open: async () => {}, tab: true, names: ".item-title" },
    { name: "history", open: () => click("#historyTab"), tab: true, names: ".history-title", wait: ".history-title" },
    {
      name: "settings-general",
      open: async () => {
        await click("#youtubeTab");
        await click("#settingsBtn");
        await page.waitForSelector("#settingsModal", { state: "visible" });
      },
      tab: true,
    },
    { name: "settings-downloads", open: () => click("#settingsTab-downloads") },
    { name: "settings-network", open: () => click("#settingsTab-network") },
    { name: "settings-advanced", open: () => click("#settingsTab-advanced") },
    { name: "settings-about", open: () => click("#settingsTab-about") },
    {
      name: "setup-welcome",
      open: async () => {
        await page.keyboard.press("Escape");
        await page.evaluate(() => window.openOnboarding());
        await page.waitForSelector("#onboardingContent > *", { state: "visible" });
      },
    },
  ];

  for (const screen of screens) {
    await screen.open();
    if (screen.wait) await page.waitForSelector(screen.wait, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(450);
    const found = await page.evaluate(inspectLayout, { lang: language.code, truncateOk: TRUNCATE_OK });
    const entry = { screen: screen.name, ...found };
    result.screens.push(entry);
    const place = where(screen.name);
    if (found.dir !== language.dir) result.failures.push(`${place}: page direction is ${found.dir}, expected ${language.dir}`);
    if (found.scrollsSideways) result.failures.push(`${place}: scrolls sideways (${found.scrollWidth}px in ${width}px)`);
    for (const el of found.positiveTabindex) result.failures.push(`${place}: positive tabindex on ${el} (breaks the natural Tab order)`);
    for (const f of found.findings) {
      const extra = Object.entries(f)
        .filter(([k]) => !["kind", "element", "text"].includes(k))
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      result.failures.push(`${place}: ${f.kind} "${f.text}" in ${f.element}${extra ? ` (${extra})` : ""}`);
    }
    if (screen.names) {
      for (const p of await checkFileNames(page, screen.names)) result.failures.push(`${place}: ${p}`);
    }
    if (screen.tab) {
      const walk = await walkTabOrder(page);
      result.tab[screen.name] = walk;
      for (const p of compareTabOrder(walk, english?.tab[screen.name], language.dir === "rtl")) result.failures.push(`${place}: ${p}`);
      if (screen.name === "settings-general") {
        // Tab may have moved focus around the dialog; make sure it is still open.
        await page.waitForSelector("#settingsModal", { state: "visible", timeout: 2000 }).catch(() => {});
      }
    }
    const keepShot = ["en", "ar"].includes(language.code) || process.env.GVL_SHOTS === "all" || found.findings.length || found.scrollsSideways;
    if (keepShot) await page.screenshot({ path: path.join(OUT_DIR, `${language.code}-${width}-${screen.name}.png`), fullPage: true });
  }
  for (const error of pageErrors) result.failures.push(`${where("page")}: page error ${error}`);
  await context.close();
  return result;
}

async function main() {
  const { chromium } = require("playwright-core");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const server = startServer();
  let browser;
  const results = [];
  try {
    const { port, token } = await server.ready;
    browser = await chromium.launch(
      process.env.PW_EXE ? { executablePath: process.env.PW_EXE, headless: true } : { channel: process.env.PW_CHANNEL || "chrome", headless: true },
    );
    const list = languages();
    const others = list.filter((l) => l.code !== "en");
    for (const width of WIDTHS) {
      const english = await runLanguage(browser, port, token, list.find((l) => l.code === "en"), width, null);
      results.push(english);
      console.log(`en ${width}px: ${english.failures.length} problem(s)`);
      // A few languages at a time; each has its own browser context.
      const queue = [...others];
      const workers = Array.from({ length: 4 }, async () => {
        while (queue.length) {
          const language = queue.shift();
          const result = await runLanguage(browser, port, token, language, width, english);
          results.push(result);
          console.log(`${language.code} ${width}px: ${result.failures.length} problem(s)`);
        }
      });
      await Promise.all(workers);
    }
  } finally {
    await browser?.close();
    server.stop();
  }

  const failures = [...new Set(results.flatMap((r) => r.failures))];
  fs.writeFileSync(path.join(OUT_DIR, "report.json"), JSON.stringify({ failures, results: results.map(({ tab, ...rest }) => rest) }, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, "failures.txt"), failures.join("\n") + "\n");
  const summary = [
    "## Layout check in every language",
    "",
    `${results.length} language/width runs, ${failures.length} problem(s).`,
    ...(failures.length ? ["", ...failures.slice(0, 200).map((f) => `- ${f}`)] : []),
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  console.log(`${results.length} runs, ${failures.length} problem(s). Details: ${path.join(OUT_DIR, "failures.txt")}`);
  process.exitCode = failures.length ? 1 : 0;
}

module.exports = { FILE_NAMES, historySeed, nameOrder };

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
