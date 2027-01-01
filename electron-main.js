// Electron main process setup
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, powerSaveBlocker, Tray, Menu, nativeImage, session } = require('electron');

// Set application name
app.setName('GetVideosLocally');
const path = require('path');
const { pathToFileURL } = require('url');

const APP_USER_MODEL_ID = app.isPackaged
  ? 'com.getvideoslocally.app'
  : 'com.getvideoslocally.app.dev';
const WINDOWS_BRAND_ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'assets', 'Logo1.ico')
  : path.join(__dirname, 'public', 'Logo1.ico');
// ICO files only load on Windows. Linux and macOS use the PNG in assets/.
const APP_ICON_PATH = process.platform === 'win32'
  ? WINDOWS_BRAND_ICON_PATH
  : app.isPackaged
    ? path.join(process.resourcesPath, 'assets', 'icon.png')
    : path.join(__dirname, 'assets', 'icon.png');

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
  app.on('browser-window-created', (_, win) => {
    win.setAppDetails({
      appId: APP_USER_MODEL_ID,
      appIconPath: WINDOWS_BRAND_ICON_PATH,
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"${app.isPackaged ? '' : ` "${app.getAppPath()}"`}`,
      relaunchDisplayName: 'GetVideosLocally'
    });
  });
}

function isBrokenPipeError(error) {
  return error && (error.code === 'EPIPE' || String(error.message || '').includes('EPIPE'));
}

function hardenProcessLogging() {
  const originalConsole = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    info: console.info.bind(console)
  };

  ['log', 'warn', 'error', 'info'].forEach(method => {
    console[method] = (...args) => {
      try {
        originalConsole[method](...args);
      } catch (error) {
        if (!isBrokenPipeError(error)) {
          throw error;
        }
      }
    };
  });

  [process.stdout, process.stderr].forEach(stream => {
    if (!stream || typeof stream.on !== 'function') return;
    stream.on('error', error => {
      if (!isBrokenPipeError(error)) {
        try {
          originalConsole.error('[electron-main.js] Logging stream error:', error);
        } catch (_) {
          // Avoid recursive logging failures.
        }
      }
    });
  });
}

hardenProcessLogging();

// Auto-launch configuration: start the app when the user signs in
// IMPORTANT: Defer initialization until app is ready to avoid path issues with spaces
let autoLauncher = null;
function getAutoLauncher() {
  if (autoLauncher) return autoLauncher;

  try {
    const AutoLaunch = require('auto-launch');
    autoLauncher = new AutoLaunch({
      name: 'GetVideosLocally',
      // An AppImage runs from a temporary mount that changes on every start,
      // so the startup entry has to point at the AppImage file itself. The
      // unpacked Linux build starts through its launcher, so point at that.
      path: process.env.APPIMAGE || launcherFor(app.getPath('exe')),
      isHidden: false
    });
  } catch (err) {
    console.error('Failed to load auto-launch module:', err);
    // Return dummy object to prevent crashes
    autoLauncher = {
      enable: async () => console.warn('Auto-launch not available'),
      disable: async () => console.warn('Auto-launch not available'),
      isEnabled: async () => false
    };
  }
  return autoLauncher;
}
const { fork, exec } = require('child_process');
const fs = require('fs');
const { launcherFor } = require('./backend/services/linux-launcher');
const os = require('os'); // Required for os.platform()
const net = require('net'); // Required for server readiness check
const { validateDownloadPath, isDownloadsRoot } = require('./backend/utils/path-validator');
const { createDesktopFileActions } = require('./backend/services/desktop-file-actions');
const desktopFileActions = createDesktopFileActions({ shell });
const { getCookiesFilePath, isValidCookiesText } = require('./backend/utils/cookie-storage');
const { browserUserAgent, cookieMatchesHosts, createCookieReset, mergeCookiesText, normalizeVerificationUrl } =require('./backend/utils/verification-cookies');
const { mergeCookieImport, removeCookieSite, summarizeCookieSites, withoutSignedOutSessions } = require('./backend/utils/cookie-jar');
const { addPairing, isValidKey: isValidExtensionKey, listPairings, removePairing } = require('./backend/routes/extension-routes');
const { STORE_URL: EXTENSION_STORE_URL, defaultBrowserFirst, detectBrowsers, openExtensionsPage, prepareExtensionFolder } = require('./backend/utils/extension-install');
const { contentFilter_isBlockedUrl } = require('./backend/shared/content-filter');
const { matchLanguage, matchFirstLanguage } = require('./public/i18n/languages.js');
const { tr, fillUiText } = require('./backend/utils/ui-message');

// ===== Native text (tray, dialogs, notifications) in the user's language =====
// The English text is the key, with {placeholders}; scripts/i18n.js extracts
// mainT(text) and mainT.plural(count, one, other). Errors returned to the window
// over IPC stay English and are marked with tr(), the window translates them.
let currentLanguage = null; // resolved lazily: app.getLocale() needs the ready event on Windows
let currentCatalog = {};
let currentPluralRules = null;

function loadLocaleCatalog(code) {
  if (code === 'en') return {};
  try {
    const catalog = require(`./public/i18n/locales/${code}.js`);
    return catalog && typeof catalog === 'object' ? catalog : {};
  } catch (error) {
    console.warn(`[i18n] No translations loaded for "${code}": ${error.message}`);
    return {};
  }
}

function setCurrentLanguage(code) {
  currentLanguage = matchLanguage(code) || 'en';
  currentCatalog = loadLocaleCatalog(currentLanguage);
  try { currentPluralRules = new Intl.PluralRules(currentLanguage); } catch (_) { currentPluralRules = new Intl.PluralRules('en'); }
  return currentLanguage;
}

// The language saved in the window's settings (mirrored to AppData by settings-backup:write).
function readSavedUiLanguage() {
  try {
    const backup = JSON.parse(fs.readFileSync(getSettingsBackupPath(), 'utf8'));
    if (typeof backup?.ytdUserSettings !== 'string') return null;
    return matchLanguage(JSON.parse(backup.ytdUserSettings)?.language);
  } catch (_) {
    return null;
  }
}

function readSystemUiLanguage() {
  try {
    const preferred = app.getPreferredSystemLanguages?.() || [];
    return matchFirstLanguage([...preferred, app.getLocale()]);
  } catch (_) {
    return null;
  }
}

function getCurrentLanguage() {
  if (!currentLanguage) setCurrentLanguage(readSavedUiLanguage() || readSystemUiLanguage() || 'en');
  return currentLanguage;
}

function mainT(source, vars) {
  getCurrentLanguage();
  const entry = currentCatalog[source];
  const text = typeof entry === 'string' && entry ? entry : (entry && typeof entry === 'object' && entry.other) || source;
  return fillUiText(text, vars);
}

// Key is the English "other" form; a translation may be a string or CLDR forms { one, few, many, other, zero }.
mainT.plural = (count, one, other, vars) => {
  getCurrentLanguage();
  const values = { count, ...(vars || {}) };
  const entry = currentCatalog[other];
  if (entry && typeof entry === 'object') {
    const category = Number(count) === 0 && entry.zero ? 'zero' : currentPluralRules.select(Number(count));
    return fillUiText(entry[category] || entry.other || other, values);
  }
  if (typeof entry === 'string' && entry) return fillUiText(entry, values);
  return fillUiText(Number(count) === 1 ? one : other, values);
};

// cookies.html is loaded with ?lang=..., so compare it without query or hash.
const COOKIES_PAGE_URL = pathToFileURL(path.join(__dirname, 'public', 'cookies.html')).href;
function isCookiesPageUrl(value) {
  try {
    const parsed = new URL(value);
    parsed.search = '';
    parsed.hash = '';
    return parsed.href === COOKIES_PAGE_URL;
  } catch (_) {
    return false;
  }
}

let mainWindow;
let cookieWindow = null; // Track the cookie helper window
let serverProcess;
let serverPort = process.env.PORT || 9875; // Will be updated when server starts
let serverToken = null;
let isQuitting = false; // Prevent multiple cleanup attempts
let tray = null; // System tray
let activeDownloadCount = 0; // Track active downloads
let powerSaveBlockerId = null; // Track power save blocker ID

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// --- Determine Paths for Packaged App ---
const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production';

let resourcesBinPath;
let resourcesCookiesPath;

if (isDev) {
  resourcesBinPath = path.join(__dirname, 'bin');
} else {
  if (app.isPackaged) {
    resourcesBinPath = path.join(process.resourcesPath, 'bin');
  } else {
    resourcesBinPath = path.join(__dirname, 'bin');
  }
}

// Per-user cookies always live under app data. We do not ship shared cookies in the app bundle.
// The folder name must not be "cookies": Windows paths are case-insensitive, so it would be the
// same path as Chromium's legacy "Cookies" store and get renamed away on startup.
resourcesCookiesPath = path.dirname(getCookiesFilePath(app.getPath('userData')));

// Safety: Never allow app.asar in the paths for external tools/files
if (resourcesBinPath.includes('app.asar')) {
  resourcesBinPath = path.join(process.resourcesPath, 'bin');
}
if (resourcesCookiesPath.includes('app.asar')) {
  resourcesCookiesPath = path.dirname(getCookiesFilePath(app.getPath('userData')));
}

console.log('[electron-main.js] FINAL resourcesBinPath:', resourcesBinPath);
console.log('[electron-main.js] FINAL resourcesCookiesPath:', resourcesCookiesPath);

