const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  // "win32", "linux" or "darwin": lets the window hide Windows-only settings.
  platform: process.platform,
  openFolderDialog: async () => {
    return await ipcRenderer.invoke("dialog:openFolder");
  },
  getDefaultDownloadFolder: async () => {
    return await ipcRenderer.invoke("getDefaultDownloadFolder");
  },
  openPathInExplorer: async (rootPath, folderPath) => {
    return await ipcRenderer.invoke("openPathInExplorer", rootPath, folderPath);
  },
  openMediaFile: async (rootPath, filePath) => {
    return await ipcRenderer.invoke("open-media-file", rootPath, filePath);
  },
  readClipboardText: async () => {
    return await ipcRenderer.invoke("readClipboardText");
  },
  writeClipboardText: async (text) => {
    return await ipcRenderer.invoke("writeClipboardText", text);
  },
  getPath: (name) => ipcRenderer.invoke("getPath", name),
  flushStorageData: () => ipcRenderer.invoke("flush-storage-data"),
  readSettingsBackup: () => ipcRenderer.sendSync("settings-backup:read"),
  writeSettingsBackup: (snapshot) => ipcRenderer.invoke("settings-backup:write", snapshot),
  getAppInfo: () => ipcRenderer.invoke("app-info"),
  checkForAppUpdate: (options) => ipcRenderer.invoke("app-update:check", { beta: options?.beta === true }),
  getAppUpdateState: () => ipcRenderer.invoke("app-update:state"),
  installAppUpdate: () => ipcRenderer.invoke("app-update:install"),
  onAppUpdateStatus: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("app-update-status", listener);
    return () => ipcRenderer.removeListener("app-update-status", listener);
  },
  getUserDataPath: async () => {
    return await ipcRenderer.invoke("get-userdata-path");
  },
  saveCookiesTxt: async (content) => {
    return await ipcRenderer.invoke("save-cookies-txt", content);
  },
  getCookiesTxt: async () => {
    return await ipcRenderer.invoke("get-cookies-txt");
  },
  listCookieSites: async () => {
    return await ipcRenderer.invoke("list-cookie-sites");
  },
  removeCookieSite: async (siteId) => {
    return await ipcRenderer.invoke("remove-cookie-site", siteId);
  },
  openCookiesHelper: async () => {
    return await ipcRenderer.invoke("open-cookies-helper");
  },
  // Opens the page in a separate window so the user can pass the site's own
  // check; resolves when that window closes.
  openVerificationWindow: async (url) => {
    return await ipcRenderer.invoke("open-verification-window", url);
  },
  listDownloadFolder: async (folderPath) => {
    return await ipcRenderer.invoke("list-download-folder", folderPath);
  },
  getDirname: async (filePath) => {
    return await ipcRenderer.invoke("get-dirname", filePath);
  },
  normalizePath: async (filePath) => {
    return await ipcRenderer.invoke("normalize-path", filePath);
  },
  deleteFile: async (rootPath, filePath) => {
    return await ipcRenderer.invoke("delete-file", rootPath, filePath);
  },
  deleteFolder: async (rootPath, folderPath) => {
    return await ipcRenderer.invoke("delete-folder", rootPath, folderPath);
  },
  resolvePath: async (downloadFolder, relativePath) => {
    return await ipcRenderer.invoke(
      "resolve-path",
      downloadFolder,
      relativePath,
    );
  },
  pathExists: async (filePath) => {
    return await ipcRenderer.invoke("path-exists", filePath);
  },
  testFolderAccess: async (folderPath) => {
    return await ipcRenderer.invoke("test-folder-access", folderPath);
  },
  startPowerSaveBlocker: async () => {
    return await ipcRenderer.invoke("start-power-save-blocker");
  },
  stopPowerSaveBlocker: async () => {
    return await ipcRenderer.invoke("stop-power-save-blocker");
  },
  closeWindow: async () => {
    return await ipcRenderer.invoke("close-cookie-window");
  },
  // Auto-launch (Windows Startup) APIs
  getAutoLaunchStatus: async () => {
    return await ipcRenderer.invoke("get-auto-launch-status");
  },
  enableAutoLaunch: async () => {
    return await ipcRenderer.invoke("enable-auto-launch");
  },
  disableAutoLaunch: async () => {
    return await ipcRenderer.invoke("disable-auto-launch");
  },
  toggleAutoLaunch: async (enable) => {
    return await ipcRenderer.invoke("toggle-auto-launch", enable);
  },
  getFirewallAccessStatus: async () => {
    return await ipcRenderer.invoke("get-firewall-rule-status");
  },
  enableFirewallAccess: async () => {
    return await ipcRenderer.invoke("enable-firewall-rule");
  },
  disableFirewallAccess: async () => {
    return await ipcRenderer.invoke("disable-firewall-rule");
  },
  // Download count tracking for tray/close confirmation
  updateDownloadCount: async (count) => {
    return await ipcRenderer.invoke("update-download-count", count);
  },
  getDownloadCount: async () => {
    return await ipcRenderer.invoke("get-download-count");
  },
  // Links sent from the browser extension or a getvideoslocally:// link.
  // Returns the links that arrived before the listener was set.
  onExternalLink: (callback) => {
    ipcRenderer.on("external-link", (_, link) => callback(link));
    return ipcRenderer.invoke("take-external-links");
  },
  showMainWindow: () => ipcRenderer.invoke("show-main-window"),
  listExtensionPairings: () => ipcRenderer.invoke("list-extension-pairings"),
  removeExtensionPairing: (id) => ipcRenderer.invoke("remove-extension-pairing", id),
  onExtensionPairingsChanged: (callback) =>
    ipcRenderer.on("extension-pairings-changed", (_event, detail) => callback(detail || {})),
  onExtensionConnectRequest: (callback) =>
    ipcRenderer.on("extension-connect-request", (_event, request) => callback(request)),
  onExtensionConnectCancel: (callback) =>
    ipcRenderer.on("extension-connect-cancel", (_event, request) => callback(request)),
  answerExtensionConnect: (requestId, accepted) => ipcRenderer.invoke("answer-extension-connect", requestId, accepted),
  getExtensionInstallInfo: () => ipcRenderer.invoke("extension-install-info"),
  openBrowserExtensionsPage: (browserId) => ipcRenderer.invoke("open-browser-extensions-page", browserId),
  revealExtensionFolder: () => ipcRenderer.invoke("reveal-extension-folder"),
  openExtensionStore: (browserId) => ipcRenderer.invoke("open-extension-store", browserId),
  openPageInBrowser: (browserId, url) => ipcRenderer.invoke("open-page-in-browser", browserId, url),
  openExtensionGuide: () => ipcRenderer.invoke("open-extension-guide"),
  onOpenExtensionGuide: (callback) => ipcRenderer.on("open-extension-guide", () => callback()),
  // Close confirmation UI
  onShowCloseConfirmation: (callback) =>
    ipcRenderer.on("show-close-confirmation", (_, count) => callback(count)),
  sendCloseAction: (action) =>
    ipcRenderer.send("close-action-response", action),
  // Server authentication token for local API access
  getServerToken: async () => {
    return await ipcRenderer.invoke("get-server-token");
  },
  // Tell the main process the resolved UI language (e.g. "de") so the tray
  // menu and native dialogs follow it.
  setUiLanguage: (code) => ipcRenderer.send("ui-language:set", String(code || "")),
  // Window frame: the compact top bar with the app's own window buttons in it,
  // or the standard Windows title bar. `compactTitleBar` is known before the
  // page draws, so the buttons never pop in late.
  compactTitleBar: process.argv.includes("--gvl-compact-titlebar"),
  getWindowChrome: () => ipcRenderer.invoke("window-chrome:state"),
  setNativeTitleBar: (value) => ipcRenderer.invoke("window-chrome:set-native", value === true),
  // action: "minimize", "toggle-maximize" or "close".
  windowControl: (action) => ipcRenderer.send("window-chrome:control", String(action || "")),
  onWindowMaximized: (callback) =>
    ipcRenderer.on("window-chrome:maximized", (_event, maximized) => callback(maximized === true)),
  restartApp: () => ipcRenderer.invoke("window-chrome:restart"),
});
