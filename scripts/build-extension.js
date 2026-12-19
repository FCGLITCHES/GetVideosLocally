#!/usr/bin/env node
"use strict";

// Packs browser-extension/ into store-ready zips:
//   dist/browser-extension/getvideoslocally-extension-chrome-<version>.zip
//     (Chrome, Edge, Brave, Opera: a service-worker background)
//   dist/browser-extension/getvideoslocally-extension-firefox-<version>.zip
//     (Firefox: background scripts and a Gecko id)
//
// Usage: node scripts/build-extension.js [out dir]

const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");

const ROOT = path.join(__dirname, "..");
const SOURCE = path.join(ROOT, "browser-extension");
const FIREFOX_ID = "extension@getvideoslocally.app";

function listFiles(dir, prefix = "") {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(path.join(dir, entry.name), relative);
    if (entry.name === "manifest.json" || entry.name === "README.md" || entry.name.startsWith(".")) return [];
    return [relative];
  });
}

function firefoxManifest(chrome) {
  const manifest = JSON.parse(JSON.stringify(chrome));
  manifest.background = { scripts: ["common.js", "background.js"] };
  delete manifest.minimum_chrome_version;
  manifest.browser_specific_settings = {
    gecko: {
      id: FIREFOX_ID,
      // 140 is the first Firefox that knows data_collection_permissions.
      strict_min_version: "140.0",
      // What Firefox tells people about data that leaves the extension
      // (required by addons.mozilla.org). All of it goes to the
      // GetVideosLocally app on the same computer and nowhere else.
      // Required, shown at install: the address of the page or link being
      // downloaded. Optional, asked together with access to the sites (see
      // signInAccess in common.js): the sign-in cookies of those sites.
      data_collection_permissions: {
        required: ["browsingActivity", "websiteContent"],
        optional: ["authenticationInfo"],
      },
    },
  };
  return manifest;
}

function build(outDir = path.join(ROOT, "dist", "browser-extension")) {
  const chrome = JSON.parse(fs.readFileSync(path.join(SOURCE, "manifest.json"), "utf8"));
  const files = listFiles(SOURCE);
  fs.mkdirSync(outDir, { recursive: true });
  const outputs = [];
  for (const [target, manifest] of [["chrome", chrome], ["firefox", firefoxManifest(chrome)]]) {
    const zip = new AdmZip();
    zip.addFile("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    for (const file of files) zip.addFile(file, fs.readFileSync(path.join(SOURCE, file)));
    const output = path.join(outDir, `getvideoslocally-extension-${target}-${chrome.version}.zip`);
    zip.writeZip(output);
    outputs.push(output);
  }
  return outputs;
}

module.exports = { build, firefoxManifest };

if (require.main === module) {
  for (const output of build(process.argv[2] ? path.resolve(process.argv[2]) : undefined)) {
    console.log(`Wrote ${path.relative(ROOT, output)}`);
  }
}