const ytdlpPath = path.join(resourcesBinPath, os.platform() === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const ffmpegPath = path.join(resourcesBinPath, os.platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const nodeBinaryPath = path.join(resourcesBinPath, os.platform() === 'win32' ? 'node.exe' : 'node');

// On non-Windows, ensure bundled binaries have executable permissions
if (os.platform() !== 'win32') {
  [ytdlpPath, ffmpegPath, nodeBinaryPath].forEach(binPath => {
    try {
      if (fs.existsSync(binPath)) {
        fs.chmodSync(binPath, 0o755);
      }
    } catch (e) {
      console.warn(`[electron-main.js] Failed to chmod ${binPath}:`, e.message);
    }
  });
}

const windowStatePath = path.join(app.getPath('userData'), 'window-state.json');

function loadWindowState() {
  try {
    if (fs.existsSync(windowStatePath)) {
      return JSON.parse(fs.readFileSync(windowStatePath, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load window state:', e);
  }
  return { width: 1229, height: 870, x: undefined, y: undefined, isMaximized: false, isFullScreen: false };
}

function saveWindowState(win) {
  if (!win || win.isMaximized() || win.isFullScreen()) return; // Don't save position when maximized/fullscreen
  const bounds = win.getBounds();
  const state = {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen()
  };
  try {
    fs.writeFileSync(windowStatePath, JSON.stringify(state));
  } catch (e) {
    console.error('Failed to save window state:', e);
  }
}

// The main window's frame: the app's own top bar with its own window buttons
// (Windows), or the standard title bar. See backend/services/window-chrome.js.
const {
  COMPACT_TITLE_BAR_ARG,
  appMenuNeeded,
  compactTitleBarSupported,
  readNativeTitleBar,
  runWindowControl,
  titleBarWindowOptions,
  writeNativeTitleBar,
} = require('./backend/services/window-chrome');
// No File / Edit / View / Window menu bar. Set before the app is ready, so
// Electron never builds its default menu.
if (!appMenuNeeded()) Menu.setApplicationMenu(null);
const windowChromePath = path.join(app.getPath('userData'), 'window-chrome.json');
let nativeTitleBarSaved = readNativeTitleBar(windowChromePath);
// Fixed for this run: a window's frame cannot change once it exists.
const compactTitleBarActive = compactTitleBarSupported() && !nativeTitleBarSaved;

// Add server readiness check
function waitForServer(port, maxAttempts = 100) {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const check = () => {
      console.log(`Checking server readiness (attempt ${attempts + 1}/${maxAttempts})...`);
      const socket = net.createConnection({ port, host: '127.0.0.1', family: 4 })
        .on('connect', () => {
          console.log('Server is ready!');
          socket.destroy();
          resolve();
        })
        .on('error', (err) => {
          attempts++;
          const errorCode = err.code || 'UNKNOWN';
          if (attempts >= maxAttempts) {
            console.error(`Server readiness check failed after ${maxAttempts} attempts. Last error: ${errorCode} - ${err.message}`);
            reject(new Error(`Server readiness check failed: ${errorCode}`));
          } else {
            console.log(`Server not ready yet (${errorCode}), retrying in 200ms...`);
            setTimeout(check, 200);
          }
        });
    };
    check();
  });
}

function isUsableCookiesFile(filePath) {
  try {
    const stats = fs.statSync(filePath);
    return stats.isFile() && isValidCookiesText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return false;
  }
}

function adoptLegacyCookiesFile(sourcePath) {
  const targetPath = path.join(resourcesCookiesPath, 'cookies.txt');
  if (isUsableCookiesFile(targetPath) || !isUsableCookiesFile(sourcePath)) return false;
  fs.mkdirSync(resourcesCookiesPath, { recursive: true });
  fs.renameSync(sourcePath, targetPath);
  console.log(`[Startup] Restored imported cookies from: ${sourcePath}`);
  return true;
}

function migrateLegacyChromiumCookiesDirectory() {
  const userDataPath = app.getPath('userData');
  const cookiesStorePath = path.join(userDataPath, 'Cookies');
  try {
    const candidates = [userDataPath, path.join(userDataPath, 'cookies')];
    candidates.push(...fs.readdirSync(userDataPath)
      .filter((name) => /^Cookies\.legacy-dir\.\d+$/i.test(name))
      .sort((a, b) => Number(b.split('.').pop()) - Number(a.split('.').pop()))
      .map((name) => path.join(userDataPath, name)));
    // Older builds kept cookies.txt in userData/cookies, and earlier startups renamed that folder
    // to Cookies.legacy-dir.<time>. Recover the newest imported file once, before the new folder exists.
    if (!fs.existsSync(resourcesCookiesPath)) {
      candidates.some((dir) => adoptLegacyCookiesFile(path.join(dir, 'cookies.txt')));
    }

    const targetPath = getCookiesFilePath(userDataPath);
    // Keep only the canonical import, including an explicitly cleared file.
    if (isUsableCookiesFile(targetPath) || (fs.existsSync(targetPath) && fs.statSync(targetPath).size === 0)) {
      for (const dir of candidates) {
        const legacyPath = path.join(dir, 'cookies.txt');
        if (fs.existsSync(legacyPath) && fs.statSync(legacyPath).isFile()) fs.unlinkSync(legacyPath);
      }
    }

    if (!fs.existsSync(cookiesStorePath)) return;
    const stats = fs.statSync(cookiesStorePath);
    if (!stats.isDirectory()) return;
    const backupPath = path.join(userDataPath, `Cookies.legacy-dir.${Date.now()}`);
    fs.renameSync(cookiesStorePath, backupPath);
    console.log(`[Startup] Renamed legacy Chromium Cookies directory to: ${backupPath}`);
  } catch (error) {
    console.warn(`[Startup] Unable to migrate legacy Chromium Cookies directory: ${error.message}`);
  }
}

function isFirewallPermissionError(message = '') {
  const normalized = String(message).toLowerCase();
  return normalized.includes('access is denied') ||
    normalized.includes('requires elevation') ||
    normalized.includes('requested operation requires elevation') ||
    normalized.includes('not have sufficient privilege');
}

function isRunningWithWindowsAdminRights() {
  if (os.platform() !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    exec('net session', { windowsHide: true }, (error) => {
      resolve(!error);
    });
  });
}

/**
 * Automatically sets up a Windows Firewall rule for GetVideosLocally.
 * This runs seamlessly to ensure the backend server can communicate.
 */
async function setupFirewallRule() {
  if (os.platform() !== 'win32' || !app.isPackaged) return;

  const appPath = app.getPath('exe');
  const ruleName = 'GetVideosLocally-Server-Access';

  console.log(`[Firewall] Application path for rule: ${appPath}`);
  const hasAdminRights = await isRunningWithWindowsAdminRights();
  if (!hasAdminRights) {
    console.log('[Firewall] Skipping automatic firewall rule setup (administrator privileges required).');
    return;
  }

  // Check if rule exists, and add it if not. We use the netsh command.
  // This might require admin privileges for some setups, but we try as best-effort.
  const checkRuleCmd = `netsh advfirewall firewall show rule name="${ruleName}"`;
  const addRuleCmd = `netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow program="${appPath}" enable=yes profile=any`;

  exec(checkRuleCmd, (error) => {
    if (error) {
      // Rule doesn't exist, try to add it
      console.log(`[Firewall] Rule "${ruleName}" not found. Attempting to add...`);
      exec(addRuleCmd, (addError, stdout, stderr) => {
        if (addError) {
          if (isFirewallPermissionError(addError.message)) {
            console.log('[Firewall] Skipping firewall rule setup due to insufficient privileges.');
            return;
          }
          console.warn(`[Firewall] Could not add firewall rule automatically: ${addError.message}`);
        } else {
          console.log(`[Firewall] Successfully added firewall rule for: ${appPath}`);
        }
      });
    } else {
      console.log(`[Firewall] Rule "${ruleName}" already exists.`);
    }
  });
}

/**
 * Creates a system tray icon for background downloads.
 */
function createTrayIcon() {
  if (tray) return; // Already created

  try {
    // Create tray icon
    const trayIcon = nativeImage.createFromPath(APP_ICON_PATH);
    // Windows draws tray icons at 16px; Linux panels use 22px.
    const traySize = process.platform === 'win32' ? 16 : 22;
    tray = new Tray(trayIcon.resize({ width: traySize, height: traySize }));

    updateTrayMenu();

    // Single click to show window
    tray.on('click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });

    // Double-click to show window (keep for compatibility)
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });

    console.log('[Tray] System tray icon created');
  } catch (error) {
    console.error('[Tray] Failed to create tray icon:', error);
  }
}

/**
 * Updates the tray icon tooltip and menu
 */
function updateTrayMenu() {
  if (!tray) return;

  const contextMenu = Menu.buildFromTemplate([
    {
      label: mainT('Show GetVideosLocally'),
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    {
      label: mainT.plural(activeDownloadCount, 'Downloads: {count} active', 'Downloads: {count} active'),
      enabled: false
    },
    { type: 'separator' },
    {
      label: mainT('Exit'),
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setToolTip(mainT.plural(
    activeDownloadCount,
    'GetVideosLocally - {count} download in progress',
    'GetVideosLocally - {count} downloads in progress',
  ));
  tray.setContextMenu(contextMenu);
}

/**
 * Destroys the tray icon when no longer needed
 */
function destroyTrayIcon() {
  if (tray) {
    tray.destroy();
    tray = null;
    console.log('[Tray] System tray icon destroyed');
  }
}

function secureWindowNavigation(win) {
  const isTrustedUrl = (value) => {
    try {
      const parsed = new URL(value);
      return parsed.origin === `http://127.0.0.1:${serverPort}` ||
        (win === cookieWindow && isCookiesPageUrl(value));
    } catch (_) { return false; }
  };
  const openExternal = (value) => {
    try {
      if (['http:', 'https:', 'mailto:'].includes(new URL(value).protocol)) {
        shell.openExternal(value).catch(error => console.warn('Could not open link:', error.message));
      }
    } catch (_) { /* Ignore malformed links. */ }
  };
  for (const eventName of ['will-navigate', 'will-redirect']) {
    win.webContents.on(eventName, (event, value) => {
      if (!isTrustedUrl(value)) { event.preventDefault(); openExternal(value); }
    });
  }
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isTrustedUrl(url)) return { action: 'allow' };
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', child => secureWindowNavigation(child));
}

async function createWindow() {
  const lastState = loadWindowState();

  try {
    console.log('Starting server...');
    const port = await startServer();
    console.log(`Server started on port ${port}`);

    const winOptions = {
      width: lastState.width,
      height: lastState.height,
      minWidth: 580,
      minHeight: 830,
      title: mainT('GetVideosLocally - Multi-Site Video Downloader'),
      show: false, // Don't show until ready
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        devTools: !app.isPackaged,
        preload: path.join(__dirname, 'preload.js'),
        backgroundThrottling: false // CRITICAL: Prevent freezing when minimized/hidden
      },
      icon: APP_ICON_PATH
    };

    // Restore position if available and valid
    if (lastState.x !== undefined && lastState.y !== undefined) {
      winOptions.x = lastState.x;
      winOptions.y = lastState.y;
    }

    Object.assign(winOptions, titleBarWindowOptions({ nativeTitleBar: nativeTitleBarSaved }));
    // Tells the page, before it draws, that it has to show its own window buttons.
    if (compactTitleBarActive) winOptions.webPreferences.additionalArguments = [COMPACT_TITLE_BAR_ARG];

    mainWindow = new BrowserWindow(winOptions);
    const createdWindow = mainWindow;
    // The page swaps its Maximize button for Restore, and back.
    const reportMaximized = () => {
      if (createdWindow.isDestroyed() || createdWindow.webContents.isDestroyed()) return;
      createdWindow.webContents.send(
        'window-chrome:maximized',
        createdWindow.isMaximized() || createdWindow.isFullScreen(),
      );
    };
    for (const name of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
      createdWindow.on(name, reportMaximized);
    }
    // The menu used to carry this shortcut. Developer tools exist in source runs only.
    if (!app.isPackaged) {
      createdWindow.webContents.on('before-input-event', (_event, input) => {
        const key = String(input.key || '').toLowerCase();
        if (input.type === 'keyDown' && (key === 'f12' || (input.control && input.shift && key === 'i'))) {
          createdWindow.webContents.toggleDevTools();
        }
      });
    }
    secureWindowNavigation(mainWindow);

    // Wait for server to be truly ready before loading
    console.log('Waiting for server to be ready...');
    await waitForServer(port);
    console.log('Server is ready, loading URL...');

    await mainWindow.loadURL(`http://127.0.0.1:${port}`);
    console.log('URL loaded, showing window...');
    mainWindow.show();

    // Apply saved window state
    if (lastState.isMaximized) mainWindow.maximize();
    if (lastState.isFullScreen) mainWindow.setFullScreen(true);


  } catch (error) {
    console.error('Failed to create window:', error);
    dialog.showErrorBox(mainT("Startup Error"), mainT("Failed to start application: {error}", { error: error.message }));
    app.quit();
    return;
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Windows log-off/shutdown can end the process without a normal quit.
  mainWindow.on('session-end', () => flushRendererStorage());

  mainWindow.on('close', async (event) => {
    saveWindowState(mainWindow);
    flushRendererStorage();

    // If already quitting, allow close
    if (isQuitting) return;
    // The native close must be cancelled before the first await.
    event.preventDefault();
    const closingWindow = mainWindow;

    let currentActiveDownloadCount = activeDownloadCount;
    if (mainWindow?.webContents && !mainWindow.webContents.isDestroyed()) {
      try {
        const rendererCount = await mainWindow.webContents.executeJavaScript(
          'window.__GVL_ACTIVE_DOWNLOAD_COUNT ?? 0',
          true,
        );
        if (Number.isFinite(Number(rendererCount))) {
          currentActiveDownloadCount = Number(rendererCount);
          activeDownloadCount = currentActiveDownloadCount;
        }
      } catch (error) {
        console.warn('[electron-main.js] Failed to query renderer download count:', error);
      }
    }

    if (!closingWindow || closingWindow.isDestroyed()) return;
    if (currentActiveDownloadCount > 0) {
      mainWindow.webContents.send('show-close-confirmation', currentActiveDownloadCount);
      return;
    }

    isQuitting = true;
    closingWindow.close();
  });

  mainWindow.on('move', () => {
    if (!mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
      saveWindowState(mainWindow);
    }
  });

  mainWindow.on('resize', () => {
    if (!mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
      saveWindowState(mainWindow);
    }
  });

  mainWindow.on('maximize', () => {
    const state = {
      width: lastState.width || 1280,
      height: lastState.height || 800,
      x: lastState.x,
      y: lastState.y,
      isMaximized: true,
      isFullScreen: mainWindow.isFullScreen()
    };
    try {
      fs.writeFileSync(windowStatePath, JSON.stringify(state));
    } catch (e) {
      console.error('Failed to save window state:', e);
    }
  });

  mainWindow.on('unmaximize', () => {
    // Save state after a brief delay to ensure bounds are correct
    setTimeout(() => {
      saveWindowState(mainWindow);
    }, 100);
  });

  mainWindow.on('enter-full-screen', () => {
    saveWindowState(mainWindow);
  });

  mainWindow.on('leave-full-screen', () => {
    saveWindowState(mainWindow);
  });
}

function startServer() {
  return new Promise((resolve, reject) => {
    const serverScriptPath = path.join(__dirname, 'server.js');

    if (!fs.existsSync(serverScriptPath)) {
      console.error(`Server script not found at ${serverScriptPath}`);
      dialog.showErrorBox(mainT("Server Error"), mainT("The server script (server.js) could not be found."));
      reject(new Error('Server script not found'));
      return;
    }

    // Log paths for verification
    console.log(`[electron-main.js] Running in ${isDev ? 'development' : 'production'}${!isDev && app.isPackaged ? ' (packaged)' : !isDev ? ' (unpackaged)' : ''} mode.`);
    console.log(`[electron-main.js] __dirname: ${__dirname}`);
    if (!isDev && app.isPackaged) {
      console.log(`[electron-main.js] process.resourcesPath (packaged): ${process.resourcesPath}`);
    }
    console.log(`[electron-main.js] Calculated resourcesBinPath for executables: ${resourcesBinPath}`);
    console.log(`[electron-main.js] Calculated ytdlpPath: ${ytdlpPath}`);
    console.log(`[electron-main.js] Calculated ffmpegPath: ${ffmpegPath}`);
    console.log(`[electron-main.js] Calculated nodeBinaryPath: ${nodeBinaryPath}`);

    const ytdlpExists = fs.existsSync(ytdlpPath);
    const ffmpegExists = fs.existsSync(ffmpegPath);
    const nodeExists = fs.existsSync(nodeBinaryPath);
    console.log(`[electron-main.js] Does ytdlp exist at path? ${ytdlpExists}`);
    console.log(`[electron-main.js] Does ffmpeg exist at path? ${ffmpegExists}`);
    console.log(`[electron-main.js] Does node binary exist at path? ${nodeExists}`);

    if (!ytdlpExists) {
      dialog.showErrorBox(mainT("Dependency Error"), mainT("yt-dlp executable not found at the expected path: {path}. Please ensure it's correctly placed.", { path: ytdlpPath }));
      // app.quit(); // Decide if you want to quit
      // return;
    }
    if (!ffmpegExists) {
      dialog.showErrorBox(mainT("Dependency Error"), mainT("ffmpeg executable not found at the expected path: {path}. Please ensure it's correctly placed.", { path: ffmpegPath }));
      // app.quit();
      // return;
    }
    if (!nodeExists) {
      console.warn(`[electron-main.js] Node binary not found at ${nodeBinaryPath}. 4K downloads may fail.`);
    }

    console.log(`Forking server process: ${serverScriptPath}`);
    serverProcess = fork(
      serverScriptPath,
      [],
      {
        silent: false,
        env: {
          ...process.env,
          YTDLP_PATH: ytdlpPath,
          FFMPEG_PATH: ffmpegPath,
          NODE_BINARY: nodeBinaryPath,
          USER_DATA_PATH: app.getPath('userData'),
          // Usage statistics only send from packaged builds.
          GVL_APP_PACKAGED: app.isPackaged ? '1' : '0',
          GVL_APP_LOCALE: app.getLocale(),
          ELECTRON_RUN_AS_NODE: '1'
        }
      }
    );

    // Attach exit handler immediately after fork
    serverProcess.on('exit', (code, signal) => {
      console.log(`Server process exited with code ${code} and signal ${signal}`);
      // Don't show dialog if:
      // 1. Process was intentionally killed (serverProcess.killed is true)
      // 2. Signal is SIGTERM (graceful shutdown) or SIGKILL (forced shutdown)
      // 3. App is quitting (isQuitting flag is set)
      if (code !== 0 && !serverProcess?.killed && signal !== 'SIGTERM' && signal !== 'SIGKILL' && !isQuitting) {
        dialog.showMessageBox(mainWindow || null, {
          type: 'warning',
          title: mainT('Server Stopped'),
          message: mainT(
            'The backend server process stopped unexpectedly (code: {code}, signal: {signal}). Some features might not work. You may need to restart the application.',
            { code, signal },
          )
        });
      }
      serverProcess = null;
    });

    // Wait for server to be ready
    serverProcess.on('message', (msg) => {
      console.log('Message from server process:', msg.type, msg.port || '');
      if (msg.type === 'server_ready') {
        serverPort = msg.port;
        serverToken = msg.serverToken || null;
        resolve(msg.port);
      }
    });

    serverProcess.on('error', (err) => {
      console.error('Failed to start server process:', err);
      reject(err);
    });

    // Timeout fallback
    setTimeout(() => {
      if (!serverPort) {
        reject(new Error('Server startup timeout'));
      }
    }, 10000);
  });
}

app.on('ready', async () => {
  try {
    migrateLegacyChromiumCookiesDirectory();
    registerAppProtocol();
    await createWindow();
    // Started by a getvideoslocally:// link (the browser extension).
    const launchLink = findProtocolUrl(process.argv);
    if (launchLink) void handleProtocolUrl(launchLink);
    // An extension loaded from the app's folder updates with the app: the
    // browser reads the new files the next time it starts.
    if (fs.existsSync(installedExtensionDir())) {
      setTimeout(() => {
        try { prepareExtensionFolder(bundledExtensionDir(), installedExtensionDir()); } catch (error) { console.warn('Could not update the browser extension folder:', error.message); }
      }, 5000);
    }
  } catch (error) {
    console.error('Failed to start application:', error);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// The user's preferences live in the renderer's localStorage. Chromium writes
// it to disk lazily, so a crash, a forced close by the installer during an
// update, or a Windows shutdown could drop the last few changes. Flush on
// every settings save and again on the way out.
function flushRendererStorage() {
  try {
    if (app.isReady()) session.defaultSession.flushStorageData();
  } catch (error) {
    console.warn('Unable to flush renderer storage:', error.message);
  }
}

ipcMain.handle('flush-storage-data', (event) => {
  assertTrustedIpcSender(event);
  flushRendererStorage();
  return true;
});

// A copy of the user's preferences in AppData. The renderer's localStorage is
// tied to the backend's port; if 9875 is taken and another port is used, the
// renderer starts with empty storage and restores from this copy instead.
const SETTINGS_BACKUP_KEYS = new Set([
  'ytdUserSettings', 'downloadFolder', 'ytdTutorialCompleted', 'gvl_lastSeenVersion',
]);
function getSettingsBackupPath() {
  return path.join(app.getPath('userData'), 'settings-backup.json');
}
ipcMain.on('settings-backup:read', (event) => {
  try {
    assertTrustedIpcSender(event);
    const parsed = JSON.parse(fs.readFileSync(getSettingsBackupPath(), 'utf8'));
    const snapshot = {};
    for (const [key, value] of Object.entries(parsed || {})) {
      if (SETTINGS_BACKUP_KEYS.has(key) && typeof value === 'string') snapshot[key] = value;
    }
    event.returnValue = snapshot;
  } catch (_) {
    event.returnValue = null;
  }
});
// The window tells this process when the user picks a language (the resolved
// code, e.g. "de"), so the tray and native dialogs follow it.
ipcMain.on('ui-language:set', (event, code) => {
  try { assertTrustedIpcSender(event); } catch (_) { return; }
  const match = matchLanguage(String(code || ''));
  if (!match || match === currentLanguage) return;
  setCurrentLanguage(match);
  console.log(`[i18n] Native UI language: ${match}`);
  updateTrayMenu();
});
// ===== Window frame =====
ipcMain.handle('window-chrome:state', (event) => {
  assertTrustedIpcSender(event);
  return {
    supported: compactTitleBarSupported(),
    compact: compactTitleBarActive,
    nativeTitleBar: nativeTitleBarSaved,
    maximized: !!mainWindow && !mainWindow.isDestroyed()
      && (mainWindow.isMaximized() || mainWindow.isFullScreen()),
  };
});
// Settings saves the choice here too, so it is known before the next window is built.
ipcMain.handle('window-chrome:set-native', (event, value) => {
  assertTrustedIpcSender(event);
  const next = value === true;
  if (next !== nativeTitleBarSaved) {
    writeNativeTitleBar(windowChromePath, next);
    nativeTitleBarSaved = next;
  }
  const wantsCompact = compactTitleBarSupported() && !nativeTitleBarSaved;
  return { restartNeeded: wantsCompact !== compactTitleBarActive };
});
// The app's own minimize, maximize and close buttons. Close goes through the
// window's normal close path, so running downloads are still asked about.
ipcMain.on('window-chrome:control', (event, action) => {
  try { assertTrustedIpcSender(event); } catch (_) { return; }
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
  runWindowControl(mainWindow, String(action || ''));
});
// Work the backend has accepted and not finished (a playlist being read, a job
// on its way into the queue, a running download). The window's own count learns
// about these late or not at all. Resolves to null when a running backend does
// not answer: that is not the same as "nothing to do".
function backendWorkInFlight() {
  if (!serverProcess || !serverPort) return Promise.resolve(0);
  return new Promise((resolve) => {
    const request = require('http').get({
      hostname: '127.0.0.1', port: serverPort, path: '/download-requests/in-flight',
      headers: { 'X-Server-Token': serverToken || '' }, timeout: 3000,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (body.length < 1000) body += chunk; });
      response.on('error', () => resolve(null));
      response.on('end', () => {
        if (response.statusCode !== 200) return resolve(null);
        try {
          const count = Number(JSON.parse(body).count);
          resolve(Number.isFinite(count) ? count : null);
        } catch (_) {
          resolve(null);
        }
      });
    });
    request.on('error', () => resolve(null));
    request.on('timeout', () => request.destroy());
  });
}
// "Restart now" in Settings, after the title bar choice changed.
ipcMain.handle('window-chrome:restart', async (event) => {
  assertTrustedIpcSender(event);
  const backendWork = await backendWorkInFlight();
  if (backendWork === null) return { restarting: false, reason: 'unknown' };
  // Read after the wait: a download may have started while the backend answered.
  // A scheduled one cannot: after answering zero, the backend holds those back.
  if (backendWork > 0 || activeDownloadCount > 0) return { restarting: false, reason: 'downloads' };
  flushRendererStorage();
  app.relaunch();
  isQuitting = true;
  app.quit();
  return { restarting: true };
});
ipcMain.handle('settings-backup:write', async (event, snapshot) => {
  assertTrustedIpcSender(event);
  const clean = {};
  for (const [key, value] of Object.entries(snapshot || {})) {
    if (SETTINGS_BACKUP_KEYS.has(key) && typeof value === 'string' && value.length < 200000) clean[key] = value;
  }
  const target = getSettingsBackupPath();
  const temp = `${target}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify(clean), 'utf8');
  await fs.promises.rename(temp, target);
  return true;
});

// ===== App updates and About info =====
const { createAppUpdater } = require('./backend/services/app-updater');
// package.json ships inside the app, so this is right even when Electron is
// started from another folder (where app.getVersion() reports Electron's).
const APP_VERSION = require('./package.json').version;
// On Linux only an AppImage can replace itself; the .tar.gz build checks
// for a new version and points to the download page, like the portable ZIP.
const appCanSelfUpdate = app.isPackaged &&
  fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')) &&
  (process.platform !== 'linux' || Boolean(process.env.APPIMAGE));
const appUpdater = createAppUpdater({
  currentVersion: APP_VERSION,
  canSelfUpdate: appCanSelfUpdate,
  getAutoUpdater: () => require('electron-updater').autoUpdater,
  getActiveDownloadCount: () => activeDownloadCount,
  // Save settings and stop the backend before the installer starts, so it
  // never has to force-close a running download server.
  prepareForInstall: async () => {
    isQuitting = true;
    flushRendererStorage();
    await shutdownBackendServer();
  },
  onStatus: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app-update-status', state);
  },
});
ipcMain.handle('app-update:check', (event, options) => {
  assertTrustedIpcSender(event);
  return appUpdater.check({ beta: options?.beta === true });
});
ipcMain.handle('app-update:state', (event) => {
  assertTrustedIpcSender(event);
  return appUpdater.getState();
});
ipcMain.handle('app-update:install', (event) => {
  assertTrustedIpcSender(event);
  return appUpdater.install();
});
ipcMain.handle('app-info', (event) => {
  assertTrustedIpcSender(event);
  return {
    version: APP_VERSION,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    edition: !app.isPackaged ? 'Development' : (appCanSelfUpdate ? 'Installed' : 'Portable'),
    userDataPath: app.getPath('userData'),
  };
});

// Ask the backend to save its state and exit; resolves once it is gone.
function shutdownBackendServer() {
  const exitingProcess = serverProcess;
  if (!exitingProcess || exitingProcess.exitCode !== null || exitingProcess.signalCode !== null) {
    serverProcess = null;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    // Windows kill('SIGTERM') terminates immediately. Ask the authenticated
    // backend to persist its state, then wait for the actual exit event.
    const timeout = setTimeout(() => {
      if (exitingProcess.exitCode === null && exitingProcess.signalCode === null) exitingProcess.kill();
    }, 12000);
    exitingProcess.once('exit', () => {
      clearTimeout(timeout);
      if (serverProcess === exitingProcess) serverProcess = null;
      resolve();
    });
    const request = require('http').request({
      hostname: '127.0.0.1', port: serverPort, path: '/shutdown', method: 'POST',
      headers: { 'X-Server-Token': serverToken || '' }, timeout: 5000,
    }, response => response.resume());
    request.on('error', error => console.warn('Backend shutdown request failed:', error.message));
    request.on('timeout', () => request.destroy());
    request.end();
  });
}

let quitCleanupStarted = false;
app.on('before-quit', (event) => {
  flushRendererStorage();
  if (quitCleanupStarted) return;
  event.preventDefault();
  quitCleanupStarted = true;
  isQuitting = true;
  if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
    powerSaveBlocker.stop(powerSaveBlockerId);
    powerSaveBlockerId = null;
  }
  shutdownBackendServer().then(() => app.quit());
});

app.on('activate', () => {
  if (mainWindow === null) {
    if (!serverProcess || serverProcess.killed) {
      console.log("Server process not running on activate, restarting server...");
      startServer();
    }
    createWindow();
  }
});

app.on('second-instance', (_event, argv) => {
  const link = findProtocolUrl(argv);
  if (link) {
    void handleProtocolUrl(link);
    return;
  }
  showMainWindow();
});

app.on('open-url', (event, link) => {
  event.preventDefault();
  if (app.isReady() && mainWindow) void handleProtocolUrl(link);
  else app.once('browser-window-created', () => setTimeout(() => void handleProtocolUrl(link), 500));
});

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// --- Browser extension and getvideoslocally:// links ---
// getvideoslocally://download?url=...&kind=audio opens the app with a link
// filled in (the extension uses it when the app is closed or not connected).
// getvideoslocally://connect?key=...&browser=Chrome connects the extension
// after the person confirms. See backend/routes/extension-routes.js.
const APP_PROTOCOL = 'getvideoslocally';
const pendingExternalLinks = [];
let externalLinkListenerReady = false;

function registerAppProtocol() {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(APP_PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(APP_PROTOCOL);
    }
  } catch (error) {
    console.warn('Could not register getvideoslocally:// links:', error.message);
  }
}

function findProtocolUrl(argv) {
  return (argv || []).find((arg) => typeof arg === 'string' && arg.toLowerCase().startsWith(`${APP_PROTOCOL}://`)) || null;
}

function deliverExternalLink(link) {
  if (externalLinkListenerReady && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('external-link', link);
  } else if (pendingExternalLinks.length < 20) {
    pendingExternalLinks.push(link);
  }
}

let connectPromptOpen = false;
async function handleProtocolUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    return;
  }
  if (parsed.protocol !== `${APP_PROTOCOL}:`) return;
  const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();

  if (action === 'download') {
    const url = normalizeVerificationUrl(parsed.searchParams.get('url') || '');
    showMainWindow();
    if (!url || contentFilter_isBlockedUrl(url).blocked) return;
    deliverExternalLink({ url, kind: parsed.searchParams.get('kind') === 'audio' ? 'audio' : 'video', autoStart: false });
    return;
  }

  if (action === 'open') {
    showMainWindow();
    return;
  }

  if (action === 'connect') {
    const key = parsed.searchParams.get('key');
    if (!isValidExtensionKey(key) || connectPromptOpen) return;
    showMainWindow();
    connectPromptOpen = true;
    try {
      const browser = (parsed.searchParams.get('browser') || 'Browser').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 40) || 'Browser';
      if (!(await askToConnectExtension(browser))) return;
      addPairing(app.getPath('userData'), key, browser);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('extension-pairings-changed', { browser });
    } catch (error) {
      console.error('Could not connect the browser extension:', error);
    } finally {
      connectPromptOpen = false;
    }
  }
}

// Asks in the app's own window, styled like the rest of the app. Falls back to
// a system dialog only when the window never finishes loading.
const pendingConnectAnswers = new Map();

function waitForRenderer(timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (externalLinkListenerReady && mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) return resolve(true);
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(check, 200);
    };
    check();
  });
}

