"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.join(__dirname, "..");
const read = (relativePath) =>
  fs.readFileSync(path.join(projectRoot, relativePath), "utf8");

test("every page with a dropdown loads the themed dropdown list", () => {
  const scriptTag = /<script src="\/public\/custom-select\.js"><\/script>/;
  const mainPage = read("index.html");
  assert.match(mainPage, scriptTag);
  assert.ok(
    mainPage.indexOf("/public/custom-select.js") <
      mainPage.indexOf('<script src="script.js">'),
    "the dropdown script loads before the app script",
  );
  assert.match(read("public/contact.html"), scriptTag);
});

test("the dropdown list keeps the real select as the source of truth", () => {
  const source = read("public/custom-select.js");
  assert.match(source, /dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\)/);
  assert.match(source, /dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\)/);
  assert.match(source, /data-native-select/);
  assert.match(source, /setAttribute\('role', 'listbox'\)/);
});

test("the dropdown list is rounded and follows the theme colours", () => {
  const stylesheet = read("style.css");
  assert.match(
    stylesheet,
    /\.gvl-select-panel\s*\{[^}]*background:\s*var\(--card-bg\);[^}]*border-radius:\s*12px;/s,
  );
  assert.match(
    stylesheet,
    /\.gvl-select-option\s*\{[^}]*border-radius:\s*8px;/s,
  );
  for (const theme of ["dark", "vibrant", "minimal"]) {
    assert.match(
      stylesheet,
      new RegExp(`\\[data-theme="${theme}"\\] \\.gvl-select-panel`),
    );
  }
});
