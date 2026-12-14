"use strict";

// Installs the browser extension that ships inside the app. It is not in the
// browser stores yet, so the app copies it to a folder the browser can load
// ("Load unpacked"), finds the person's browsers, and opens their extensions page.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// The extension's Chrome Web Store id, once it is listed. Edge, Brave, Opera
// and Vivaldi install from the same store. Empty: only the manual install.
const CHROME_WEB_STORE_ID = "ejmadajhmlldookddolefjgeodpgniif";
const STORE_URL = CHROME_WEB_STORE_ID ? `https://chromewebstore.google.com/detail/${CHROME_WEB_STORE_ID}` : null;

// Chromium browsers only: Firefox will not keep an unsigned extension.
// `page` is the extensions page each browser accepts on its command line.
const BROWSERS = [
  {
    id: "chrome",
    name: "Chrome",
    page: "chrome://extensions/",
    win: ["%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe", "%PROGRAMFILES%\\Google\\Chrome\\Application\\chrome.exe", "%PROGRAMFILES(X86)%\\Google\\Chrome\\Application\\chrome.exe"],
    mac: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    linux: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"],
  },
  {
    id: "edge",
    name: "Edge",
    page: "edge://extensions/",
    win: ["%PROGRAMFILES(X86)%\\Microsoft\\Edge\\Application\\msedge.exe", "%PROGRAMFILES%\\Microsoft\\Edge\\Application\\msedge.exe", "%LOCALAPPDATA%\\Microsoft\\Edge\\Application\\msedge.exe"],
    mac: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    linux: ["microsoft-edge", "microsoft-edge-stable"],
  },
  {
    id: "brave",
    name: "Brave",
    page: "brave://extensions/",
    win: ["%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", "%PROGRAMFILES%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", "%PROGRAMFILES(X86)%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
    mac: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    linux: ["brave-browser", "brave"],
  },
  {
    id: "opera",
    name: "Opera",
    page: "opera://extensions/",
    win: ["%LOCALAPPDATA%\\Programs\\Opera\\opera.exe", "%LOCALAPPDATA%\\Programs\\Opera GX\\opera.exe"],
    mac: "/Applications/Opera.app/Contents/MacOS/Opera",
    linux: ["opera"],
  },
  {
    id: "vivaldi",
    name: "Vivaldi",
    page: "vivaldi://extensions/",
    win: ["%LOCALAPPDATA%\\Vivaldi\\Application\\vivaldi.exe", "%PROGRAMFILES%\\Vivaldi\\Application\\vivaldi.exe"],
    mac: "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi",
    linux: ["vivaldi", "vivaldi-stable"],
  },
];

function expandWindowsPath(template, env = process.env) {
  let missing = false;
  const value = template.replace(/%([^%]+)%/g, (_, name) => {
    const key = Object.keys(env).find((entry) => entry.toUpperCase() === name.toUpperCase());
    if (!key || !env[key]) missing = true;
    return key ? env[key] : "";
  });
  return missing ? null : value;
}

function findOnPath(command, env = process.env) {
  for (const dir of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {
      // Not here.
    }
  }
  return null;
}

function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (_) {
    return false;
  }
}

// The browsers on this computer, most common first.
function detectBrowsers({ platform = process.platform, env = process.env, fileExists = exists, which = findOnPath } = {}) {
  const found = [];
  for (const browser of BROWSERS) {
    let executable = null;
    if (platform === "win32") {
      executable = browser.win.map((template) => expandWindowsPath(template, env)).find((file) => file && fileExists(file)) || null;
    } else if (platform === "darwin") {
      executable = fileExists(browser.mac) ? browser.mac : null;
    } else {
      executable = browser.linux.map((command) => which(command, env)).find(Boolean) || null;
    }
    if (executable) found.push({ id: browser.id, name: browser.name, page: browser.page, executable });
  }
  return found;
}

// Opens the browser's extensions page (or the store page) in that browser.
// Browsers refuse their own pages from web links, but accept them as a
// start-up argument.
function openExtensionsPage(browser, url = browser.page) {
  return new Promise((resolve) => {
    try {
      const child = spawn(browser.executable, [url], { detached: true, stdio: "ignore", windowsHide: false });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch (_) {
      resolve(false);
    }
  });
}

function readVersion(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")).version || null;
  } catch (_) {
    return null;
  }
}

const STAMP = ".gvl-build";

function listCopied(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && entry.name !== "README.md")
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listCopied(path.join(dir, entry.name), relative) : [relative];
    });
}

// Changes whenever any shipped file does, so a new build always replaces the copy.
function fingerprint(dir) {
  const hash = crypto.createHash("sha256");
  for (const file of listCopied(dir)) {
    hash.update(file).update("\0").update(fs.readFileSync(path.join(dir, file))).update("\0");
  }
  return hash.digest("hex");
}

function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "README.md") continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

// Puts the bundled extension in `target`, the folder the browser loads it
// from. A browser re-reads that folder when it starts, so replacing the files
// after an app update updates the extension too. Returns the folder.
function prepareExtensionFolder(source, target) {
  if (!fs.existsSync(path.join(source, "manifest.json"))) throw new Error("The browser extension is missing from this install");
  const build = fingerprint(source);
  try {
    if (fs.readFileSync(path.join(target, STAMP), "utf8") === build) return target;
  } catch (_) {
    // No copy yet, or an older one.
  }
  // Copy beside the folder, then swap, so a browser never loads half a copy.
  const staging = `${target}.new-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  copyTree(source, staging);
  fs.writeFileSync(path.join(staging, STAMP), build);
  try {
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
  } catch (_) {
    // Something holds the folder open: write over it in place instead.
    copyTree(staging, target);
    fs.copyFileSync(path.join(staging, STAMP), path.join(target, STAMP));
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return target;
}

module.exports = { BROWSERS, STORE_URL, detectBrowsers, expandWindowsPath, openExtensionsPage, prepareExtensionFolder, readVersion };