async function askToConnectExtension(browser) {
  if (await waitForRenderer(20000)) {
    const requestId = require('crypto').randomBytes(16).toString('hex');
    const answer = new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingConnectAnswers.delete(requestId);
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('extension-connect-cancel', { requestId });
        resolve(false);
      }, 2 * 60 * 1000);
      pendingConnectAnswers.set(requestId, (accepted) => {
        clearTimeout(timer);
        pendingConnectAnswers.delete(requestId);
        resolve(accepted === true);
      });
    });
    showMainWindow();
    mainWindow.webContents.send('extension-connect-request', { requestId, browser });
    return answer;
  }
  const { response } = await dialog.showMessageBox(mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined, {
    type: 'question',
    buttons: [mainT('Connect'), mainT('Cancel')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title: mainT('Connect browser extension'),
    message: mainT('Connect the GetVideosLocally extension in {browser}?', { browser }),
    detail: mainT('It can send links to this app. For sites you turn on in the extension, it also keeps your sign-in up to date. Everything stays on this computer.')
  });
  return response === 0;
}

ipcMain.handle('answer-extension-connect', (event, requestId, accepted) => {
  assertTrustedIpcSender(event);
  const resolve = typeof requestId === 'string' ? pendingConnectAnswers.get(requestId) : null;
  if (resolve) resolve(accepted === true);
  return Boolean(resolve);
});

