const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const projectRoot = path.join(__dirname, "..");
const builderConfig = require("../electron-builder.json");
const packageManifest = require("../package.json");
const packageLock = require("../package-lock.json");

test("package versions agree and the in-app changelog matches the release", () => {
  const indexHtml = fs.readFileSync(
    path.join(projectRoot, "index.html"),
    "utf8",
  );
  const rendererScript = fs.readFileSync(
    path.join(projectRoot, "script.js"),
    "utf8",
  );

  assert.match(packageManifest.version, /^3\.\d+\.\d+$/);
  assert.equal(packageLock.version, packageManifest.version);
  assert.equal(packageLock.packages[""].version, packageManifest.version);
  const version = packageManifest.version;
  // The server stamps the live version; the static copies are fallbacks that
  // must still match the release, as must the What's new notes.
  assert.ok(indexHtml.includes(`data-app-version="${version}"`));
  assert.ok(rendererScript.includes(`DEFAULT_APP_VERSION = '${version}'`));
  const changelogSource = rendererScript.slice(
    rendererScript.indexOf("const FALLBACK_APP_CHANGELOG"),
    rendererScript.indexOf("let updatePopupTimer"),
  );
  assert.ok(changelogSource.includes(`version: '${version}'`));
  const updatePopupSource = rendererScript.slice(
    rendererScript.indexOf("function showUpdatePopup"),
    rendererScript.indexOf("function dismissUpdate"),
  );
  assert.doesNotMatch(updatePopupSource, /style="/);
});

test("installer packages each resource family exactly once", () => {
  const packagedFiles = builderConfig.files;
  const extraResourceNames = builderConfig.extraResources.map(
    ({ from }) => from,
  );

  assert.equal(packagedFiles.includes("**/*"), false);
  assert.equal(packagedFiles.includes("public/**/*"), true);
  assert.equal(packagedFiles.includes("!bin/**"), true);
  assert.equal(packagedFiles.includes("!assets/**"), true);
  assert.deepEqual(extraResourceNames, ["bin", "assets", "browser-extension"]);
  // The extension ships beside the app (not inside app.asar), so the browser can load its folder.
  assert.equal(packagedFiles.some((pattern) => pattern.startsWith("browser-extension")), false);
});

test("Windows brand icon owns executable, installer, window, and tray surfaces", () => {
  const canonicalIcon = "public/Logo1.ico";
  const electronMain = fs.readFileSync(
    path.join(projectRoot, "electron-main.js"),
    "utf8",
  );
  const portableIconScript = fs.readFileSync(
    path.join(projectRoot, "set-icon.js"),
    "utf8",
  );
  const windowsBranding = fs.readFileSync(
    path.join(projectRoot, "scripts", "windows-branding.js"),
    "utf8",
  );
  const afterPackBranding = fs.readFileSync(
    path.join(projectRoot, "scripts", "brand-packaged-windows-executable.js"),
    "utf8",
  );
  const iconVerifier = fs.readFileSync(
    path.join(projectRoot, "verify-icon.js"),
    "utf8",
  );

  assert.equal(builderConfig.win.icon, canonicalIcon);
  assert.equal(builderConfig.win.signAndEditExecutable, false);
  assert.equal(builderConfig.afterPack, "scripts/after-pack.js");
  assert.match(
    fs.readFileSync(path.join(projectRoot, "scripts", "after-pack.js"), "utf8"),
    /require\("\.\/brand-packaged-windows-executable"\)/,
  );
  assert.equal(builderConfig.nsis.installerIcon, canonicalIcon);
  assert.equal(builderConfig.nsis.uninstallerIcon, canonicalIcon);
  assert.equal(builderConfig.nsis.installerHeaderIcon, canonicalIcon);
  assert.equal(builderConfig.mac.icon, canonicalIcon);
  assert.match(electronMain, /app\.setAppUserModelId\(APP_USER_MODEL_ID\)/);
  assert.match(electronMain, /'com\.getvideoslocally\.app\.dev'/);
  assert.match(electronMain, /app\.on\('browser-window-created'/);
  assert.match(electronMain, /win\.setAppDetails\(/);
  assert.match(electronMain, /appIconPath: WINDOWS_BRAND_ICON_PATH/);
  assert.match(electronMain, /path\.join\(process\.resourcesPath, 'assets', 'Logo1\.ico'\)/);
  assert.deepEqual(
    fs.readFileSync(path.join(projectRoot, 'assets', 'Logo1.ico')),
    fs.readFileSync(path.join(projectRoot, canonicalIcon)),
  );
  assert.match(electronMain, /relaunchDisplayName: 'GetVideosLocally'/);
  assert.match(electronMain, /path\.join\(__dirname, 'public', 'Logo1\.ico'\)/);
  assert.match(electronMain, /new Tray\(trayIcon\.resize/);
  // Windows keeps the ICO; the window and tray pick the icon for the system.
  assert.match(
    electronMain,
    /const APP_ICON_PATH = process\.platform === 'win32'\s*\? WINDOWS_BRAND_ICON_PATH/,
  );
  // Main window, cookies helper and verification window.
  assert.equal(
    (electronMain.match(/icon: APP_ICON_PATH/g) || []).length,
    3,
  );
  assert.match(windowsBranding, /"public",\s*"Logo1\.ico"/);
  assert.match(windowsBranding, /["']product-version["']: version/);
  assert.match(portableIconScript, /brandWindowsExecutable\(exePath\)/);
  assert.match(afterPackBranding, /brandWindowsExecutable\(executablePath\)/);
  assert.match(iconVerifier, /["']public["'],\s*["']Logo1\.ico["']/);
});

test("portable release ZIP includes the package version", () => {
  const zipBuildScript = fs.readFileSync(
    path.join(projectRoot, "zip-build.js"),
    "utf8",
  );

  assert.match(zipBuildScript, /require\("\.\/package\.json"\)/);
  assert.match(
    zipBuildScript,
    /`\$\{productName\}-Portable-\$\{version\}\.zip`/,
  );

  const portableBuildScript = fs.readFileSync(
    path.join(projectRoot, "build-portable.js"),
    "utf8",
  );
  assert.match(portableBuildScript, /"public",\s*"Logo1\.ico"/);
  assert.doesNotMatch(portableBuildScript, /Logo_1|public[\\/]icons/);
});

test("public branding keeps only the canonical Logo1 icon", () => {
  const publicBrandAssets = fs
    .readdirSync(path.join(projectRoot, "public"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.name.toLowerCase().includes("logo") ||
        entry.name.toLowerCase() === "icons",
    )
    .map((entry) => entry.name);

  assert.deepEqual(publicBrandAssets, ["Logo1.ico"]);
});

test("Linux build has a PNG icon, pinned tools and no personal details", () => {
  const electronMain = fs.readFileSync(path.join(projectRoot, "electron-main.js"), "utf8");
  const targets = builderConfig.linux.target.map(({ target }) => target);

  assert.equal(builderConfig.linux.icon, "assets/icon.png");
  const icon = fs.readFileSync(path.join(projectRoot, "assets", "icon.png"));
  assert.equal(icon.subarray(1, 4).toString(), "PNG");
  assert.equal(icon.readUInt32BE(16), 512, "icon width");
  assert.equal(icon.readUInt32BE(20), 512, "icon height");
  assert.match(electronMain, /path\.join\(process\.resourcesPath, 'assets', 'icon\.png'\)/);
  assert.ok(targets.includes("AppImage"));
  assert.equal(packageManifest.scripts["prebuild:linux"], "npm run tools:fetch");
  // An AppImage moves around, so its startup entry and self-update use $APPIMAGE.
  assert.match(electronMain, /path: process\.env\.APPIMAGE \|\| launcherFor\(app\.getPath\('exe'\)\)/);
  assert.match(electronMain, /process\.platform !== 'linux' \|\| Boolean\(process\.env\.APPIMAGE\)/);
});

test("runtime tool payload excludes unused ffplay", () => {
  const toolsManifest = require("../tools-manifest.json");
  const bundledFor = (platform) => toolsManifest.tools
    .filter((tool) => tool.platform === platform)
    .flatMap((tool) => tool.files.map((file) => file.name)).sort();
  const bundled = bundledFor("win32");
  assert.deepEqual(bundledFor("linux"), ["ffmpeg", "ffprobe", "node", "yt-dlp"]);
  const ffmpegUpdater = fs.readFileSync(
    path.join(projectRoot, "backend", "services", "ffmpeg-update-security.js"),
    "utf8",
  );

  assert.deepEqual(bundled, ["ffmpeg.exe", "ffprobe.exe", "node.exe", "yt-dlp.exe"]);
  assert.doesNotMatch(ffmpegUpdater, /"ffplay\.exe"/);
});

test("builds fetch the pinned tools first and git never tracks them", () => {
  const gitignore = fs.readFileSync(path.join(projectRoot, ".gitignore"), "utf8");
  assert.equal(packageManifest.scripts["prebuild:installer"], "npm run tools:fetch");
  assert.equal(packageManifest.scripts["prebuild:portable"], "npm run tools:fetch");
  assert.match(gitignore, /^\/bin\/$/m);
});

test("uninstaller cleans current identifiers and preserves downloads by default", () => {
  const installerScript = fs.readFileSync(
    path.join(projectRoot, "installer", "installer.nsh"),
    "utf8",
  );

  assert.match(installerScript, /DeleteRegValue HKCU .* "GetVideosLocally"/);
  assert.match(installerScript, /RMDir \/r "\$LOCALAPPDATA\\GetVideosLocally"/);
  assert.match(installerScript, /MB_DEFBUTTON2/);
  assert.match(
    installerScript,
    /Rename "\$0" "\$APPDATA\\GetVideosLocally\\downloads"/,
  );
  assert.match(installerScript, /IfErrors gvl_preserve_failed/);
  assert.match(installerScript, /IfErrors gvl_restore_failed/);
});
