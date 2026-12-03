"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  installLinuxLauncher,
  launcherFor,
  launcherScript,
} = require("../backend/services/linux-launcher");

const projectRoot = path.join(__dirname, "..");
const notWindows = { skip: process.platform === "win32" };

// A stand-in for the packaged program: prints each argument on its own line.
function fakeApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-launcher-"));
  const program = path.join(dir, "getvideoslocally");
  fs.writeFileSync(program, '#!/bin/sh\nfor arg in "$@"; do echo "$arg"; done\n', { mode: 0o755 });
  return { dir, program };
}

test("the packaged build installs the launcher and ships its code", () => {
  const builderConfig = require("../electron-builder.json");
  const afterPack = fs.readFileSync(path.join(projectRoot, "scripts", "after-pack.js"), "utf8");
  assert.equal(builderConfig.afterPack, "scripts/after-pack.js");
  assert.match(afterPack, /installLinuxLauncher\(packContext\.appOutDir, packContext\.packager\.executableName\)/);
  // electron-main.js loads the module at run time, so it has to be packaged.
  assert.ok(builderConfig.files.includes("backend/**/*"));
  // A shell script with Windows line endings does not start.
  assert.equal(launcherScript("getvideoslocally").includes("\r"), false);
  assert.match(launcherScript("getvideoslocally"), /^#!\/bin\/sh\n/);
});

test("a startup entry points at the launcher, not the program behind it", () => {
  const exists = (file) => file === "/opt/app/getvideoslocally";
  assert.equal(launcherFor("/opt/app/getvideoslocally-bin", exists), "/opt/app/getvideoslocally");
  assert.equal(launcherFor("/opt/other/getvideoslocally-bin", exists), "/opt/other/getvideoslocally-bin");
  assert.equal(launcherFor("C:\\Apps\\GetVideosLocally.exe", () => true), "C:\\Apps\\GetVideosLocally.exe");
});

test("installing the launcher moves the program aside and can run twice", notWindows, () => {
  const { dir, program } = fakeApp();
  try {
    const original = fs.readFileSync(program, "utf8");
    for (let run = 0; run < 2; run++) {
      const { launcherPath, programPath } = installLinuxLauncher(dir, "getvideoslocally");
      assert.equal(launcherPath, program);
      assert.equal(fs.readFileSync(programPath, "utf8"), original);
      assert.equal(fs.readFileSync(launcherPath, "utf8"), launcherScript("getvideoslocally"));
      assert.equal(fs.statSync(launcherPath).mode & 0o111, 0o111);
    }
    assert.throws(() => installLinuxLauncher(path.join(dir, "missing"), "getvideoslocally"), /is missing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the launcher starts the program with the arguments it was given", notWindows, () => {
  const { dir, program } = fakeApp();
  try {
    installLinuxLauncher(dir, "getvideoslocally");
    // Through a link from another folder, the way a menu entry or ~/bin does it.
    const link = path.join(dir, "elsewhere");
    fs.mkdirSync(link);
    fs.symlinkSync(program, path.join(link, "gvl"));
    const run = (file) => execFileSync(file, ["--flag", "two words", "https://example.test/?a=1&b=2"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim().split("\n");
    for (const file of [program, path.join(link, "gvl")]) {
      const args = run(file);
      assert.deepEqual(args.slice(-3), ["--flag", "two words", "https://example.test/?a=1&b=2"]);
      // Nothing else is added, apart from switching the sandbox off where it cannot work.
      assert.ok(args.length === 3 || (args.length === 4 && args[0] === "--no-sandbox"), args.join(" | "));
      // Chromium never runs sandboxed as root.
      if (process.getuid() === 0) assert.equal(args[0], "--no-sandbox");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