// --- Installing the bundled extension ---
function bundledExtensionDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'browser-extension') : path.join(__dirname, 'browser-extension');
}

function installedExtensionDir() {
  return path.join(app.getPath('userData'), 'browser-extension');
}

let detectedBrowsers = null;
function getDetectedBrowsers() {
  if (!detectedBrowsers) detectedBrowsers = defaultBrowserFirst(detectBrowsers(), app.getApplicationNameForProtocol('https://'));
  return detectedBrowsers;
}

// Without an address: the extension's store page for that browser.
async function openInBrowser(browserId, url) {
  const browser = getDetectedBrowsers().find((entry) => entry.id === browserId);
  const address = url || browser?.store || EXTENSION_STORE_URL;
  if (browser && await openExtensionsPage(browser, address)) return { success: true };
  await shell.openExternal(address);
  return { success: true };
}

ipcMain.handle('extension-install-info', (event) => {
  assertTrustedIpcSender(event);
  return {
    browsers: getDetectedBrowsers().map(({ id, name, page }) => ({ id, name, page })),
    folder: installedExtensionDir(),
    storeUrl: EXTENSION_STORE_URL,
    platform: process.platform
  };
});

// The store page, in the browser the person picked (or their default one).
ipcMain.handle('open-extension-store', async (event, browserId) => {
  assertTrustedIpcSender(event);
  return openInBrowser(browserId, null);
});

