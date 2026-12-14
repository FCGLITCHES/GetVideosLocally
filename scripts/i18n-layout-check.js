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
//     selecting it and copying gives exactly the file name, alone or inside
//     a translated sentence (never the hidden marks that keep it readable).
// Lists and dialogs that scroll are checked at every scroll position, and the
// setup wizard at each of its steps.
//
// Usage: node scripts/i18n-layout-check.js [out dir] [--lang=ar,he] [--width=580]
// Env:   PW_CHANNEL (default "chrome") or PW_EXE (a Chrome/Chromium binary).

const fs = require("fs");
const path = require("path");
const { startServer, routeFollowing, openFollowChoices } = require("./pseudo-rtl-check");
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

// A file name inside a translated sentence is wrapped in invisible direction
// marks so it reads correctly; copying the sentence must give the name back
// without them. Uses a copy event with its own clipboard data, never the
// real clipboard.
async function checkSentenceCopy(page) {
  const problems = [];
  // Names with direction marks of their own: copying must keep those. The last one
  // repeats itself after a mark, the way a raw title can look like a wrapped one.
  const marked = ["\u2067ملخص\u2069 Q4 (final).mp4", "\u2069تقرير.mp4", "\u2068تقرير.mp4", "تقرير.mp4\u2068تقرير.mp4"];
  // Each name inside a sentence, and the marked names shown raw on their own (after
  // the app has wrapped them somewhere else, as a thumbnail's alt text does).
  const cases = [
    ...[...FILE_NAMES.slice(0, 3), marked[0]].map((name) => ({ name, alone: false })),
    // A sentence put on the page a moment after it was made, as screen-reader announcements are.
    { name: FILE_NAMES[0], alone: false, late: true },
    ...marked.map((name) => ({ name, alone: true })),
    // A name the app wrapped without its marks, then shown raw with a mark in front,
    // or with both marks around it, exactly as the app would have wrapped it.
    { name: "\u2068تقرير.mp4", alone: true, remember: "تقرير.mp4" },
    { name: "\u2068تقرير.mp4\u2069", alone: true, remember: "تقرير.mp4" },
    // A download's thumbnail gets alt text with its wrapped title; then a raw name that
    // holds that alt text, or is exactly it, is shown on its own.
    { alt: "تقرير.mp4", suffix: ".mp4", alone: true },
    { alt: "تقرير.mp4", suffix: "", alone: true },
  ];
  const show = (s) => JSON.stringify(s).replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `<U+${c.codePointAt(0).toString(16).toUpperCase()}>`);
  for (const testCase of cases) {
    const copying = page.evaluate(async ({ name, alone, remember, late, alt, suffix }) => {
      let thumbnail = null;
      if (alt !== undefined) {
        thumbnail = document.createElement("img");
        thumbnail.alt = window.t("{title} thumbnail", { title: alt });
        thumbnail.style.cssText = "position:fixed;width:1px;height:1px;opacity:0";
        document.body.appendChild(thumbnail);
        name = thumbnail.alt + suffix;
      }
      const holder = document.createElement("p");
      const wrappedSentence = window.t("Resuming: {title}", { title: remember ?? name });
      if (late) await new Promise((done) => setTimeout(done, 50));
      holder.textContent = alone ? name : wrappedSentence;
      holder.style.cssText = "position:fixed;top:0;inset-inline-start:0;margin:0";
      document.body.appendChild(holder);
      const text = holder.firstChild;
      const sentence = text.data;
      const expected = sentence.replace(`\u2068${name}\u2069`, name);
      const at = sentence.indexOf(name);
      const atExpected = expected.indexOf(name);
      if (!alone && (at < 0 || atExpected < 0)) {
        holder.remove();
        thumbnail?.remove();
        return { name, missing: sentence };
      }
      // The whole sentence, then a selection ending inside the name, then one starting inside it.
      const cuts = alone ? [[0, sentence.length, name]] : [
        [0, sentence.length, expected],
        [0, at + 3, expected.slice(0, atExpected + 3)],
        [at + 3, sentence.length, expected.slice(atExpected + 3)],
      ];
      const out = cuts.map(([from, to, want]) => {
        const range = document.createRange();
        range.setStart(text, from);
        range.setEnd(text, to);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const selected = selection.toString();
        const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
        holder.dispatchEvent(event);
        const copied = event.defaultPrevented ? event.clipboardData.getData("text/plain") : selected;
        selection.removeAllRanges();
        return { selected, copied, want };
      });
      holder.remove();
      thumbnail?.remove();
      return { name, out };
    }, testCase);
    // A copy handler stuck in a loop never returns, and the page can do nothing
    // else after that: stop the whole run for this language (see runLanguage).
    const results = await Promise.race([copying, new Promise((done) => setTimeout(done, 10000, null))]);
    if (!results) throw Object.assign(new Error(`copying ${show(testCase.name ?? testCase.alt)} never finished`), { pageStuck: true });
    if (results.missing !== undefined) {
      problems.push(`the sentence ${show(results.missing)} does not contain the file name ${show(results.name)}`);
      continue;
    }
    for (const { selected, copied, want } of results.out) {
      if (copied !== want) problems.push(`copying ${show(selected)} gives ${show(copied)} instead of ${show(want)}`);
    }
  }
  return problems;
}

