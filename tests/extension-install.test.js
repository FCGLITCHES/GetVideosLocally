"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { defaultBrowserFirst, detectBrowsers, expandWindowsPath, prepareExtensionFolder } = require("../backend/utils/extension-install");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gvl-ext-install-"));
}

test("expands Windows variables case-insensitively and rejects missing ones", () => {
  assert.equal(expandWindowsPath("%LocalAppData%\\x.exe", { LOCALAPPDATA: "C:\\L" }), "C:\\L\\x.exe");
  assert.equal(expandWindowsPath("%PROGRAMFILES(X86)%\\x.exe", {}), null);
});

test("finds installed Chromium browsers on Windows, most common first", () => {
  const env = { LOCALAPPDATA: "C:\\L", PROGRAMFILES: "C:\\P", "PROGRAMFILES(X86)": "C:\\X" };
  const present = new Set(["C:\\X\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\L\\Google\\Chrome\\Application\\chrome.exe"]);
  const found = detectBrowsers({ platform: "win32", env, fileExists: (file) => present.has(file) });
  assert.deepEqual(found.map((browser) => browser.id), ["chrome", "edge"]);
  assert.equal(found[0].page, "chrome://extensions/");
  assert.equal(found[1].executable, "C:\\X\\Microsoft\\Edge\\Application\\msedge.exe");
});

test("each browser gets its own store, and Firefox has no folder install", () => {
  const found = detectBrowsers({ platform: "linux", env: {}, which: (command) => `/usr/bin/${command}` });
  const store = (id) => found.find((browser) => browser.id === id).store;
  assert.match(store("chrome"), /chromewebstore\.google\.com/);
  assert.equal(store("brave"), store("chrome"));
  assert.match(store("edge"), /microsoftedge\.microsoft\.com/);
  assert.match(store("firefox"), /addons\.mozilla\.org/);
  assert.equal(found.find((browser) => browser.id === "firefox").page, null);
});

test("the person's own browser is offered first", () => {
  const found = [{ id: "chrome", name: "Chrome" }, { id: "edge", name: "Edge" }, { id: "firefox", name: "Firefox" }];
  const order = (name) => defaultBrowserFirst(found, name).map((browser) => browser.id).join(" ");
  assert.equal(order("Firefox"), "firefox chrome edge");
  assert.equal(order("Microsoft Edge"), "edge chrome firefox");
  assert.equal(order(""), "chrome edge firefox");
});

test("finds browsers on Linux through PATH", () => {
  const found = detectBrowsers({ platform: "linux", env: {}, which: (command) => (command === "brave-browser" ? "/usr/bin/brave-browser" : null) });
  assert.deepEqual(found.map((browser) => browser.id), ["brave"]);
});

test("copies the extension once, skips unchanged builds and replaces changed ones", () => {
  const root = tempDir();
  const source = path.join(root, "source");
  const target = path.join(root, "installed");
  fs.mkdirSync(path.join(source, "_locales", "en"), { recursive: true });
  fs.writeFileSync(path.join(source, "manifest.json"), '{"version":"1.0.0"}');
  fs.writeFileSync(path.join(source, "_locales", "en", "messages.json"), "{}");
  fs.writeFileSync(path.join(source, "README.md"), "not shipped");

  assert.equal(prepareExtensionFolder(source, target), target);
  assert.ok(fs.existsSync(path.join(target, "_locales", "en", "messages.json")));
  assert.ok(!fs.existsSync(path.join(target, "README.md")));

  // Unchanged: the folder is left alone (a file the browser added survives).
  fs.writeFileSync(path.join(target, "extra.txt"), "x");
  prepareExtensionFolder(source, target);
  assert.ok(fs.existsSync(path.join(target, "extra.txt")));

  // Changed: replaced with the new build.
  fs.writeFileSync(path.join(source, "popup.js"), "// new");
  prepareExtensionFolder(source, target);
  assert.ok(fs.existsSync(path.join(target, "popup.js")));
  assert.ok(!fs.existsSync(path.join(target, "extra.txt")));
  assert.ok(!fs.readdirSync(root).some((name) => name.includes(".new-")));
  fs.rmSync(root, { recursive: true, force: true });
});

test("refuses a missing extension", () => {
  const root = tempDir();
  assert.throws(() => prepareExtensionFolder(path.join(root, "nope"), path.join(root, "out")), /missing/);
  fs.rmSync(root, { recursive: true, force: true });
});