// A video page, in the browser that has the extension, so the person signs in there.
ipcMain.handle('open-page-in-browser', async (event, browserId, pageUrl) => {
  assertTrustedIpcSender(event);
  const url = normalizeVerificationUrl(pageUrl);
  return url ? openInBrowser(browserId, url) : { success: false };
});

ipcMain.handle('open-browser-extensions-page', async (event, browserId) => {
  assertTrustedIpcSender(event);
  const browser = getDetectedBrowsers().find((entry) => entry.id === browserId);
  if (!browser?.page) return { success: false };
  clipboard.writeText(browser.page);
  return { success: await openExtensionsPage(browser), page: browser.page };
});

// Copies the extension where the browser loads it from, shows that folder and
// puts its location on the clipboard for the browser's folder picker.
ipcMain.handle('reveal-extension-folder', async (event) => {
  assertTrustedIpcSender(event);
  try {
    const folder = prepareExtensionFolder(bundledExtensionDir(), installedExtensionDir());
    clipboard.writeText(folder);
    shell.showItemInFolder(folder);
    return { success: true, folder };
  } catch (error) {
    console.error('Could not prepare the browser extension folder:', error);
    return { success: false, error: error.message };
  }
});

// The renderer is listening: hand over links that arrived before it was.
ipcMain.handle('take-external-links', (event) => {
  assertTrustedIpcSender(event);
  externalLinkListenerReady = true;
  return pendingExternalLinks.splice(0);
});

ipcMain.handle('show-main-window', (event) => {
  assertTrustedIpcSender(event);
  showMainWindow();
});

// The cookie window's "Get the extension" button: close it and show the
// extension guide in the main window.
ipcMain.handle('open-extension-guide', (event) => {
  assertTrustedIpcSender(event);
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (cookieWindow && !cookieWindow.isDestroyed()) cookieWindow.close();
  showMainWindow();
  mainWindow.webContents.send('open-extension-guide');
  return true;
});

ipcMain.handle('list-extension-pairings', (event) => {
  assertTrustedIpcSender(event);
  return listPairings(app.getPath('userData'));
});

ipcMain.handle('remove-extension-pairing', (event, id) => {
  assertTrustedIpcSender(event);
  if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) return { success: false };
  return { success: removePairing(app.getPath('userData'), id) > 0 };
});

function assertTrustedIpcSender(event) {
  if (!event.sender || !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !BrowserWindow.fromWebContents(event.sender)) {
    throw new Error('Unauthorized IPC caller');
  }
  const url = event.senderFrame?.url || '';
  if (event.sender === cookieWindow?.webContents && isCookiesPageUrl(url)) return;
  try {
    const parsed = new URL(url);
    if (parsed.origin === `http://127.0.0.1:${serverPort}`) return;
  } catch (_) {
    // Malformed URL - reject below.
  }

  throw new Error('Unauthorized IPC caller');
}

ipcMain.handle('dialog:openFolder', async (event) => {
  assertTrustedIpcSender(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths.length) return '';
  return result.filePaths[0];
});

ipcMain.handle('getDefaultDownloadFolder', async (event) => {
  assertTrustedIpcSender(event);
  return app.getPath('downloads');
});