// inspectLayout at the current scroll positions, then again with every list or
// dialog that scrolls stepped through its whole length (each scroll box on its
// own), so text further down is checked too. Scroll positions are put back.
async function inspectScreen(page, options) {
  const found = await page.evaluate(inspectLayout, options);
  const key = (f) => `${f.kind}|${f.element}|${f.text}`;
  const seen = new Set(found.findings.map(key));
  const boxes = await page.evaluate(() => {
    const list = [...document.querySelectorAll("body *")].filter((el) => {
      const s = getComputedStyle(el);
      return /auto|scroll/.test(s.overflowY) && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    });
    list.forEach((el, i) => el.setAttribute("data-qa-scroller", String(i)));
    return list.map((el) => ({ start: el.scrollTop, step: Math.max(60, Math.floor(el.clientHeight * 0.8)), end: el.scrollHeight - el.clientHeight }));
  });
  const scrollTo = (i, top) =>
    page.evaluate(
      ({ i, top }) =>
        new Promise((done) => {
          document.querySelector(`[data-qa-scroller="${i}"]`)?.scrollTo({ top, behavior: "instant" });
          requestAnimationFrame(() => requestAnimationFrame(done));
        }),
      { i, top },
    );
  for (const [i, box] of boxes.entries()) {
    // Each stop overlaps the one before, so every part of the list is seen once in
    // full. A list too long for that is reported, not passed with a gap in it.
    const stops = [];
    for (let top = 0; top < box.end && stops.length < 150; top += box.step) stops.push(top);
    if (stops.length && stops[stops.length - 1] + box.step < box.end) {
      found.unchecked = (found.unchecked || 0) + 1;
    }
    stops.push(box.end);
    for (const top of stops) {
      if (Math.abs(top - box.start) < 2) continue; // already checked as it was
      await scrollTo(i, top);
      const more = await page.evaluate(inspectLayout, options);
      for (const f of more.findings) {
        if (seen.has(key(f))) continue;
        seen.add(key(f));
        found.findings.push({ ...f, scrolled: `${Math.round(top)}px` });
      }
    }
    await scrollTo(i, box.start);
  }
  await page.evaluate(() => document.querySelectorAll("[data-qa-scroller]").forEach((el) => el.removeAttribute("data-qa-scroller")));
  return found;
}