ipcMain.handle('openPathInExplorer', async (event, rootPath, folderPath) => {
  assertTrustedIpcSender(event);
  try {
    return await desktopFileActions.openPathInExplorer(rootPath, folderPath);
  } catch (error) {
    console.error('[openPathInExplorer]', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('open-media-file', async (event, rootPath, filePath) => {
  assertTrustedIpcSender(event);
  try {
    return await desktopFileActions.openMediaFile(rootPath, filePath);
  } catch (error) {
    console.error('[open-media-file]', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('readClipboardText', async (event) => {
  assertTrustedIpcSender(event);
  return clipboard.readText();
});

ipcMain.handle('writeClipboardText', async (event, text) => {
  assertTrustedIpcSender(event);
  if (typeof text !== 'string') throw new TypeError('Clipboard text must be a string');
  clipboard.writeText(text);
  return { success: true };
});



// Save cookies.txt to per-user app data.
ipcMain.handle('save-cookies-txt', async (event, content) => {
  assertTrustedIpcSender(event);
  try {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 5 * 1024 * 1024) {
      throw new TypeError(tr('Cookies must be text no larger than 5 MB'));
    }
    content = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (content.trim() && !isValidCookiesText(content)) {
      throw new TypeError(tr('Import a valid Netscape cookies.txt file'));
    }
    const cookiesDir = resourcesCookiesPath;
    const cookiesPath = path.join(cookiesDir, 'cookies.txt');

    if (!fs.existsSync(cookiesDir)) {
      fs.mkdirSync(cookiesDir, { recursive: true });
    }

    // An import adds its sites to the saved ones and replaces only those sites,
    // so Reddit cookies imported after YouTube ones keep both. Empty text
    // clears every site.
    let text = '';
    let importedSites = [];
    if (content.trim()) {
      let existing = '';
      try { existing = fs.readFileSync(cookiesPath, 'utf8'); } catch (_) { /* first import */ }
      ({ text, sites: importedSites } = mergeCookieImport(existing, content));
    }

    // Record that the verification cookies must be cleared before the import is
    // written, so a crash after the write still leaves the clear pending. If the
    // marker cannot be recorded, the import stops here.
    getVerificationCookieReset().markPending();
    writeCookiesFile(cookiesPath, text);
    // The imported file is now the session to use. Forget what the verification
    // window stored, so an older session from it cannot replace the import later.
    // If that fails, verification stays blocked until a retry clears it.
    const verificationCleared = await getVerificationCookieReset().reset();
    const sites = summarizeCookieSites(text);
    return {
      success: true,
      path: cookiesPath,
      verificationCleared,
      sites,
      importedSites: sites.filter((site) => importedSites.includes(site.id)).map((site) => site.label),
    };
  } catch (err) {
    console.error('Failed to save cookies.txt:', err);
    return { success: false, error: err.message };
  }
});

// Written to a temporary file and renamed into place, so a download starting
// at the same moment never reads half a file.
function writeCookiesFile(cookiesPath, text) {
  fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
  const tempPath = `${cookiesPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, cookiesPath);
}

function readSavedCookies() {
  try {
    return fs.readFileSync(path.join(resourcesCookiesPath, 'cookies.txt'), 'utf8');
  } catch (_) {
    return '';
  }
}

// The saved sites with their sign-in state. Never cookie names or values.
ipcMain.handle('list-cookie-sites', async (event) => {
  assertTrustedIpcSender(event);
  return { success: true, sites: summarizeCookieSites(readSavedCookies()) };
});

// Forget one site's cookies and keep the rest.
ipcMain.handle('remove-cookie-site', async (event, siteId) => {
  assertTrustedIpcSender(event);
  try {
    if (typeof siteId !== 'string' || !siteId || siteId.length > 253) {
      throw new TypeError(tr('Choose a site to remove'));
    }
    const { text, removed } = removeCookieSite(readSavedCookies(), siteId);
    if (removed) {
      // Like an import: a verification export already reading its cookies is
      // dropped, and the verification window's stored cookies are cleared, so
      // neither can write the removed site back. Other saved sites stay.
      getVerificationCookieReset().markPending();
      writeCookiesFile(path.join(resourcesCookiesPath, 'cookies.txt'), text);
      await getVerificationCookieReset().reset();
    }
    return { success: true, removed, sites: summarizeCookieSites(text) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Read cookies.txt from per-user app data.
ipcMain.handle('get-cookies-txt', async (event) => {
  assertTrustedIpcSender(event);
  try {
    const cookiesDir = resourcesCookiesPath;
    const cookiesPath = path.join(cookiesDir, 'cookies.txt');

    if (fs.existsSync(cookiesPath)) {
      const content = fs.readFileSync(cookiesPath, 'utf8');
      return { success: true, content, path: cookiesPath };
    } else {
      return { success: false, error: tr('Cookies file not found') };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Cookie Helper Window State Persistence and Upload Handler ---

// Helper to load cookie window state
function loadCookieWindowState() {
  const cookieStatePath = path.join(app.getPath('userData'), 'cookie-window-state.json');
  try {
    if (fs.existsSync(cookieStatePath)) {
      return JSON.parse(fs.readFileSync(cookieStatePath, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load cookie window state:', e);
  }
  return { width: 900, height: 750, x: undefined, y: undefined };
}

// Helper to save cookie window state
function saveCookieWindowState(win) {
  if (!win) return;
  const bounds = win.getBounds();
  const cookieStatePath = path.join(app.getPath('userData'), 'cookie-window-state.json');
  try {
    fs.writeFileSync(cookieStatePath, JSON.stringify({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y
    }));
  } catch (e) {
    console.error('Failed to save cookie window state:', e);
  }
}

// Enhanced cookie helper with window state persistence
ipcMain.handle('open-cookies-helper', async (event) => {
  assertTrustedIpcSender(event);
  // Close existing cookie window if open
  if (cookieWindow && !cookieWindow.isDestroyed()) {
    cookieWindow.close();
  }

  const savedState = loadCookieWindowState();
  const win = new BrowserWindow({
    width: savedState.width,
    height: savedState.height,
    x: savedState.x,
    y: savedState.y,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    },
    parent: mainWindow,
    modal: false,
    show: true,
    title: mainT('Import Your Browser Cookies'),
    icon: APP_ICON_PATH,
    minWidth: 320,
    minHeight: 200,
    resizable: true
  });

  cookieWindow = win; // Store reference

  win.setMenuBarVisibility(false);

  secureWindowNavigation(win);

  win.on('resize', () => saveCookieWindowState(win));
  win.on('move', () => saveCookieWindowState(win));
  win.on('closed', () => {
    cookieWindow = null; // Clear reference when closed
    // Show and focus the main window when cookie window closes
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
  win.loadFile(path.join(__dirname, 'public', 'cookies.html'), { query: { lang: getCurrentLanguage() } });
  return true;
});

// Handler to close the cookie window
ipcMain.handle('close-cookie-window', async (event) => {
  assertTrustedIpcSender(event);
  if (cookieWindow && !cookieWindow.isDestroyed()) {
    cookieWindow.close();
    // Note: The 'closed' event handler will handle showing the main window and clearing the reference
    return { success: true };
  }
  return { success: false, error: tr('Cookie window not found') };
});

// --- Verification window ---
// Some sites answer a download with their own bot check or sign-in page. This
// window shows that page so the user can complete it by hand. When the window
// closes, its cookies are added to cookies.txt and the download can be retried
// with that session. Nothing is solved or skipped automatically.
const VERIFICATION_PARTITION = 'persist:site-verification';
let verificationWindow = null;
let verificationWindowUrl = null;
let verificationResult = null;
let verificationSessionReady = false;

function getVerificationSession() {
  const verificationSession = session.fromPartition(VERIFICATION_PARTITION);
  if (!verificationSessionReady) {
    verificationSessionReady = true;
    // The page is only there to be looked at and clicked through.
    verificationSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    verificationSession.on('will-download', (downloadEvent) => downloadEvent.preventDefault());
  }
  return verificationSession;
}

let verificationCookieReset = null;

function getVerificationCookieReset() {
  if (!verificationCookieReset) {
    // A marker file keeps a failed clear pending across restarts.
    const marker = path.join(app.getPath('userData'), 'verification-cookies-reset-pending');
    verificationCookieReset = createCookieReset(
      () => getVerificationSession().clearStorageData({ storages: ['cookies'] }),
      {
        read: () => fs.existsSync(marker),
        write: (pending) => (pending ? fs.writeFileSync(marker, '') : fs.rmSync(marker, { force: true }))
      }
    );
  }
  return verificationCookieReset;
}

function isAllowedVerificationUrl(value) {
  const url = normalizeVerificationUrl(value);
  return Boolean(url) && !contentFilter_isBlockedUrl(url).blocked;
}

function verificationCookieKey(cookie) {
  return [String(cookie?.domain || '').replace(/^\./, '').toLowerCase(), cookie?.path || '/', cookie?.name || ''].join('\t');
}

// Only the sites opened in this window, plus cookies set or changed while it
// was open, go to cookies.txt. Sites from earlier checks are left alone.
async function saveVerificationCookies(verificationSession, visitedHosts, changedCookies) {
  const exportRun = getVerificationCookieReset().beginExport();
  const storedCookies = await verificationSession.cookies.get({});
  // An import finished during the read: what was read is older than it.
  // Everything below is synchronous, so nothing can slip in after this check.
  if (!exportRun.isCurrent()) {
    throw new Error('Cookies were imported while the verification session was being read');
  }
  // A YouTube visit without signing in leaves cookies that make its later
  // downloads fail, so they are not saved.
  const cookies = withoutSignedOutSessions(storedCookies
    .filter((cookie) => cookieMatchesHosts(cookie, visitedHosts) || changedCookies.has(verificationCookieKey(cookie))));
  const cookiesPath = path.join(resourcesCookiesPath, 'cookies.txt');
  let existing = '';
  try { existing = fs.readFileSync(cookiesPath, 'utf8'); } catch (_) { /* No cookies imported yet. */ }
  const { added, text } = mergeCookiesText(existing, cookies);
  if (!added) return 0;
  fs.mkdirSync(resourcesCookiesPath, { recursive: true });
  fs.writeFileSync(cookiesPath, text, 'utf8');
  return added;
}

ipcMain.handle('open-verification-window', async (event, targetUrl) => {
  assertTrustedIpcSender(event);
  const requestedUrl = isAllowedVerificationUrl(targetUrl) ? normalizeVerificationUrl(targetUrl) : null;
  // Cookies left over from before the last import must be gone first, or a new
  // window could export them over the imported session. Checked before the
  // open-window test so nothing awaits between that test and opening a window.
  if (!(await getVerificationCookieReset().ensureReset())) {
    return { success: false, error: tr('The verification window could not be opened.') };
  }
  if (verificationWindow && !verificationWindow.isDestroyed()) {
    verificationWindow.focus();
    // A window opened for another link says nothing about this one.
    if (requestedUrl !== verificationWindowUrl) {
      return { success: false, error: tr('Close the open verification window first.') };
    }
    return verificationResult;
  }
  if (!requestedUrl) {
    return { success: false, error: tr('This link cannot be opened for verification.') };
  }
  const url = requestedUrl;
  const verificationSession = getVerificationSession();
  const visitedHosts = new Set([new URL(url).hostname]);
  const changedCookies = new Set();
  const onCookieChanged = (_changeEvent, cookie, _cause, removed) => {
    if (!removed) changedCookies.add(verificationCookieKey(cookie));
  };
  verificationSession.cookies.on('changed', onCookieChanged);
  const win = new BrowserWindow({
    width: 1040,
    height: 780,
    minWidth: 480,
    minHeight: 420,
    parent: mainWindow,
    modal: false,
    show: true,
    title: mainT('Complete the check, then close this window'),
    icon: APP_ICON_PATH,
    webPreferences: {
      // A remote page: no preload, no Node, and its own storage.
      session: verificationSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  verificationWindow = win;
  verificationWindowUrl = url;
  win.setMenuBarVisibility(false);
  win.webContents.setUserAgent(browserUserAgent(win.webContents.getUserAgent(), app.getName()));
  // Keep the instruction in the title bar instead of the page's own title.
  win.on('page-title-updated', (titleEvent) => titleEvent.preventDefault());
  for (const eventName of ['will-navigate', 'will-redirect']) {
    win.webContents.on(eventName, (navigationEvent, value) => {
      if (!isAllowedVerificationUrl(value)) navigationEvent.preventDefault();
    });
  }
  for (const eventName of ['did-navigate', 'did-redirect-navigation']) {
    win.webContents.on(eventName, (_navigationEvent, value) => {
      try { visitedHosts.add(new URL(value).hostname); } catch (_) { /* Not a web page. */ }
    });
  }
  win.webContents.on('will-attach-webview', (attachEvent) => attachEvent.preventDefault());
  // Sign-in pages that ask for a new window continue in this one.
  win.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
    if (isAllowedVerificationUrl(nextUrl)) win.loadURL(normalizeVerificationUrl(nextUrl)).catch(() => {});
    return { action: 'deny' };
  });

  verificationResult = new Promise((resolve) => {
    win.on('closed', async () => {
      verificationWindow = null;
      verificationWindowUrl = null;
      verificationSession.cookies.removeListener('changed', onCookieChanged);
      let result;
      try {
        // An import while this window was open may have failed to clear the old
        // cookies. Never export from the store until that clear has gone through.
        if (!(await getVerificationCookieReset().ensureReset())) {
          throw new Error('Verification cookies from before the last import are still stored');
        }
        result = { success: true, saved: await saveVerificationCookies(verificationSession, visitedHosts, changedCookies) };
      } catch (error) {
        console.error('Failed to save verification cookies:', error);
        result = { success: false, error: tr('The session from the verification window could not be saved.') };
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
      resolve(result);
    });
  });
  win.loadURL(url).catch((error) => console.warn('Verification page did not load:', error.message));
  return verificationResult;
});

// Add file upload handler for cookies
ipcMain.handle('upload-cookies-file', async (event) => {
  assertTrustedIpcSender(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [
      { name: mainT('Text Files'), extensions: ['txt'] },
      { name: mainT('All Files'), extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePaths.length) return null;
  try {
    const content = fs.readFileSync(result.filePaths[0], 'utf8');
    return { success: true, content };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('getPath', (event, name) => {
  assertTrustedIpcSender(event);
  return app.getPath(name);
});
ipcMain.handle('get-userdata-path', async (event) => {
  assertTrustedIpcSender(event);
  return app.getPath('userData');
});

// ------------------------------------------------------------------
//  NEW handler: scans the entire download folder and returns
//  every video file with the correct type for each history sub-tab
// ------------------------------------------------------------------
ipcMain.handle('list-download-folder', async (event, folderPath) => {
  assertTrustedIpcSender(event);
  const glob = require('glob');
  const fs = require('fs');
  const path = require('path');

  // 1.  Absolute path to the root download folder
  const root = folderPath || path.join(process.resourcesPath || __dirname, 'downloads');  // Matches server.js DOWNLOAD_DIR

  // 2.  Find every video file (mp4, mkv, webm, avi, mov, flv, 3gp)
  const pattern = path.join(root, '**/*.{mp4,mkv,webm,avi,mov,flv,3gp}');
  const files = glob.sync(pattern, { nodir: true });

  // 3.  Group playlist videos by folder
  const playlistFolders = new Map(); // folderPath -> { folderName, videos: [] }
  const singleVideos = [];

  files.forEach(file => {
    const stat = fs.statSync(file);
    const name = path.basename(file);
    const dir = path.dirname(file);
    const relativeDir = path.relative(root, dir);

    // Decide which sub-tab this file belongs to
    let type = 'youtubeSingles';
    if (name.includes('_playlist_')) type = 'youtubePlaylists';

    const fileInfo = {
      name,
      path: file,
      type,
      size: (stat.size / 1024 / 1024).toFixed(1) + ' MB',
      mtime: stat.mtime.toISOString(),
      thumbnail: null,
      folder: dir,
      relativeFolder: relativeDir
    };

    // If it's a playlist video and not in root, group by folder
    if (type === 'youtubePlaylists' && relativeDir && relativeDir !== '.' && relativeDir !== '') {
      if (!playlistFolders.has(dir)) {
        playlistFolders.set(dir, {
          folderName: path.basename(dir),
          folderPath: dir,
          relativeFolder: relativeDir,
          videos: [],
          type: 'youtubePlaylists',
          mtime: stat.mtime.toISOString() // Use latest video's mtime
        });
      }
      playlistFolders.get(dir).videos.push(fileInfo);
      // Update folder mtime to latest video
      if (new Date(stat.mtime) > new Date(playlistFolders.get(dir).mtime)) {
        playlistFolders.get(dir).mtime = stat.mtime.toISOString();
      }
    } else {
      singleVideos.push(fileInfo);
    }
  });

  // 4.  Build the list: folders first, then single videos
  const list = [];

  // Add playlist folders as folder items
  for (const [folderPath, folderData] of playlistFolders.entries()) {
    // Calculate total size
    const totalSize = folderData.videos.reduce((sum, v) => {
      const sizeMB = parseFloat(v.size);
      return sum + (isNaN(sizeMB) ? 0 : sizeMB);
    }, 0);

    list.push({
      name: folderData.folderName,
      path: folderPath,
      type: folderData.type,
      size: totalSize.toFixed(1) + ' MB',
      mtime: folderData.mtime,
      thumbnail: null,
      isFolder: true,
      videoCount: folderData.videos.length,
      videos: folderData.videos, // Include videos for expandable UI
      folder: folderPath,
      relativeFolder: folderData.relativeFolder
    });
  }

  // Add single videos
  list.push(...singleVideos);

  return list;
});

// NEW: IPC to get containing folder (dirname) from a file path
ipcMain.handle('get-dirname', async (event, filePath) => {
  assertTrustedIpcSender(event);
  return path.dirname(filePath);
});

// Delete file handler - Recycle Bin only, no permanent deletion fallback.
ipcMain.handle('delete-file', async (event, rootPath, filePath) => {
  assertTrustedIpcSender(event);
  try {
    const resolved = validateDownloadPath(rootPath, filePath);
    const stats = fs.statSync(resolved);

    if (!stats.isFile()) {
      return { success: false, error: tr('Path is not a file') };
    }

    console.log(`[delete-file] Moving to Recycle Bin: ${resolved}`);
    await shell.trashItem(resolved);
    console.log(`[delete-file] Successfully moved to Recycle Bin: ${resolved}`);
    return { success: true };
  } catch (error) {
    console.error('[delete-file] Error:', error.message);
    return { success: false, error: error.message };
  }
});

// Delete folder handler - Recycle Bin only, no permanent deletion fallback.
ipcMain.handle('delete-folder', async (event, rootPath, folderPath) => {
  assertTrustedIpcSender(event);
  try {
    const resolved = validateDownloadPath(rootPath, folderPath);
    const stats = fs.statSync(resolved);

    if (!stats.isDirectory()) {
      return { success: false, error: tr('Path is not a directory') };
    }

    const resolvedRoot = fs.realpathSync.native(rootPath);
    if (isDownloadsRoot(resolved, resolvedRoot)) {
      return { success: false, error: tr('Cannot delete the downloads root folder') };
    }

    console.log(`[delete-folder] Moving to Recycle Bin: ${resolved}`);
    await shell.trashItem(resolved);
    console.log(`[delete-folder] Successfully moved to Recycle Bin: ${resolved}`);
    return { success: true };
  } catch (error) {
    console.error('[delete-folder] Error:', error.message);
    return { success: false, error: error.message };
  }
});

// Path resolver handler
ipcMain.handle('resolve-path', async (event, downloadFolder, relativePath) => {
  assertTrustedIpcSender(event);
  try {
    const fullPath = path.join(downloadFolder, relativePath);
    const resolvedPath = path.resolve(fullPath);
    console.log(`[resolve-path] Resolved: ${downloadFolder} + ${relativePath} = ${resolvedPath}`);
    return resolvedPath;
  } catch (error) {
    console.error(`[resolve-path] Error resolving path:`, error);
    return null;
  }
});

// Check if path exists handler
ipcMain.handle('path-exists', async (event, filePath) => {
  assertTrustedIpcSender(event);
  try {
    const exists = fs.existsSync(filePath);
    console.log(`[path-exists] ${filePath} exists: ${exists}`);
    return exists;
  } catch (error) {
    console.error(`[path-exists] Error checking path ${filePath}:`, error);
    return false;
  }
});

ipcMain.handle('test-folder-access', async (event, folderPath) => {
  assertTrustedIpcSender(event);
  try {
    if (!folderPath || typeof folderPath !== 'string') {
      return { success: false, error: tr('No folder path provided.') };
    }

    const folderStats = await fs.promises.stat(folderPath);
    if (!folderStats.isDirectory()) {
      return { success: false, error: tr('Configured path is not a folder.') };
    }

    await fs.promises.access(folderPath, fs.constants.R_OK | fs.constants.W_OK);
    return { success: true };
  } catch (error) {
    console.error(`[test-folder-access] Error checking folder ${folderPath}:`, error);
    return { success: false, error: error.message || tr('Unable to verify folder access.') };
  }
});

// Update the existing normalize-path handler to be more robust
ipcMain.handle('normalize-path', async (event, filePath) => {
  assertTrustedIpcSender(event);
  try {
    const normalized = path.normalize(filePath);
    console.log(`[normalize-path] ${filePath} -> ${normalized}`);
    return normalized;
  } catch (error) {
    console.error(`[normalize-path] Error normalizing path ${filePath}:`, error);
    return filePath; // Return original if normalization fails
  }
});

// Power Save Blocker handlers

ipcMain.handle('start-power-save-blocker', async (event) => {
  assertTrustedIpcSender(event);
  try {
    // If we have no ID or the blocker with current ID isn't running
    if (powerSaveBlockerId === null || !powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      // Stop any existing blocker just in case
      if (powerSaveBlockerId !== null) {
        try {
          powerSaveBlocker.stop(powerSaveBlockerId);
        } catch (e) {
          // Ignore errors when stopping
        }
      }

      // Start fresh
      powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      console.log('Power save blocker started:', powerSaveBlockerId);
      return { success: true, id: powerSaveBlockerId };
    } else {
      // Already running
      console.log('Power save blocker already active:', powerSaveBlockerId);
      return { success: true, id: powerSaveBlockerId }; // Return success, not failure!
    }
  } catch (error) {
    console.error('Error starting power save blocker:', error);
    powerSaveBlockerId = null;
    return { success: false, error: error.message };
  }
});

ipcMain.handle('stop-power-save-blocker', async (event) => {
  assertTrustedIpcSender(event);
  try {
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      console.log('Power save blocker stopped:', powerSaveBlockerId);
      powerSaveBlockerId = null;
      return { success: true };
    } else {
      console.log('No active power save blocker to stop');
      powerSaveBlockerId = null; // Reset state
      return { success: true }; // Return success, not failure!
    }
  } catch (error) {
    console.error('Error stopping power save blocker:', error);
    powerSaveBlockerId = null;
    return { success: false, error: error.message };
  }
});

// --- Auto-Launch (Windows Startup) Handlers ---

// Get current auto-launch status
ipcMain.handle('get-auto-launch-status', async (event) => {
  assertTrustedIpcSender(event);
  try {
    const isEnabled = await getAutoLauncher().isEnabled();
    console.log('[auto-launch] Current status:', isEnabled);
    return { success: true, enabled: isEnabled };
  } catch (error) {
    console.error('[auto-launch] Error getting status:', error);
    return { success: false, error: error.message, enabled: false };
  }
});

// Enable auto-launch (add to Windows startup)
ipcMain.handle('enable-auto-launch', async (event) => {
  assertTrustedIpcSender(event);
  try {
    const isEnabled = await getAutoLauncher().isEnabled();
    if (!isEnabled) {
      await getAutoLauncher().enable();
      console.log('[auto-launch] Enabled - app will start with Windows');
    }
    return { success: true };
  } catch (error) {
    console.error('[auto-launch] Error enabling:', error);
    return { success: false, error: error.message };
  }
});

// Disable auto-launch (remove from Windows startup)
ipcMain.handle('disable-auto-launch', async (event) => {
  assertTrustedIpcSender(event);
  try {
    const isEnabled = await getAutoLauncher().isEnabled();
    if (isEnabled) {
      await getAutoLauncher().disable();
      console.log('[auto-launch] Disabled - app will not start with Windows');
    }
    return { success: true };
  } catch (error) {
    console.error('[auto-launch] Error disabling:', error);
    return { success: false, error: error.message };
  }
});

// Toggle auto-launch
ipcMain.handle('toggle-auto-launch', async (event, enable) => {
  assertTrustedIpcSender(event);
  try {
    if (enable) {
      await getAutoLauncher().enable();
      console.log('[auto-launch] Enabled via toggle');
    } else {
      await getAutoLauncher().disable();
      console.log('[auto-launch] Disabled via toggle');
    }
    return { success: true, enabled: enable };
  } catch (error) {
    console.error('[auto-launch] Error toggling:', error);
    return { success: false, error: error.message };
  }
});

// ==================== FIREWALL RULE (EXPLICIT USER OPT-IN) ====================

ipcMain.handle('get-firewall-rule-status', async (event) => {
  assertTrustedIpcSender(event);
  if (os.platform() !== 'win32') return { exists: false, platform: os.platform() };

  const ruleName = 'GetVideosLocally-Server-Access';
  const checkCmd = `netsh advfirewall firewall show rule name="${ruleName}"`;

  return new Promise((resolve) => {
    exec(checkCmd, { windowsHide: true }, (error, stdout) => {
      resolve({ exists: !error && stdout.includes(ruleName) });
    });
  });
});

ipcMain.handle('enable-firewall-rule', async (event) => {
  assertTrustedIpcSender(event);
  if (os.platform() !== 'win32') return { success: false, error: tr('Only supported on Windows') };

  const ruleName = 'GetVideosLocally-Server-Access';
  const appPath = app.getPath('exe');

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: [mainT('Allow'), mainT('Cancel')], // index 0 = allow; keep the order
    defaultId: 1,
    cancelId: 1,
    title: mainT('Firewall Access'),
    message: mainT('Allow GetVideosLocally through Windows Firewall?'),
    detail: [
      mainT('This adds an inbound rule so other devices on your local network can connect to GetVideosLocally for LAN access.'),
      mainT('Application: {path}', { path: appPath }),
      mainT('You can remove this rule at any time from Settings or Windows Firewall.'),
    ].join('\n\n')
  });

  if (response !== 0) {
    return { success: false, userDenied: true };
  }

  const addCmd = `netsh advfirewall firewall add rule name="${ruleName}" dir=in action=allow program="${appPath}" enable=yes profile=any`;

  return new Promise((resolve) => {
    exec(addCmd, { windowsHide: true }, (error) => {
      if (error) {
        console.error('[Firewall] Failed to add rule:', error.message);
        resolve({ success: false, error: error.message });
      } else {
        console.log('[Firewall] Rule added successfully');
        resolve({ success: true });
      }
    });
  });
});

ipcMain.handle('disable-firewall-rule', async (event) => {
  assertTrustedIpcSender(event);
  if (os.platform() !== 'win32') return { success: false, error: tr('Only supported on Windows') };

  const ruleName = 'GetVideosLocally-Server-Access';
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: [mainT('Remove'), mainT('Cancel')], // index 0 = remove; keep the order
    defaultId: 1,
    cancelId: 1,
    title: mainT('Firewall Access'),
    message: mainT('Remove the GetVideosLocally firewall rule?'),
    detail: mainT('This removes the inbound Windows Firewall rule used for LAN access.')
  });

  if (response !== 0) {
    return { success: false, userDenied: true };
  }

  const deleteCmd = `netsh advfirewall firewall delete rule name="${ruleName}"`;

  return new Promise((resolve) => {
    exec(deleteCmd, { windowsHide: true }, (error) => {
      if (error) {
        console.error('[Firewall] Failed to remove rule:', error.message);
        resolve({ success: false, error: error.message });
      } else {
        console.log('[Firewall] Rule removed successfully');
        resolve({ success: true });
      }
    });
  });
});

// ==================== DOWNLOAD COUNT TRACKING ====================
// Update active download count (called from renderer)
ipcMain.handle('update-download-count', async (event, count) => {
  assertTrustedIpcSender(event);
  activeDownloadCount = count;
  console.log(`[Downloads] Active download count: ${activeDownloadCount}`);

  // Update tray menu if tray exists
  updateTrayMenu();

  // If downloads finished and window is hidden, show notification
  // If downloads finished and window is hidden
  if (count === 0 && tray && mainWindow && !mainWindow.isVisible()) {
    // 1. Stop Power Save Blocker (downloads done)
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      console.log(`[PowerSave] Downloads complete. Blocker stopped (ID: ${powerSaveBlockerId})`);
      // Don't nullify ID yet, allows restart reuse logic or just keeping track
    }

    // 2. Show Notification (Tray Balloon)
    tray.displayBalloon({
      iconType: 'info',
      title: 'GetVideosLocally',
      content: mainT('All downloads have finished successfully!')
    });

    // CRITICAL: Do NOT show or focus window. 
    // Do NOT destroy tray.
    // User stays in tray until they choose to open.
  }

  return { success: true };
});

// Get current download count
ipcMain.handle('get-download-count', async (event) => {
  assertTrustedIpcSender(event);
  return activeDownloadCount;
});

ipcMain.handle('get-server-token', async (event) => {
  assertTrustedIpcSender(event);
  return serverToken;
});

// Handle Custom Close Confirmation Action
ipcMain.on('close-action-response', (event, action) => {
  try { assertTrustedIpcSender(event); } catch (_) { return; }
  if (action === 'exit') {
    isQuitting = true;
    app.quit();
  } else if (action === 'minimize-to-tray') {
    createTrayIcon();
    if (mainWindow) mainWindow.hide();

    // Explicitly enforce power save blocker when hidden to prevent OS suspension
    if (!powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      console.log(`[PowerSave] Enforced blocker for background mode (ID: ${powerSaveBlockerId})`);
    }
  }
  // If 'cancel', just do nothing (window stays open)
});