async function runLanguage(browser, port, token, language, width, english) {
  // bypassCSP only so the test can switch animations off (see below).
  const context = await browser.newContext({ viewport: { width, height: HEIGHT }, deviceScaleFactor: 1, bypassCSP: true });
  try {
    await context.addInitScript(
      ({ language, serverToken, appVersion, history }) => {
        if (sessionStorage.getItem("gvlQaSeeded")) return;
        sessionStorage.setItem("gvlQaSeeded", "1");
        const set = (key, value) => localStorage.setItem(key, value);
        set("ytdUserSettings", JSON.stringify({ language, themePreset: "light", notificationSound: false, notificationPopup: false }));
        for (const key of ["ytdTutorialCompleted", "hasLaunchedBefore", "simplyytd_rights_confirmed", "gvlSetupHealthHasRun", "gvl.cookieWarningDismissed", "gvl.extensionIntroSeen"]) set(key, "true");
        set("gvl_lastSeenVersion", appVersion);
        set("gvl_supportPopupLastShownVersion", appVersion);
        set("activeDownloader", "youtube");
        set("ytdHistory", JSON.stringify(history));
        window.electronAPI = {
          getServerToken: async () => serverToken,
          // The browser extension's guide and connect prompt are checked too.
          getExtensionInstallInfo: async () => ({ browsers: [{ id: "chrome", name: "Chrome", page: "chrome://extensions/" }, { id: "edge", name: "Edge", page: "edge://extensions/" }], folder: "C:\\Users\\you\\AppData\\Roaming\\GetVideosLocally\\browser-extension", storeUrl: null }),
          onExtensionConnectRequest: (callback) => { window.gvlQaConnectRequest = callback; },
          answerExtensionConnect: async () => true,
        };
      },
      { language: language.code, serverToken: token, appVersion: APP_VERSION, history: historySeed() },
    );
    // The Following list shows a few followed channels (see pseudo-rtl-check.js).
    await routeFollowing(context);
    // The download list gets cards through the server's socket: one per file name.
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
    let current = "downloads";
    // A control a reader cannot click (covered, hidden or off the window) is a
    // problem in itself; the script clicks it directly only to go on checking.
    const click = async (selector) => {
      try {
        await page.click(selector, { timeout: 3000 });
      } catch (error) {
        const reason = String(error.message || error).split("\n").find((line) => /intercepts|not visible|outside|not stable|detached/.test(line)) || "timed out";
        result.failures.push(`${where(current)}: could not click ${selector} like a user (${reason.trim().slice(0, 140)})`);
        await page.$eval(selector, (el) => el.click());
      }
    };
    // The next step of the setup wizard, checked as a screen of its own.
    const nextSetupStep = (name) => async () => {
      const before = await page.$eval("#onboardingContent", (el) => el.innerHTML);
      await click('#onboardingContent [data-action="next"]');
      await page
        .waitForFunction((before) => document.querySelector("#onboardingContent").innerHTML !== before, before, { timeout: 3000 })
        .catch(() => result.failures.push(`${where(name)}: the setup wizard did not move on to this step`));
    };
    // A settings tab, then proof its panel is the one showing; otherwise the previous
    // panel would be checked under this one's name.
    const settingsTab = (tab) => async () => {
      await click(`#settingsTab-${tab}`);
      const shown = await page
        .waitForFunction(
          (tab) => {
            const button = document.getElementById(`settingsTab-${tab}`);
            const panel = document.getElementById(`settingsPanel-${tab}`);
            return button?.getAttribute("aria-selected") === "true" && panel?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
          },
          tab,
          { timeout: 3000 },
        )
        .then(() => true, () => false);
      if (!shown) throw new Error(`the ${tab} settings panel did not open`);
    };
    const screens = [
      { name: "downloads", open: async () => {}, tab: true, names: ".item-title" },
      { name: "follow", open: () => openFollowChoices(page), tab: true },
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
      ...["downloads", "network", "advanced", "about"].map((tab) => ({ name: `settings-${tab}`, open: settingsTab(tab) })),
      {
        name: "setup-welcome",
        open: async () => {
          await page.keyboard.press("Escape");
          await page.evaluate(() => window.openOnboarding());
          await page.waitForSelector("#onboardingContent > *", { state: "visible" });
        },
      },
      ...["setup-location", "setup-format", "setup-notifications", "setup-complete"].map((name) => ({ name, open: nextSetupStep(name) })),
      {
        name: "extension-intro",
        open: async () => {
          await page.keyboard.press("Escape");
          await page.evaluate(() => window.gvlOpenExtensionGuide({ intro: true }));
          await page.waitForSelector("#extensionIntroView", { state: "visible" });
        },
      },
      {
        name: "extension-steps",
        open: async () => {
          await click("#extensionIntroStartBtn");
          await page.waitForSelector("#extensionStepsView", { state: "visible" });
        },
      },
      {
        name: "extension-connect",
        open: async () => {
          await page.keyboard.press("Escape");
          await page.evaluate(() => window.gvlQaConnectRequest({ requestId: "qa", browser: "Chrome" }));
          await page.waitForSelector("#extensionConnectModal", { state: "visible" });
        },
      },
    ];

    try {
      for (const screen of screens) {
        current = screen.name;
        await screen.open();
        if (screen.wait) await page.waitForSelector(screen.wait, { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(450);
        const found = await inspectScreen(page, { lang: language.code, truncateOk: TRUNCATE_OK });
        const entry = { screen: screen.name, ...found };
        result.screens.push(entry);
        const place = where(screen.name);
        if (found.dir !== language.dir) result.failures.push(`${place}: page direction is ${found.dir}, expected ${language.dir}`);
        if (found.scrollsSideways) result.failures.push(`${place}: scrolls sideways (${found.scrollWidth}px in ${width}px)`);
        if (found.unchecked) result.failures.push(`${place}: ${found.unchecked} scrolling list(s) too long to check in full`);
        for (const el of found.positiveTabindex) result.failures.push(`${place}: positive tabindex on ${el} (breaks the natural Tab order)`);
        for (const f of found.findings) {
          const extra = Object.entries(f)
            .filter(([k]) => !["kind", "element", "text", "scrolled"].includes(k))
            .map(([k, v]) => `${k}=${v}`)
            .join(" ");
          result.failures.push(`${place}: ${f.kind} "${f.text}" in ${f.element}${extra ? ` (${extra})` : ""}`);
        }
        if (screen.names) {
          for (const p of await checkFileNames(page, screen.names)) result.failures.push(`${place}: ${p}`);
        }
        if (screen.name === "downloads") {
          for (const p of await checkSentenceCopy(page)) result.failures.push(`${place}: ${p}`);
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
    } catch (error) {
      // What the finished screens found stays in the report, with where it stopped.
      const reason = String(error?.message || error).split("\n")[0].slice(0, 200);
      result.failures.push(`${where(current)}: run stopped: ${reason}`);
    }
    for (const error of pageErrors) result.failures.push(`${where("page")}: page error ${error}`);
    return result;
  } finally {
    // A page stuck in a script may not answer a polite close: do not wait on it for long.
    await Promise.race([context.close().catch(() => {}), new Promise((done) => setTimeout(done, 10000))]);
  }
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
    // One language that crashes is a problem to report, not a reason to lose the rest.
    const run = async (language, width, english) => {
      try {
        return await runLanguage(browser, port, token, language, width, english);
      } catch (error) {
        const reason = String(error?.message || error).split("\n")[0].slice(0, 200);
        return { lang: language.code, width, screens: [], failures: [`${language.code} ${width}px: run failed: ${reason}`], tab: {} };
      }
    };
    for (const width of WIDTHS) {
      const english = await run(list.find((l) => l.code === "en"), width, null);
      results.push(english);
      console.log(`en ${width}px: ${english.failures.length} problem(s)`);
      // A few languages at a time; each has its own browser context.
      const queue = [...others];
      const workers = Array.from({ length: 4 }, async () => {
        while (queue.length) {
          const language = queue.shift();
          const result = await run(language, width, english);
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
