// script.js - Frontend logic for GetVideosLocally

// Saved preferences are mirrored to a file in AppData. If this window starts
// with empty storage (for example the app had to use a different local port),
// put them back before anything reads them.
const SETTINGS_BACKUP_KEYS = ['ytdUserSettings', 'downloadFolder', 'ytdTutorialCompleted', 'gvl_lastSeenVersion'];
(function restoreSettingsBackup() {
    try {
        if (localStorage.getItem('ytdUserSettings') !== null) return;
        const snapshot = window.electronAPI?.readSettingsBackup?.();
        if (!snapshot || typeof snapshot !== 'object') return;
        for (const key of SETTINGS_BACKUP_KEYS) {
            if (typeof snapshot[key] === 'string' && localStorage.getItem(key) === null) {
                localStorage.setItem(key, snapshot[key]);
            }
        }
    } catch (error) {
        console.warn('Unable to restore saved settings backup:', error);
    }
})();

// Move these to global scope (before DOMContentLoaded)
let ws;
let clientId = localStorage.getItem('ytdClientId');
let activeDownloader = localStorage.getItem('activeDownloader') || 'youtube';
if (!['youtube', 'history'].includes(activeDownloader)) {
    activeDownloader = 'youtube';
    localStorage.setItem('activeDownloader', activeDownloader);
}
let userSettings;
let downloadItemsState;
let isPowerSaveBlockerActive = false;
// Written by versions up to 3.2.13, which showed the support popup once per release.
const SUPPORT_POPUP_LAST_VERSION_KEY = 'gvl_supportPopupLastShownVersion';
// Lets the finished download be seen before the popup opens over it.
const SUPPORT_POPUP_DELAY_MS = 1500;
const SUPPORT_POPUP_RETRY_MS = 3000;
const SUPPORT_COUNT_UP_MS = 900;
const SUPPORT_DONATION_URL = 'https://donate.stripe.com/6oU00i73R6eh2yc0oU5AQ00?client_reference_id=gvl-app';
const LOCAL_THUMBNAIL_PLACEHOLDER = '/assets/thumbnail-placeholder.svg';
const SETUP_HEALTH_RUN_KEY = 'gvlSetupHealthHasRun';
const HTML_ESCAPE_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
};

function escapeHtml(rawValue) {
    return String(rawValue ?? '').replace(/[&<>"']/g, char => HTML_ESCAPE_MAP[char]);
}

// Server payloads carry the English text plus an optional translation key.
// t() of an unknown English string returns it unchanged, so raw tool errors
// (yt-dlp, ffmpeg) still show as they came.
function serverText(data, fallback) {
    if (data && data.messageKey) return t(data.messageKey, data.messageVars);
    if (data && data.message) return t(data.message);
    return fallback ?? '';
}

// "Sponsor segments" setting: keep (default), mark as chapters, or cut out.
function normalizeSponsorBlockMode(value) {
    return ['keep', 'mark', 'remove'].includes(value) ? value : 'keep';
}

function serverError(data, fallback) {
    if (data && data.errorKey) return t(data.errorKey, data.errorVars);
    if (data && data.error) return t(String(data.error));
    return fallback ?? '';
}

// Same for a 'reason' field (uiMessage(key, vars, 'reason') on the server).
function serverReason(data, fallback) {
    if (data && data.reasonKey) return t(data.reasonKey, data.reasonVars);
    if (data && data.reason) return t(String(data.reason));
    return fallback ?? '';
}

function normalizeDownloadFolderPath(folderPath) {
    return typeof folderPath === 'string' ? folderPath.trim() : '';
}

function getPersistedDownloadFolder() {
    const settingsFolder = normalizeDownloadFolderPath(userSettings?.downloadFolder);
    if (settingsFolder) return settingsFolder;

    try {
        const storedSettings = JSON.parse(localStorage.getItem('ytdUserSettings') || '{}');
        const storedSettingsFolder = normalizeDownloadFolderPath(storedSettings.downloadFolder);
        if (storedSettingsFolder) return storedSettingsFolder;
    } catch (error) {
        console.warn('Unable to read the saved download folder from Settings:', error);
    }

    return normalizeDownloadFolderPath(localStorage.getItem('downloadFolder'));
}

// Settings live in localStorage, which Chromium writes to disk lazily. Ask the
// desktop shell to flush shortly after any change so a crash, a forced close
// during an update or a Windows shutdown cannot roll preferences back.
let settingsFlushTimer = null;
function flushSettingsToDisk() {
    if (!window.electronAPI || typeof window.electronAPI.flushStorageData !== 'function') return;
    clearTimeout(settingsFlushTimer);
    settingsFlushTimer = setTimeout(() => {
        window.electronAPI.flushStorageData().catch(() => {});
        if (typeof window.electronAPI.writeSettingsBackup === 'function') {
            const snapshot = {};
            for (const key of SETTINGS_BACKUP_KEYS) {
                const value = localStorage.getItem(key);
                if (value !== null) snapshot[key] = value;
            }
            window.electronAPI.writeSettingsBackup(snapshot).catch(() => {});
        }
    }, 250);
}

function saveUserSettingsToStorage(settings = userSettings) {
    localStorage.setItem('ytdUserSettings', JSON.stringify(settings));
    flushSettingsToDisk();
    window.dispatchEvent(new Event('gvl:settings-saved'));
}

// Anonymous usage statistics. The backend owns the install ID and queue and
// stays off until this window turns it on. The on/off rules (on by default,
// switched off only in Settings) are in public/usage-stats-consent.js.
async function setUsageStatsOnServer(enabled) {
    try {
        const response = await window.localApiAuth.authorizedFetch('/api/usage-stats', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: enabled === true })
        });
        return response.ok;
    } catch (_) {
        return false;
    }
}

// Tells the statistics service what happened to the support popup: 'shown',
// 'donate' or 'dismissed'. It is dropped there while statistics are off.
function reportSupportPrompt(action, supportPrompt) {
    window.localApiAuth.authorizedFetch('/api/usage-stats/support-prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, completed: supportPrompt.completed, timesShown: supportPrompt.timesShown })
    }).catch(() => {});
}

// Every request about statistics goes through this queue, so the backend gets
// the user's answers in order and status checks cannot overtake them.
const usageStatsSender = window.usageStatsConsent.createChoiceSender(
    snapshot => setUsageStatsOnServer(snapshot.usageStats)
);

function usageStatsSnapshot(settings) {
    return {
        usageStats: settings?.usageStats === true,
        errorTelemetry: settings?.errorTelemetry === true,
        usageStatsDecided: settings?.usageStatsDecided === true
    };
}

function showUsageStatsSetting() {
    const enabled = userSettings?.usageStats === true;
    const usageStatsCheckbox = document.getElementById('usageStats');
    if (usageStatsCheckbox) usageStatsCheckbox.checked = enabled;
    const errorTelemetry = window.GetVideosLocallyTelemetry;
    if (errorTelemetry && errorTelemetry.enabled !== enabled) {
        if (enabled) errorTelemetry.enable();
        else errorTelemetry.disable();
    }
}

// Sends the answer already saved in userSettings. If the backend could not
// apply it, the previous answer is restored and the user is told. Resolves to
// false in that case.
async function sendUsageStatsChoice(previous) {
    const restore = await usageStatsSender.send(usageStatsSnapshot(userSettings), previous);
    if (!restore) return true;
    userSettings = { ...userSettings, ...restore };
    window.userSettings = userSettings;
    saveUserSettingsToStorage();
    showUsageStatsSetting();
    window.dispatchEvent(new Event('gvl:usage-stats-not-applied'));
    return false;
}

// Saves the user's answer (setup guide or Settings) and tells the backend.
function applyUsageStatsChoice(enabled) {
    const previous = usageStatsSnapshot(userSettings);
    userSettings = window.usageStatsConsent.withUsageStatsChoice(userSettings, enabled === true);
    window.userSettings = userSettings;
    saveUserSettingsToStorage();
    showUsageStatsSetting();
    return sendUsageStatsChoice(previous);
}

// Installs updated from 3.3.0 or earlier, when statistics were off by default,
// are switched on once. The "What's new" window says so in small print.
function switchOnUsageStatsAfterUpdate() {
    if (!window.usageStatsConsent.needsSwitchOnAfterUpdate(localStorage, userSettings)) return;
    void applyUsageStatsChoice(true);
}

// Small print shown while statistics are on: in the setup guide's first step
// and in the "What's new" window. The switch itself is only in Settings.
function usageStatsFinePrint() {
    return t('Anonymous usage statistics are on: the app version and whether downloads worked, never file names or links. Your IP address is not stored. You can turn this off in Settings.');
}

function persistDownloadFolderPath(folderPath) {
    const normalizedFolderPath = normalizeDownloadFolderPath(folderPath);
    userSettings = {
        ...(userSettings || {}),
        downloadFolder: normalizedFolderPath
    };

    saveUserSettingsToStorage();
    if (normalizedFolderPath) {
        localStorage.setItem('downloadFolder', normalizedFolderPath);
    } else {
        localStorage.removeItem('downloadFolder');
    }
    window.userSettings = userSettings;

    const settingsFolderInput = document.getElementById('downloadFolder');
    if (settingsFolderInput) settingsFolderInput.value = normalizedFolderPath;

    return normalizedFolderPath;
}

// Make WebSocket globally accessible
window.ws = ws;

document.addEventListener('DOMContentLoaded', () => {
    // Initialize variables
    if (!clientId) {
        clientId = `client_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        localStorage.setItem('ytdClientId', clientId);
    }
    userSettings = loadSettings();
    // Tell the desktop shell which language the window uses (tray menu, dialogs).
    window.electronAPI?.setUiLanguage?.(t.lang);
    downloadItemsState = new Map(); // To store item details and manage them
    const downloadDismissals = window.createDownloadDismissals({
        storage: localStorage,
        clientId,
        removeRemote: async (itemId) => {
            const response = await window.localApiAuth.authorizedFetch(`/download-items/${encodeURIComponent(itemId)}?clientId=${encodeURIComponent(clientId)}`, { method: 'DELETE' });
            if (!response.ok) throw new Error(`Removal failed with ${response.status}`);
        }
    });
    // When to ask is decided in public/support-prompt.js: after the third finished download,
    // then after a wait that grows with every "Maybe later", up to once a month.
    let finishedBeforeCounting = 0;
    try {
        finishedBeforeCounting = JSON.parse(localStorage.getItem('ytdHistory') || '[]').length || 0;
    } catch (_) {
        finishedBeforeCounting = 0;
    }
    const supportPrompt = window.createSupportPrompt({
        storage: localStorage,
        legacyShown: localStorage.getItem(SUPPORT_POPUP_LAST_VERSION_KEY) !== null,
        knownCompleted: finishedBeforeCounting
    });
    let supportPopupTimer = null;
    // Set by a finished download, so that coming back to the window can ask as well.
    let supportPopupWaiting = false;
    // True while the support popup is on screen.
    let supportPopupOpen = false;
    const dismissedDownloadItems = downloadDismissals.dismissed;
    let removalRetryTimer;
    window.__GVL_ACTIVE_DOWNLOAD_COUNT = 0;

    // Initialize error telemetry (opt-in, privacy-respectful)
    (function () {
        const telemetry = {
            enabled: false,
            anonymousId: (() => {
                const key = 'simplyytd_anonymous_id';
                let id = localStorage.getItem(key);
                if (!id) {
                    id = `anon_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
                    localStorage.setItem(key, id);
                }
                return id;
            })(),
            errorQueue: [],
            maxQueueSize: 100,

            enable() {
                this.enabled = true;
                this.setupErrorHandlers();
                console.log('✅ Error telemetry enabled (opt-in)');
            },

            disable() {
                this.enabled = false;
            },

            setupErrorHandlers() {
                window.addEventListener('error', (event) => {
                    if (!this.enabled) return;
                    this.captureError({
                        message: (event.message || '').substring(0, 200),
                        filename: event.filename ? event.filename.split(/[\\/]/).pop() : undefined,
                        lineno: event.lineno,
                        type: 'unhandled_error'
                    });
                });

                window.addEventListener('unhandledrejection', (event) => {
                    if (!this.enabled) return;
                    this.captureError({
                        message: (event.reason?.message || String(event.reason)).substring(0, 200),
                        type: 'unhandled_promise_rejection'
                    });
                });
            },

            captureError(errorInfo) {
                if (!this.enabled) return;
                const telemetryData = {
                    anonymousId: this.anonymousId,
                    timestamp: new Date().toISOString(),
                    error: errorInfo
                };
                this.errorQueue.push(telemetryData);
                if (this.errorQueue.length > this.maxQueueSize) {
                    this.errorQueue.shift();
                }
                // Note: Actual sending would require a configured endpoint
                // For now, errors are queued but not sent unless endpoint is configured
            }
        };

        window.GetVideosLocallyTelemetry = telemetry;
        if (userSettings.errorTelemetry) {
            telemetry.enable();
        }
    })();

    // Local-only record of UI errors for the diagnostics bundle. Never sent
    // anywhere unless the user generates and shares a bundle.
    const diagnosticsErrorLog = [];
    function recordDiagnosticsError(type, message, source) {
        diagnosticsErrorLog.push({
            time: new Date().toISOString(),
            type,
            message: String(message || '').substring(0, 500),
            source,
        });
        if (diagnosticsErrorLog.length > 50) diagnosticsErrorLog.shift();
    }
    window.addEventListener('error', (event) => {
        const file = event.filename ? event.filename.split(/[\\/]/).pop() : '';
        recordDiagnosticsError('error', event.error?.stack || event.message,
            file ? `${file}:${event.lineno}:${event.colno}` : undefined);
    });
    window.addEventListener('unhandledrejection', (event) => {
        recordDiagnosticsError('unhandledrejection', event.reason?.stack || event.reason?.message || String(event.reason));
    });

    // Make userSettings globally accessible
    window.userSettings = userSettings;
    window.managePowerSaveBlocker = managePowerSaveBlocker;
    window.isPowerSaveBlockerActive = isPowerSaveBlockerActive;

    // DOM Elements - These might not all exist on every page
    const youtubeUrlInput = document.getElementById('youtubeUrl');
    const formatSelect = document.getElementById('format');
    const qualitySelect = document.getElementById('quality'); // For YouTube
    const playlistOptionsDiv = document.getElementById('playlistOptions');
    const playlistActionSelect = document.getElementById('playlistAction');
    const playlistConcurrencySelect = document.getElementById('concurrency');
    const advancedDownloadOptions = document.getElementById('advancedDownloadOptions');
    const hdrModeOverrideSelect = document.getElementById('hdrModeOverride');
    const scheduleDownloadToggle = document.getElementById('scheduleDownloadToggle');
    const scheduleDownloadAt = document.getElementById('scheduleDownloadAt');
    const followOptionsGroup = document.getElementById('followOptionsGroup');
    const playlistActionFollowOption = document.getElementById('playlistActionFollow');
    const followDownloadLatestSelect = document.getElementById('followDownloadLatest');
    const followCheckEverySelect = document.getElementById('followCheckEvery');
    const followIncludeShorts = document.getElementById('followIncludeShorts');
    const followShortsLabel = document.getElementById('followShortsLabel');
    const followingPanel = document.getElementById('followingPanel');
    const followingList = document.getElementById('followingList');
    const followingToggle = document.getElementById('followingToggle');
    const startYoutubeDownloadBtn = document.getElementById('startYoutubeDownloadBtn');
    const youtubeStatusDiv = document.getElementById('status');
    const failureHelpPanel = document.getElementById('failureHelpPanel');
    const failureHelpTitle = document.getElementById('failureHelpTitle');
    const failureHelpEyebrow = document.getElementById('failureHelpEyebrow');
    const failureHelpDescription = document.getElementById('failureHelpDescription');
    const failureHelpSteps = document.getElementById('failureHelpSteps');
    const failureHelpActions = document.getElementById('failureHelpActions');
    const failureHelpPrimaryBtn = document.getElementById('failureHelpPrimaryBtn');
    const failureHelpLink = document.getElementById('failureHelpLink');
    document.getElementById('aboutHelpLink').href = window.failureHelp.helpUrl('', t.lang);
    const dismissFailureHelpBtn = document.getElementById('dismissFailureHelpBtn');
    const youtubeDownloadLinksArea = document.getElementById('downloadLinksArea');
    const emptyDownloadState = document.getElementById('emptyDownloadState');
    const clearYoutubeDownloadsBtn = document.getElementById('clearYoutubeDownloadsBtn');

    if (emptyDownloadState) emptyDownloadState.style.display = 'flex';
    if (clearYoutubeDownloadsBtn) clearYoutubeDownloadsBtn.style.display = 'none';
    const networkBanner = document.getElementById('networkBanner');
    const appLiveRegion = document.getElementById('appLiveRegion');

    const youtubeTab = document.getElementById('youtubeTab');
    const contactUsTab = document.querySelector('nav.main-nav a[href="contact.html"]');
    const historyTab = document.getElementById('historyTab');

    const settingsBtn = document.getElementById('settingsBtn');
    const settingsModal = document.getElementById('settingsModal');
    const closeSettingsBtn = document.getElementById('closeSettingsBtn');
    const saveSettingsBtn = document.getElementById('saveSettingsBtn');
    const setupHealthSection = document.getElementById('setupHealthSection');
    const setupHealthSummary = document.getElementById('setupHealthSummary');
    const setupHealthTimestamp = document.getElementById('setupHealthTimestamp');
    const setupHealthList = document.getElementById('setupHealthList');
    const runHealthCheckBtn = document.getElementById('runHealthCheckBtn');
    const toggleHealthCheckBtn = document.getElementById('toggleHealthCheckBtn');
    const supportModal = document.getElementById('supportModal');
    const closeSupportModalBtn = document.getElementById('closeSupportModalBtn');
    const supportModalDonateBtn = document.getElementById('supportModalDonateBtn');
    const supportModalDismissBtn = document.getElementById('supportModalDismissBtn');
    const supportModalCount = document.getElementById('supportModalCount');
    const supportModalLinuxStatus = document.getElementById('supportModalLinuxStatus');
    const playlistSelectionModal = document.getElementById('playlistSelectionModal');
    const closePlaylistSelectionBtn = document.getElementById('closePlaylistSelectionBtn');
    const playlistSelectionSummary = document.getElementById('playlistSelectionSummary');
    const playlistSelectionList = document.getElementById('playlistSelectionList');
    const playlistSelectAllBtn = document.getElementById('playlistSelectAllBtn');
    const playlistSelectionCount = document.getElementById('playlistSelectionCount');
    const confirmPlaylistSelectionBtn = document.getElementById('confirmPlaylistSelectionBtn');
    const cancelPlaylistSelectionBtn = document.getElementById('cancelPlaylistSelectionBtn');

    const maxSpeedInput = document.getElementById('maxSpeed');
    const numerateFilesCheckbox = document.getElementById('numerateFiles');
    const skipDuplicatesCheckbox = document.getElementById('skipDuplicates');
    const rememberDownloadChoicesCheckbox = document.getElementById('rememberDownloadChoices');
    const removeCompletedCheckbox = document.getElementById('removeCompleted');
    const notificationSoundCheckbox = document.getElementById('notificationSound');
    const notificationPopupCheckbox = document.getElementById('notificationPopup');
    const keepPcAwakeCheckbox = document.getElementById('keepPcAwake');
    const preferHdrCheckbox = document.getElementById('preferHdr');
    const subtitleModeSelect = document.getElementById('subtitleMode');
    const sponsorBlockModeSelect = document.getElementById('sponsorBlockMode');
    const subtitleLanguagesInput = document.getElementById('subtitleLanguages');
    const includeAutoCaptionsCheckbox = document.getElementById('includeAutoCaptions');
    const speedUnitDisplaySelect = document.getElementById('speedUnitDisplay');
    const resetSpeedBtn = document.getElementById('resetSpeedBtn');
    const downloadFolderInput = document.getElementById('downloadFolder');
    const chooseFolderBtn = document.getElementById('chooseFolderBtn');
    const defaultFolderBtn = document.getElementById('defaultFolderBtn');
    const openFolderBtn = document.getElementById('openFolderBtn');
    const skipDeleteConfirmationCheckbox = document.getElementById('skipDeleteConfirmation');
    const themePresetSelect = document.getElementById('themePreset');

    const completionSound = document.getElementById('completionSound');

    const pasteYoutubeUrlBtn = document.getElementById('pasteYoutubeUrlBtn');
    let failureHelpActionHandler = null;
    let latestSetupHealthResult = null;
    let lastRateLimitNoticeAt = 0;
    const previewInfoCache = new Map();
    const pendingPreviewRequests = new Map();
    const PREVIEW_INFO_CACHE_TTL = 5 * 60 * 1000;
    let pendingPlaylistSelectionRequest = null;

    const importCookiesBtn = document.getElementById('importCookiesBtn');
    if (importCookiesBtn) {
        importCookiesBtn.onclick = () => {
            if (window.electronAPI && window.electronAPI.openCookiesHelper) {
                window.electronAPI.openCookiesHelper();
            } else {
                window.open('public/cookies.html', 'ImportCookies', 'width=600,height=500');
            }
        };
    }

    function getDownloadFolder() {
        return getPersistedDownloadFolder();
    }

    function setElementHiddenState(element, hidden) {
        if (!element) return;
        element.classList.toggle('is-hidden-initial', hidden);
    }

    function setSetupHealthSectionVisibility(visible) {
        if (!setupHealthSection) return;
        setElementHiddenState(setupHealthSection, !visible);
        setupHealthSection.hidden = !visible;
        setupHealthSection.style.display = visible ? 'flex' : 'none';
        if (toggleHealthCheckBtn) {
            toggleHealthCheckBtn.checked = visible;
        }
    }

    function announceLiveMessage(message) {
        if (!appLiveRegion || !message) return;
        appLiveRegion.textContent = '';
        window.clearTimeout(announceLiveMessage._timer);
        announceLiveMessage._timer = window.setTimeout(() => {
            appLiveRegion.textContent = message;
        }, 20);
    }

    function makeElementKeyboardClickable(element, onActivate, label) {
        if (!element || typeof onActivate !== 'function') return;
        element.setAttribute('role', 'button');
        element.setAttribute('tabindex', '0');
        if (label) {
            element.setAttribute('aria-label', label);
        }
        element.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onActivate(event);
            }
        });
    }

    // Visual state, short label and icon for the status pill under Download Now.
    const STATUS_PILL_STATES = {
        success: { label: t('Ready'), icon: 'fa-check' },
        info: { label: t('Working'), icon: 'fa-arrow-down' },
        warning: { label: t('Heads up'), icon: 'fa-triangle-exclamation' },
        error: { label: t('Issue'), icon: 'fa-exclamation' },
        cancelled: { label: t('Cancelled'), icon: 'fa-xmark', state: 'error' },
        connecting: { label: t('Reconnecting'), icon: 'fa-tower-broadcast' },
        offline: { label: t('Offline'), icon: 'fa-plug-circle-xmark', state: 'error' },
        updating: { label: t('Updating'), icon: 'fa-arrows-rotate', state: 'info' }
    };

    // Messages sit on top of the connection state briefly, then the pill falls back to it.
    const STATUS_PILL_SHORT_MS = 4000;
    const STATUS_PILL_MAX_MS = 7000;
    let serverConnection = 'starting'; // 'starting' | 'ready' | 'reconnecting'
    let statusPillTimer = null;
    function getConnectionStatus() {
        if (serverConnection === 'starting') {
            return { message: t('Connecting to server'), type: 'connecting', label: t('Starting up'), wave: 'connecting' };
        }
        if (serverConnection === 'reconnecting') {
            return { message: t('Server disconnected'), type: 'connecting', label: t('Reconnecting'), wave: 'connecting' };
        }
        if (navigator.onLine === false) {
            return { message: t("You're offline. Reconnect to download"), type: 'offline', label: t('Offline'), wave: 'offline' };
        }
        return { message: t('Connected to server'), type: 'success', label: t('Ready'), wave: 'ready', idle: true };
    }

    function renderStatusPill(message, type, label, idle = false) {
        const statusDiv = youtubeStatusDiv;
        if (!statusDiv) return;
        const stateKey = STATUS_PILL_STATES[type] ? type : 'info';
        const config = STATUS_PILL_STATES[stateKey];
        const title = String(message || '').trim().replace(/([^.])\.$/, '$1');
        statusDiv.className = `status-pill is-${config.state || stateKey}${idle ? ' is-idle' : ''}`;
        statusDiv.dataset.connection = getConnectionStatus().wave;
        statusDiv.title = title;
        const icon = statusDiv.querySelector('.status-pill-icon i');
        const titleEl = statusDiv.querySelector('.status-pill-title');
        const labelEl = statusDiv.querySelector('.status-pill-label');
        if (icon) icon.className = `fas ${config.icon}`;
        if (titleEl) titleEl.textContent = title;
        if (labelEl) labelEl.textContent = label || config.label;
        // Restart the entrance animation for every new message.
        void statusDiv.offsetWidth;
        statusDiv.classList.add('is-entering');
    }

    function showConnectionStatus(options = {}) {
        window.clearTimeout(statusPillTimer);
        statusPillTimer = null;
        const status = getConnectionStatus();
        renderStatusPill(status.message, status.type, status.label, status.idle);
        if (options.announce) announceLiveMessage(status.message);
    }

    function setServerConnection(next) {
        if (serverConnection === next) return;
        serverConnection = next;
        // A running message finishes its time unless the connection just got worse.
        if (statusPillTimer && next === 'ready') {
            if (youtubeStatusDiv) youtubeStatusDiv.dataset.connection = getConnectionStatus().wave;
            return;
        }
        showConnectionStatus({ announce: true });
    }

    function showStatus(message, downloaderSource, type = 'info', label) {
        void downloaderSource;
        renderStatusPill(message, type, label);
        window.clearTimeout(statusPillTimer);
        const duration = type === 'success' || type === 'info' ? STATUS_PILL_SHORT_MS : STATUS_PILL_MAX_MS;
        statusPillTimer = window.setTimeout(() => showConnectionStatus(), duration);
        announceLiveMessage(message);
    }

    function updateNetworkUI(options = {}) {
        const isOffline = navigator.onLine === false;
        const shouldAnnounce = options.announce === true;

        if (networkBanner) {
            networkBanner.hidden = !isOffline;
        }

        if (startYoutubeDownloadBtn) {
            startYoutubeDownloadBtn.disabled = isOffline;
            startYoutubeDownloadBtn.setAttribute('aria-disabled', String(isOffline));
            startYoutubeDownloadBtn.title = isOffline
                ? t('Reconnect to start downloads')
                : t('Start download');
        }

        if (isOffline) {
            showConnectionStatus({ announce: shouldAnnounce });
            return;
        }

        if (shouldAnnounce) {
            showStatus(t('Connection restored. Downloads are available again.'), 'youtube', 'success', t('Back online'));
        }
    }

    function normalizePreviewUrl(url) {
        return typeof url === 'string' ? url.trim() : '';
    }

    function isPreviewableUrl(url) {
        return /^https?:\/\/.+/i.test(url);
    }

    function isLikelyPlaylistUrl(url) {
        return url.includes('list=') || url.includes('/playlist') || url.includes('/videos') || url.includes('/channel/') || url.includes('/user/')
            || window.subscriptionLinks?.followTarget(url)?.kind === 'channel';
    }

    // Several links pasted into the field at once are queued one by one.
    const { extractDownloadUrls, hasSeveralLinks, normalizeUrlFieldText, mergePastedLinks, batchPlaylistAction, browserPlaylistAction, isYouTubeListingPage, withBrowserLink, withoutStartedLinks } = window.downloadLinks;
    const batchLinksHint = document.getElementById('batchLinksHint');

    function getBatchUrls() {
        const urls = youtubeUrlInput ? extractDownloadUrls(youtubeUrlInput.value) : [];
        return urls.length > 1 ? urls : [];
    }

    function updateBatchLinksHint() {
        if (!batchLinksHint) return;
        const count = getBatchUrls().length;
        batchLinksHint.hidden = count === 0;
        batchLinksHint.textContent = count
            ? t.plural(count, '{count} link ready. Each one is added to the queue.', '{count} links ready. Each one is added to the queue.')
            : '';
    }

    // Under the link box: what is wrong with a link that cannot work, or the
    // sign-in steps when the site asked for one last time.
    const linkHint = document.getElementById('linkHint');
    const linkHintBtn = document.getElementById('linkHintBtn');

    function linkProblemText(problem) {
        if (problem.id === 'locked') return t('{site} locks its videos, so no app can save them. Try a link from another site.', { site: problem.site });
        if (problem.id === 'list') return t('That is a page with many videos. Open the one you want, then copy its link.');
        return t('Part of that link is missing. Copy the whole link from the top of your browser.');
    }

    function updateLinkHint() {
        if (!linkHint || !youtubeUrlInput) return;
        const url = youtubeUrlInput.value.trim();
        const problem = window.linkCheck.checkLink(url);
        const site = !problem && /^https?:\/\/\S+$/i.test(url) ? siteNameOf(url) : '';
        const signInFirst = Boolean(site) && site === localStorage.getItem(SIGN_IN_ASKED_KEY);
        linkHint.hidden = !problem && !signInFirst;
        linkHint.classList.toggle('is-problem', Boolean(problem));
        linkHintBtn.hidden = !signInFirst;
        linkHint.querySelector('span').textContent = problem ? linkProblemText(problem)
            : signInFirst ? t('{site} asked for a sign-in last time.', { site }) : '';
    }

    linkHintBtn?.addEventListener('click', () => void openSignInFix({ url: youtubeUrlInput.value.trim(), group: 'bot_check' }));

    function setUrlFieldText(text) {
        youtubeUrlInput.value = normalizeUrlFieldText(text);
        // The input event runs playlist detection and the batch hint.
        youtubeUrlInput.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function getCachedPreviewInfo(url) {
        const normalizedUrl = normalizePreviewUrl(url);
        const cachedEntry = previewInfoCache.get(normalizedUrl);
        if (!cachedEntry) {
            return null;
        }

        if (Date.now() - cachedEntry.timestamp >= PREVIEW_INFO_CACHE_TTL) {
            previewInfoCache.delete(normalizedUrl);
            return null;
        }

        return cachedEntry.data;
    }

    function setCachedPreviewInfo(url, previewInfo) {
        const normalizedUrl = normalizePreviewUrl(url);
        if (!normalizedUrl || !previewInfo) {
            return;
        }

        previewInfoCache.set(normalizedUrl, {
            data: previewInfo,
            timestamp: Date.now()
        });
    }

    function scheduleYoutubePreview(options = {}) {
        if (!youtubeUrlInput) {
            return;
        }

        const { immediate = false, showErrors = false, forceRefresh = false } = options;
        const normalizedUrl = normalizePreviewUrl(youtubeUrlInput.value);

        window.clearTimeout(scheduleYoutubePreview._timer);
        if (!normalizedUrl || getBatchUrls().length || !isPreviewableUrl(normalizedUrl) || isLikelyPlaylistUrl(normalizedUrl) || navigator.onLine === false) {
            return;
        }

        if (!forceRefresh && getCachedPreviewInfo(normalizedUrl)) {
            return;
        }

        const runPreviewFetch = () => {
            fetchVideoInfo(normalizedUrl, 'youtube', {
                showErrors,
                forceRefresh
            }).catch((error) => {
                console.warn('Preview fetch failed:', error);
            });
        };

        if (immediate) {
            runPreviewFetch();
            return;
        }

        scheduleYoutubePreview._timer = window.setTimeout(runPreviewFetch, 350);
    }

    function isPotentialRateLimitMessage(message) {
        const normalizedMessage = String(message || '').toLowerCase();
        return normalizedMessage.includes('rate limiting detected')
            || normalizedMessage.includes('rate-limited')
            || normalizedMessage.includes('too many requests')
            || normalizedMessage.includes('429');
    }

    function showPotentialRateLimitNotice(message) {
        const warningMessage = message || t('Potential rate limiting detected. The app is slowing requests to avoid restrictions. Wait a bit before retrying repeatedly.');
        showStatus(warningMessage, 'youtube', 'warning');

        const now = Date.now();
        if (now - lastRateLimitNoticeAt < 15000) {
            return;
        }

        lastRateLimitNoticeAt = now;
        showNotification(t('Potential rate limiting detected. Downloads may start more slowly for a short time.'), 'warning');
    }

    // `keepPending` leaves the form as it is: Settings is already open and may
    // hold changes that are not saved yet.
    function openSettingsWithSection(sectionElement, { keepPending = false } = {}) {
        if (!keepPending) populateSettingsModal();
        if (sectionElement) {
            activateSettingsTab(sectionElement.closest('[data-settings-panel]')?.dataset.settingsPanel);
        }
        if (sectionElement) {
            if (sectionElement === setupHealthSection) {
                setSetupHealthSectionVisibility(true);
            } else {
                setElementHiddenState(sectionElement, false);
            }
        }
        if (settingsModal) {
            openModalWithFocus(settingsModal, closeSettingsBtn || saveSettingsBtn);
        }
        if (sectionElement) {
            window.setTimeout(() => {
                sectionElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }, 60);
        }
    }

    // ===== LOGIN COOKIE HEALTH =====
    const cookiesStatusDesc = document.getElementById('cookiesStatusDesc');
    const COOKIE_WARNING_DISMISSED_KEY = 'gvl.cookieWarningDismissed';
    const COOKIE_DEFAULT_DESC = t('Import cookies to download age-restricted or members-only videos');
    let cookieHealth = null;
    let cookieHealthCheckedAt = 0;
    // The expiry warning on screen, so dismissing it never hides another one.
    let shownCookieWarningKey = '';

    function formatCookieDate(timestamp) {
        return t.formatDate(new Date(timestamp), { day: 'numeric', month: 'short', year: 'numeric' });
    }

    // How long until the login runs out: 'soon' (within the hour), hours or days.
    function getCookieCountdown(timestamp) {
        const hours = Math.round((timestamp - Date.now()) / 3600000);
        if (hours <= 1) return { unit: 'soon', count: 0 };
        if (hours < 36) return { unit: 'hours', count: hours };
        return { unit: 'days', count: Math.round(hours / 24) };
    }

    // The saved site that most needs attention, or null when all are fine.
    const COOKIE_URGENCY = { expired: 0, expiring: 1, session: 2, 'no-login': 3 };
    function mostUrgentCookieSite(health) {
        const sites = (health?.sites || []).filter((site) => site.status in COOKIE_URGENCY);
        sites.sort((a, b) => COOKIE_URGENCY[a.status] - COOKIE_URGENCY[b.status] || (a.expiresAt || 0) - (b.expiresAt || 0));
        return sites[0] || null;
    }

    function formatSiteList(labels) {
        try {
            return new Intl.ListFormat(t.lang, { style: 'short', type: 'conjunction' }).format(labels);
        } catch (_) {
            return labels.join(', ');
        }
    }

    function describeCookieHealth(health) {
        const sites = health?.sites || [];
        // A damaged file can still hold readable rows; the damage comes first.
        if (health?.status === 'invalid') {
            return { text: t("The imported cookies file can't be read. Import it again"), tone: 'bad' };
        }
        if (!sites.length) return { text: COOKIE_DEFAULT_DESC, tone: 'none' };
        const urgent = mostUrgentCookieSite(health);
        const site = urgent?.label;
        switch (urgent?.status) {
            case 'expiring': {
                const left = getCookieCountdown(urgent.expiresAt);
                const text = left.unit === 'soon'
                    ? t('{site} sign-in expires within the hour. Import fresh cookies to keep signed-in downloads working', { site })
                    : left.unit === 'hours'
                        ? t.plural(left.count, '{site} sign-in expires in {count} hour. Import fresh cookies to keep signed-in downloads working', '{site} sign-in expires in {count} hours. Import fresh cookies to keep signed-in downloads working', { site })
                        : t.plural(left.count, '{site} sign-in expires in {count} day. Import fresh cookies to keep signed-in downloads working', '{site} sign-in expires in {count} days. Import fresh cookies to keep signed-in downloads working', { site });
                return { text, tone: 'warn' };
            }
            case 'expired':
                return { text: t('{site} sign-in expired on {date}. Import fresh cookies', { site, date: formatCookieDate(urgent.expiresAt) }), tone: 'bad' };
            case 'session':
                return { text: t('{site} sign-in ends when that browser closes. Import again if downloads ask you to sign in', { site }), tone: 'warn' };
            case 'no-login':
                return { text: t('Cookies saved for {site}, but no sign-in was found in them. Export again while signed in', { site }), tone: 'warn' };
            default: {
                const only = sites.length === 1 ? sites[0] : null;
                return only?.expiresAt
                    ? { text: t('{site} sign-in saved. It lasts until {date}', { site: only.label, date: formatCookieDate(only.expiresAt) }), tone: 'ok' }
                    : { text: t('Sign-ins saved for {sites}', { sites: formatSiteList(sites.map((entry) => entry.label)) }), tone: 'ok' };
            }
        }
    }

    function cookieSiteWarningKey(site) {
        return site ? site.id + ':' + site.status + ':' + (site.expiresAt || '') : '';
    }

    function cookieWarningKey(health) {
        return cookieSiteWarningKey(mostUrgentCookieSite(health));
    }

    function rememberCookieWarningDismissed() {
        if (shownCookieWarningKey) localStorage.setItem(COOKIE_WARNING_DISMISSED_KEY, shownCookieWarningKey);
    }

    function cookieExpiryTitle(site) {
        const name = site.label;
        if (site.status === 'expired') return t('Your {site} sign-in has expired.', { site: name });
        const left = getCookieCountdown(site.expiresAt);
        return left.unit === 'soon'
            ? t('Your {site} sign-in expires within the hour.', { site: name })
            : left.unit === 'hours'
                ? t.plural(left.count, 'Your {site} sign-in expires in {count} hour.', 'Your {site} sign-in expires in {count} hours.', { site: name })
                : t.plural(left.count, 'Your {site} sign-in expires in {count} day.', 'Your {site} sign-in expires in {count} days.', { site: name });
    }

    // A system notification too, once per sign-in and state (expiring, then
    // expired), so it reaches people while the app sits in the tray.
    const COOKIE_EXPIRY_NOTIFIED_KEY = 'gvl.cookieExpiryNotified';
    function notifyCookieExpiry(site) {
        const key = site.id + ':' + site.status + ':' + (site.expiresAt || '');
        if (localStorage.getItem(COOKIE_EXPIRY_NOTIFIED_KEY) === key) return;
        if (!('Notification' in window) || Notification.permission === 'denied') return;
        const send = () => {
            localStorage.setItem(COOKIE_EXPIRY_NOTIFIED_KEY, key);
            const notification = new Notification(cookieExpiryTitle(site), {
                body: extensionPairings.length
                    ? t('Open {site} in your browser while signed in, and the extension sends a fresh sign-in. Click here for help.', { site: site.label })
                    : t('Import fresh cookies so signed-in downloads keep working. Click here to do it now.'),
                icon: './assets/Logo 1.png',
                tag: 'gvl-cookie-expiry'
            });
            notification.onclick = () => {
                window.electronAPI?.showMainWindow?.();
                window.focus();
                showCookieExpiryHelp(site);
            };
        };
        if (Notification.permission === 'granted') send();
        else Notification.requestPermission().then((permission) => { if (permission === 'granted') send(); });
    }

    function showCookieExpiryHelp(site) {
        shownCookieWarningKey = cookieSiteWarningKey(site);
        const expired = site.status === 'expired';
        const name = site.label;
        const title = cookieExpiryTitle(site);
        renderHelpPanel({
            title,
            description: expired
                ? t('Downloads that need a signed-in account (age-restricted, members-only, private) will fail until you import fresh cookies.')
                : t('Import fresh cookies now so age-restricted and members-only downloads keep working.'),
            steps: [
                t('Open {site} in your browser and make sure you are signed in.', { site: name }),
                t('Export cookies for {site} and import them here. Your other sites stay saved.', { site: name })
            ],
            actionLabel: t('Import fresh cookies'),
            action: () => openCookiesHelperFlow()
        }, t('Sign-in cookies'), 'cookies');
    }

    async function refreshCookieHealth({ warn = false } = {}) {
        if (!window.localApiAuth?.authorizedFetch) return null;
        try {
            const response = await window.localApiAuth.authorizedFetch('/cookies-status');
            if (!response.ok) return null;
            cookieHealth = await response.json();
            cookieHealthCheckedAt = Date.now();
        } catch (error) {
            console.warn('Could not read cookie status:', error);
            return null;
        }

        const { text, tone } = describeCookieHealth(cookieHealth);
        if (cookiesStatusDesc) {
            cookiesStatusDesc.textContent = text;
            cookiesStatusDesc.dataset.tone = tone;
        }
        if (importCookiesBtn) {
            const needsFresh = tone === 'warn' || tone === 'bad';
            const label = needsFresh ? t('Import fresh') : cookieHealth.sites?.length ? t('Manage') : t('Import');
            importCookiesBtn.innerHTML = `<i class="fas fa-cookie-bite"></i> ${escapeHtml(label)}`;
        }

        const urgentSite = mostUrgentCookieSite(cookieHealth);
        const needsWarning = urgentSite?.status === 'expiring' || urgentSite?.status === 'expired';
        if (needsWarning) notifyCookieExpiry(urgentSite);
        if (needsWarning && warn && localStorage.getItem(COOKIE_WARNING_DISMISSED_KEY) !== cookieWarningKey(cookieHealth)) {
            showCookieExpiryHelp(urgentSite);
        } else if (!needsWarning && failureHelpKind === 'cookies') {
            // Fresh cookies were imported; the warning has done its job.
            failureHelpKind = null;
            hideFailureHelp();
        }
        return cookieHealth;
    }

    // Re-check when the window regains focus, e.g. after the cookie helper closes.
    window.addEventListener('focus', () => {
        if (Date.now() - cookieHealthCheckedAt > 10000) void refreshCookieHealth({ warn: true });
    });
    // Hourly, so the "expires soon" notification arrives in time.
    window.setInterval(() => void refreshCookieHealth({ warn: true }), 60 * 60 * 1000);

    // ===== BROWSER EXTENSION =====
    // The extension sends links here and, for sites the person turns on,
    // keeps their sign-in cookies current (backend/routes/extension-routes.js).
    // It ships inside the app: the guide below copies it to a folder and walks
    // through loading it when a store is blocked.
    const EXTENSION_INTRO_SEEN_KEY = 'gvl.extensionIntroSeen';
    const BROWSER_ICONS = { chrome: 'fa-chrome', edge: 'fa-edge', brave: 'fa-brave', opera: 'fa-opera', vivaldi: 'fa-globe', firefox: 'fa-firefox-browser' };
    const extensionStatusDesc = document.getElementById('extensionStatusDesc');
    const extensionActionBtn = document.getElementById('extensionActionBtn');
    const extensionGuideModal = document.getElementById('extensionGuideModal');
    const extensionConnectModal = document.getElementById('extensionConnectModal');
    let extensionPairings = [];
    let extensionInstallInfo = null;
    let extensionGuideBrowser = null;
    let extensionGuideMode = 'manual';
    let extensionConnectRequest = null;

    function browserIconClass(name) {
        const id = String(name || '').toLowerCase().split(/\s+/)[0];
        return BROWSER_ICONS[id] || 'fa-globe';
    }

    async function refreshExtensionStatus() {
        if (!extensionActionBtn || !window.electronAPI?.listExtensionPairings) return;
        try {
            extensionPairings = (await window.electronAPI.listExtensionPairings()) || [];
        } catch (_) {
            extensionPairings = [];
        }
        const browsers = [...new Set(extensionPairings.map((pairing) => pairing.browser))];
        if (browsers.length) {
            extensionStatusDesc.textContent = t('Connected in {browsers}. Use its toolbar button, or right-click a video, to send it here', { browsers: formatSiteList(browsers) });
            extensionStatusDesc.dataset.tone = 'ok';
            extensionActionBtn.innerHTML = '<i class="fas fa-link-slash"></i> ' + escapeHtml(t('Disconnect'));
        } else {
            extensionStatusDesc.textContent = t('Send videos from your browser in one click, and keep sign-ins up to date without exporting files');
            delete extensionStatusDesc.dataset.tone;
            extensionActionBtn.innerHTML = '<i class="fas fa-puzzle-piece"></i> ' + escapeHtml(t('Get the extension'));
        }
    }

    // --- Setup guide ---
    function setExtensionGuideStep(step) {
        extensionGuideModal?.querySelectorAll('.ext-step').forEach((element) => {
            const number = Number(element.dataset.step);
            element.classList.toggle('is-done', number < step || (number === 3 && step > 3));
            element.classList.toggle('is-current', number === step);
        });
    }

    function renderExtensionBrowserPicker() {
        const picker = document.getElementById('extensionBrowserPicker');
        const browsers = (extensionInstallInfo?.browsers || []).filter((browser) => extensionGuideMode === 'store' || browser.page);
        if (!browsers.includes(extensionGuideBrowser)) extensionGuideBrowser = browsers[0] || null;
        document.getElementById('extensionNoBrowser').hidden = browsers.length > 0 || extensionGuideMode === 'store';
        document.getElementById('extensionOpenPageBtn').disabled = browsers.length === 0;
        picker.hidden = browsers.length < 2;
        picker.innerHTML = browsers.map((browser) => `
            <button type="button" class="ext-browser-chip" role="radio" data-browser="${escapeHtml(browser.id)}"
                aria-checked="${browser.id === extensionGuideBrowser?.id}">
                <i class="fab ${browserIconClass(browser.id)}" aria-hidden="true"></i><bdi>${escapeHtml(browser.name)}</bdi>
            </button>`).join('');
        picker.querySelectorAll('.ext-browser-chip').forEach((chip) => {
            chip.addEventListener('click', () => {
                extensionGuideBrowser = browsers.find((browser) => browser.id === chip.dataset.browser) || extensionGuideBrowser;
                renderExtensionBrowserPicker();
            });
        });
        const name = extensionGuideBrowser?.name;
        document.getElementById('extensionStepsTitle').textContent = name
            ? t('Add the extension to {browser}', { browser: name })
            : t('Add the extension to your browser');
        document.getElementById('extensionOpenPageLabel').textContent = name
            ? t('Open {browser} extensions', { browser: name })
            : t('Open extensions page');
        document.getElementById('extensionStoreLabel').textContent = name ? t('Add it to {browser}', { browser: name }) : t('Add it to my browser');
        document.querySelector('#extensionStoreBtn i').className = `fab ${browserIconClass(extensionGuideBrowser?.id)}`;
        // Firefox only installs from its store.
        if (extensionGuideBrowser?.id === 'firefox') document.getElementById('extensionSwitchModeBtn').hidden = true;
        else document.getElementById('extensionSwitchModeBtn').hidden = !extensionInstallInfo?.storeUrl;
    }

    function showExtensionGuideView(view) {
        document.getElementById('extensionIntroView').hidden = view !== 'intro';
        document.getElementById('extensionStepsView').hidden = view !== 'steps';
        extensionGuideModal.querySelector('.ext-guide-modal').classList.toggle('is-steps', view === 'steps');
        const title = view === 'intro' ? 'extensionGuideTitle' : 'extensionStepsTitle';
        extensionGuideModal.setAttribute('aria-labelledby', title);
    }

    function setExtensionWaiting(waiting, browser) {
        if (!extensionGuideModal) return;
        const text = browser ? t('Connected in {browser}. You are all set!', { browser }) : t('Connected. You are all set!');
        extensionGuideModal.querySelectorAll('.ext-waiting').forEach((element) => { element.hidden = !waiting; });
        extensionGuideModal.querySelectorAll('.ext-connected').forEach((element) => { element.hidden = waiting; });
        extensionGuideModal.querySelectorAll('.ext-connected-text').forEach((element) => { element.textContent = waiting ? '' : text; });
    }

    // The store is one click; the manual install stays for when it is not
    // listed yet or the store is blocked.
    function setExtensionGuideMode(mode) {
        const storeUrl = extensionInstallInfo?.storeUrl;
        extensionGuideMode = storeUrl ? mode : 'manual';
        document.getElementById('extensionStoreSteps').hidden = extensionGuideMode !== 'store';
        document.getElementById('extensionManualSteps').hidden = extensionGuideMode !== 'manual';
        const switcher = document.getElementById('extensionSwitchModeBtn');
        switcher.hidden = !storeUrl;
        switcher.textContent = extensionGuideMode === 'store' ? t('Install it manually instead') : t('Use the store instead');
        setExtensionGuideStep(1);
        renderExtensionBrowserPicker();
    }

    // The guide's last step: what a right-click will download, and a way to change it.
    function refreshExtensionSmartStep() {
        const choices = savedBrowserDownloadChoices();
        extensionGuideModal?.querySelectorAll('.ext-smart-now').forEach((element) => renderBrowserDownloadPreview(element, choices));
    }

    extensionGuideModal?.querySelectorAll('.ext-smart-btn').forEach((button) => {
        button.addEventListener('click', () => {
            const settingsOpen = document.getElementById('settingsModal')?.style.display === 'flex';
            closeExtensionGuide();
            openSettingsWithSection(browserDownloadsSection, { keepPending: settingsOpen });
            window.setTimeout(() => browserFormatSelect?.focus(), 120);
        });
    });

    function showExtensionConnected(browser) {
        if (!extensionGuideModal) return;
        setExtensionWaiting(false, browser);
        setExtensionGuideStep(4);
        if (extensionGuideModal?.style.display === 'flex' && !document.getElementById('extensionStepsView').hidden) {
            document.getElementById('extensionGuideDoneBtn')?.focus();
        }
    }

    async function loadExtensionInstallInfo() {
        if (extensionInstallInfo || !window.electronAPI?.getExtensionInstallInfo) return;
        try {
            extensionInstallInfo = await window.electronAPI.getExtensionInstallInfo();
        } catch (_) {
            extensionInstallInfo = { browsers: [] };
        }
    }

    async function openExtensionGuide({ intro = false } = {}) {
        if (!extensionGuideModal) return;
        localStorage.setItem(EXTENSION_INTRO_SEEN_KEY, 'true');
        await loadExtensionInstallInfo();
        extensionGuideBrowser = extensionGuideBrowser || extensionInstallInfo?.browsers?.[0] || null;
        document.getElementById('extensionPageHint').hidden = true;
        document.getElementById('extensionFolderHint').hidden = true;
        // Opened while a browser is already connected (from About): say so.
        // The steps stay, for adding another browser.
        const connected = [...new Set(extensionPairings.map((pairing) => pairing.browser))];
        setExtensionWaiting(!connected.length, connected.length ? formatSiteList(connected) : undefined);
        refreshExtensionSmartStep();
        setExtensionGuideMode(extensionInstallInfo?.storeUrl ? 'store' : 'manual');
        showExtensionGuideView(intro ? 'intro' : 'steps');
        openModalWithFocus(extensionGuideModal, document.getElementById(intro ? 'extensionIntroStartBtn' : firstExtensionStepButton()));
    }

    window.electronAPI?.onOpenExtensionGuide?.(() => openExtensionGuide());

    function closeExtensionGuide() {
        if (extensionGuideModal?.style.display !== 'flex') return;
        closeModalWithFocusRestore(extensionGuideModal);
        // Opened over Settings: the page behind stays locked while Settings is open.
        if (document.getElementById('settingsModal')?.style.display === 'flex') document.body.classList.add('modal-open');
    }

    function firstExtensionStepButton() {
        return extensionGuideMode === 'store' ? 'extensionStoreBtn' : 'extensionOpenPageBtn';
    }

    document.getElementById('extensionIntroStartBtn')?.addEventListener('click', () => {
        showExtensionGuideView('steps');
        document.getElementById(firstExtensionStepButton())?.focus();
    });
    document.getElementById('extensionSwitchModeBtn')?.addEventListener('click', () => {
        setExtensionGuideMode(extensionGuideMode === 'store' ? 'manual' : 'store');
        document.getElementById(firstExtensionStepButton())?.focus();
    });
    document.getElementById('extensionStoreBtn')?.addEventListener('click', async () => {
        await window.electronAPI.openExtensionStore(extensionGuideBrowser?.id || '');
        setExtensionGuideStep(3);
    });
    // Settings > About: the same guide, next to the other links.
    document.getElementById('aboutExtensionBtn')?.addEventListener('click', () => void openExtensionGuide());
    document.getElementById('extensionIntroLaterBtn')?.addEventListener('click', closeExtensionGuide);
    document.getElementById('closeExtensionGuideBtn')?.addEventListener('click', closeExtensionGuide);
    document.getElementById('extensionGuideDoneBtn')?.addEventListener('click', closeExtensionGuide);

    document.getElementById('extensionOpenPageBtn')?.addEventListener('click', async () => {
        if (!extensionGuideBrowser) return;
        const result = await window.electronAPI.openBrowserExtensionsPage(extensionGuideBrowser.id);
        const hint = document.getElementById('extensionPageHint');
        hint.textContent = result?.success
            ? t('Didn\'t open? Paste {page} into the address bar. It is already copied.', { page: extensionGuideBrowser.page })
            : t('Could not open {browser}. Open it yourself and paste {page} into the address bar. It is already copied.', { browser: extensionGuideBrowser.name, page: extensionGuideBrowser.page });
        hint.hidden = false;
        setExtensionGuideStep(2);
    });

    document.getElementById('extensionRevealBtn')?.addEventListener('click', async () => {
        const result = await window.electronAPI.revealExtensionFolder();
        const hint = document.getElementById('extensionFolderHint');
        if (!result?.success) {
            hint.textContent = t('Could not prepare the extension folder: {error}', { error: result?.error || t('Unknown error') });
            hint.hidden = false;
            return;
        }
        hint.textContent = t('Folder location copied: {folder}', { folder: result.folder });
        hint.hidden = false;
        setExtensionGuideStep(3);
    });

    extensionActionBtn?.addEventListener('click', async () => {
        if (!extensionPairings.length) {
            void openExtensionGuide();
            return;
        }
        if (!confirm(t('Disconnect the browser extension? It stops sending links and sign-ins until you connect it again.'))) return;
        for (const pairing of extensionPairings) await window.electronAPI.removeExtensionPairing(pairing.id);
        await refreshExtensionStatus();
    });

    window.electronAPI?.onExtensionPairingsChanged?.(async (detail) => {
        await refreshExtensionStatus();
        showExtensionConnected(detail?.browser);
        renderSignInFix();
        showStatus(t('Browser extension connected.'), 'youtube', 'success');
    });

    // --- "Show me how to fix it": a site wants a sign-in ---
    // Three steps, each with its one button. The window ticks them off by
    // itself: the extension connecting, the page opening, and the sign-in
    // arriving (sign_in_saved), which also retries what failed.
    const SIGN_IN_ASKED_KEY = 'gvl.signInAsked';
    const SIGNED_IN = new Set(['valid', 'expiring', 'session', 'saved']);
    const signInFixModal = document.getElementById('signInFixModal');
    let signInFix = null;

    async function openSignInFix({ url, group }) {
        if (!signInFixModal || !url) return openCookiesHelperFlow();
        await Promise.all([loadExtensionInstallInfo(), refreshExtensionStatus()]);
        signInFix = { url, group, site: siteNameOf(url), browser: null, opened: false, done: false, notSignedIn: false, coversLink: false };
        renderSignInFix();
        if (signInFixModal.style.display !== 'flex') openModalWithFocus(signInFixModal, signInFixModal.querySelector('.ext-step.is-current button'));
    }

    function signInFixBrowsers() {
        const browsers = extensionInstallInfo?.browsers || [];
        const connected = extensionPairings.map((pairing) => String(pairing.browser).toLowerCase());
        const paired = browsers.filter((browser) => connected.includes(browser.id));
        return paired.length ? paired : browsers;
    }

    function renderSignInFix() {
        if (!signInFix) return;
        const { site, group, done } = signInFix;
        const connected = extensionPairings.length > 0;
        const browsers = signInFixBrowsers();
        if (!browsers.includes(signInFix.browser)) signInFix.browser = browsers[0] || null;
        const browser = signInFix.browser?.name || t('your browser');
        const step = done ? 4 : !connected ? 1 : !signInFix.opened ? 2 : 3;
        const set = (id, text) => { document.getElementById(id).textContent = text; };
        set('signInFixTitle', t("Let's get {site} working", { site }));
        set('signInFixAddLabel', t('Add it to {browser}', { browser }));
        document.querySelector('#signInFixAddBtn i').className = `fab ${browserIconClass(signInFix.browser?.id)}`;
        set('signInFixOpenTitle', t('Open the video and sign in to {site}', { site }));
        set('signInFixOpenText', t('Already signed in? Good, just open it.'));
        set('signInFixOpenLabel', t('Open the video in {browser}', { browser }));
        set('signInFixWaitText', signInFix.notSignedIn
            ? t('You are not signed in to {site} yet. Sign in there, then press our button again.', { site })
            : t('Waiting for you. This window finishes by itself.'));
        signInFixModal.querySelectorAll('.ext-step').forEach((element) => {
            const number = Number(element.dataset.step);
            element.classList.toggle('is-done', number < step);
            element.classList.toggle('is-current', number === step);
        });
        const picker = document.getElementById('signInFixBrowsers');
        picker.hidden = connected || browsers.length < 2;
        picker.innerHTML = browsers.map((entry) => `
            <button type="button" class="ext-browser-chip" role="radio" data-browser="${escapeHtml(entry.id)}" aria-checked="${entry === signInFix.browser}">
                <i class="fab ${browserIconClass(entry.id)}" aria-hidden="true"></i><bdi>${escapeHtml(entry.name)}</bdi>
            </button>`).join('');
        picker.querySelectorAll('button').forEach((chip) => {
            chip.addEventListener('click', () => {
                signInFix.browser = browsers.find((entry) => entry.id === chip.dataset.browser);
                renderSignInFix();
            });
        });
        document.getElementById('signInFixDone').hidden = !done;
        document.getElementById('signInFixOther').hidden = done;
        document.getElementById('signInFixVpn').hidden = group !== 'bot_check';
    }

    function closeSignInFix() {
        if (signInFixModal?.style.display === 'flex') closeModalWithFocusRestore(signInFixModal);
        signInFix = null;
    }

    // A sign-in arrived from the browser. Only the open window retries, and
    // once, so a video that stays refused is not asked for again and again.
    async function finishSignInFix({ url, status }) {
        void refreshCookieHealth();
        if (siteNameOf(url) === localStorage.getItem(SIGN_IN_ASKED_KEY) && SIGNED_IN.has(status)) localStorage.removeItem(SIGN_IN_ASKED_KEY);
        if (!signInFix || signInFix.done || !sameSite(url, signInFix.url)) return;
        signInFix.opened = true;
        signInFix.notSignedIn = !SIGNED_IN.has(status);
        signInFix.done = !signInFix.notSignedIn;
        renderSignInFix();
        updateLinkHint();
        const { group } = signInFix;
        const waiting = [...downloadItemsState].filter(([, state]) => state.status === 'error' && state.retryable
            && window.failureHelp.SIGN_IN_GROUPS.has(state.failureKind) && sameSite(url, state.videoUrl));
        signInFix.coversLink = waiting.some(([, state]) => window.linkCheck.sameVideo(state.videoUrl, signInFix.url));
        if (!signInFix.done) return;
        document.getElementById('signInFixDoneBtn').focus();
        for (const [itemId] of waiting) {
            if (!await handleRetryDownload(itemId) && signInFix) signInFix.coversLink = false;
        }
        if (waiting.length) hideFailureHelp();
        else if (group) scheduleYoutubePreview({ immediate: true, forceRefresh: true });
    }

    // site: an address of the whole site (https://example.com); url: any page on it.
    function sameSite(site, url) {
        if (siteNameOf(site) === siteNameOf(url)) return true;
        try {
            return new URL(url).hostname.endsWith(`.${new URL(site).hostname}`);
        } catch (_) {
            return false;
        }
    }

    // True while the window is open for this very problem, so the same popup
    // does not open behind it.
    function signInFixShowsFailure(help, url) {
        return Boolean(signInFix && !signInFix.done && help.signIn && siteNameOf(url) === signInFix.site);
    }

    // The link box offers the steps before the next download from a site that
    // just asked for a sign-in (updateLinkHint).
    function rememberSignInFailure(help, url) {
        if (help.id === 'bot_check' && url) localStorage.setItem(SIGN_IN_ASKED_KEY, siteNameOf(url));
    }

    // The button in the browser sends the video right after the sign-in. When
    // that video is the one that failed, its retry is enough. Only that one link
    // is skipped: the next press of the button is a new download.
    function linkAnswersSignInFix(url) {
        if (!signInFix?.coversLink || !window.linkCheck.sameVideo(url, signInFix.url)) return false;
        signInFix.coversLink = false;
        return true;
    }

    document.getElementById('signInFixAddBtn')?.addEventListener('click', () => {
        void window.electronAPI.openExtensionStore(signInFix?.browser?.id || '');
        document.getElementById('signInFixAddWaiting').hidden = false;
    });
    document.getElementById('signInFixOpenBtn')?.addEventListener('click', () => {
        if (!signInFix) return;
        void window.electronAPI.openPageInBrowser(signInFix.browser?.id || '', signInFix.url);
        signInFix.opened = true;
        renderSignInFix();
    });
    document.getElementById('signInFixRetryBtn')?.addEventListener('click', () => {
        const kind = signInFix?.group;
        closeSignInFix();
        void retryFailedDownloads(kind, null);
    });
    document.getElementById('signInFixCookiesBtn')?.addEventListener('click', () => {
        closeSignInFix();
        void openCookiesHelperFlow();
    });
    document.getElementById('signInFixDoneBtn')?.addEventListener('click', closeSignInFix);
    document.getElementById('closeSignInFixBtn')?.addEventListener('click', closeSignInFix);
    // The checks in scripts/ open it like a failed download does.
    window.gvlOpenSignInFix = openSignInFix;

    // --- Connect prompt: the extension asks to connect ---
    function answerExtensionConnect(accepted) {
        const request = extensionConnectRequest;
        extensionConnectRequest = null;
        if (extensionConnectModal?.style.display === 'flex') closeModalWithFocusRestore(extensionConnectModal);
        if (request) void window.electronAPI.answerExtensionConnect(request.requestId, accepted);
    }

    window.electronAPI?.onExtensionConnectRequest?.((request) => {
        if (!extensionConnectModal || !request?.requestId) return;
        if (extensionConnectRequest) answerExtensionConnect(false);
        extensionConnectRequest = request;
        const browser = request.browser || t('your browser');
        document.getElementById('extensionConnectTitle').textContent = t('Connect {browser}?', { browser });
        document.getElementById('extensionConnectText').textContent = t('The GetVideosLocally extension in {browser} wants to connect to this app.', { browser });
        document.getElementById('extensionConnectBrowserIcon').className = 'fab ' + browserIconClass(request.browser);
        openModalWithFocus(extensionConnectModal, document.getElementById('extensionConnectAcceptBtn'));
    });

    window.electronAPI?.onExtensionConnectCancel?.((request) => {
        if (extensionConnectRequest?.requestId === request?.requestId) {
            extensionConnectRequest = null;
            closeModalWithFocusRestore(extensionConnectModal);
        }
    });

    document.getElementById('extensionConnectAcceptBtn')?.addEventListener('click', () => answerExtensionConnect(true));
    document.getElementById('extensionConnectRejectBtn')?.addEventListener('click', () => answerExtensionConnect(false));

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (extensionConnectModal?.style.display === 'flex') {
            event.stopImmediatePropagation();
            answerExtensionConnect(false);
        } else if (signInFixModal?.style.display === 'flex') {
            event.stopImmediatePropagation();
            closeSignInFix();
        } else if (extensionGuideModal?.style.display === 'flex') {
            event.stopImmediatePropagation();
            closeExtensionGuide();
        }
    }, true);

    // --- First time: introduce the extension once ---
    function anyModalOpen() {
        return Array.from(document.querySelectorAll('.modal, #onboardingModal')).some(
            (modal) => getComputedStyle(modal).display !== 'none'
        );
    }

    function scheduleExtensionIntro(delay) {
        if (localStorage.getItem(EXTENSION_INTRO_SEEN_KEY) === 'true' || !extensionGuideModal) return;
        window.setTimeout(async () => {
            if (localStorage.getItem(EXTENSION_INTRO_SEEN_KEY) === 'true') return;
            await refreshExtensionStatus();
            if (extensionPairings.length) {
                localStorage.setItem(EXTENSION_INTRO_SEEN_KEY, 'true');
                return;
            }
            // Wait for a quiet moment: not during setup or another dialog.
            if (!localStorage.getItem('ytdTutorialCompleted') || anyModalOpen() || !document.hasFocus()) {
                scheduleExtensionIntro(15000);
                return;
            }
            void openExtensionGuide({ intro: true });
        }, delay);
    }

    window.addEventListener('gvl:onboarding-finished', () => scheduleExtensionIntro(1500));
    // The layout and right-to-left checks open the guide like the intro does.
    window.gvlOpenExtensionGuide = openExtensionGuide;
    scheduleExtensionIntro(4000);
    void refreshExtensionStatus();

    const EXTERNAL_AUDIO_FORMATS = ['mp3', 'wav', 'm4a', 'opus', 'flac'];
    // Video heights the extension's quality buttons can ask for.
    const BROWSER_VIDEO_QUALITIES = ['4320', '2160', '1440', '1080', '720', '480', '360'];
    const BROWSER_VIDEO_FORMATS = ['mp4', 'mkv', 'mov', 'webm'];
    const BROWSER_AUDIO_QUALITIES = ['320', '256', '192', '128'];

    // A link from the browser extension (autoStart) or a getvideoslocally://
    // link (filled in for the person to start). Downloads use the formats and
    // quality currently chosen in the app; "audio" picks an audio format.
    async function handleExternalLink(link) {
        const url = typeof link?.url === 'string' ? link.url : '';
        if (!url || !formatSelect || !qualitySelect) return;
        const smartDownload = userSettings.browserSmartDownload !== false;
        // A file type picked in the extension's popup is an answer already,
        // so that link starts right away even with Smart download off.
        const picked = browserPickedFormat(link);
        const { format, quality } = picked || browserLinkFormat(link.kind, smartDownload, link.quality);
        const browser = typeof link.browser === 'string' ? link.browser : '';

        // YouTube's home page or search results: there is no one video to get.
        if (isYouTubeListingPage(url)) {
            showStatus(t('That page lists many videos. Right-click the video you want instead.'), 'youtube', 'info');
            notifyBrowserLink(t('Not a video'), t('That page lists many videos. Right-click the video you want instead.'));
            return;
        }

        if (link.autoStart && linkAnswersSignInFix(url)) return;

        // The same video is already queued or downloading: point at it
        // instead of starting a second copy that would fight over its files.
        if (link.autoStart && link.duplicateOf) {
            const existing = document.getElementById(`item-${link.duplicateOf}`);
            const existingTitle = downloadItemsState.get(link.duplicateOf)?.title || url;
            showStatus(t('That video is already downloading.'), 'youtube', 'info');
            if (existing) {
                existing.classList.add('onboarding-flash-highlight');
                existing.scrollIntoView({ behavior: 'smooth', block: 'center' });
                setTimeout(() => existing.classList.remove('onboarding-flash-highlight'), 1500);
            }
            notifyBrowserLink(t('Already downloading'), existingTitle);
            return;
        }

        // A link from the connected extension is the person's own click on
        // Download, so it also answers the first-run rights question. The
        // line under the Start button keeps saying what downloading confirms.
        if (link.autoStart) acceptRightsConfirmation();

        if (!link.autoStart || !(smartDownload || picked)) {
            if (formatSelect.value !== format) {
                formatSelect.value = format;
                formatSelect.dispatchEvent(new Event('change', { bubbles: true }));
            }
            if (selectHasValue(qualitySelect, quality)) qualitySelect.value = quality;
            // Links sent one after another collect in the field, so Start
            // downloads them all together.
            const links = withBrowserLink(youtubeUrlInput?.value || '', url);
            setUrlFieldText(links.join(' '));
            window.electronAPI?.showMainWindow?.();
            showStatus(links.length > 1
                ? t.plural(links.length, '{count} link from your browser is ready. Press Start to download it.', '{count} links from your browser are ready. Press Start to download them all.')
                : t('Link from your browser is ready. Press Start to download it.'), 'youtube', 'info');
            return;
        }

        const playlistAction = browserPlaylistAction(url, userSettings.browserPlaylist);
        const singleConcurrency = parseInt(document.getElementById('singleConcurrencySelect')?.value || '1', 10) || 1;
        const playlistConcurrency = parseInt(playlistConcurrencySelect?.value || '1', 10) || 1;
        try {
            const accepted = await startDownloadCommon(url, format, quality, 'youtube', playlistAction,
                playlistAction === 'full' ? playlistConcurrency : 1, singleConcurrency,
                { batch: true, previewTitle: url, fromBrowser: browser });
            if (accepted) {
                showStatus(t('Added a download from your browser.'), 'youtube', 'success');
                notifyBrowserLink(t('Download started'), browser ? t('Sent from {browser}', { browser }) : url);
            }
        } catch (error) {
            showStatus(t('Could not start download: {error}', { error: error.displayMessage || error.message }), 'youtube', 'error');
        }
    }

    function acceptRightsConfirmation() {
        localStorage.setItem('simplyytd_rights_confirmed', 'true');
        const firstRunBox = document.getElementById('firstRunConfirmation');
        if (firstRunBox) firstRunBox.style.display = 'none';
    }

    // A download sent from the browser starts without the app in view, so a
    // desktop notification confirms it arrived (unless the app is in front).
    function notifyBrowserLink(title, body) {
        if (!userSettings.notificationPopup || document.hasFocus()) return;
        showDesktopNotification(title, body);
    }

    // ----- Smart download: what a link from the browser downloads as -----
    // Settings > Downloads > Downloads from your browser. With no format
    // chosen, the main window's format and quality are used, as before.
    // An audio request (the extension's Audio only button, or right-clicking
    // an audio player) always saves audio. A quality picked in the
    // extension's popup (`askedQuality`, a video height) is used for that
    // one video, in the chosen video format, or MP4 when that is an audio one.
    function browserLinkFormat(kind, useChoices, askedQuality) {
        const wantsAudio = kind === 'audio';
        const chosen = useChoices ? (userSettings.browserFormat || '') : '';
        const baseFormat = chosen || formatSelect.value;
        const baseQuality = chosen ? (userSettings.browserQuality || 'highest') : qualitySelect.value;
        const isAudio = EXTERNAL_AUDIO_FORMATS.includes(baseFormat);
        if (!wantsAudio && BROWSER_VIDEO_QUALITIES.includes(askedQuality)) {
            return { format: isAudio ? 'mp4' : baseFormat, quality: askedQuality };
        }
        // A format picked here is used for every video request, even an audio format.
        const keepsFormat = wantsAudio ? isAudio : (Boolean(chosen) || !isAudio);
        return keepsFormat
            ? { format: baseFormat, quality: baseQuality }
            : { format: wantsAudio ? 'mp3' : 'mp4', quality: 'highest' };
    }

    function browserPickedFormat(link) {
        const isAudio = EXTERNAL_AUDIO_FORMATS.includes(link.format);
        if (!isAudio && !BROWSER_VIDEO_FORMATS.includes(link.format)) return null;
        const known = isAudio ? BROWSER_AUDIO_QUALITIES : BROWSER_VIDEO_QUALITIES;
        return { format: link.format, quality: known.includes(link.quality) ? link.quality : 'highest' };
    }

    // Tells the backend what a link from the browser downloads as, so the
    // extension's popup shows the same. Sent when it changes.
    let reportedBrowserChoices = '';
    function reportBrowserChoices() {
        if (!formatSelect || !qualitySelect) return;
        const smart = userSettings.browserSmartDownload !== false;
        const body = JSON.stringify({ smart, ...browserLinkFormat('video', true) });
        if (body === reportedBrowserChoices) return;
        reportedBrowserChoices = body;
        void window.localApiAuth.authorizedFetch('/api/browser-choices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
        }).then((response) => { if (!response.ok) reportedBrowserChoices = ''; }, () => { reportedBrowserChoices = ''; });
    }

    // The Smart download switch in the extension's popup is this app's setting.
    function applyBrowserChoices({ smart, quality }) {
        if (typeof smart === 'boolean') userSettings.browserSmartDownload = smart;
        if (BROWSER_VIDEO_QUALITIES.includes(quality)) {
            const { format } = browserLinkFormat('video', true);
            if (BROWSER_VIDEO_FORMATS.includes(format)) {
                userSettings.browserFormat = format;
                userSettings.browserQuality = quality;
            }
        }
        saveUserSettingsToStorage();
        // Settings may be open with other changes not saved yet: those stay.
        if (quality) showBrowserDownloadChoices();
        else if (browserSmartDownloadCheckbox) {
            browserSmartDownloadCheckbox.checked = userSettings.browserSmartDownload !== false;
            refreshBrowserDownloadSummary();
        }
    }
    const reportBrowserChoicesSoon = () => window.setTimeout(reportBrowserChoices, 0);
    window.addEventListener('gvl:settings-saved', reportBrowserChoicesSoon);
    formatSelect?.addEventListener('change', reportBrowserChoicesSoon);
    qualitySelect?.addEventListener('change', reportBrowserChoicesSoon);

    const browserDownloadsSection = document.getElementById('browserDownloadsSection');
    const browserSmartDownloadCheckbox = document.getElementById('browserSmartDownload');
    const browserFormatSelect = document.getElementById('browserFormat');
    const browserQualitySelect = document.getElementById('browserQuality');
    const browserPlaylistSelect = document.getElementById('browserPlaylist');

    function fillBrowserQualityOptions(format, quality) {
        if (!browserQualitySelect) return;
        if (!format) {
            browserQualitySelect.innerHTML = '';
            const option = document.createElement('option');
            option.value = '';
            option.textContent = t('Same as the main window');
            browserQualitySelect.appendChild(option);
            browserQualitySelect.disabled = true;
            return;
        }
        populateQualityOptions(browserQualitySelect, format, 'youtube');
        browserQualitySelect.disabled = browserSmartDownloadCheckbox ? !browserSmartDownloadCheckbox.checked : false;
        browserQualitySelect.value = selectHasValue(browserQualitySelect, quality) ? quality : 'highest';
    }

    // What the next right-click will download, as tags: [MKV] [1080p] [Just that video].
    function browserDownloadTags(choices) {
        const tags = [];
        if (choices.browserFormat) {
            tags.push({ text: choices.browserFormat.toUpperCase(), kind: 'format' });
            const probe = document.createElement('select');
            populateQualityOptions(probe, choices.browserFormat, 'youtube');
            const quality = Array.from(probe.options).find((option) => option.value === choices.browserQuality) || probe.options[0];
            if (quality) tags.push({ text: quality.textContent, kind: 'quality' });
        } else {
            tags.push({ text: t('Same as the main window'), kind: 'plain' });
        }
        tags.push({ text: choices.browserPlaylist === 'full' ? t('Whole playlist') : t('Just that video'), kind: 'plain' });
        return tags;
    }

    function describeBrowserDownloads(choices) {
        if (choices.browserSmartDownload === false) {
            return t('Off. Browser links collect in the link box until you press Start.');
        }
        return t('Right now: {choices}', { choices: browserDownloadTags(choices).map((tag) => tag.text).join(' · ') });
    }

    // Fills a preview line: a mouse icon, "Right now:" and the tags. The
    // sentence is split around its placeholder so every language keeps its own order.
    function renderBrowserDownloadPreview(container, choices) {
        if (!container) return;
        container.textContent = '';
        container.classList.toggle('is-off', choices.browserSmartDownload === false);
        const icon = document.createElement('i');
        icon.className = `fas ${choices.browserSmartDownload === false ? 'fa-hand' : 'fa-computer-mouse'} smart-dl-preview-icon`;
        icon.setAttribute('aria-hidden', 'true');
        container.appendChild(icon);
        if (choices.browserSmartDownload === false) {
            const text = document.createElement('span');
            text.className = 'smart-dl-preview-text';
            text.textContent = describeBrowserDownloads(choices);
            container.appendChild(text);
            container.removeAttribute('aria-label');
            return;
        }
        const marker = '\u0001';
        const [before = '', after = ''] = t('Right now: {choices}', { choices: marker }).split(marker);
        if (before.trim()) {
            const lead = document.createElement('span');
            lead.className = 'smart-dl-preview-lead';
            lead.textContent = before.trim();
            container.appendChild(lead);
        }
        const tags = document.createElement('span');
        tags.className = 'smart-dl-tags';
        browserDownloadTags(choices).forEach((tag) => {
            const chip = document.createElement('span');
            chip.className = `smart-dl-tag is-${tag.kind}`;
            chip.textContent = tag.text;
            tags.appendChild(chip);
        });
        container.appendChild(tags);
        if (after.trim()) container.appendChild(document.createTextNode(after.trim()));
        container.setAttribute('aria-label', describeBrowserDownloads(choices));
    }

    function savedBrowserDownloadChoices() {
        return {
            browserSmartDownload: userSettings.browserSmartDownload !== false,
            browserFormat: userSettings.browserFormat || '',
            browserQuality: userSettings.browserQuality || 'highest',
            browserPlaylist: userSettings.browserPlaylist === 'full' ? 'full' : 'single',
        };
    }

    function readBrowserDownloadChoices() {
        if (!browserFormatSelect) return savedBrowserDownloadChoices();
        return {
            browserSmartDownload: browserSmartDownloadCheckbox ? browserSmartDownloadCheckbox.checked : true,
            browserFormat: browserFormatSelect.value,
            browserQuality: browserFormatSelect.value ? (browserQualitySelect?.value || 'highest') : 'highest',
            browserPlaylist: browserPlaylistSelect?.value === 'full' ? 'full' : 'single',
        };
    }

    function refreshBrowserDownloadSummary() {
        const smartOn = browserSmartDownloadCheckbox ? browserSmartDownloadCheckbox.checked : true;
        [browserFormatSelect, browserPlaylistSelect].forEach((select) => { if (select) select.disabled = !smartOn; });
        if (browserQualitySelect) browserQualitySelect.disabled = !smartOn || !browserFormatSelect?.value;
        document.querySelector('#browserDownloadsSection .smart-dl-card')?.classList.toggle('is-on', smartOn);
        renderBrowserDownloadPreview(document.getElementById('browserDownloadSummary'), readBrowserDownloadChoices());
    }

    function showBrowserDownloadChoices() {
        if (!browserFormatSelect) return;
        if (browserSmartDownloadCheckbox) browserSmartDownloadCheckbox.checked = userSettings.browserSmartDownload !== false;
        const format = selectHasValue(browserFormatSelect, userSettings.browserFormat) ? userSettings.browserFormat : '';
        browserFormatSelect.value = format;
        fillBrowserQualityOptions(format, userSettings.browserQuality || 'highest');
        if (browserPlaylistSelect) browserPlaylistSelect.value = userSettings.browserPlaylist === 'full' ? 'full' : 'single';
        refreshBrowserDownloadSummary();
    }

    browserFormatSelect?.addEventListener('change', () => {
        fillBrowserQualityOptions(browserFormatSelect.value, browserQualitySelect?.value || 'highest');
        refreshBrowserDownloadSummary();
    });
    [browserQualitySelect, browserPlaylistSelect, browserSmartDownloadCheckbox].forEach((control) => {
        control?.addEventListener('change', refreshBrowserDownloadSummary);
    });

    window.electronAPI?.onExternalLink?.(handleExternalLink)
        ?.then((links) => (links || []).forEach((link) => void handleExternalLink(link)))
        .catch((error) => console.warn('Could not read links from the browser:', error));

    async function openCookiesHelperFlow() {
        if (window.electronAPI && window.electronAPI.openCookiesHelper) {
            await window.electronAPI.openCookiesHelper();
            return;
        }
        window.open('public/cookies.html', 'ImportCookies', 'width=600,height=500');
    }

    // Shows the failed page in its own window so the user can pass the site's
    // check. The main process saves that window's session when it closes.
    async function openVerificationFlow(url = '') {
        const pageUrl = url || failureHelpUrl || extractDownloadUrls(youtubeUrlInput?.value || '')[0] || '';
        if (!pageUrl || !window.electronAPI?.openVerificationWindow) {
            return openCookiesHelperFlow();
        }
        showStatus(t('Complete the check in the window that opened, then close it.'), 'youtube', 'info');
        // The help panel this check was opened from; a later failure may replace it.
        const helpRevision = failureHelpRevision;
        const result = await window.electronAPI.openVerificationWindow(pageUrl);
        if (!result?.success) {
            showStatus(serverError(result, t('The verification window could not be opened.')), 'youtube', 'error');
            return;
        }
        if (!result.saved) {
            showStatus(t('The verification window did not leave a session to save. Try again, or import cookies instead.'), 'youtube', 'error');
            return;
        }
        refreshCookieHealth();
        const waiting = [...downloadItemsState]
            .filter(([, state]) => state.status === 'error' && state.retryable && state.failureKind === 'site_check')
            .map(([itemId]) => itemId);
        let retried = 0;
        for (const itemId of waiting) {
            if (await handleRetryDownload(itemId)) retried += 1;
        }
        showStatus(
            retried
                ? t.plural(retried, 'Session saved. Retrying {count} download.', 'Session saved. Retrying {count} downloads.')
                : t('Session saved. Start the download again.'),
            'youtube',
            'success'
        );
        if (retried && failureHelpRevision === helpRevision) setElementHiddenState(failureHelpPanel, true);
    }

    async function getSavedCookiesInfo() {
        if (!window.electronAPI || !window.electronAPI.getCookiesTxt) {
            return {
                available: false,
                hasCookies: false,
                content: '',
                path: ''
            };
        }

        try {
            const result = await window.electronAPI.getCookiesTxt();
            const content = String(result?.content || '').trim();
            return {
                available: true,
                hasCookies: Boolean(result?.success && content.length > 50),
                content,
                path: result?.path || ''
            };
        } catch (error) {
            console.error('Unable to read saved cookies:', error);
            return {
                available: true,
                hasCookies: false,
                content: '',
                path: ''
            };
        }
    }

    async function openConfiguredDownloadFolder() {
        const folderPath = getDownloadFolder() || downloadFolderInput?.value || localStorage.getItem('downloadFolder') || '';
        if (!folderPath) {
            showAlert(t('No download folder is configured yet.'), t('Download Folder'));
            return;
        }
        if (window.electronAPI && window.electronAPI.openPathInExplorer) {
            const result = await window.electronAPI.openPathInExplorer(folderPath, folderPath);
            if (!result?.success) {
                showAlert(t('Unable to open this folder: {error}', { error: serverError(result, t('Unknown error')) }), t('Open Folder Failed'));
            }
            return;
        }
        showAlert(t('Open folder is only available in the desktop app.'), t('Not Available'));
    }

    function hideFailureHelp({ dismissed = false } = {}) {
        // Download activity clears failure help but leaves the login warning up.
        if (failureHelpKind === 'cookies') {
            if (!dismissed) return;
            rememberCookieWarningDismissed();
        }
        failureHelpKind = null;
        setElementHiddenState(failureHelpPanel, true);
        if (failureHelpTitle) {
            failureHelpTitle.textContent = t('We found a likely cause');
        }
        if (failureHelpDescription) {
            failureHelpDescription.textContent = '';
        }
        if (failureHelpSteps) {
            failureHelpSteps.innerHTML = '';
        }
        if (failureHelpPrimaryBtn) {
            failureHelpPrimaryBtn.textContent = '';
        }
        failureHelpActionHandler = null;
        setElementHiddenState(failureHelpActions, true);
    }

    // The site's name, as people say it.
    function siteNameOf(url) {
        if (/^https?:\/\/(?:www\.)?youtu\.be\//i.test(url || '')) return 'YouTube';
        return url ? window.subscriptionLinks.followSiteName({ url }) : '';
    }

    // The words come from public/failure-help.js; this adds what the button does.
    function buildFailureHelpConfig(errorMessage, { cause = '', url = '', itemId = null } = {}) {
        const help = window.failureHelp.describe(cause, errorMessage, { site: siteNameOf(url), t });
        const actions = {
            sign_in: () => openSignInFix({ url, group: help.id }),
            verify: () => openVerificationFlow(url),
            retry: () => retryFailedDownloads(help.id, itemId),
            open_page: () => window.electronAPI?.openPageInBrowser?.('', url),
            new_link: () => askForNewLink(),
            choose_folder: () => chooseFolderAndRetry(help.id, itemId),
            update_tools: () => updateToolsAndRetry(help.id, itemId),
            choose_quality: () => chooseAnotherQuality(url)
        };
        // Nothing to open when the failure came without its page.
        const usable = url || !['open_page', 'verify', 'sign_in'].includes(help.action);
        return { ...help, helpUrl: window.failureHelp.helpUrl(help.id, t.lang), steps: [], action: usable ? actions[help.action] : actions.retry, actionLabel: usable ? help.actionLabel : t('Try again') };
    }

    // Retries every failed download with the same cause. A link that failed
    // before it was a download (reading its details) is read again.
    async function retryFailedDownloads(kind, itemId, options = {}) {
        const waiting = [...downloadItemsState]
            .filter(([id, state]) => state.status === 'error' && state.retryable && (id === itemId || state.failureKind === kind))
            .map(([id]) => id);
        let retried = 0;
        for (const id of waiting) {
            if (await handleRetryDownload(id, options)) retried += 1;
        }
        if (!waiting.length) scheduleYoutubePreview({ immediate: true, showErrors: true, forceRefresh: true });
        if (retried) hideFailureHelp();
        return retried;
    }

    function askForNewLink() {
        window.electronAPI?.showMainWindow?.();
        youtubeUrlInput.focus();
        youtubeUrlInput.select();
        youtubeUrlInput.scrollIntoView({ block: 'center' });
    }

    async function chooseFolderAndRetry(kind, itemId) {
        const folder = await window.electronAPI?.openFolderDialog?.();
        if (!folder) return;
        userSettings.downloadFolder = folder;
        localStorage.setItem('downloadFolder', folder);
        saveUserSettingsToStorage();
        if (downloadFolderInput) downloadFolderInput.value = folder;
        await retryFailedDownloads(kind, itemId, { downloadFolder: folder });
    }

    async function updateToolsAndRetry(kind, itemId) {
        showStatus(t('Updating the download tools...'), 'youtube', 'info');
        try {
            await window.updateTools();
        } catch (error) {
            console.warn('Could not update the download tools:', error);
        }
        await retryFailedDownloads(kind, itemId);
    }

    function chooseAnotherQuality(url) {
        if (url && !youtubeUrlInput.value.trim()) setUrlFieldText(url);
        qualitySelect.scrollIntoView({ block: 'center' });
        (qualitySelect.parentElement.querySelector('button') || qualitySelect).focus();
    }

    // 'failure' after a failed download, 'cookies' for the login expiry warning.
    let failureHelpKind = null;
    // The page behind the failure the help panel is currently explaining.
    let failureHelpUrl = '';
    // Counts every time the panel shows something new.
    let failureHelpRevision = 0;

    function showFailureHelp(errorMessage, { url = '', ...details } = {}) {
        if (!failureHelpPanel || !errorMessage) return;
        failureHelpUrl = url || '';
        renderHelpPanel(buildFailureHelpConfig(errorMessage, { url, ...details }), t('Why did this fail?'), 'failure');
    }

    function renderHelpPanel(config, eyebrow, kind) {
        failureHelpKind = kind;
        failureHelpRevision += 1;
        if (failureHelpEyebrow) {
            failureHelpEyebrow.textContent = eyebrow;
        }
        if (failureHelpTitle) {
            failureHelpTitle.textContent = config.title;
        }
        if (failureHelpDescription) {
            failureHelpDescription.textContent = config.description;
        }
        if (failureHelpSteps) {
            failureHelpSteps.innerHTML = '';
            config.steps.forEach((step) => {
                const listItem = document.createElement('li');
                listItem.textContent = step;
                failureHelpSteps.appendChild(listItem);
            });
        }

        if (failureHelpPrimaryBtn && config.actionLabel && typeof config.action === 'function') {
            failureHelpPrimaryBtn.innerHTML = `<i class="fas fa-arrow-right"></i> ${escapeHtml(config.actionLabel)}`;
            failureHelpActionHandler = config.action;
            setElementHiddenState(failureHelpActions, false);
        } else {
            failureHelpActionHandler = null;
            setElementHiddenState(failureHelpActions, true);
        }

        if (failureHelpLink) {
            failureHelpLink.hidden = !config.helpUrl;
            if (config.helpUrl) failureHelpLink.href = config.helpUrl;
        }

        setElementHiddenState(failureHelpPanel, false);
    }

    function getHealthStateLabel(state) {
        if (state === 'pass') return t('Ready');
        if (state === 'warn') return t('Needs attention');
        if (state === 'fail') return t('Blocked');
        return t('Checking');
    }

    function formatHealthTimestamp(isoValue) {
        if (!isoValue) return '';
        try {
            return t.formatDate(new Date(isoValue), {
                dateStyle: 'medium',
                timeStyle: 'short'
            });
        } catch (_) {
            return '';
        }
    }

    function renderSetupHealthList(result) {
        if (!setupHealthSummary || !setupHealthList || !setupHealthTimestamp) return;
        setupHealthSummary.textContent = result.summary;
        setupHealthTimestamp.textContent = result.checkedAt
            ? t('Last checked: {time}', { time: formatHealthTimestamp(result.checkedAt) })
            : '';
        setupHealthList.innerHTML = '';

        result.items.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'setup-health-item';

            const heading = document.createElement('div');
            heading.className = 'setup-health-item-heading';

            const label = document.createElement('span');
            label.className = 'setup-health-item-label';
            label.textContent = item.label;

            const badge = document.createElement('span');
            badge.className = `setup-health-state-pill state-${item.state}`;
            badge.textContent = getHealthStateLabel(item.state);

            heading.append(label, badge);

            const detail = document.createElement('p');
            detail.className = 'setup-health-item-detail';
            detail.textContent = item.detail;

            row.append(heading, detail);
            setupHealthList.appendChild(row);
        });
    }

    function renderSetupHealthResult(result) {
        latestSetupHealthResult = result;
        renderSetupHealthList(result);
    }

    function renderSetupHealthLoading(message) {
        const loadingResult = {
            summary: message === undefined ? t('Checking your local setup...') : message,
            checkedAt: '',
            items: [
                { label: t('Network'), state: 'checking', detail: t('Checking connection status...') },
                { label: 'yt-dlp', state: 'checking', detail: t('Checking local yt-dlp installation...') },
                { label: 'FFmpeg', state: 'checking', detail: t('Checking local FFmpeg installation...') },
                { label: t('Cookies helper'), state: 'checking', detail: t('Checking cookies helper availability...') },
                { label: t('Download folder'), state: 'checking', detail: t('Checking folder access and permissions...') }
            ]
        };
        renderSetupHealthResult(loadingResult);
    }

    async function getResolvedDownloadFolderPath() {
        const configuredFolder = getDownloadFolder() || downloadFolderInput?.value || localStorage.getItem('downloadFolder') || '';
        if (configuredFolder) {
            return configuredFolder;
        }
        if (window.electronAPI && window.electronAPI.getDefaultDownloadFolder) {
            try {
                return await window.electronAPI.getDefaultDownloadFolder();
            } catch (error) {
                console.error('Failed to resolve default download folder for health check:', error);
            }
        }
        return '';
    }

    function getToolHealthItem(label, toolInfo, unavailableMessage) {
        const version = toolInfo?.version;
        const versionText = String(version || '').trim();
        const missingVersion = !versionText || /not found|missing|unknown|n\/a|error/i.test(versionText);

        if (missingVersion) {
            return {
                label,
                state: 'fail',
                detail: unavailableMessage
            };
        }

        return {
            label,
            state: 'pass',
            detail: t('Detected {version}', { version: versionText })
        };
    }

    async function runSetupHealthCheck(options = {}) {
        const announce = options.announce === true;

        renderSetupHealthLoading(options.loadingMessage);

        const folderPath = await getResolvedDownloadFolderPath();
        const isOnline = navigator.onLine !== false;

        let toolsStatus = null;
        try {
            toolsStatus = await window.checkToolsStatus();
        } catch (error) {
            console.error('Setup health check could not read tool status:', error);
        }

        const cookiesData = await getSavedCookiesInfo();

        let folderExists = false;
        let folderAccess = null;
        try {
            if (folderPath && window.electronAPI && window.electronAPI.pathExists) {
                folderExists = await window.electronAPI.pathExists(folderPath);
            }
            if (folderExists && window.electronAPI && window.electronAPI.testFolderAccess) {
                folderAccess = await window.electronAPI.testFolderAccess(folderPath);
            }
        } catch (error) {
            console.error('Setup health check could not verify folder access:', error);
        }

        const items = [];
        items.push({
            label: t('Network'),
            state: isOnline ? 'pass' : 'fail',
            detail: isOnline
                ? t('Internet connection looks available.')
                : t('No internet connection detected. Fetching video info and downloads will stay disabled.')
        });

        if (!toolsStatus) {
            items.push({
                label: 'yt-dlp',
                state: 'warn',
                detail: t('Could not query the local tool service for yt-dlp.')
            });
            items.push({
                label: 'FFmpeg',
                state: 'warn',
                detail: t('Could not query the local tool service for FFmpeg.')
            });
        } else {
            items.push(getToolHealthItem('yt-dlp', toolsStatus.ytdlp, t('yt-dlp is missing or not responding.')));
            items.push(getToolHealthItem('FFmpeg', toolsStatus.ffmpeg, t('FFmpeg is missing or not responding.')));
        }

        if (!window.electronAPI || !window.electronAPI.openCookiesHelper) {
            items.push({
                label: t('Cookies helper'),
                state: 'fail',
                detail: t('Cookies helper is unavailable in this environment.')
            });
        } else if (cookiesData.hasCookies) {
            items.push({
                label: t('Cookies helper'),
                state: 'pass',
                detail: t('Your cookies.txt is saved. A download is needed to check whether the site accepts this session.')
            });
        } else {
            items.push({
                label: t('Cookies helper'),
                state: 'warn',
                detail: t('No personal cookies.txt imported yet. Import your own cookies only if a site requires sign-in, age checks, or account access.')
            });
        }

        if (!folderPath) {
            items.push({
                label: t('Download folder'),
                state: 'fail',
                detail: t('No download folder is configured yet.')
            });
        } else if (!folderExists) {
            items.push({
                label: t('Download folder'),
                state: 'fail',
                detail: t('The selected download folder does not exist.')
            });
        } else if (folderAccess?.success) {
            items.push({
                label: t('Download folder'),
                state: 'pass',
                detail: t('Folder exists and is writable.')
            });
        } else if (folderAccess?.error) {
            items.push({
                label: t('Download folder'),
                state: 'fail',
                detail: t('Folder access failed: {error}', { error: serverError(folderAccess) })
            });
        } else {
            items.push({
                label: t('Download folder'),
                state: 'warn',
                detail: t('Folder exists, but write access could not be fully verified here.')
            });
        }

        const blockingCount = items.filter((item) => item.state === 'fail').length;
        const warningCount = items.filter((item) => item.state === 'warn').length;
        const summary = blockingCount === 0 && warningCount === 0
            ? t('Setup looks ready. yt-dlp, FFmpeg, cookies helper, folder access, and network all checked out.')
            : t('Setup check found {issues} and {warnings}.', {
                issues: t.plural(blockingCount, '{count} blocking issue', '{count} blocking issues'),
                warnings: t.plural(warningCount, '{count} warning', '{count} warnings')
            });

        const result = {
            summary,
            checkedAt: new Date().toISOString(),
            items
        };

        localStorage.setItem(SETUP_HEALTH_RUN_KEY, 'true');
        renderSetupHealthResult(result);

        if (announce) {
            announceLiveMessage(summary);
        }

        return result;
    }

    let lastFocusedElement = null;
    const modalOpeners = new WeakMap();

    function getFocusableElements(container) {
        if (!container) return [];
        return Array.from(container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
            .filter((element) => !element.hasAttribute('disabled') && element.getAttribute('aria-hidden') !== 'true');
    }

    function openModalWithFocus(modal, preferredFocusElement) {
        if (!modal) return;
        lastFocusedElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        // Each dialog remembers what opened it, so one opened over another
        // (the extension guide over Settings) does not take its place.
        if (modal.style.display !== 'flex') modalOpeners.set(modal, lastFocusedElement);
        modal.style.display = 'flex';
        modal.setAttribute('aria-hidden', 'false');
        document.body.classList.add('modal-open');
        const focusTarget = preferredFocusElement || getFocusableElements(modal)[0];
        window.setTimeout(() => {
            focusTarget?.focus();
        }, 0);
    }

    function closeModalWithFocusRestore(modal) {
        if (!modal) return;
        modal.style.display = 'none';
        modal.setAttribute('aria-hidden', 'true');
        document.body.classList.remove('modal-open');
        const opener = modalOpeners.has(modal) ? modalOpeners.get(modal) : lastFocusedElement;
        modalOpeners.delete(modal);
        if (opener && opener.isConnected) {
            opener.focus();
        }
    }

    // --- WebSocket Connection ---
    // Only connect WebSocket if on index.html (where download functionality is)
    if (document.getElementById('youtubeDownloader')) {
        updateNetworkUI();
        connectWebSocket();
    }

    window.addEventListener('online', () => {
        updateNetworkUI({ announce: true });
        if (latestSetupHealthResult || !localStorage.getItem(SETUP_HEALTH_RUN_KEY)) {
            void runSetupHealthCheck();
        }
    });
    window.addEventListener('offline', () => {
        updateNetworkUI({ announce: true });
        if (latestSetupHealthResult || !localStorage.getItem(SETUP_HEALTH_RUN_KEY)) {
            void runSetupHealthCheck();
        }
    });
    window.addEventListener('focus', () => {
        if (latestSetupHealthResult && setupHealthSection && !setupHealthSection.classList.contains('is-hidden-initial')) {
            void runSetupHealthCheck();
        }
    });

    async function connectWebSocket() {
        const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const baseWsUrl = `${wsProtocol}//${window.location.hostname}:${window.location.port}?clientId=${encodeURIComponent(clientId)}`;
        const wsUrl = window.localApiAuth && typeof window.localApiAuth.buildWebSocketUrl === 'function'
            ? await window.localApiAuth.buildWebSocketUrl(baseWsUrl)
            : baseWsUrl;
        console.log(`Attempting to connect to WebSocket: ${wsUrl}`);

        ws = new WebSocket(wsUrl);
        window.ws = ws; // Make it globally accessible

        ws.onopen = () => {
            reportedBrowserChoices = '';
            reportBrowserChoicesSoon();
            void flushDismissedDownloads();
            console.log('WebSocket connection established.');
            setServerConnection('ready');
            void refreshCookieHealth({ warn: true });

            const connectionIndicators = document.querySelectorAll('.connection-status');
            connectionIndicators.forEach(indicator => {
                indicator.textContent = t('Connected');
                indicator.className = 'connection-status connected';
            });

            const autoUpdateEnabled = true;
            sendMessageToServer('auto_update_preference', { enabled: autoUpdateEnabled });
            console.log(`Sent auto-update preference to server: ${autoUpdateEnabled ? 'enabled' : 'disabled'}`);
        };

        ws.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);
                console.log('WebSocket message received:', data);

                // Handle ready message specifically
                if (data.type === 'ready') {
                    console.log('Server ready message received');
                    setServerConnection('ready');
                    return;
                }

                handleWebSocketMessage(data);
            } catch (error) {
                console.error('Error parsing WebSocket message:', error);
                const currentStatusDiv = youtubeStatusDiv;
                if (currentStatusDiv) {
                    showStatus(t('Error processing message from server.'), 'youtube', 'error');
                }
            }
        };

        ws.onclose = () => {
            console.log('WebSocket connection closed. Attempting to reconnect...');
            setServerConnection('reconnecting');
            setTimeout(connectWebSocket, 3000);
        };

        ws.onerror = (error) => {
            // onclose always follows and moves the status pill to "Reconnecting".
            console.error('WebSocket error:', error);
        };
    }

    // True when the message went out.
    function sendMessageToServer(type, payload) {
        if (ws && ws.readyState === WebSocket.OPEN) {
            const message = JSON.stringify({ type, ...payload });
            ws.send(message);
            console.log('WebSocket message sent:', message);
            return true;
        }
        console.error('WebSocket is not connected.');
        const currentStatusDiv = youtubeStatusDiv;
        if (currentStatusDiv) {
            showStatus(t('Not connected to server yet.'), 'youtube', 'error', t('Not connected'));
        }
        return false;
    }

    // --- Message Handling ---
    function handleWebSocketMessage(data) {
        const { type, message, itemId, downloadUrl, filename, title, actualSize, percent, rawSpeed, speedBytesPerSec, source = activeDownloader, isPlaylistItem, playlistIndex, playlistId, playlistTitle, thumbnail, fullPath, downloadFolder, format, quality, videoUrl, cause } = data;
        if (itemId && (dismissedDownloadItems.has(itemId))) return;
        const currentItemState = downloadItemsState.get(itemId);
        // `message` stays English for the checks below; `shownMessage` is what the user reads.
        const shownMessage = serverText(data);

        if (type === 'external_link') {
            void handleExternalLink(data);
            return;
        }
        if (type === 'browser_choices') {
            applyBrowserChoices(data);
            return;
        }
        if (type === 'sign_in_saved') {
            void finishSignInFix(data);
            return;
        }

        // Hide playlist meta items (e.g., 'Fetching playlist: ...')
        if (type === 'queued' && title && title.startsWith('Fetching playlist:')) {
            return;
        }

        const linksArea = getLinksArea(source);
        // Only process download-specific UI updates if the linksArea for that source exists
        if (!linksArea && ['queued', 'item_info', 'progress', 'complete', 'error', 'cancel_confirm'].includes(type)) {
            console.warn(`Download links area for source "${source}" not found on this page. Skipping UI update for item ${itemId}, type ${type}.`);
            return;
        }

        switch (type) {
            case 'queued':
                createDownloadItemStructure(itemId, title || t('Processing...'), source, isPlaylistItem);
                if (format) {
                    updateDownloadItemFormat(itemId, format, source);
                }
                if (quality) {
                    updateDownloadItemQuality(itemId, quality, source);
                }
                if (thumbnail) {
                    updateDownloadItemThumbnail(itemId, thumbnail);
                }
                if (data.fromBrowser) {
                    markDownloadItemFromBrowser(itemId, data.fromBrowser);
                }
                updateDownloadItemStatus(itemId, shownMessage || t('Queued...'), source);
                // Show pause/play button and remove button immediately for queued items
                const queuedItemDiv = document.getElementById(`item-${itemId}`);
                if (queuedItemDiv) {
                    const pausePlayBtn = queuedItemDiv.querySelector('.item-pause-play-btn');
                    const removeBtn = queuedItemDiv.querySelector('.item-remove-btn');
                    if (pausePlayBtn) pausePlayBtn.style.display = 'inline-flex';
                    if (removeBtn) removeBtn.style.display = 'inline-flex';
                }
                const queuedItemState = downloadItemsState.get(itemId);
                if (queuedItemState) {
                    queuedItemState.status = 'queued';
                    if (format) queuedItemState.format = format;
                    if (quality) queuedItemState.quality = quality;
                    if (thumbnail) queuedItemState.thumbnail = thumbnail;
                }
                updateDownloadStats();
                break;
            case 'item_info':
                if (!downloadItemsState.has(itemId)) {
                    createDownloadItemStructure(itemId, title || t('Fetching info...'), source, isPlaylistItem);
                    // Show pause/play button and remove button for new items
                    const newItemDiv = document.getElementById(`item-${itemId}`);
                    if (newItemDiv) {
                        const pausePlayBtn = newItemDiv.querySelector('.item-pause-play-btn');
                        const removeBtn = newItemDiv.querySelector('.item-remove-btn');
                        if (pausePlayBtn) pausePlayBtn.style.display = 'inline-flex';
                        if (removeBtn) removeBtn.style.display = 'inline-flex';
                    }
                }
                updateDownloadItemTitle(itemId, title, source);
                if (format) {
                    updateDownloadItemFormat(itemId, format, source);
                }
                if (quality) {
                    updateDownloadItemQuality(itemId, quality, source);
                }
                if (thumbnail) updateDownloadItemThumbnail(itemId, thumbnail);
                if (currentItemState) {
                    currentItemState.title = title;
                    if (thumbnail) currentItemState.thumbnail = thumbnail;
                    if (fullPath) currentItemState.fullPath = fullPath;
                    if (format) currentItemState.format = format;
                    if (quality) currentItemState.quality = quality;
                }
                break;
            case 'progress':
                updateDownloadItemProgress(itemId, shownMessage, percent, rawSpeed, source, speedBytesPerSec);
                // Progress arrives several times a second per download. The
                // counters only change when an item starts downloading.
                if (currentItemState && currentItemState.status !== 'downloading') {
                    currentItemState.status = 'downloading';
                    updateDownloadStats();
                }
                break;
            case 'complete':
                // Read before the item is marked complete: a repeated message is not a second download.
                const alreadyComplete = currentItemState?.status === 'complete';
                // Use clean title from server if available, otherwise fall back to filename or title
                const displayTitle = data.title || title || filename || t('Download complete');
                updateDownloadItemComplete(itemId, message, downloadUrl, filename, actualSize, source, fullPath, downloadFolder, thumbnail, displayTitle, shownMessage);
                if (userSettings.notificationSound && completionSound) playNotificationSound();
                // Only show notification if user is not on video tab or window is not focused
                const isOnVideoTab = activeDownloader === 'youtube';
                const isWindowFocused = document.hasFocus();
                if (userSettings.notificationPopup && !(isOnVideoTab && isWindowFocused)) {
                    showDesktopNotification(displayTitle, shownMessage || t('Download complete!'));
                }
                if (userSettings.removeCompleted) {
                    setTimeout(() => handleRemoveDownloadItem(itemId, source), 5000);
                }
                if (currentItemState) currentItemState.status = 'complete';
                if (!alreadyComplete) noteCompletedDownloadForSupportPopup();
                // Fix playlist categorization
                let subtabKey = source;
                if (source === 'youtube') {
                    if (currentItemState && currentItemState.isPlaylist) {
                        subtabKey = 'youtubePlaylists';
                    } else {
                        subtabKey = 'youtubeSingles';
                    }
                }
                scanDownloadFolderAndUpdateHistory();
                const history = readStoredHistory();

                // Build history item with playlist info for folder grouping
                const historyItem = {
                    name: displayTitle || filename,
                    path: downloadUrl,
                    fullPath: fullPath || null,  // Absolute path from server for reliable file location
                    folder: downloadFolder || getDownloadFolder(),
                    type: subtabKey === 'youtube' ? 'youtubeSingles' : subtabKey,
                    size: actualSize || 'N/A',
                    mtime: new Date().toISOString(),
                    thumbnail: (thumbnail || currentItemState?.thumbnail) || null,
                    clientId: clientId, // Machine-specific ID
                    // Add playlist info for folder grouping (prefer data from server)
                    isPlaylistItem: data.isPlaylistItem || currentItemState?.isPlaylistItem || false,
                    playlistId: data.playlistId || playlistId || currentItemState?.parentPlaylistId || null,
                    playlistTitle: data.playlistTitle || playlistTitle || currentItemState?.playlistTitle || null,
                    format: format || currentItemState?.format || null,
                    quality: quality || currentItemState?.quality || null
                };

                history.unshift(historyItem);
                persistStoredHistory(history);
                updateDownloadStats();
                break;
            case 'error':
                if (!itemId) {
                    showStatus(shownMessage || t('Download request failed.'), 'youtube', 'error');
                    showFailureHelp(message, { cause, url: videoUrl });
                    if (data.expected !== true) openFailurePopup(message, { cause, url: videoUrl });
                    break;
                }
                createDownloadItemStructure(itemId, title || t('Download failed'), source, isPlaylistItem);
                updateDownloadItemError(itemId, message, source, { displayMessage: shownMessage, videoUrl, cause });
                break;
            case 'cancel_confirm':
                dismissedDownloadItems.add(itemId);
                removeDownloadItemFromUI(itemId);
                break;
            case 'pause_confirm':
                // Update UI to show paused state
                updateDownloadItemStatus(itemId, shownMessage || t('Download paused.'), source, 'info');
                if (currentItemState) currentItemState.status = 'paused';
                // Update the pause/play button to show play icon
                const pausedItemDiv = document.getElementById(`item-${itemId}`);
                if (pausedItemDiv) {
                    const pausePlayBtn = pausedItemDiv.querySelector('.item-pause-play-btn');
                    if (pausePlayBtn) setPausePlayButtonState(pausePlayBtn, true);
                    // Hide progress bar when paused
                    const progressBarContainer = pausedItemDiv.querySelector('.progress-bar-container');
                    if (progressBarContainer) progressBarContainer.style.display = 'none';
                }
                updateDownloadStats();
                break;
            case 'tool_update_complete':
                // Handle automatic tool update notifications (yt-dlp only for auto-updates)
                if ((data.ytdlp && data.ytdlp.updated) || (data.ffmpeg && data.ffmpeg.updated)) {
                    const updateMsg = [
                        data.ytdlp?.updated ? t('yt-dlp updated: {oldVersion} → {newVersion}', { oldVersion: data.ytdlp.oldVersion, newVersion: data.ytdlp.newVersion }) : '',
                        data.ffmpeg?.updated ? t('FFmpeg updated to {version}', { version: data.ffmpeg.newVersion }) : ''
                    ].filter(Boolean).join(' · ');
                    console.log(updateMsg);
                    if (userSettings.notificationPopup) {
                        showDesktopNotification(t('Tool Updated'), updateMsg);
                    }
                    // Show status message
                    const statusDivForUpdate = youtubeStatusDiv;
                    if (statusDivForUpdate) {
                        showStatus(updateMsg, 'youtube', 'success');
                    }
                }
                break;
            case 'status':
                const statusDivForGeneral = youtubeStatusDiv;
                if (statusDivForGeneral) {
                    if (isPotentialRateLimitMessage(message)) {
                        showPotentialRateLimitNotice(shownMessage);
                    } else {
                        showStatus(shownMessage, 'youtube', 'info');
                    }
                }
                // If this is a download status message, show the pause/play button and remove button
                if (message && message.includes('Downloading') && itemId) {
                    const itemDiv = document.getElementById(`item-${itemId}`);
                    if (itemDiv) {
                        const pausePlayBtn = itemDiv.querySelector('.item-pause-play-btn');
                        const removeBtn = itemDiv.querySelector('.item-remove-btn');
                        if (pausePlayBtn) pausePlayBtn.style.display = 'inline-flex';
                        if (removeBtn) removeBtn.style.display = 'inline-flex';
                    }
                }
                break;
            case 'subscriptions_changed':
                scheduleSubscriptionsRefresh();
                break;
            case 'playlist_complete':
                const statusDivForPlaylist = youtubeStatusDiv;
                if (statusDivForPlaylist) {
                    showStatus(shownMessage || t('Playlist processing finished.'), 'youtube', 'success');
                }
                break;
            default:
                console.warn('Unknown WebSocket message type:', type);
        }
    }

    // --- UI Updates ---
    function getLinksArea(source) {
        void source;
        return youtubeDownloadLinksArea;
    }

    // The paused state lives in data-paused; the icon, tooltip and label follow it.
    function setPausePlayButtonState(button, paused) {
        if (!button) return;
        button.dataset.paused = paused ? 'true' : 'false';
        button.innerHTML = paused ? '<i class="fas fa-play"></i>' : '<i class="fas fa-pause"></i>';
        const label = paused ? t('Resume download') : t('Pause download');
        button.title = label;
        button.setAttribute('aria-label', label);
    }

    function createDownloadItemStructure(itemId, titleText, source, isPlaylistItem = false) {
        const linksArea = getLinksArea(source);
        if (!linksArea || downloadItemsState.has(itemId) || dismissedDownloadItems.has(itemId)) return;

        const itemDiv = document.createElement('div');
        itemDiv.className = 'download-item';
        itemDiv.id = `item-${itemId}`;
        itemDiv.dataset.itemId = itemId;

        const thumbnailContainer = document.createElement('div');
        thumbnailContainer.className = 'item-thumbnail-container';

        const thumbnailImg = document.createElement('img');
        thumbnailImg.className = 'item-thumbnail';
        thumbnailImg.src = LOCAL_THUMBNAIL_PLACEHOLDER;
        thumbnailImg.alt = t('{title} thumbnail', { title: titleText });
        thumbnailImg.addEventListener('error', () => {
            thumbnailImg.src = LOCAL_THUMBNAIL_PLACEHOLDER;
        }, { once: true });
        thumbnailContainer.appendChild(thumbnailImg);

        const tagsContainer = document.createElement('div');
        tagsContainer.className = 'item-tags-container';

        const formatTag = document.createElement('span');
        formatTag.className = 'item-format-tag';
        formatTag.textContent = '';
        formatTag.style.display = 'none';
        tagsContainer.appendChild(formatTag);

        const qualityTag = document.createElement('span');
        qualityTag.className = 'item-quality-tag';
        qualityTag.textContent = '';
        qualityTag.style.display = 'none';
        tagsContainer.appendChild(qualityTag);

        thumbnailContainer.appendChild(tagsContainer);
        itemDiv.appendChild(thumbnailContainer);

        const itemContentDiv = document.createElement('div');
        itemContentDiv.className = 'item-content';

        const titleDiv = document.createElement('div');
        titleDiv.className = 'item-title';
        titleDiv.textContent = titleText;
        itemContentDiv.appendChild(titleDiv);

        const statusDiv = document.createElement('div');
        statusDiv.className = 'item-status';
        statusDiv.textContent = t('Queued...');
        statusDiv.setAttribute('role', 'status');
        statusDiv.setAttribute('aria-live', 'polite');
        itemContentDiv.appendChild(statusDiv);

        const progressBarContainer = document.createElement('div');
        progressBarContainer.className = 'progress-bar-container';
        progressBarContainer.style.display = 'none';
        progressBarContainer.setAttribute('role', 'progressbar');
        progressBarContainer.setAttribute('aria-label', t('{title} download progress', { title: titleText }));
        progressBarContainer.setAttribute('aria-valuemin', '0');
        progressBarContainer.setAttribute('aria-valuemax', '100');
        progressBarContainer.setAttribute('aria-valuenow', '0');
        progressBarContainer.setAttribute('aria-valuetext', t('Queued'));

        const progressBar = document.createElement('div');
        progressBar.className = 'progress-bar';
        progressBarContainer.appendChild(progressBar);
        itemContentDiv.appendChild(progressBarContainer);

        const linkDiv = document.createElement('div');
        linkDiv.className = 'item-link';
        itemContentDiv.appendChild(linkDiv);

        itemDiv.appendChild(itemContentDiv);

        const buttonsDiv = document.createElement('div');
        buttonsDiv.className = 'item-buttons';

        // Control buttons row (pause, play, remove)
        const controlButtonsDiv = document.createElement('div');
        controlButtonsDiv.className = 'item-control-buttons';

        const pausePlayBtn = document.createElement('button');
        pausePlayBtn.className = 'item-control-btn item-pause-play-btn';
        setPausePlayButtonState(pausePlayBtn, false);
        pausePlayBtn.style.display = 'none';
        pausePlayBtn.onclick = () => handlePausePlayToggle(itemId, source);
        controlButtonsDiv.appendChild(pausePlayBtn);

        const removeBtn = document.createElement('button');
        removeBtn.className = 'item-control-btn item-remove-btn';
        removeBtn.innerHTML = '<i class="fas fa-times"></i>';
        removeBtn.title = t('Remove this item');
        removeBtn.setAttribute('aria-label', t('Remove this item'));
        removeBtn.style.display = 'none';
        removeBtn.onclick = () => handleRemoveDownloadItem(itemId, source);
        controlButtonsDiv.appendChild(removeBtn);

        const retryBtn = document.createElement('button');
        retryBtn.className = 'item-control-btn item-retry-btn';
        retryBtn.innerHTML = '<i class="fas fa-rotate-right" aria-hidden="true"></i>';
        retryBtn.title = t('Retry this download');
        retryBtn.setAttribute('aria-label', t('Retry this download'));
        retryBtn.style.display = 'none';
        retryBtn.onclick = () => handleRetryDownload(itemId);
        controlButtonsDiv.appendChild(retryBtn);

        buttonsDiv.appendChild(controlButtonsDiv);

        // Cancel button (below control buttons)
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'item-cancel-btn';
        cancelBtn.textContent = t('Cancel');
        cancelBtn.setAttribute('aria-label', t('Cancel download'));
        cancelBtn.onclick = () => handleCancelDownload(itemId, source);
        buttonsDiv.appendChild(cancelBtn);

        itemDiv.appendChild(buttonsDiv);
        if (emptyDownloadState && clearYoutubeDownloadsBtn) {
            emptyDownloadState.style.display = 'none';
            clearYoutubeDownloadsBtn.style.display = 'block';
            linksArea.insertBefore(itemDiv, clearYoutubeDownloadsBtn);
        } else {
            linksArea.prepend(itemDiv);
        }

        downloadItemsState.set(itemId, {
            title: titleText,
            status: 'queued',
            source: source,
            domElement: itemDiv,
            isPlaylist: isPlaylistItem, // Store the playlist flag
            thumbnailEl: thumbnailImg,
            lastAnnouncedProgressBucket: -1,
            retryable: false
        });

        updateDownloadStats();
    }

    function updateDownloadItemStatus(itemId, statusText, source, statusType = 'info') {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            const statusEl = itemDiv.querySelector('.item-status');
            if (statusEl) {
                statusEl.textContent = statusText;
                statusEl.setAttribute('aria-label', statusText);
                statusEl.className = 'item-status';
                if (statusType === 'error') statusEl.classList.add('error-text');
                if (statusType === 'success') statusEl.classList.add('success-text');
                if (statusType === 'cancelled') statusEl.classList.add('cancelled-text');
            }
            const progressBarContainer = itemDiv.querySelector('.progress-bar-container');
            if (progressBarContainer && (statusType === 'error' || statusType === 'cancelled' || statusType === 'success')) {
                progressBarContainer.style.display = 'none';
            }
        }
    }

    function updateDownloadItemTitle(itemId, newTitle, source) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            const titleEl = itemDiv.querySelector('.item-title');
            if (titleEl) {
                titleEl.textContent = newTitle;
            }
        }
    }

    function updateDownloadItemThumbnail(itemId, thumbnailUrl) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv && thumbnailUrl) {
            const img = itemDiv.querySelector('.item-thumbnail');
            if (img) {
                img.src = thumbnailUrl;
            }
        }
    }

    function updateDownloadItemFormat(itemId, format, source) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv && format) {
            const formatTag = itemDiv.querySelector('.item-format-tag');
            if (formatTag) {
                formatTag.textContent = format.toUpperCase();
                formatTag.style.display = 'inline-block';
            }
        }
    }

    // Downloads sent by the browser extension carry that browser's icon.
    function markDownloadItemFromBrowser(itemId, browser) {
        const tags = document.getElementById(`item-${itemId}`)?.querySelector('.item-tags-container');
        if (!tags || tags.querySelector('.item-browser-tag')) return;
        const tag = document.createElement('span');
        tag.className = 'item-browser-tag';
        const label = t('Sent from {browser}', { browser });
        tag.title = label;
        tag.setAttribute('aria-label', label);
        tag.setAttribute('role', 'img');
        const icon = document.createElement('i');
        const iconName = browserIconClass(browser);
        icon.className = (iconName === 'fa-globe' ? 'fas ' : 'fab ') + iconName;
        icon.setAttribute('aria-hidden', 'true');
        tag.append(icon);
        tags.append(tag);
    }

    function updateDownloadItemQuality(itemId, quality, source) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv && quality) {
            const qualityTag = itemDiv.querySelector('.item-quality-tag');
            if (qualityTag) {
                let qualityText = quality;
                if (quality === 'highest') {
                    qualityText = t('Best');
                } else if (
                    ['8k', '4320', '4320p'].includes(String(quality).toLowerCase())
                ) {
                    qualityText = '8K';
                } else if (
                    ['4k', '2160', '2160p'].includes(String(quality).toLowerCase())
                ) {
                    qualityText = '4K';
                } else if (/^\d+$/.test(String(quality))) {
                    qualityText = `${quality}p`;
                }
                qualityTag.textContent = qualityText;
                qualityTag.style.display = 'inline-block';
            }
        }
    }

    // Fixed decimals in the UI language's number style (no thousands grouping,
    // like toFixed); "12.5" in English, "12,5" in German.
    function formatFixed(value, digits) {
        return t.formatNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
    }

    function formatPercent(value, digits = 0) {
        return t.formatNumber(value / 100, { style: 'percent', minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false });
    }

    function formatSpeed(speedBytesPerSec, unit) {
        if (typeof speedBytesPerSec !== 'number' || isNaN(speedBytesPerSec)) return '';
        if (unit === 'MBps') {
            return formatFixed(speedBytesPerSec / 1e6, 2) + ' MB/s';
        } else if (unit === 'Mbps') {
            return formatFixed((speedBytesPerSec * 8) / 1e6, 2) + ' Mbps';
        } else {
            return speedBytesPerSec + ' B/s';
        }
    }

    function parseSpeedString(speedStr) {
        if (!speedStr || typeof speedStr !== 'string') return null;
        const match = speedStr.match(/([\d.]+)\s*(K|M|G)?i?B\/s/i);
        if (!match) return null;
        let value = parseFloat(match[1]);
        let unit = match[2] ? match[2].toUpperCase() : '';
        let bytes = value;
        if (unit === 'K') bytes *= 1024;
        else if (unit === 'M') bytes *= 1024 * 1024;
        else if (unit === 'G') bytes *= 1024 * 1024 * 1024;
        return bytes;
    }

    // Cache DOM elements for progress updates to avoid repeated queries
    const progressUpdateCache = new Map();

    // Throttled progress update for better performance
    const throttledProgressUpdate = throttle((itemId, progressData) => {
        requestAnimationFrame(() => {
            updateDownloadItemProgressInternal(itemId, progressData);
        });
    }, 100); // Update max every 100ms

    function updateDownloadItemProgress(itemId, message, percent, rawSpeed, source, speedBytesPerSec) {
        // A stage message without a percent ("Removing sponsor segments...") is
        // sent once, so it skips the throttle that would drop it.
        if (typeof percent !== 'number' && message) {
            requestAnimationFrame(() => {
                updateDownloadItemProgressInternal(itemId, { message, percent, rawSpeed, speedBytesPerSec });
            });
            return;
        }
        throttledProgressUpdate(itemId, { message, percent, rawSpeed, speedBytesPerSec });
    }

    function updateDownloadItemProgressInternal(itemId, { message, percent, rawSpeed, speedBytesPerSec }) {
        // Skip progress updates if item is already complete
        const itemState = downloadItemsState.get(itemId);
        if (itemState && itemState.status === 'complete') {
            return; // Don't update progress on completed items
        }

        let itemDiv = progressUpdateCache.get(`div-${itemId}`);
        if (!itemDiv) {
            itemDiv = document.getElementById(`item-${itemId}`);
            if (itemDiv) {
                // Cache DOM elements for this item
                progressUpdateCache.set(`div-${itemId}`, itemDiv);
                progressUpdateCache.set(`status-${itemId}`, itemDiv.querySelector('.item-status'));
                progressUpdateCache.set(`progressBar-${itemId}`, itemDiv.querySelector('.progress-bar'));
                progressUpdateCache.set(`progressBarContainer-${itemId}`, itemDiv.querySelector('.progress-bar-container'));
            }
        }

        if (!itemDiv) return;

        const statusEl = progressUpdateCache.get(`status-${itemId}`);
        const progressBarContainer = progressUpdateCache.get(`progressBarContainer-${itemId}`);
        const progressBar = progressUpdateCache.get(`progressBar-${itemId}`);

        let progressText = '';
        if (typeof percent === 'number' && !isNaN(percent)) {
            progressText = formatPercent(percent, 1);
        }
        let speedText = '';
        let speedVal = null;
        if (typeof speedBytesPerSec === 'number' && !isNaN(speedBytesPerSec)) {
            speedVal = speedBytesPerSec;
        } else if (rawSpeed) {
            speedVal = parseSpeedString(rawSpeed);
        }
        if (speedVal !== null) {
            speedText = formatSpeed(speedVal, userSettings.speedUnitDisplay);
        }
        if (speedText) {
            progressText = progressText
                ? t('{percent} at {speed}', { percent: progressText, speed: speedText })
                : speedText;
        }
        if (!progressText && message) {
            progressText = message;
        }
        if (statusEl) statusEl.textContent = progressText || t('Processing...');
        if (progressBarContainer) progressBarContainer.style.display = 'block';
        if (progressBar && typeof percent === 'number' && !isNaN(percent)) {
            const clampedPercent = Math.max(0, Math.min(100, percent));
            progressBar.style.width = `${clampedPercent}%`;
            progressBarContainer.setAttribute('aria-valuenow', String(Math.round(clampedPercent)));
            progressBarContainer.setAttribute('aria-valuetext', progressText || t('{percent} complete', { percent: formatPercent(Math.round(clampedPercent)) }));
        }
        if (statusEl) {
            statusEl.setAttribute('aria-label', progressText || t('Processing...'));
        }

        // Show pause/play button and remove button when download starts (when progress > 0)
        if (typeof percent === 'number' && percent > 0) {
            const pausePlayBtn = itemDiv.querySelector('.item-pause-play-btn');
            const removeBtn = itemDiv.querySelector('.item-remove-btn');
            if (pausePlayBtn) pausePlayBtn.style.display = 'inline-flex';
            if (removeBtn) removeBtn.style.display = 'inline-flex';
        }

        if (typeof percent === 'number' && !isNaN(percent) && itemState) {
            const progressBucket = Math.floor(Math.max(0, Math.min(100, percent)) / 10);
            if (progressBucket > itemState.lastAnnouncedProgressBucket) {
                itemState.lastAnnouncedProgressBucket = progressBucket;
                const title = itemState.title || itemDiv.querySelector('.item-title')?.textContent || t('Download');
                const percentText = formatPercent(Math.round(percent));
                announceLiveMessage(speedText
                    ? t('{title} {percent} complete at {speed}', { title, percent: percentText, speed: speedText })
                    : t('{title} {percent} complete', { title, percent: percentText }));
            }
        }
    }

    function updateDownloadItemComplete(itemId, message, downloadUrl, filename, actualSize, source, fullPath, downloadFolder, thumb, cleanTitle, displayMessage) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            // Update title with clean title if provided
            if (cleanTitle) {
                updateDownloadItemTitle(itemId, cleanTitle, source);
                const currentItemState = downloadItemsState.get(itemId);
                if (currentItemState) {
                    currentItemState.title = cleanTitle;
                }
            }

            // Update item state to complete
            const itemState = downloadItemsState.get(itemId);
            if (itemState) {
                itemState.status = 'complete';
                itemState.retryable = false;
            }

            // Force progress bar to 100% before hiding
            const progressBar = itemDiv.querySelector('.progress-bar');
            const progressBarContainer = itemDiv.querySelector('.progress-bar-container');
            if (progressBar) {
                progressBar.style.width = '100%';
            }
            // Hide progress bar after a short delay so user sees 100%
            setTimeout(() => {
                if (progressBarContainer) progressBarContainer.style.display = 'none';
            }, 300);

            // Compact status message: "Download complete • filesize" or the server-provided message
            // `message` is the server's English text (for the checks); show the translation.
            const rawMessage = typeof message === 'string' ? message : '';
            const shownMessage = displayMessage || serverText({ message: rawMessage });
            const completeWithSize = actualSize ? t('Download complete • {size}', { size: actualSize }) : '';
            let statusText = shownMessage || completeWithSize || t('Download complete');
            // If the message is just "Download complete!", append the size if available
            if (rawMessage === 'Download complete!' && actualSize) {
                statusText = completeWithSize;
            } else if (rawMessage.includes('Download complete!') && actualSize && !rawMessage.includes(actualSize)) {
                statusText = shownMessage.replace(t('Download complete!'), completeWithSize);
            }
            updateDownloadItemStatus(itemId, statusText, source, 'success');

            const linkEl = itemDiv.querySelector('.item-link');
            if (linkEl) {
                linkEl.innerHTML = '';

                // Create folder button if we have any way to open the folder
                const hasPath = fullPath || downloadUrl || getDownloadFolder();
                if (hasPath) {
                    const openFolderBtn = document.createElement('button');
                    openFolderBtn.className = 'modern-folder-btn compact-folder-btn';
                    openFolderBtn.title = t('Open containing folder');
                    openFolderBtn.innerHTML = `<i class="fas fa-folder-open"></i> ${escapeHtml(t('Open Folder'))}`;
                    openFolderBtn.onclick = async () => {
                        if (window.electronAPI && window.electronAPI.openPathInExplorer) {
                            try {
                                let targetPath = fullPath;
                                const downloadRoot = downloadFolder || getDownloadFolder();
                                if (!targetPath && downloadUrl && window.electronAPI?.resolvePath) {
                                    const rel = decodeURIComponent(downloadUrl.replace('/downloads/', ''));
                                    targetPath = await window.electronAPI.resolvePath(downloadRoot, rel);
                                }
                                const folderPath = window.electronAPI?.getDirname && targetPath
                                    ? await window.electronAPI.getDirname(targetPath)
                                    : downloadRoot;
                                await window.electronAPI.openPathInExplorer(downloadRoot, folderPath);
                            } catch (e) {
                                console.error('Open folder failed:', e);
                                showAlert(t('Unable to open containing folder.'), t('Error'));
                            }
                        } else {
                            console.error('Open folder not available. window.electronAPI:', window.electronAPI);
                            showAlert(t('Open folder not available. Make sure you are running in Electron.'), t('Not Available'));
                        }
                    };
                    linkEl.appendChild(openFolderBtn);
                }
            }
            if (thumb) updateDownloadItemThumbnail(itemId, thumb);
            disableCancelButton(itemId, source);
            showActionButtons(itemId);

            // Hide pause/play and cancel buttons when download completes
            const pausePlayBtn = itemDiv.querySelector('.item-pause-play-btn');
            if (pausePlayBtn) pausePlayBtn.style.display = 'none';
            const cancelBtn = itemDiv.querySelector('.item-cancel-btn');
            if (cancelBtn) cancelBtn.style.display = 'none';

            // Update download stats
            updateDownloadStats();
        }
    }

    // errorMessage is the server's English text (matched against known causes);
    // displayMessage is its translation when the server sent a message key.
    function updateDownloadItemError(itemId, errorMessage, source, { restored = false, displayMessage = '', videoUrl = '', cause = '' } = {}) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        const itemState = downloadItemsState.get(itemId);
        if (itemDiv) {
            const help = buildFailureHelpConfig(errorMessage, { cause, url: videoUrl, itemId });
            if (itemState) {
                itemState.failureKind = help.id;
                itemState.videoUrl = videoUrl || itemState.videoUrl || '';
            }
            updateDownloadItemStatus(itemId, help.title, source, 'error');
            let details = itemDiv.querySelector('.item-error-details');
            if (!details) {
                details = document.createElement('details');
                details.className = 'item-error-details';
                const label = document.createElement('summary');
                label.textContent = t('Error details');
                details.append(label, document.createElement('p'));
                itemDiv.querySelector('.item-content').appendChild(details);
            }
            details.querySelector('p').textContent = displayMessage || serverError({ error: errorMessage }, t('Download failed'));
            disableCancelButton(itemId, source);
            itemDiv.querySelector('.item-cancel-btn').style.display = 'none';
            itemDiv.querySelector('.item-pause-play-btn').style.display = 'none';
            if (itemState) {
                itemState.retryable = true;
                itemState.status = 'error';
            }
            showActionButtons(itemId);
        }
        updateDownloadStats();
        // A failure restored from a past session must not hide the login warning.
        if (!(restored && failureHelpKind === 'cookies')) showFailureHelp(errorMessage, { url: videoUrl, cause, itemId });
        if (!restored) openFailurePopup(errorMessage, { itemId, cause, url: videoUrl });
    }

    function disableCancelButton(itemId, source) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            const cancelBtn = itemDiv.querySelector('.item-cancel-btn');
            if (cancelBtn) {
                cancelBtn.disabled = true;
                cancelBtn.textContent = t('Done');
                cancelBtn.style.opacity = '0.6';
                cancelBtn.style.cursor = 'default';
            }
        }
    }

    function handleCancelDownload(itemId, source) {
        return handleRemoveDownloadItem(itemId, source);
    }

    async function handleRemoveDownloadItem(itemId, source) {
        if (dismissedDownloadItems.has(itemId)) return true;
        try {
            downloadDismissals.dismiss(itemId);
            removeDownloadItemFromUI(itemId);
            forgetFailedDownload(itemId);
            if (![...downloadItemsState.values()].some(item => item.retryable)) {
                hideFailureHelp();
                closeFailurePopup();
            }
            showStatus(t('Download removed.'), source, 'success');
            void flushDismissedDownloads();
            return true;
        } catch (error) {
            showStatus(t('Could not remove download: {error}. Please try again.', { error: error.message }), source, 'error');
            return false;
        }
    }

    async function flushDismissedDownloads() {
        clearTimeout(removalRetryTimer);
        const remaining = await downloadDismissals.flush();
        if (remaining) removalRetryTimer = setTimeout(flushDismissedDownloads, 5000);
    }

    function removeDownloadItemFromUI(itemId) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) itemDiv.remove();
        downloadItemsState.delete(itemId);
        // Clear cache for removed item
        progressUpdateCache.delete(`div-${itemId}`);
        progressUpdateCache.delete(`status-${itemId}`);
        progressUpdateCache.delete(`progressBar-${itemId}`);
        progressUpdateCache.delete(`progressBarContainer-${itemId}`);
        updateDownloadStats();
        console.log(`Removed item ${itemId} from UI and state.`);
    }

    function showActionButtons(itemId) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            const removeBtn = itemDiv.querySelector('.item-remove-btn');
            if (removeBtn) removeBtn.style.display = 'inline-flex';
            const retryBtn = itemDiv.querySelector('.item-retry-btn');
            const itemState = downloadItemsState.get(itemId);
            if (retryBtn) {
                retryBtn.style.display = itemState?.retryable ? 'inline-flex' : 'none';
            }
        }
    }

    async function handleRetryDownload(itemId, { downloadFolder = '' } = {}) {
        const state = downloadItemsState.get(itemId);
        if (!state || state.retrying) return false;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            showStatus(t('Waiting for the download server to reconnect. Please retry once connected.'), state.source, 'connecting');
            return false;
        }
        state.retrying = true;
        const retryButton = document.getElementById(`item-${itemId}`)?.querySelector('.item-retry-btn');
        if (retryButton) retryButton.disabled = true;
        try {
            const response = await window.localApiAuth.authorizedFetch(`/failed-downloads/${encodeURIComponent(itemId)}/retry`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ clientId, ...(downloadFolder ? { downloadFolder } : {}) })
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(serverError(data, t('Retry failed with {status}', { status: response.status })));
            }
            const result = await response.json();
            if (result.newItemId && !downloadItemsState.has(result.newItemId)) {
                createDownloadItemStructure(result.newItemId, state.title, state.source);
            }
            const itemState = downloadItemsState.get(itemId);
            if (itemState) {
                itemState.retryable = false;
                itemState.status = 'queued';
            }
            dismissedDownloadItems.add(itemId);
            removeDownloadItemFromUI(itemId);
            // The retry was accepted, so the old failure no longer counts in the popup.
            forgetFailedDownload(itemId);
            if (![...downloadItemsState.values()].some(item => item.retryable)) closeFailurePopup();
            showStatus(t('Retry requested...'), 'youtube', 'success');
            return true;
        } catch (error) {
            showStatus(t('Could not retry download: {error}', { error: error.message }), 'youtube', 'error');
            return false;
        } finally {
            state.retrying = false;
            if (retryButton) retryButton.disabled = false;
        }
    }

    // Dynamic pause/play toggle function
    function handlePausePlayToggle(itemId, source) {
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            const pausePlayBtn = itemDiv.querySelector('.item-pause-play-btn');
            if (pausePlayBtn) {
                const isPaused = pausePlayBtn.dataset.paused === 'true';
                const currentItemState = downloadItemsState.get(itemId);

                if (isPaused) {
                    // Currently paused, resume download
                    console.log(`Resuming download for item: ${itemId}, source: ${source}`);
                    sendMessageToServer('resume', { itemId: itemId });
                    setPausePlayButtonState(pausePlayBtn, false);
                    updateDownloadItemStatus(itemId, t('Resuming...'), source);

                    // Update state
                    if (currentItemState) currentItemState.status = 'resuming';

                    // Show progress bar again
                    const progressBarContainer = itemDiv.querySelector('.progress-bar-container');
                    if (progressBarContainer) progressBarContainer.style.display = 'block';
                } else {
                    // Currently downloading, pause download
                    console.log(`Pausing download for item: ${itemId}, source: ${source}`);
                    sendMessageToServer('pause', { itemId: itemId });
                    setPausePlayButtonState(pausePlayBtn, true);
                    updateDownloadItemStatus(itemId, t('Pausing...'), source);

                    // Update state (will be confirmed by pause_confirm from server)
                    if (currentItemState) currentItemState.status = 'pausing';
                }
            }
        }
        updateDownloadStats();
    }

    // --- Download Initiation ---
    async function fetchVideoInfo(url, source, options = {}) {
        if (!youtubeUrlInput) return null;
        const { forceRefresh = false, showErrors = true } = options;
        const normalizedUrl = normalizePreviewUrl(url);
        if (!normalizedUrl) {
            return null;
        }

        const cachedPreviewInfo = !forceRefresh ? getCachedPreviewInfo(normalizedUrl) : null;
        if (cachedPreviewInfo) {
            return cachedPreviewInfo;
        }

        const pendingPreviewRequest = pendingPreviewRequests.get(normalizedUrl);
        if (pendingPreviewRequest) {
            return pendingPreviewRequest;
        }

        if (navigator.onLine === false) {
            if (showErrors) {
                showStatus(t("You're offline. Reconnect to load video info."), source, 'offline');
            }
            return null;
        }
        if (showErrors) {
            hideFailureHelp();
        }

        // Check if URL is blocked
        const blocked = window.contentFilter_isBlockedUrl ? window.contentFilter_isBlockedUrl(normalizedUrl) : { blocked: false };
        if (blocked.blocked) {
            if (showErrors) {
                const statusDiv = youtubeStatusDiv;
                if (statusDiv) {
                    const reason = blocked.reason === 'pornography'
                        ? t('Pornography sites are not allowed.')
                        : t('Gambling sites are not allowed.');
                    showStatus(reason, source, 'error');
                }
            }
            return null;
        }

        const requestPromise = (async () => {
            try {
                const response = await window.localApiAuth.authorizedFetch('/video-info', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url: normalizedUrl, clientId, source })
                });
                if (!response.ok) {
                    const errorData = await response.json().catch(() => ({ error: t('Failed to parse error response') }));
                    throw Object.assign(new Error(errorData.error || `HTTP error ${response.status}`), { cause: errorData.cause, displayMessage: serverError(errorData, t('HTTP error {status}', { status: response.status })) });
                }
                const videoInfo = await response.json();
                setCachedPreviewInfo(normalizedUrl, videoInfo);
                return videoInfo;
            } catch (error) {
                console.error(`Error fetching video info for ${normalizedUrl} (${source}):`, error);
                if (showErrors) {
                    const statusDiv = youtubeStatusDiv;
                    if (statusDiv) {
                        showStatus(t('Error fetching info: {error}', { error: error.displayMessage || error.message }), source, 'error');
                    }
                    showFailureHelp(error.message, { cause: error.cause, url: normalizedUrl });
                    openFailurePopup(error.message, { cause: error.cause, url: normalizedUrl });
                }
                return null;
            } finally {
                pendingPreviewRequests.delete(normalizedUrl);
            }
        })();

        pendingPreviewRequests.set(normalizedUrl, requestPromise);
        return requestPromise;
    }

    async function fetchPlaylistPreview(url) {
        const response = await window.localApiAuth.authorizedFetch('/playlist-preview', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                url,
                clientId
            })
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw Object.assign(new Error(data.error || `Playlist preview failed with ${response.status}`), { displayMessage: serverError(data, t('Playlist preview failed with {status}', { status: response.status })) });
        }
        return response.json();
    }

    function renderPlaylistSelectionItems(preview) {
        if (!playlistSelectionList) return;
        playlistSelectionList.innerHTML = '';
        preview.items.forEach((item) => {
            const label = document.createElement('label');
            label.className = 'playlist-selection-item';

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = item.id;
            checkbox.checked = true;
            checkbox.dataset.playlistId = item.id;

            const thumbWrap = document.createElement('span');
            thumbWrap.className = 'playlist-selection-thumb';
            const fallbackIcon = document.createElement('i');
            fallbackIcon.className = 'fas fa-film';
            fallbackIcon.setAttribute('aria-hidden', 'true');
            thumbWrap.appendChild(fallbackIcon);
            if (typeof item.thumbnail === 'string' && /^https:\/\//i.test(item.thumbnail)) {
                const img = document.createElement('img');
                img.alt = '';
                img.loading = 'lazy';
                img.decoding = 'async';
                img.referrerPolicy = 'no-referrer';
                img.addEventListener('error', () => img.remove(), { once: true });
                img.src = item.thumbnail;
                thumbWrap.appendChild(img);
            }
            if (item.duration) {
                const duration = document.createElement('span');
                duration.className = 'playlist-selection-duration';
                duration.textContent = item.duration;
                thumbWrap.appendChild(duration);
            }

            const info = document.createElement('span');
            info.className = 'playlist-selection-info';
            const index = document.createElement('span');
            index.className = 'playlist-selection-index';
            index.textContent = `#${item.index + 1}`;
            const title = document.createElement('span');
            title.className = 'playlist-selection-title';
            title.textContent = item.title;
            title.title = item.title;
            info.append(index, title);

            label.append(checkbox, thumbWrap, info);
            playlistSelectionList.appendChild(label);
        });
        updatePlaylistSelectionState();
    }

    function updatePlaylistSelectionState() {
        const checkboxes = Array.from(playlistSelectionList?.querySelectorAll('input[type="checkbox"]') || []);
        const selected = checkboxes.filter((checkbox) => checkbox.checked).length;
        const allSelected = checkboxes.length > 0 && selected === checkboxes.length;
        if (playlistSelectionCount) {
            playlistSelectionCount.textContent = t('{selected} of {total} selected', { selected: t.formatNumber(selected), total: t.formatNumber(checkboxes.length) });
        }
        if (playlistSelectAllBtn) {
            playlistSelectAllBtn.innerHTML = allSelected
                ? `<i class="fas fa-square-minus" aria-hidden="true"></i> <span>${escapeHtml(t('Deselect all'))}</span>`
                : `<i class="fas fa-square-check" aria-hidden="true"></i> <span>${escapeHtml(t('Select all'))}</span>`;
            playlistSelectAllBtn.disabled = checkboxes.length === 0;
        }
        if (confirmPlaylistSelectionBtn) {
            confirmPlaylistSelectionBtn.disabled = selected === 0;
        }
    }

    function getSelectedPlaylistItemIds() {
        if (!playlistSelectionList) return [];
        return Array.from(playlistSelectionList.querySelectorAll('input[type="checkbox"]:checked'))
            .map((checkbox) => checkbox.value);
    }

    async function openPlaylistSelectionFlow(requestPayload) {
        const preview = await fetchPlaylistPreview(requestPayload.url);
        pendingPlaylistSelectionRequest = requestPayload;
        if (playlistSelectionSummary) {
            playlistSelectionSummary.textContent = t.plural(preview.items.length, '{title} • {count} item found.', '{title} • {count} items found.', { title: preview.title });
        }
        renderPlaylistSelectionItems(preview);
        if (playlistSelectionModal) {
            openModalWithFocus(playlistSelectionModal, closePlaylistSelectionBtn || confirmPlaylistSelectionBtn);
        }
    }

    function closePlaylistSelectionFlow() {
        pendingPlaylistSelectionRequest = null;
        if (playlistSelectionModal) {
            closeModalWithFocusRestore(playlistSelectionModal);
        }
        if (playlistSelectionList) {
            playlistSelectionList.innerHTML = '';
        }
    }

    function getYouTubeVideoIdFromUrl(value) {
        try {
            const parsed = new URL(String(value || ''));
            const host = parsed.hostname.replace(/^(www|m|music)\./, '');
            let id = null;
            if (host === 'youtu.be') {
                id = parsed.pathname.slice(1).split('/')[0];
            } else if (host === 'youtube.com') {
                id = parsed.searchParams.get('v') || (parsed.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/) || [])[1];
            }
            return /^[\w-]{11}$/.test(id || '') ? id : null;
        } catch {
            return null;
        }
    }

    function createScheduledDownloadItem(schedule) {
        const itemId = schedule.scheduleId;
        createDownloadItemStructure(itemId, schedule.title || t('Scheduled download'), schedule.source || 'youtube', schedule.playlistAction === 'full');
        updateDownloadItemStatus(itemId, t('Scheduled for {time}', { time: t.formatDate(new Date(schedule.scheduledFor), { dateStyle: 'short', timeStyle: 'medium' }) }), schedule.source || 'youtube', 'info');
        const itemState = downloadItemsState.get(itemId);
        if (itemState) {
            itemState.status = 'scheduled';
            itemState.scheduleId = schedule.scheduleId;
            itemState.retryable = false;
        }
        const scheduledVideoId = getYouTubeVideoIdFromUrl(schedule.url);
        if (scheduledVideoId) {
            updateDownloadItemThumbnail(itemId, `https://i.ytimg.com/vi/${scheduledVideoId}/mqdefault.jpg`);
        }
        const itemDiv = document.getElementById(`item-${itemId}`);
        if (itemDiv) {
            itemDiv.classList.add('is-scheduled');
            const pausePlayBtn = itemDiv.querySelector('.item-pause-play-btn');
            const retryBtn = itemDiv.querySelector('.item-retry-btn');
            const cancelBtn = itemDiv.querySelector('.item-cancel-btn');
            const removeBtn = itemDiv.querySelector('.item-remove-btn');
            if (pausePlayBtn) pausePlayBtn.style.display = 'none';
            if (retryBtn) retryBtn.style.display = 'none';
            if (removeBtn) removeBtn.style.display = 'inline-flex';
            if (cancelBtn) {
                cancelBtn.textContent = t('Cancel Schedule');
                cancelBtn.onclick = () => handleDeleteScheduledDownload(schedule.scheduleId);
            }
        }
    }

    // A statistics answer the backend could not apply has been undone (see
    // sendUsageStatsChoice); say so.
    window.addEventListener('gvl:usage-stats-not-applied', () => {
        showStatus(t('Could not update the usage statistics setting.'), 'youtube', 'error');
    });

    // If the backend and this window disagree about usage statistics, "off"
    // wins on both sides. A new install's default "on" is left alone while it
    // waits for the setup guide (the backend is off until then).
    async function reconcileUsageStats() {
        try {
            // The check waits for answers already on their way, and is ignored
            // if the user answers again before it comes back.
            const revision = usageStatsSender.revision();
            const status = await usageStatsSender.enqueue(async () => {
                const response = await window.localApiAuth.authorizedFetch('/api/usage-stats');
                return response.ok ? response.json() : null;
            });
            if (!status || usageStatsSender.revision() !== revision) return;
            const action = window.usageStatsConsent.reconcileAction({
                storage: localStorage,
                settings: userSettings,
                serverEnabled: status.enabled === true
            });
            if (action === 'turn-server-off') {
                await usageStatsSender.enqueue(() => setUsageStatsOnServer(false));
            } else if (action === 'turn-local-off') {
                userSettings.usageStats = false;
                userSettings.errorTelemetry = false;
                saveUserSettingsToStorage();
                const usageStatsCheckbox = document.getElementById('usageStats');
                if (usageStatsCheckbox) usageStatsCheckbox.checked = false;
            }
        } catch (_) {
            // Best effort only; the backend defaults to off.
        }
    }

    async function loadRecoverableDownloads() {
        try {
            const [recoverableResponse, scheduledResponse, failedResponse] = await Promise.all([
                window.localApiAuth.authorizedFetch(`/recoverable-downloads?clientId=${encodeURIComponent(clientId)}`),
                window.localApiAuth.authorizedFetch(`/scheduled-downloads?clientId=${encodeURIComponent(clientId)}`),
                window.localApiAuth.authorizedFetch(`/failed-downloads?clientId=${encodeURIComponent(clientId)}`)
            ]);

            if (recoverableResponse.ok) {
                const data = await recoverableResponse.json();
                (data.items || []).forEach((item) => {
                    if (dismissedDownloadItems.has(item.itemId)) return;
                    createDownloadItemStructure(item.itemId, item.title || t('Recoverable download'), item.source || 'youtube', item.isPlaylistItem);
                    showActionButtons(item.itemId);
                    updateDownloadItemStatus(item.itemId, t('Paused. Ready to resume after restart.'), item.source || 'youtube', 'info');
                    const itemState = downloadItemsState.get(item.itemId);
                    if (itemState) {
                        itemState.status = 'paused';
                    }
                    const itemDiv = document.getElementById(`item-${item.itemId}`);
                    const pausePlayBtn = itemDiv?.querySelector('.item-pause-play-btn');
                    if (pausePlayBtn) {
                        pausePlayBtn.style.display = 'inline-flex';
                        setPausePlayButtonState(pausePlayBtn, true);
                    }
                });
            }

            if (scheduledResponse.ok) {
                const data = await scheduledResponse.json();
                (data.items || []).forEach((schedule) => {
                    createScheduledDownloadItem(schedule);
                });
            }

            if (failedResponse.ok) {
                const data = await failedResponse.json();
                (data.items || []).forEach((failed) => {
                    if (dismissedDownloadItems.has(failed.itemId)) return;
                    createDownloadItemStructure(failed.itemId, failed.title || t('Failed download'), failed.source || 'youtube', false);
                    updateDownloadItemError(failed.itemId, failed.message || 'Download failed', failed.source || 'youtube', { restored: true, displayMessage: serverText(failed, serverError(failed, t('Download failed'))), videoUrl: failed.videoUrl, cause: failed.cause });
                    if (failed.thumbnail) updateDownloadItemThumbnail(failed.itemId, failed.thumbnail);
                    if (failed.format) updateDownloadItemFormat(failed.itemId, failed.format);
                    if (failed.quality) updateDownloadItemQuality(failed.itemId, failed.quality);
                });
            }
        } catch (error) {
            console.warn('Could not load recoverable download state:', error);
        }
    }

    async function handleDeleteScheduledDownload(scheduleId) {
        try {
            const response = await window.localApiAuth.authorizedFetch(`/scheduled-downloads/${encodeURIComponent(scheduleId)}?clientId=${encodeURIComponent(clientId)}`, {
                method: 'DELETE'
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(serverError(data, t('Schedule delete failed with {status}', { status: response.status })));
            }
            handleRemoveDownloadItem(scheduleId, 'youtube');
        } catch (error) {
            showStatus(t('Could not cancel scheduled download: {error}', { error: error.message }), 'youtube', 'error');
        }
    }

    async function startDownloadCommon(url, format, quality, source, playlistActionVal, concurrencyVal, singleConcurrencyVal, options = {}) {
        const statusDiv = youtubeStatusDiv;
        if (!url) {
            if (statusDiv) showStatus(t('Please paste a URL.'), source, 'error');
            return false;
        }
        if (navigator.onLine === false) {
            if (statusDiv) showStatus(t("You're offline. Reconnect to download."), source, 'offline');
            return false;
        }

        // Check if URL is blocked
        const blocked = window.contentFilter_isBlockedUrl ? window.contentFilter_isBlockedUrl(url) : { blocked: false };
        if (blocked.blocked) {
            if (statusDiv) {
                const reason = blocked.reason === 'pornography'
                    ? t('Pornography sites are not allowed.')
                    : t('Gambling sites are not allowed.');
                showStatus(reason, source, 'error');
            }
            return false;
        }

        if (statusDiv) showStatus(t('Requesting download...'), source, 'info');
        hideFailureHelp();
        closeFailurePopup();

        const hdrOverride = options.preferHdr ?? hdrModeOverrideSelect?.value;
        const preferHdr = hdrOverride === 'enabled'
            ? true
            : hdrOverride === 'disabled'
                ? false
                : userSettings.preferHdr === true;
        const payload = {
            url, format, quality, clientId, source,
            playlistAction: playlistActionVal,
            concurrency: concurrencyVal,
            singleConcurrency: singleConcurrencyVal,
            selectedPlaylistItems: Array.isArray(options.selectedPlaylistItems) ? options.selectedPlaylistItems : [],
            ...userSettings,
            preferHdr,
            ...(options.fromBrowser ? { fromBrowser: options.fromBrowser } : {}),
            downloadFolder: getDownloadFolder()
        };
        const scheduledFor = scheduleDownloadToggle?.checked ? scheduleDownloadAt?.value : '';
        if (scheduledFor) {
            payload.scheduledFor = scheduledFor;
            payload.previewTitle = options.previewTitle || youtubeUrlInput?.value?.trim() || url;
            const response = await window.localApiAuth.authorizedFetch('/scheduled-downloads', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });
            if (!response.ok) {
                const data = await response.json().catch(() => ({}));
                throw new Error(serverError(data, t('Scheduling failed with {status}', { status: response.status })));
            }
            const scheduled = await response.json();
            createScheduledDownloadItem({
                scheduleId: scheduled.scheduleId,
                scheduledFor: scheduled.scheduledFor,
                title: payload.previewTitle,
                url,
                source,
                format,
                quality,
                playlistAction: playlistActionVal
            });
            if (statusDiv) {
                showStatus(t('Download scheduled for {time}.', { time: t.formatDate(new Date(scheduled.scheduledFor), { dateStyle: 'short', timeStyle: 'medium' }) }), source, 'success');
            }
            return true;
        }
        const normalizedUrl = normalizePreviewUrl(url);
        // A batch skips this: one extra lookup per link would only slow the queue down.
        if (!options.batch && source === 'youtube' && isPreviewableUrl(normalizedUrl) && !isLikelyPlaylistUrl(normalizedUrl) && !getCachedPreviewInfo(normalizedUrl)) {
            fetchVideoInfo(normalizedUrl, source, { showErrors: false }).catch((error) => {
                console.warn('Failed to warm preview metadata before download:', error);
            });
        }
        return sendMessageToServer('download_request', payload);
    }

    // Queue every link in the field. Whole playlists and channels download in
    // full; there is no item picker when several links start together.
    async function startBatchDownload(urls, format, quality, playlistConcurrency, singleConcurrency) {
        let lastError = null;
        const startedLinks = [];
        for (const link of urls) {
            const problem = window.linkCheck.checkLink(link);
            if (problem) {
                lastError = new Error(linkProblemText(problem));
                continue;
            }
            const playlistAction = batchPlaylistAction(link);
            try {
                const accepted = await startDownloadCommon(link, format, quality, 'youtube', playlistAction,
                    playlistAction === 'full' ? playlistConcurrency : 1, singleConcurrency, { batch: true, previewTitle: link });
                if (accepted) startedLinks.push(link);
            } catch (error) {
                lastError = error;
            }
        }
        const started = startedLinks.length;
        // Take the started links out of the field, so Start does not queue or
        // schedule them a second time. Links that did not start, and links
        // added while this batch was sent (from the browser), stay.
        const clearStarted = () => {
            const left = withoutStartedLinks(youtubeUrlInput.value, startedLinks);
            if (left !== null) setUrlFieldText(left);
        };
        if (started === urls.length) {
            showStatus(t.plural(started, '{count} link added to the queue.', '{count} links added to the queue.'), 'youtube', 'success');
            // The list is still on the clipboard; do not paste it back into the emptied field.
            lastClipboardUrl = (await readClipboardText()).trim();
            clearStarted();
        } else if (lastError && started === 0) {
            throw lastError;
        } else {
            showStatus(t('{started} of {total} links were added. The others could not be started.', { started, total: urls.length }), 'youtube', 'error');
            clearStarted();
        }
    }

    if (startYoutubeDownloadBtn) {
        startYoutubeDownloadBtn.onclick = async () => {
            // --- First-run rights confirmation ---
            const hasConfirmedRights = localStorage.getItem('simplyytd_rights_confirmed') === 'true';
            const firstRunBox = document.getElementById('firstRunConfirmation');
            const confirmCheckbox = document.getElementById('confirmRightsCheckbox');

            if (!hasConfirmedRights) {
                // Show confirmation box if not already confirmed
                if (firstRunBox) {
                    firstRunBox.style.display = 'block';
                }

                if (confirmCheckbox && !confirmCheckbox.checked) {
                    showStatus(t('Please confirm you have the rights to download this content.'), 'youtube', 'error');
                    confirmCheckbox.focus();
                    return;
                }

                // Save confirmation
                if (confirmCheckbox && confirmCheckbox.checked) acceptRightsConfirmation();
            }

            const fieldText = window.linkCheck.tidyLink(youtubeUrlInput.value);
            const linkProblem = window.linkCheck.checkLink(fieldText);
            if (linkProblem) {
                updateLinkHint();
                showStatus(linkProblemText(linkProblem), 'youtube', 'error');
                askForNewLink();
                return;
            }
            const fieldUrls = extractDownloadUrls(fieldText);
            // The same link entered twice is still one link.
            const url = hasSeveralLinks(fieldText) && fieldUrls.length === 1 ? fieldUrls[0] : fieldText;
            const format = formatSelect.value;
            const qualityVal = qualitySelect.value;
            const singleConcurrencySelect = document.getElementById('singleConcurrencySelect');
            const singleConcurrency = singleConcurrencySelect ? singleConcurrencySelect.value : '1';
            // Check if playlist options are visible (detected by detectPlaylist function)
            const isPlaylist = playlistOptionsDiv && playlistOptionsDiv.style.display !== 'none';
            const playlistAction = isPlaylist && playlistActionSelect ? playlistActionSelect.value : 'single';
            const concurrency = isPlaylist && playlistAction === 'full' && playlistConcurrencySelect ? playlistConcurrencySelect.value : 1;

            const batchUrls = getBatchUrls();
            if (batchUrls.length) {
                try {
                    await startBatchDownload(batchUrls, format, qualityVal,
                        parseInt(playlistConcurrencySelect?.value || '1') || 1, parseInt(singleConcurrency));
                } catch (error) {
                    showStatus(t('Could not start download: {error}', { error: error.displayMessage || error.message }), 'youtube', 'error');
                }
                return;
            }

            if (isPlaylist && playlistAction === 'follow') {
                await followFromForm(url, format, qualityVal, parseInt(singleConcurrency) || 1);
                return;
            }

            // Use 'youtube' source for backwards compatibility, but backend will handle all sites uniformly
            const requestPayload = {
                url,
                format,
                quality: qualityVal,
                source: 'youtube',
                playlistAction,
                concurrency: parseInt(concurrency),
                singleConcurrency: parseInt(singleConcurrency),
                preferHdr: hdrModeOverrideSelect?.value || 'settings'
            };
            try {
                if (isPlaylist && playlistAction === 'full') {
                    await openPlaylistSelectionFlow(requestPayload);
                    return;
                }
                await startDownloadCommon(url, format, qualityVal, 'youtube', playlistAction, parseInt(concurrency), parseInt(singleConcurrency));
            } catch (error) {
                showStatus(t('Could not start download: {error}', { error: error.displayMessage || error.message }), 'youtube', 'error');
            }
        };
    }

    // --- Follow a channel or playlist ---
    // "Follow" sits with the playlist choices. Following saves the link with the
    // format and quality above; the server then downloads each new upload.
    const subscriptionLinks = window.subscriptionLinks;
    let followModeShown = false;
    let singleHiddenForChannel = false;
    let followRequestInFlight = false;
    let followedChannels = [];
    // A long list starts folded: the first few, then a "Show more" button.
    const FOLLOWING_FOLDED_COUNT = 3;
    let followingExpanded = false;
    let retryFailedArt = false;
    let followRefreshTimer = 0;

    function isFollowSelected() {
        return Boolean(playlistOptionsDiv && playlistOptionsDiv.style.display !== 'none'
            && playlistActionSelect && playlistActionSelect.value === 'follow');
    }

    function updateFollowControls() {
        if (!playlistActionSelect || !subscriptionLinks) return;
        const url = youtubeUrlInput ? youtubeUrlInput.value.trim() : '';
        const target = getBatchUrls().length ? null : subscriptionLinks.followTarget(url);
        const followable = Boolean(target) && subscriptionLinks.canFollow(url);
        if (playlistActionFollowOption) playlistActionFollowOption.hidden = !followable;
        // A channel link has no single video to download.
        const singleOption = playlistActionSelect.querySelector('option[value="single"]');
        const channelOnly = target?.kind === 'channel';
        if (singleOption) singleOption.hidden = channelOnly;
        if (channelOnly && playlistActionSelect.value === 'single') {
            playlistActionSelect.value = 'full';
            singleHiddenForChannel = true;
        } else if (!channelOnly && singleHiddenForChannel) {
            playlistActionSelect.value = 'single';
            singleHiddenForChannel = false;
        }
        if (!followable && playlistActionSelect.value === 'follow') playlistActionSelect.value = channelOnly ? 'full' : 'single';
        setElementHiddenState(followShortsLabel, !(target?.kind === 'channel' && target.tab === 'videos'));
        const following = isFollowSelected();
        setElementHiddenState(followOptionsGroup, !following);
        if (following !== followModeShown && startYoutubeDownloadBtn) {
            followModeShown = following;
            const label = startYoutubeDownloadBtn.querySelector('.btn-text');
            const icon = startYoutubeDownloadBtn.querySelector('i');
            if (label) label.textContent = following ? t('Follow') : t('Download Now');
            if (icon) icon.className = following ? 'fas fa-rss' : 'fas fa-download';
        }
    }

    async function followFromForm(url, format, quality, singleConcurrency) {
        if (followRequestInFlight) return;
        if (navigator.onLine === false) {
            showStatus(t("You're offline. Reconnect to download."), 'youtube', 'offline');
            return;
        }
        const blocked = window.contentFilter_isBlockedUrl ? window.contentFilter_isBlockedUrl(url) : { blocked: false };
        if (blocked.blocked) {
            showStatus(blocked.reason === 'pornography' ? t('Pornography sites are not allowed.') : t('Gambling sites are not allowed.'), 'youtube', 'error');
            return;
        }
        followRequestInFlight = true;
        if (startYoutubeDownloadBtn) startYoutubeDownloadBtn.disabled = true;
        showStatus(t('Looking up the latest videos...'), 'youtube', 'info');
        hideFailureHelp();
        try {
            const hdrOverride = hdrModeOverrideSelect?.value;
            const preferHdr = hdrOverride === 'enabled' ? true : hdrOverride === 'disabled' ? false : userSettings.preferHdr === true;
            const response = await window.localApiAuth.authorizedFetch('/api/subscriptions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...userSettings,
                    preferHdr,
                    url,
                    format,
                    quality,
                    clientId,
                    source: 'youtube',
                    singleConcurrency,
                    downloadFolder: getDownloadFolder(),
                    checkEveryHours: Number(followCheckEverySelect?.value) || 6,
                    downloadLatest: Number(followDownloadLatestSelect?.value) || 0,
                    includeShorts: followIncludeShorts?.checked === true
                })
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(serverError(data, t('Could not follow this link.')));
            const followed = data.subscription || {};
            const title = followed.title || url;
            const started = Number(followed.lastResult?.newCount) || 0;
            showStatus(started
                ? t.plural(started, 'Following {title}. {count} video is downloading now.', 'Following {title}. {count} videos are downloading now.', { title })
                : t('Following {title}. New videos will download by themselves.', { title }), 'youtube', 'success');
            if (youtubeUrlInput && youtubeUrlInput.value.trim() === url) setUrlFieldText('');
            await loadSubscriptions();
        } catch (error) {
            showStatus(t('Could not follow: {error}', { error: error.message }), 'youtube', 'error');
        } finally {
            followRequestInFlight = false;
            updateNetworkUI();
        }
    }

    async function loadSubscriptions() {
        if (!followingPanel || !window.localApiAuth) return;
        try {
            const response = await window.localApiAuth.authorizedFetch('/api/subscriptions');
            if (!response.ok) return;
            const data = await response.json();
            const items = Array.isArray(data.items) ? data.items : [];
            // A channel followed just now goes last, so open the list rather than hide it.
            if (followedChannels.length && items.length > followedChannels.length) followingExpanded = true;
            followedChannels = items;
            retryFailedArt = true;
            renderFollowingList();
        } catch (error) {
            console.warn('Could not load followed channels:', error);
        }
    }

    function scheduleSubscriptionsRefresh() {
        window.clearTimeout(followRefreshTimer);
        followRefreshTimer = window.setTimeout(() => void loadSubscriptions(), 250);
    }

    function createFollowingButton(action, icon, label, disabled = false) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `following-action following-action-${action}`;
        button.dataset.action = action;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.disabled = disabled;
        const glyph = document.createElement('i');
        glyph.className = `fas ${icon}`;
        glyph.setAttribute('aria-hidden', 'true');
        button.appendChild(glyph);
        return button;
    }

    const FOLLOWING_TAG_ICONS = { schedule: 'fa-clock', total: 'fa-download' };

    // The channel's picture, or the playlist's cover. The icon behind it shows
    // until the picture loads, and stays when there is none.
    function buildFollowingArt(subscription, existingArt) {
        const isChannel = subscriptionLinks.followIsChannel(subscription);
        const shape = isChannel ? 'channel' : 'playlist';
        const image = typeof subscription.image === 'string' && /^https:\/\//i.test(subscription.image) ? subscription.image : '';
        const reusable = existingArt?.get(subscription.id);
        // A picture that failed to load is tried again after a check or when the connection returns.
        const retry = retryFailedArt && reusable?.dataset.failed === '1';
        if (reusable && !retry && reusable.dataset.image === image && reusable.dataset.kind === shape) return reusable;
        const art = document.createElement('div');
        art.className = `following-art ${isChannel ? 'following-art-channel' : 'following-art-playlist'}`;
        art.dataset.image = image;
        art.dataset.kind = shape;
        art.setAttribute('aria-hidden', 'true');
        // With no picture, the site's own logo says more than a plain icon.
        const logo = subscriptionLinks.followSiteIcon(subscription);
        const glyph = document.createElement('i');
        glyph.className = logo ? `fa-brands ${logo}` : `fas ${isChannel ? 'fa-user' : 'fa-list'}`;
        art.appendChild(glyph);
        if (image) {
            const picture = document.createElement('img');
            picture.alt = '';
            picture.decoding = 'async';
            picture.referrerPolicy = 'no-referrer';
            picture.addEventListener('error', () => {
                picture.remove();
                art.dataset.failed = '1';
            }, { once: true });
            picture.src = image;
            art.appendChild(picture);
        }
        return art;
    }

    function buildFollowingRow(subscription, existingArt) {
        const row = document.createElement('li');
        row.className = 'following-item';
        row.classList.toggle('is-paused', subscription.paused === true);
        row.dataset.id = subscription.id;
        row.dataset.state = subscriptionLinks.followState(subscription);

        const text = document.createElement('div');
        text.className = 'following-item-text';
        const heading = document.createElement('div');
        heading.className = 'following-item-heading';
        const name = document.createElement('span');
        name.className = 'following-item-title';
        name.dir = 'auto';
        name.translate = false;
        name.textContent = subscriptionLinks.followTitle(subscription);
        name.title = name.textContent;
        const kind = document.createElement('span');
        kind.className = 'following-kind';
        kind.textContent = subscriptionLinks.followIsChannel(subscription) ? t('Channel') : t('Playlist');
        heading.append(name, kind);
        const meta = document.createElement('span');
        meta.className = 'following-item-meta';
        const dot = document.createElement('span');
        dot.className = 'following-dot';
        dot.setAttribute('aria-hidden', 'true');
        meta.append(dot);
        const site = document.createElement('span');
        site.className = 'following-item-site';
        site.translate = false;
        site.textContent = subscriptionLinks.followSiteName(subscription);
        const status = document.createElement('span');
        status.className = 'following-item-status';
        status.textContent = subscriptionLinks.followStatusText(subscription, Date.now(), t);
        if (subscription.lastResult?.ok === false && subscription.lastResult.error) status.title = subscription.lastResult.error;
        if (site.textContent) meta.append(site, document.createTextNode(' · '));
        meta.append(status);
        const tags = document.createElement('div');
        tags.className = 'following-item-tags';
        for (const tag of subscriptionLinks.followTags(subscription, t)) {
            const chip = document.createElement('span');
            chip.className = `following-tag following-tag-${tag.kind}`;
            if (FOLLOWING_TAG_ICONS[tag.kind]) {
                const glyph = document.createElement('i');
                glyph.className = `fas ${FOLLOWING_TAG_ICONS[tag.kind]}`;
                glyph.setAttribute('aria-hidden', 'true');
                chip.appendChild(glyph);
            }
            chip.append(tag.text);
            tags.appendChild(chip);
        }
        text.append(heading, meta, tags);

        const actions = document.createElement('div');
        actions.className = 'following-item-actions';
        actions.append(
            createFollowingButton('check', 'fa-rotate-right', t('Check for new videos now'), subscription.checking === true),
            subscription.paused
                ? createFollowingButton('resume', 'fa-play', t('Resume following'))
                : createFollowingButton('pause', 'fa-pause', t('Pause following')),
            createFollowingButton('unfollow', 'fa-xmark', t('Unfollow'))
        );
        row.append(buildFollowingArt(subscription, existingArt), text, actions);
        return row;
    }

    function renderFollowingList() {
        if (!followingPanel || !followingList || !subscriptionLinks) return;
        const focused = document.activeElement?.closest?.('.following-item [data-action]');
        const keepFocus = focused ? { id: focused.closest('.following-item').dataset.id, action: focused.dataset.action } : null;
        followingPanel.hidden = followedChannels.length === 0;
        // A picture already on screen is kept, so it does not blink on each refresh.
        const existingArt = new Map(Array.from(followingList.children, (item) => [item.dataset.id, item.querySelector('.following-art')]));
        const foldedCount = Math.max(0, followedChannels.length - FOLLOWING_FOLDED_COUNT);
        const shown = followingExpanded || !foldedCount ? followedChannels : followedChannels.slice(0, FOLLOWING_FOLDED_COUNT);
        followingList.replaceChildren(...shown.map((subscription) => buildFollowingRow(subscription, existingArt)));
        retryFailedArt = false;
        if (followingToggle) {
            followingToggle.hidden = foldedCount === 0;
            followingToggle.setAttribute('aria-expanded', String(followingExpanded));
            const icon = document.createElement('i');
            icon.className = `fas ${followingExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}`;
            icon.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.textContent = followingExpanded ? t('Show less') : t('Show {count} more', { count: foldedCount });
            followingToggle.replaceChildren(icon, label);
        }
        if (keepFocus) {
            const row = Array.from(followingList.children).find((item) => item.dataset.id === keepFocus.id);
            const swapped = { pause: 'resume', resume: 'pause' }[keepFocus.action];
            const target = row?.querySelector(`[data-action="${keepFocus.action}"]`) || row?.querySelector(`[data-action="${swapped}"]`);
            if (target && !target.disabled) target.focus();
            else if (row) row.querySelector('[data-action="unfollow"]')?.focus();
        }
    }

    async function handleFollowingAction(id, action) {
        const subscription = followedChannels.find((item) => item.id === id);
        if (!subscription) return;
        const title = subscriptionLinks.followTitle(subscription);
        const path = `/api/subscriptions/${encodeURIComponent(id)}`;
        try {
            let response;
            if (action === 'unfollow') {
                const confirmed = await confirmDelete(
                    t('Stop following {title}? Videos you already downloaded stay on your computer.', { title }),
                    t('Unfollow?'),
                    { always: true }
                );
                if (!confirmed) return;
                response = await window.localApiAuth.authorizedFetch(path, { method: 'DELETE' });
            } else if (action === 'check') {
                subscription.checking = true;
                renderFollowingList();
                response = await window.localApiAuth.authorizedFetch(`${path}/check`, { method: 'POST' });
            } else {
                response = await window.localApiAuth.authorizedFetch(path, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ paused: action === 'pause' })
                });
            }
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(serverError(data, t('That did not work. Please try again.')));
            if (action === 'unfollow') {
                showStatus(t('You no longer follow {title}.', { title }), 'youtube', 'success');
            } else if (action === 'check') {
                const result = data.subscription?.lastResult || {};
                const found = Number(result.newCount) || 0;
                if (result.ok === false) showStatus(t('Could not check {title}. Trying again later.', { title }), 'youtube', 'error');
                else if (found) showStatus(t.plural(found, '{count} new video from {title} is downloading.', '{count} new videos from {title} are downloading.', { title }), 'youtube', 'success');
                else showStatus(t('No new videos from {title}.', { title }), 'youtube', 'info');
            } else {
                announceLiveMessage(action === 'pause' ? t('Paused {title}.', { title }) : t('Following {title} again.', { title }));
            }
        } catch (error) {
            showStatus(error.message, 'youtube', 'error');
        } finally {
            await loadSubscriptions();
        }
    }

    window.addEventListener('online', () => {
        if (!followedChannels.length) return;
        retryFailedArt = true;
        renderFollowingList();
    });

    if (followingToggle) {
        followingToggle.addEventListener('click', () => {
            followingExpanded = !followingExpanded;
            renderFollowingList();
        });
    }

    if (followingList) {
        followingList.addEventListener('click', (event) => {
            const button = event.target.closest('[data-action]');
            const row = button?.closest('.following-item');
            if (!button || !row || button.disabled) return;
            void handleFollowingAction(row.dataset.id, button.dataset.action);
        });
        // "Checked 2 minutes ago" stays true while the window is open.
        window.setInterval(() => {
            if (followedChannels.length) renderFollowingList();
        }, 60 * 1000);
        void loadSubscriptions();
    }

    // --- Quality Options & Playlist Detection ---
    // --- Quality Options & Playlist Detection ---
    function populateQualityOptions(selectElement, format, source, preserveValue = false) {
        if (!selectElement) return;

        // Store current value if we want to preserve it
        const currentValue = preserveValue ? selectElement.value : null;
        selectElement.innerHTML = '';

        const videoFormats = ['mp4', 'mkv', 'mov', 'webm'];
        const audioFormats = ['mp3', 'wav', 'm4a', 'opus', 'flac'];
        const isVideoFormat = videoFormats.includes(format);
        const isAudioFormat = audioFormats.includes(format);

        let qualities = [];
        if (source === 'youtube') {
            if (isVideoFormat) {
                qualities = [
                    { value: 'highest', text: t('Best available (up to 8K)') },
                    { value: '4320', text: '8K (4320p)' },
                    { value: '2160', text: '4K (2160p)' },
                    { value: '1440', text: '2K (1440p)' },
                    { value: '1080', text: '1080p' },
                    { value: '720', text: '720p' },
                    { value: '480', text: '480p' },
                    { value: '360', text: '360p' }
                ];
            } else if (isAudioFormat) {
                qualities = [
                    { value: 'highest', text: t('Highest Quality') },
                    { value: '320', text: '320 kbps' },
                    { value: '256', text: '256 kbps' },
                    { value: '192', text: '192 kbps' },
                    { value: '128', text: '128 kbps' }
                ];
            }
        }

        let foundPreservedValue = false;
        qualities.forEach(q => {
            const option = document.createElement('option');
            option.value = q.value;
            option.textContent = q.text;
            // Restore previous selection if it exists in the new list
            if (preserveValue && currentValue && q.value === currentValue) {
                option.selected = true;
                foundPreservedValue = true;
            }
            selectElement.appendChild(option);
        });

        // If the preserved value wasn't found, keep the default (first option)
        if (preserveValue && currentValue && !foundPreservedValue) {
            selectElement.selectedIndex = 0;
        }
    }

    // Remember the last Format, Quality and Concurrent downloads the user picked.
    // These pickers live on the main form, so every change is saved straight away
    // and restored on the next launch (or after any reload of the window).
    // With "Remember my last choices" off, changes are not saved and the pickers
    // start from the same saved choices (from setup) every time.
    function shouldRememberDownloadChoices() {
        return userSettings?.rememberDownloadChoices !== false;
    }

    function persistDownloadPreferences(patch) {
        if (!shouldRememberDownloadChoices()) return;
        userSettings = { ...(userSettings || {}), ...patch };
        window.userSettings = userSettings;
        try {
            saveUserSettingsToStorage();
        } catch (error) {
            console.warn('Unable to save download preferences:', error);
        }
    }

    function selectHasValue(selectElement, value) {
        return Boolean(selectElement) && value !== undefined && value !== null &&
            Array.from(selectElement.options).some(option => option.value === String(value));
    }

    if (formatSelect && qualitySelect) {
        formatSelect.addEventListener('change', () => {
            populateQualityOptions(qualitySelect, formatSelect.value, 'youtube', true);
            persistDownloadPreferences({
                defaultFormat: formatSelect.value,
                defaultQuality: qualitySelect.value
            });
        });
        qualitySelect.addEventListener('change', () => {
            persistDownloadPreferences({ defaultQuality: qualitySelect.value });
        });
        const savedFormat = userSettings.defaultFormat || formatSelect.value;
        if (selectHasValue(formatSelect, savedFormat)) {
            formatSelect.value = savedFormat;
        }
        populateQualityOptions(qualitySelect, formatSelect.value, 'youtube');
        const savedQuality = userSettings.defaultQuality || 'highest';
        if (selectHasValue(qualitySelect, savedQuality)) {
            qualitySelect.value = savedQuality;
        }
    }

    const singleConcurrencyPicker = document.getElementById('singleConcurrencySelect');
    if (singleConcurrencyPicker) {
        if (selectHasValue(singleConcurrencyPicker, userSettings.defaultConcurrency)) {
            singleConcurrencyPicker.value = String(userSettings.defaultConcurrency);
        }
        singleConcurrencyPicker.addEventListener('change', () => {
            persistDownloadPreferences({ defaultConcurrency: singleConcurrencyPicker.value });
        });
    }
    if (playlistConcurrencySelect) {
        if (selectHasValue(playlistConcurrencySelect, userSettings.playlistConcurrency)) {
            playlistConcurrencySelect.value = String(userSettings.playlistConcurrency);
        }
        playlistConcurrencySelect.addEventListener('change', () => {
            persistDownloadPreferences({ playlistConcurrency: playlistConcurrencySelect.value });
        });
    }
    function detectPlaylist() {
        if (!youtubeUrlInput || !playlistOptionsDiv) return;
        const url = youtubeUrlInput.value.trim();
        updateBatchLinksHint();
        updateLinkHint();
        // Check for common playlist indicators (yt-dlp will handle actual detection).
        // Several links at once have no playlist options: each link decides for itself.
        const isPlaylist = !getBatchUrls().length && isLikelyPlaylistUrl(url);
        playlistOptionsDiv.style.display = isPlaylist ? 'block' : 'none';
        updateFollowControls();
        if (playlistOptionsDiv.style.display === 'block' && playlistActionSelect) {
            playlistActionSelect.dispatchEvent(new Event('change'));
        }
    }
    if (youtubeUrlInput && playlistOptionsDiv && playlistActionSelect) {
        youtubeUrlInput.addEventListener('input', () => {
            detectPlaylist();
            scheduleYoutubePreview();
        });
        youtubeUrlInput.addEventListener('blur', () => {
            scheduleYoutubePreview({ immediate: true });
        });
        // Pasting a list of links (or one more link next to those already there)
        // keeps them apart instead of gluing them into one unusable address.
        youtubeUrlInput.addEventListener('paste', (event) => {
            const pasted = event.clipboardData?.getData('text') || '';
            // Copied text around one link, or a link without its https://.
            const tidy = window.linkCheck.tidyLink(pasted);
            if (!youtubeUrlInput.value.trim() && tidy !== pasted.trim()) {
                event.preventDefault();
                setUrlFieldText(tidy);
                return;
            }
            if (!extractDownloadUrls(pasted).length) return;
            const merged = mergePastedLinks(youtubeUrlInput.value, pasted, youtubeUrlInput.selectionStart, youtubeUrlInput.selectionEnd);
            if (merged === null) return;
            event.preventDefault();
            setUrlFieldText(merged);
        });
        detectPlaylist();
    }
    if (playlistActionSelect) {
        playlistActionSelect.addEventListener('change', () => {
            if (playlistActionSelect.value !== 'single') singleHiddenForChannel = false;
            updateFollowControls();
            const concurrencyGroup = document.getElementById('concurrencyGroup');
            if (concurrencyGroup) {
                concurrencyGroup.style.display = playlistActionSelect.value === 'full' ? 'block' : 'none';
            }
        });
        const initialConcurrencyGroup = document.getElementById('concurrencyGroup');
        if (initialConcurrencyGroup) {
            initialConcurrencyGroup.style.display = playlistActionSelect.value === 'full' ? 'block' : 'none';
        }
    }

    if (scheduleDownloadToggle && scheduleDownloadAt) {
        scheduleDownloadToggle.addEventListener('change', () => {
            const showScheduler = scheduleDownloadToggle.checked === true;
            if (showScheduler && advancedDownloadOptions) {
                advancedDownloadOptions.open = true;
            }
            setElementHiddenState(scheduleDownloadAt, !showScheduler);
            scheduleDownloadAt.style.display = showScheduler ? 'block' : 'none';
            if (showScheduler && !scheduleDownloadAt.value) {
                const defaultDate = new Date(Date.now() + 15 * 60 * 1000);
                const localValue = new Date(defaultDate.getTime() - defaultDate.getTimezoneOffset() * 60000)
                    .toISOString()
                    .slice(0, 16);
                scheduleDownloadAt.value = localValue;
            }
        });

        const showScheduler = scheduleDownloadToggle.checked === true;
        if (advancedDownloadOptions && showScheduler) {
            advancedDownloadOptions.open = true;
        }
        setElementHiddenState(scheduleDownloadAt, !showScheduler);
        scheduleDownloadAt.style.display = showScheduler ? 'block' : 'none';
    }

    // --- Tab Management ---
    function showTab(tab) {
        ['youtubeDownloader', 'historyPanel'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.style.display = 'none';
        });
        ['youtubeTab', 'historyTab'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.remove('active');
        });
        const panelId = tab === 'history' ? 'historyPanel' : `${tab}Downloader`;
        const navId = `${tab}Tab`;
        const panel = document.getElementById(panelId);
        const nav = document.getElementById(navId);
        if (panel) panel.style.display = 'block';
        if (nav) nav.classList.add('active');
        activeDownloader = tab;
        localStorage.setItem('activeDownloader', tab);
        if (tab === 'youtube') {
            detectPlaylist();
        }
    }
    if (youtubeTab) youtubeTab.onclick = (e) => { e.preventDefault(); showTab('youtube'); };
    if (historyTab) historyTab.onclick = (e) => { e.preventDefault(); showTab('history'); };

    // --- Theme Management ---
    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        localStorage.setItem('theme', theme);
        // Arrow icons are handled by CSS theme-specific rules
        document.querySelectorAll('.progress-bar').forEach(pb => {
            if (!pb) return;
            pb.style.backgroundColor = getComputedStyle(document.documentElement).getPropertyValue('--progress-bar-bg').trim();
        });
    }

    // --- UI Scale Management ---
    const UI_SCALE_MIN = 0.6;
    const UI_SCALE_STANDARD_MIN = 0.7;
    const UI_SCALE_STANDARD_MAX = 1.1;
    const UI_SCALE_MAX = 1.5;
    const UI_SCALE_MIN_FONT_PX = 12;
    const UI_SCALE_LOW_FONT_PX = 14;
    const UI_SCALE_STANDARD_FONT_PX = 16;
    const UI_SCALE_STANDARD_MAX_FONT_PX = 16.5;
    const UI_SCALE_MAX_FONT_PX = 18;

    function clampNumber(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function getUIScaleFontSizePx(scale) {
        const safeScale = clampNumber(Number(scale) || 1, UI_SCALE_MIN, UI_SCALE_MAX);

        if (safeScale <= UI_SCALE_STANDARD_MIN) {
            const progress = (safeScale - UI_SCALE_MIN) / (UI_SCALE_STANDARD_MIN - UI_SCALE_MIN);
            return UI_SCALE_MIN_FONT_PX + (clampNumber(progress, 0, 1) * (UI_SCALE_LOW_FONT_PX - UI_SCALE_MIN_FONT_PX));
        }

        if (safeScale <= UI_SCALE_STANDARD_MAX) {
            const progress = (safeScale - UI_SCALE_STANDARD_MIN) / (UI_SCALE_STANDARD_MAX - UI_SCALE_STANDARD_MIN);
            return UI_SCALE_LOW_FONT_PX + (clampNumber(progress, 0, 1) * (UI_SCALE_STANDARD_MAX_FONT_PX - UI_SCALE_LOW_FONT_PX));
        }

        const progress = (safeScale - UI_SCALE_STANDARD_MAX) / (UI_SCALE_MAX - UI_SCALE_STANDARD_MAX);
        return UI_SCALE_STANDARD_MAX_FONT_PX + (clampNumber(progress, 0, 1) * (UI_SCALE_MAX_FONT_PX - UI_SCALE_STANDARD_MAX_FONT_PX));
    }

    function formatUIScaleLabel(scale) {
        const safeScale = clampNumber(Number(scale) || 1, UI_SCALE_MIN, UI_SCALE_MAX);
        return formatPercent(Math.round(safeScale * 100));
    }

    function getUIDensityMode(scale) {
        const safeScale = clampNumber(Number(scale) || 1, UI_SCALE_MIN, UI_SCALE_MAX);
        if (safeScale <= 0.9) return 'compact';
        if (safeScale >= 1.25) return 'relaxed';
        return 'standard';
    }

    function applyUIScale(scale) {
        const safeScale = clampNumber(Number(scale) || 1, UI_SCALE_MIN, UI_SCALE_MAX);
        const fontSizePx = getUIScaleFontSizePx(safeScale);
        const rootFontRem = fontSizePx / 16;
        document.documentElement.style.fontSize = `${rootFontRem}rem`;
        if (document.body) {
            document.body.style.fontSize = '';
            document.body.setAttribute('data-ui-density', getUIDensityMode(safeScale));
        }
        localStorage.setItem('uiScale', safeScale);
        console.log(`UI scale applied: ${safeScale} -> ${fontSizePx}px (${rootFontRem}rem)`);
    }

    // --- Settings Modal ---
    function loadSettings() {
        const defaults = {
            maxSpeed: 0,
            numerateFiles: false,
            skipDuplicates: false,
            removeCompleted: false,
            notificationSound: true,
            notificationPopup: true,
            speedUnitDisplay: 'Mbps',
            downloadFolder: '',
            defaultFormat: 'mp4',
            defaultQuality: 'highest',
            defaultConcurrency: '1',
            playlistConcurrency: '3',
            rememberDownloadChoices: true,
            skipDeleteConfirmation: false,
            themePreset: 'light',
            keepPcAwake: true,
            uiScale: 1.0, // Add UI scale default
            nativeTitleBar: false, // Windows: the standard title bar and menu instead of the compact top bar
            autoUpdateTools: true, // Enable auto-updates by default
            autoCheckUpdates: true, // Look for new app versions on launch and every few hours
            betaUpdates: false, // Opt-in: also offer beta versions (GitHub pre-releases)
            // Smart download: links from the browser extension start right away with these.
            browserSmartDownload: true,
            browserFormat: '', // '' = same as the main window
            browserQuality: 'highest',
            browserPlaylist: 'single',
            errorTelemetry: false, // Legacy key; mirrors usageStats once the user has answered (local only, never sent)
            // Anonymous usage statistics: on by default. On a new install the
            // backend stays off until the setup guide's first step is passed or
            // skipped (usage-stats-consent.js).
            usageStats: window.usageStatsConsent.defaultUsageStats(),
            startWithWindows: false, // Start app with Windows (default: disabled)
            supportPopupDisabled: false,
            preferHdr: false,
            subtitleMode: 'none',
            subtitleLanguages: 'en.*,en',
            includeAutoCaptions: false,
            sponsorBlockMode: 'keep',
            smartRetry: true,
            smartRetryAttempts: 3,
            lanAccess: false,
            language: 'auto'
        };
        const storedSettings = localStorage.getItem('ytdUserSettings');
        let settings = storedSettings ? JSON.parse(storedSettings) : { ...defaults };
        for (const key in defaults) if (settings[key] === undefined) settings[key] = defaults[key];
        if (!normalizeDownloadFolderPath(settings.downloadFolder)) {
            settings.downloadFolder = normalizeDownloadFolderPath(localStorage.getItem('downloadFolder'));
        }
        return settings;
    }

    function saveSettings() {
        // Ensure checkbox is found
        if (!keepPcAwakeCheckbox) {
            keepPcAwakeCheckbox = document.getElementById('keepPcAwake');
        }

        const autoUpdateToolsCheckbox = document.getElementById('autoUpdateTools');
        const betaUpdatesCheckbox = document.getElementById('betaUpdates');
        const newBetaUpdates = betaUpdatesCheckbox ? betaUpdatesCheckbox.checked : userSettings.betaUpdates === true;
        const oldBetaUpdates = userSettings.betaUpdates === true;
        const usageStatsCheckbox = document.getElementById('usageStats');
        const newUsageStats = usageStatsCheckbox ? usageStatsCheckbox.checked : userSettings.usageStats === true;
        const oldUsageStats = userSettings.usageStats === true;
        const previousUsageStats = usageStatsSnapshot(userSettings);
        const startWithWindowsCheckbox = document.getElementById('startWithWindows');
        const languageSelect = document.getElementById('languageSelect');
        const previousLanguage = userSettings.language || 'auto';

        // Get the new startWithWindows value
        const newStartWithWindows = startWithWindowsCheckbox ? startWithWindowsCheckbox.checked : false;
        const oldStartWithWindows = userSettings.startWithWindows;

        userSettings = {
            // Keep every saved preference this form does not own (main-form pickers, etc.).
            ...userSettings,
            maxSpeed: maxSpeedInput ? (parseInt(maxSpeedInput.value, 10) || 0) : 0,
            numerateFiles: numerateFilesCheckbox ? numerateFilesCheckbox.checked : false,
            skipDuplicates: skipDuplicatesCheckbox ? skipDuplicatesCheckbox.checked : false,
            removeCompleted: removeCompletedCheckbox ? removeCompletedCheckbox.checked : false,
            notificationSound: notificationSoundCheckbox ? notificationSoundCheckbox.checked : true,
            notificationPopup: notificationPopupCheckbox ? notificationPopupCheckbox.checked : true,
            speedUnitDisplay: speedUnitDisplaySelect ? speedUnitDisplaySelect.value : 'Mbps',
            downloadFolder: downloadFolderInput ? downloadFolderInput.value : '',
            defaultFormat: userSettings.defaultFormat || 'mp4',
            defaultQuality: userSettings.defaultQuality || 'highest',
            rememberDownloadChoices: rememberDownloadChoicesCheckbox ? rememberDownloadChoicesCheckbox.checked : userSettings.rememberDownloadChoices !== false,
            skipDeleteConfirmation: skipDeleteConfirmationCheckbox ? skipDeleteConfirmationCheckbox.checked : false,
            themePreset: themePresetSelect ? themePresetSelect.value : 'light',
            keepPcAwake: keepPcAwakeCheckbox ? keepPcAwakeCheckbox.checked : true,
            uiScale: document.getElementById('uiScale') ? parseFloat(document.getElementById('uiScale').value) || 1.0 : 1.0,
            nativeTitleBar: document.getElementById('nativeTitleBar')
                ? document.getElementById('nativeTitleBar').checked
                : userSettings.nativeTitleBar === true,
            autoUpdateTools: autoUpdateToolsCheckbox ? autoUpdateToolsCheckbox.checked : true,
            autoCheckUpdates: document.getElementById('autoCheckUpdates')
                ? document.getElementById('autoCheckUpdates').checked
                : userSettings.autoCheckUpdates !== false,
            betaUpdates: newBetaUpdates,
            ...readBrowserDownloadChoices(),
            errorTelemetry: newUsageStats,
            usageStats: newUsageStats,
            // Changing the toggle here is an answer. Saving other settings while a
            // new install still waits for the setup guide leaves that step to decide.
            usageStatsDecided: userSettings.usageStatsDecided === true || newUsageStats !== oldUsageStats,
            startWithWindows: newStartWithWindows,
            supportPopupDisabled: userSettings.supportPopupDisabled === true,
            preferHdr: preferHdrCheckbox ? preferHdrCheckbox.checked : false,
            subtitleMode: subtitleModeSelect ? subtitleModeSelect.value : 'none',
            subtitleLanguages: subtitleLanguagesInput ? subtitleLanguagesInput.value.trim() || 'en.*,en' : 'en.*,en',
            includeAutoCaptions: includeAutoCaptionsCheckbox ? includeAutoCaptionsCheckbox.checked : false,
            sponsorBlockMode: normalizeSponsorBlockMode(sponsorBlockModeSelect ? sponsorBlockModeSelect.value : userSettings.sponsorBlockMode),
            smartRetry: true,
            smartRetryAttempts: 3,
            lanAccess: userSettings.lanAccess === true,
            language: languageSelect && languageSelect.value ? languageSelect.value : userSettings.language || 'auto'
        };
        persistDownloadFolderPath(userSettings.downloadFolder);

        // Apply theme and UI scale immediately
        applyTheme(userSettings.themePreset);
        applyUIScale(userSettings.uiScale);

        // Sync header speed slider with settings modal value
        const headerSpeedSlider = document.getElementById('headerSpeedSlider');
        const speedValue = document.getElementById('speedValue');
        if (headerSpeedSlider) {
            // Use non-linear mapping (same as in slider widget, min 2 MB/s)
            const speed = userSettings.maxSpeed || 0;
            let sliderVal;
            if (speed === 0) sliderVal = 0;
            else if (speed < 2000) sliderVal = 1;
            else if (speed <= 10000) sliderVal = 1 + Math.round((speed - 2000) / 100);
            else if (speed <= 100000) sliderVal = 80 + Math.round((speed - 10000) / 1125);
            else sliderVal = 160 + Math.round((speed - 100000) / 10000);
            headerSpeedSlider.value = sliderVal;
        }
        if (speedValue) {
            // Format nicely: show MB/s for values >= 1000 KB/s
            const kbps = userSettings.maxSpeed || 0;
            if (kbps === 0) {
                speedValue.textContent = '∞';
            } else if (kbps >= 1000) {
                speedValue.textContent = formatFixed(kbps / 1000, 0) + ' MB/s';
            } else {
                speedValue.textContent = t.formatNumber(kbps) + ' KB/s';
            }
        }

        scheduleAppUpdateChecks();
        // Turning betas on looks for one right away.
        if (newBetaUpdates && !oldBetaUpdates) void checkForAppUpdate();

        // Handle Windows startup toggle if the setting changed
        if (newStartWithWindows !== oldStartWithWindows && window.electronAPI && window.electronAPI.toggleAutoLaunch) {
            window.electronAPI.toggleAutoLaunch(newStartWithWindows)
                .then(result => {
                    if (result.success) {
                        console.log(`Windows startup ${newStartWithWindows ? 'enabled' : 'disabled'}`);
                    } else {
                        console.error('Failed to toggle Windows startup:', result.error);
                    }
                })
                .catch(err => {
                    console.error('Error toggling Windows startup:', err);
                });
        }

        // Send updated auto-update preference to server if WebSocket is connected
        if (ws && ws.readyState === WebSocket.OPEN) {
            const autoUpdateEnabled = userSettings.autoUpdateTools !== false; // Default to true
            sendMessageToServer('auto_update_preference', { enabled: autoUpdateEnabled });
            console.log(`Updated auto-update preference: ${autoUpdateEnabled ? 'enabled' : 'disabled'}`);
        }

        // Update telemetry based on user preference
        if (window.GetVideosLocallyTelemetry) {
            if (userSettings.errorTelemetry) {
                window.GetVideosLocallyTelemetry.enable();
            } else {
                window.GetVideosLocallyTelemetry.disable();
            }
        }

        if (newUsageStats !== oldUsageStats) {
            void sendUsageStatsChoice(previousUsageStats);
        }

        if (settingsModal) settingsModal.style.display = 'none';

        const currentStatusDiv = youtubeStatusDiv;
        if (currentStatusDiv) {
            showStatus(t('Settings saved!'), 'youtube', 'success');
        }
        console.log("Settings saved:", userSettings);
        applyLanguageChange(previousLanguage);
        void syncWindowChrome({ announce: true });
    }

    // ----- Window frame (Windows): the compact top bar, or the standard title bar and menu -----
    // The frame is chosen when the window is built, so a change waits for a restart.
    function showWindowChromeRestart(needed) {
        const row = document.getElementById('restartForTitleBarRow');
        const text = document.getElementById('restartForTitleBarText');
        if (text) text.textContent = t('Restart the app to change the title bar.');
        if (row) row.hidden = needed !== true;
    }

    // Tells the desktop app which frame the next window gets. `announce` is for a
    // change the user has just saved in Settings.
    async function syncWindowChrome({ announce = false } = {}) {
        const api = window.electronAPI;
        if (!api?.getWindowChrome || !api?.setNativeTitleBar) return;
        try {
            const state = await api.getWindowChrome();
            const row = document.getElementById('nativeTitleBarRow');
            if (row) row.hidden = state?.supported !== true;
            if (state?.supported !== true) return;
            const result = await api.setNativeTitleBar(userSettings.nativeTitleBar === true);
            const restartNeeded = result?.restartNeeded === true;
            showWindowChromeRestart(restartNeeded);
            if (announce && restartNeeded) showNotification(t('Restart the app to change the title bar.'), 'warning');
        } catch (error) {
            console.warn('Could not save the title bar choice:', error);
            if (announce) showNotification(t('Could not save this change.'), 'error');
        }
    }

    document.getElementById('restartForTitleBarBtn')?.addEventListener('click', async () => {
        try {
            const result = await window.electronAPI?.restartApp?.();
            if (result && result.restarting !== true) {
                const text = document.getElementById('restartForTitleBarText');
                // 'unknown': the app could not tell whether anything is running, so it stays open.
                if (text) text.textContent = result.reason === 'unknown'
                    ? t('That did not work. Please try again.')
                    : t('Downloads are still running. Restart the app once they finish.');
            }
        } catch (error) {
            console.warn('Could not restart the app:', error);
        }
    });

    // Fill Settings → Language: "Match my device (…)" first, then every shipped
    // language in its own name, plus its name in the current UI language.
    function populateLanguageSelect() {
        const languageSelect = document.getElementById('languageSelect');
        if (!languageSelect) return;
        const languages = Array.isArray(t.languages) ? t.languages : [];
        const nativeNameOf = (code) => languages.find(language => language.code === code)?.nativeName || code;
        let displayNames = null;
        try {
            displayNames = new Intl.DisplayNames([t.lang], { type: 'language' });
        } catch {
            displayNames = null;
        }

        const autoOption = document.createElement('option');
        autoOption.value = 'auto';
        autoOption.textContent = t('Match my device ({language})', { language: nativeNameOf(t.resolveLanguage('auto')) });

        const languageOptions = languages.map((language) => {
            const option = document.createElement('option');
            option.value = language.code;
            let localName = language.name;
            try {
                localName = displayNames?.of(language.code) || language.name;
            } catch {
                localName = language.name;
            }
            option.textContent = localName && localName !== language.nativeName
                ? `${language.nativeName} — ${localName}`
                : language.nativeName;
            option.lang = language.code;
            option.dir = language.dir;
            return option;
        });

        languageSelect.replaceChildren(autoOption, ...languageOptions);
        const preference = userSettings.language || 'auto';
        languageSelect.value = preference;
        if (languageSelect.value !== preference) languageSelect.value = 'auto';
    }

    // True while anything is queued, downloading, pausing, resuming or being
    // processed. Paused, scheduled and failed items come back from the server
    // after a reload (loadRecoverableDownloads); these would not.
    function hasBusyDownloads() {
        const settledStatuses = new Set(['complete', 'error', 'paused', 'scheduled']);
        return Array.from(downloadItemsState.values()).some(item => !settledStatuses.has(item.status));
    }

    function applyLanguageChange(previousPreference) {
        const preference = userSettings.language || 'auto';
        if (preference === previousPreference) return;
        if (t.resolveLanguage(preference) === t.lang) return;

        saveUserSettingsToStorage();
        if (hasBusyDownloads()) {
            void showAlert(t('The new language will be used the next time you open GetVideosLocally.'), t('Language'));
            return;
        }

        // localStorage is already written; flush it to disk before reloading.
        const flushed = window.electronAPI?.flushStorageData
            ? Promise.resolve(window.electronAPI.flushStorageData()).catch(() => {})
            : Promise.resolve();
        void flushed.then(() => location.reload());
    }

    function populateSettingsModal() {
        void refreshCookieHealth();
        if (!settingsModal) return;

        setSetupHealthSectionVisibility(false);

        // Ensure checkbox is found
        if (!keepPcAwakeCheckbox) {
            keepPcAwakeCheckbox = document.getElementById('keepPcAwake');
        }

        // If still not found, try to create it programmatically
        if (!keepPcAwakeCheckbox) {
            console.log('Creating keepPcAwake checkbox programmatically...');
            // Find the Notifications section by its checkbox, not by its (translated) heading text.
            const notificationPopupInput = document.getElementById('notificationPopup');
            if (notificationPopupInput) {
                const notificationPopupDiv = notificationPopupInput.closest('.setting-item');

                if (notificationPopupDiv) {
                    const newCheckboxDiv = document.createElement('div');
                    newCheckboxDiv.className = 'setting-item checkbox-group';
                    newCheckboxDiv.innerHTML = `
                        <input type="checkbox" id="keepPcAwake" name="keepPcAwake">
                        <label for="keepPcAwake">${escapeHtml(t('Keep PC awake during downloads'))}</label>
                    `;

                    // Insert after notificationPopup
                    notificationPopupDiv.parentNode.insertBefore(newCheckboxDiv, notificationPopupDiv.nextSibling);

                    // Update the reference
                    keepPcAwakeCheckbox = document.getElementById('keepPcAwake');
                    console.log('Checkbox created and reference updated:', keepPcAwakeCheckbox);
                }
            }
        }

        const autoUpdateToolsCheckbox = document.getElementById('autoUpdateTools');
        if (maxSpeedInput) maxSpeedInput.value = userSettings.maxSpeed;
        if (numerateFilesCheckbox) numerateFilesCheckbox.checked = userSettings.numerateFiles;
        if (skipDuplicatesCheckbox) skipDuplicatesCheckbox.checked = userSettings.skipDuplicates;
        if (rememberDownloadChoicesCheckbox) rememberDownloadChoicesCheckbox.checked = userSettings.rememberDownloadChoices !== false;
        if (removeCompletedCheckbox) removeCompletedCheckbox.checked = userSettings.removeCompleted;
        if (notificationSoundCheckbox) notificationSoundCheckbox.checked = userSettings.notificationSound;
        if (notificationPopupCheckbox) notificationPopupCheckbox.checked = userSettings.notificationPopup;
        if (keepPcAwakeCheckbox) keepPcAwakeCheckbox.checked = userSettings.keepPcAwake;
        if (autoUpdateToolsCheckbox) autoUpdateToolsCheckbox.checked = userSettings.autoUpdateTools !== false; // Default to true
        const autoCheckUpdatesCheckbox = document.getElementById('autoCheckUpdates');
        if (autoCheckUpdatesCheckbox) autoCheckUpdatesCheckbox.checked = userSettings.autoCheckUpdates !== false;
        const nativeTitleBarCheckbox = document.getElementById('nativeTitleBar');
        if (nativeTitleBarCheckbox) nativeTitleBarCheckbox.checked = userSettings.nativeTitleBar === true;
        void syncWindowChrome();
        const betaUpdatesCheckbox = document.getElementById('betaUpdates');
        if (betaUpdatesCheckbox) betaUpdatesCheckbox.checked = userSettings.betaUpdates === true;
        showBrowserDownloadChoices();
        void refreshAboutPanel();
        const usageStatsCheckbox = document.getElementById('usageStats');
        if (usageStatsCheckbox) usageStatsCheckbox.checked = userSettings.usageStats === true;
        void reconcileUsageStats();
        if (speedUnitDisplaySelect) speedUnitDisplaySelect.value = userSettings.speedUnitDisplay;
        if (downloadFolderInput) downloadFolderInput.value = userSettings.downloadFolder || '';
        if (skipDeleteConfirmationCheckbox) skipDeleteConfirmationCheckbox.checked = userSettings.skipDeleteConfirmation;
        if (themePresetSelect) themePresetSelect.value = userSettings.themePreset;
        populateLanguageSelect();
        if (preferHdrCheckbox) preferHdrCheckbox.checked = userSettings.preferHdr === true;
        if (subtitleModeSelect) subtitleModeSelect.value = userSettings.subtitleMode || 'none';
        if (subtitleLanguagesInput) subtitleLanguagesInput.value = userSettings.subtitleLanguages || 'en.*,en';
        if (includeAutoCaptionsCheckbox) includeAutoCaptionsCheckbox.checked = userSettings.includeAutoCaptions === true;
        updateSubtitleVisibility();
        if (sponsorBlockModeSelect) sponsorBlockModeSelect.value = normalizeSponsorBlockMode(userSettings.sponsorBlockMode);

        // Handle Windows startup checkbox - fetch actual state from system
        const startWithWindowsCheckbox = document.getElementById('startWithWindows');
        const desktopPlatform = window.electronAPI?.platform;
        if (desktopPlatform && desktopPlatform !== 'win32') {
            // Lets the stylesheet adjust for systems whose default control font is not Segoe UI.
            document.documentElement.dataset.platform = desktopPlatform;
            // Every translation keeps the word "Windows", so swap in the real system name.
            const systemName = desktopPlatform === 'darwin' ? 'macOS' : 'Linux';
            const startLabel = document.querySelector('label[for="startWithWindows"] .setting-label');
            if (startLabel) startLabel.textContent = t('Start with Windows').replace('Windows', systemName);
            // LAN discovery works through a Windows Firewall rule, so it is Windows-only for now.
            document.getElementById('lanAccess')?.closest('.setting-item')?.classList.add('is-hidden-initial');
        }
        if (startWithWindowsCheckbox) {
            // First set to saved value, then update with actual system state
            startWithWindowsCheckbox.checked = userSettings.startWithWindows === true;

            // Async update from system state (if running in Electron)
            if (window.electronAPI && window.electronAPI.getAutoLaunchStatus) {
                window.electronAPI.getAutoLaunchStatus()
                    .then(result => {
                        if (result.success) {
                            startWithWindowsCheckbox.checked = result.enabled;
                            // Sync settings with actual system state
                            if (userSettings.startWithWindows !== result.enabled) {
                                userSettings.startWithWindows = result.enabled;
                                saveUserSettingsToStorage();
                            }
                        }
                    })
                    .catch(err => {
                        console.error('Error getting auto-launch status:', err);
                    });
            }
        }

        const lanAccessCheckbox = document.getElementById('lanAccess');
        if (lanAccessCheckbox) {
            lanAccessCheckbox.checked = userSettings.lanAccess === true;

            if (window.electronAPI && window.electronAPI.getFirewallAccessStatus) {
                window.electronAPI.getFirewallAccessStatus()
                    .then(result => {
                        if (result && result.exists !== undefined) {
                            lanAccessCheckbox.checked = result.exists;
                            userSettings.lanAccess = result.exists;
                            saveUserSettingsToStorage();
                            window.userSettings = userSettings;
                        }
                    })
                    .catch(err => {
                        console.error('Error getting firewall status:', err);
                    });
            }

            lanAccessCheckbox.onchange = async () => {
                if (!window.electronAPI) return;
                const enable = lanAccessCheckbox.checked;
                lanAccessCheckbox.disabled = true;
                try {
                    const result = enable
                        ? await window.electronAPI.enableFirewallAccess()
                        : await window.electronAPI.disableFirewallAccess();

                    if (result && result.success) {
                        userSettings.lanAccess = enable;
                        saveUserSettingsToStorage();
                        window.userSettings = userSettings;
                    } else {
                        lanAccessCheckbox.checked = !enable;
                        if (!result?.userDenied) {
                            console.error('Firewall toggle failed:', result?.error);
                        }
                    }
                } catch (err) {
                    lanAccessCheckbox.checked = !enable;
                    console.error('Error toggling firewall rule:', err);
                } finally {
                    lanAccessCheckbox.disabled = false;
                }
            };
        }

        // Add UI scale
        const uiScaleInput = document.getElementById('uiScale');
        const uiScaleValue = document.getElementById('uiScaleValue');
        if (uiScaleInput) {
            uiScaleInput.value = userSettings.uiScale || 1.0;
            if (uiScaleValue) uiScaleValue.textContent = formatUIScaleLabel(userSettings.uiScale || 1.0);
        }

        applyUIScale(userSettings.uiScale || 1.0);

        if (latestSetupHealthResult) {
            renderSetupHealthResult(latestSetupHealthResult);
        } else {
            renderSetupHealthLoading(t('Run the setup health check to verify your local downloader setup.'));
        }
    }

    if (settingsBtn) {
        settingsBtn.onclick = () => {
            populateSettingsModal();
            if (settingsModal) {
                openModalWithFocus(settingsModal, closeSettingsBtn || saveSettingsBtn);
            }
        };
    }
    if (closeSettingsBtn) {
        closeSettingsBtn.onclick = () => {
            if (settingsModal) {
                closeModalWithFocusRestore(settingsModal);
            }
        };
    }
    if (saveSettingsBtn) {
        saveSettingsBtn.onclick = saveSettings;
    }

    // --- Settings sidebar tabs ---
    function activateSettingsTab(tabName) {
        const tabs = Array.from(document.querySelectorAll('.settings-nav-item'));
        const target = tabs.find(tab => tab.dataset.settingsTab === tabName);
        if (!target) return;
        tabs.forEach(tab => {
            const isActive = tab === target;
            tab.classList.toggle('active', isActive);
            tab.setAttribute('aria-selected', String(isActive));
            tab.tabIndex = isActive ? 0 : -1;
        });
        document.querySelectorAll('.settings-panel').forEach(panel => {
            panel.hidden = panel.dataset.settingsPanel !== tabName;
        });
        const panelsContainer = document.querySelector('.settings-panels');
        if (panelsContainer) panelsContainer.scrollTop = 0;
    }

    document.querySelectorAll('.settings-nav-item').forEach((tab, index, allTabs) => {
        tab.addEventListener('click', () => activateSettingsTab(tab.dataset.settingsTab));
        tab.addEventListener('keydown', (event) => {
            const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
            if (!step) return;
            event.preventDefault();
            const next = allTabs[(index + step + allTabs.length) % allTabs.length];
            activateSettingsTab(next.dataset.settingsTab);
            next.focus();
        });
    });

    // --- About tab & in-app updates ---
    const appUpdateBtn = document.getElementById('appUpdateBtn');
    const checkAppUpdateBtn = document.getElementById('checkAppUpdateBtn');
    const appUpdateCard = document.getElementById('appUpdateCard');
    const appUpdateCardAction = document.getElementById('appUpdateCardAction');
    const appUpdateCardClose = document.getElementById('appUpdateCardClose');
    const APP_UPDATE_FIRST_CHECK_MS = 15000;
    const APP_UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000;
    // Checks are due by the clock, so a computer that slept overnight checks
    // within minutes of waking instead of waiting out a paused timer.
    const APP_UPDATE_TICK_MS = 10 * 60 * 1000;
    // The card goes away on its own after this long; the header button stays.
    const APP_UPDATE_CARD_MS = 5000;
    let appUpdateState = null;
    let appUpdateCardShownFor = null;
    let appUpdateCardTimer = null;
    let appUpdateFirstTimer = null;
    let appUpdateTimer = null;
    let appUpdateLastAttempt = 0;

    function formatUpdateCheckedTime(timestamp) {
        if (!timestamp) return '';
        const minutes = Math.round((Date.now() - timestamp) / 60000);
        if (minutes < 1) return t('Checked just now');
        if (minutes < 60) return t.plural(minutes, 'Checked {count} min ago', 'Checked {count} min ago');
        return t('Checked at {time}', { time: t.formatDate(new Date(timestamp), { hour: 'numeric', minute: '2-digit' }) });
    }

    function describeAppUpdate(state) {
        const version = state.latestVersion;
        switch (state.status) {
            case 'checking':
                return { title: t('Checking for updates…'), desc: t('This only takes a moment'), button: t('Checking…'), busy: true };
            case 'up-to-date':
                return { title: t("You're up to date"), desc: formatUpdateCheckedTime(state.lastChecked), button: t('Check now') };
            case 'downloading':
                return {
                    title: version ? t('Getting version {version}', { version }) : t('Getting a new version'),
                    desc: t('{percent} · You can keep using the app', { percent: formatPercent(state.progress || 0) }),
                    button: t('Downloading…'),
                    busy: true
                };
            case 'ready':
                return { title: version ? t('Version {version} is ready', { version }) : t('A new version is ready'), desc: t('Restart to finish. Your settings and history stay the same.'), button: t('Restart to update'), action: true };
            case 'available-manual':
                return { title: version ? t('Version {version} is available', { version }) : t('A new version is available'), desc: t('This is the portable copy, so download the new version from the website.'), button: t('Get update'), action: true };
            case 'error':
                return { title: t('Check for updates'), desc: serverError(state, t("Couldn't check for updates. Try again later.")), button: t('Try again') };
            default:
                return { title: t('Check for updates'), desc: t('Not checked yet'), button: t('Check now') };
        }
    }

    function renderAppUpdateState(state) {
        if (!state) return;
        appUpdateState = state;
        const view = describeAppUpdate(state);

        if (appUpdateBtn) {
            appUpdateBtn.hidden = !view.action;
            const label = appUpdateBtn.querySelector('.app-update-btn-text');
            if (label) label.textContent = view.button;
            appUpdateBtn.title = view.action ? t('{title}. {description}', { title: view.title, description: view.desc }) : '';
            appUpdateBtn.setAttribute('aria-label', view.action ? t('{action}: {title}', { action: view.button, title: view.title }) : view.button);
        }

        const title = document.getElementById('aboutUpdateTitle');
        const desc = document.getElementById('aboutUpdateStatus');
        if (title) title.textContent = view.title;
        if (desc) desc.textContent = view.desc;
        if (checkAppUpdateBtn) {
            checkAppUpdateBtn.disabled = view.busy === true;
            checkAppUpdateBtn.classList.toggle('primary', view.action === true);
            checkAppUpdateBtn.classList.toggle('secondary', view.action !== true);
            const label = checkAppUpdateBtn.querySelector('.check-app-update-label');
            if (label) label.textContent = view.button;
        }
        const progress = document.getElementById('aboutUpdateProgress');
        const progressFill = document.getElementById('aboutUpdateProgressFill');
        if (progress) progress.hidden = state.status !== 'downloading';
        if (progressFill) progressFill.style.width = `${Math.max(0, Math.min(100, state.progress || 0))}%`;

        renderAppUpdateCard(state, view);
        renderFailurePopupUpdate();
    }

    // The card in the corner announces a new version once per launch and goes
    // away after a few seconds (not while the pointer or focus is on it). The
    // header button stays as the way to install it.
    function renderAppUpdateCard(state, view) {
        if (!appUpdateCard) return;
        if (!view.action) {
            hideAppUpdateCard();
            return;
        }
        const key = String(state.latestVersion || state.status);
        if (appUpdateCardShownFor === key) return;
        // The failure popup sits in the same corner and offers the update itself.
        if (failurePopup.open) return;
        appUpdateCardShownFor = key;
        const title = document.getElementById('appUpdateCardTitle');
        const desc = document.getElementById('appUpdateCardDesc');
        if (title) title.textContent = view.title;
        if (desc) desc.textContent = view.desc;
        if (appUpdateCardAction) appUpdateCardAction.textContent = view.button;
        if (appUpdateCardClose) {
            appUpdateCardClose.setAttribute('aria-label', t('Close'));
            appUpdateCardClose.title = t('Close');
        }
        appUpdateCard.hidden = false;
        startAppUpdateCardTimer();
    }

    function appUpdateCardHeld() {
        return Boolean(appUpdateCard) && (appUpdateCard.matches(':hover') || appUpdateCard.contains(document.activeElement));
    }

    function startAppUpdateCardTimer() {
        window.clearTimeout(appUpdateCardTimer);
        appUpdateCardTimer = null;
        // Not while the pointer or keyboard focus is on it; leaving starts it.
        if (appUpdateCardHeld()) return;
        appUpdateCardTimer = window.setTimeout(hideAppUpdateCard, APP_UPDATE_CARD_MS);
    }

    function hideAppUpdateCard() {
        window.clearTimeout(appUpdateCardTimer);
        appUpdateCardTimer = null;
        if (!appUpdateCard || appUpdateCard.hidden) return;
        const focusWasInside = appUpdateCard.contains(document.activeElement);
        appUpdateCard.hidden = true;
        if (focusWasInside && appUpdateBtn && !appUpdateBtn.hidden) appUpdateBtn.focus();
    }

    async function checkForAppUpdate() {
        if (!window.electronAPI?.checkForAppUpdate) return;
        appUpdateLastAttempt = Date.now();
        try {
            renderAppUpdateState(await window.electronAPI.checkForAppUpdate({ beta: userSettings.betaUpdates === true }));
        } catch (error) {
            console.warn('App update check failed:', error);
        }
    }

    async function installAppUpdate() {
        const state = appUpdateState;
        if (state?.status === 'available-manual') {
            window.open(state.downloadUrl || 'https://getvideoslocally.com/#download', '_blank', 'noopener');
            return;
        }
        if (!window.electronAPI?.installAppUpdate) return;
        const result = await window.electronAPI.installAppUpdate();
        if (result?.ok) {
            showNotification(t('Restarting to finish the update…'), 'info');
        } else if (result?.reason === 'downloads-active') {
            showNotification(t('Downloads are still running. Restart to update once they finish, or the update will install the next time you close the app.'), 'warning');
        }
    }

    // Looks for a new version shortly after launch, then every few hours while the
    // app stays open (always at least once a day), and again when the connection
    // comes back after a failed check.
    function scheduleAppUpdateChecks() {
        if (userSettings.autoCheckUpdates === false) {
            window.clearTimeout(appUpdateFirstTimer);
            window.clearInterval(appUpdateTimer);
            appUpdateFirstTimer = null;
            appUpdateTimer = null;
            return;
        }
        if (appUpdateTimer) return;
        appUpdateFirstTimer = window.setTimeout(() => {
            appUpdateFirstTimer = null;
            if (!appUpdateLastAttempt) void checkForAppUpdate();
        }, APP_UPDATE_FIRST_CHECK_MS);
        appUpdateTimer = window.setInterval(() => {
            if (Date.now() - appUpdateLastAttempt >= APP_UPDATE_INTERVAL_MS) void checkForAppUpdate();
        }, APP_UPDATE_TICK_MS);
    }

    async function refreshAboutPanel() {
        const setText = (id, value) => {
            const element = document.getElementById(id);
            if (element) element.textContent = value || '—';
        };
        setText('aboutVersion', document.documentElement.dataset.appVersion);
        try {
            const info = await window.electronAPI?.getAppInfo?.();
            if (info) {
                setText('aboutVersion', info.version);
                setText('aboutEdition', info.edition);
                // There are no public betas: the switch shows only on a beta build
                // (internal testing), or for someone who already has it on.
                const betaRow = document.getElementById('betaUpdatesRow');
                if (betaRow) betaRow.hidden = !String(info.version || '').includes('-') && userSettings.betaUpdates !== true;
                setText('aboutElectron', info.electron);
                setText('aboutDataPath', info.userDataPath);
                const dataPath = document.getElementById('aboutDataPath');
                if (dataPath) dataPath.title = info.userDataPath || '';
            }
        } catch (error) {
            console.warn('Could not read app info:', error);
        }
        try {
            const response = await window.localApiAuth.authorizedFetch('/tools-status');
            const tools = await response.json();
            // "error" / "unknown" mean the tool did not answer; show a dash, not the raw word.
            const knownVersion = (value) => (/^(error|unknown|not configured)$/i.test(String(value || '').trim()) ? '' : value);
            setText('aboutYtdlp', knownVersion(tools?.ytdlp?.version));
            // FFmpeg reports a whole banner ("ffmpeg version 9.0.2-essentials_build-… Copyright …").
            const ffmpegVersion = String(tools?.ffmpeg?.version || '')
                .replace(/^ffmpeg version\s+/i, '')
                .split(/\s/)[0]
                .replace(/-(essentials|full)_build.*$/i, '');
            setText('aboutFfmpeg', knownVersion(ffmpegVersion));
        } catch (_) {
            // Tools status is informational; leave the dashes.
        }
        try {
            renderAppUpdateState(await window.electronAPI?.getAppUpdateState?.());
        } catch (_) {
            // Not running inside the desktop app.
        }
    }

    appUpdateBtn?.addEventListener('click', () => void installAppUpdate());
    appUpdateCardAction?.addEventListener('click', () => void installAppUpdate());
    appUpdateCardClose?.addEventListener('click', hideAppUpdateCard);
    // Escape closes the card wherever focus is; other Escape handlers
    // (dialogs, lists) still get the key.
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && appUpdateCard && !appUpdateCard.hidden) hideAppUpdateCard();
    });
    // Reading or reaching for the card holds it; it leaves a few seconds after.
    const holdAppUpdateCard = () => window.clearTimeout(appUpdateCardTimer);
    const releaseAppUpdateCard = () => {
        if (!appUpdateCard || appUpdateCard.hidden) return;
        startAppUpdateCardTimer();
    };
    appUpdateCard?.addEventListener('pointerenter', holdAppUpdateCard);
    appUpdateCard?.addEventListener('focusin', holdAppUpdateCard);
    appUpdateCard?.addEventListener('pointerleave', releaseAppUpdateCard);
    appUpdateCard?.addEventListener('focusout', () => window.setTimeout(releaseAppUpdateCard, 0));
    window.addEventListener('online', () => {
        // Also for a portable copy that already shows an update: a check that
        // failed while offline keeps that state, and a newer one may be out.
        const status = appUpdateState?.status;
        if (userSettings.autoCheckUpdates !== false && (status === 'error' || status === 'available-manual')) void checkForAppUpdate();
    });
    checkAppUpdateBtn?.addEventListener('click', () => {
        if (appUpdateState?.status === 'ready' || appUpdateState?.status === 'available-manual') {
            void installAppUpdate();
        } else {
            void checkForAppUpdate();
        }
    });
    window.electronAPI?.onAppUpdateStatus?.(renderAppUpdateState);
    window.electronAPI?.getAppUpdateState?.().then(renderAppUpdateState).catch(() => {});
    scheduleAppUpdateChecks();

    // Subtitle mode toggle: hide languages & auto-captions when set to "none"
    function updateSubtitleVisibility() {
        const mode = subtitleModeSelect ? subtitleModeSelect.value : 'none';
        const langGroup = document.getElementById('subtitleLanguagesGroup');
        const autoGroup = document.getElementById('autoCaptionsGroup');
        if (langGroup) langGroup.classList.toggle('is-hidden-initial', mode === 'none');
        if (autoGroup) autoGroup.classList.toggle('is-hidden-initial', mode === 'none');
    }
    if (subtitleModeSelect) {
        subtitleModeSelect.addEventListener('change', updateSubtitleVisibility);
        updateSubtitleVisibility();
    }

    // Setup Guide button
    const openTutorialBtn = document.getElementById('openTutorialBtn');
    if (openTutorialBtn) {
        openTutorialBtn.onclick = () => {
            if (settingsModal) settingsModal.style.display = 'none';
            if (window.openOnboarding) {
                window.openOnboarding();
            }
        };
    }

    // Update tools button
    const updateToolsBtn = document.getElementById('updateToolsBtn');
    const updateStatusMessage = document.getElementById('updateToolsStatus');

    function showUpdateStatus(message, type) {
        if (!updateStatusMessage) return;
        if (!message) {
            updateStatusMessage.textContent = '';
            updateStatusMessage.className = 'status-message with-margin is-hidden-initial';
            updateStatusMessage.style.display = 'none';
            return;
        }
        updateStatusMessage.textContent = message;
        updateStatusMessage.className = `status-message with-margin ${type || ''}`;
        updateStatusMessage.style.display = 'flex';

        if (type === 'success') {
            setTimeout(() => {
                showUpdateStatus('', '');
            }, 5000);
        }
    }

    showUpdateStatus('', '');

    if (updateToolsBtn) {
        updateToolsBtn.onclick = async () => {
            try {
                updateToolsBtn.disabled = true;
                updateToolsBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${escapeHtml(t('Checking...'))}`;
                showUpdateStatus(t('Checking for updates...'), '');

                const result = await window.updateTools();

                if (result && result.error) {
                    showUpdateStatus(t('Error: {error}', { error: serverError(result) }), 'error');
                    updateToolsBtn.disabled = false;
                    updateToolsBtn.innerHTML = `<i class="fas fa-download"></i> ${escapeHtml(t('Update Tools'))}`;
                    return;
                }

                if (result) {
                    let message = '';
                    let hasUpdates = false;
                    let hasErrors = false;

                    // Check yt-dlp results
                    if (result.ytdlp) {
                        if (result.ytdlp.updated) {
                            message += `✅ ${t('yt-dlp updated: {oldVersion} → {newVersion}', { oldVersion: result.ytdlp.oldVersion, newVersion: result.ytdlp.newVersion })}\n`;
                            hasUpdates = true;
                        } else if (result.ytdlp.error) {
                            message += `❌ ${t('yt-dlp update failed: {error}', { error: serverError(result.ytdlp) })}\n`;
                            hasErrors = true;
                        } else {
                            message += `ℹ️ ${t('yt-dlp: {reason}', { reason: serverReason(result.ytdlp, t('No update available')) })}\n`;
                        }
                    }

                    // Check FFmpeg results
                    if (result.ffmpeg) {
                        if (result.ffmpeg.updated) {
                            message += `✅ ${t('FFmpeg updated: {oldVersion} → {newVersion}', { oldVersion: result.ffmpeg.oldVersion, newVersion: result.ffmpeg.newVersion })}\n`;
                            hasUpdates = true;
                        } else if (result.ffmpeg.hasUpdate) {
                            message += `🔄 ${t('FFmpeg {version} is available but could not be installed: {reason}', { version: result.ffmpeg.latestVersion, reason: serverReason(result.ffmpeg, t('unknown error')) })}\n`;
                            hasErrors = true;
                        } else if (result.ffmpeg.error) {
                            message += `❌ ${t('FFmpeg check failed: {error}', { error: serverError(result.ffmpeg) })}\n`;
                            hasErrors = true;
                        } else {
                            message += `ℹ️ ${t('FFmpeg: {reason}', { reason: serverReason(result.ffmpeg, t('No update available')) })}\n`;
                        }
                    }

                    if (hasUpdates) {
                        showUpdateStatus(message.trim(), 'success');
                    } else if (hasErrors) {
                        showUpdateStatus(message.trim(), 'error');
                    } else {
                        showUpdateStatus(message.trim() || t('All tools are up to date.'), '');
                    }
                } else {
                    showUpdateStatus(t('Unable to check for updates. Please try again.'), 'error');
                }
            } catch (error) {
                console.error('Error updating tools:', error);
                showUpdateStatus(t('Error: {error}', { error: error.message || t('Failed to update tools. Please try again.') }), 'error');
            } finally {
                updateToolsBtn.disabled = false;
                updateToolsBtn.innerHTML = `<i class="fas fa-download"></i> ${escapeHtml(t('Update Tools'))}`;
            }
        };
    }

    // Diagnostics: the same report backs "Generate" and "Report a problem".
    function localApiUrl(pathname) {
        const serverPort = ws?.url?.match(/:(\d+)/)?.[1] || '9875';
        return `http://127.0.0.1:${serverPort}${pathname}`;
    }

    function buildDiagnosticsContext() {
        const wsStates = ['connecting', 'open', 'closing', 'closed'];
        return {
            settings: userSettings,
            renderer: {
                viewport: `${window.innerWidth}x${window.innerHeight}`,
                devicePixelRatio: window.devicePixelRatio,
                online: navigator.onLine,
                userAgent: navigator.userAgent,
                websocketState: ws ? wsStates[ws.readyState] : 'not created',
                activeTab: activeDownloader,
                errors: diagnosticsErrorLog,
            },
        };
    }

    async function downloadDiagnosticsFile() {
        const response = await window.localApiAuth.authorizedFetch(localApiUrl('/diagnostics'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildDiagnosticsContext()),
        });
        if (!response.ok) {
            throw new Error(t('Failed to generate diagnostics: {error}', { error: response.statusText }));
        }
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `diagnostics-${Date.now()}.txt`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.URL.revokeObjectURL(url);
    }

    const generateDiagnosticsBtn = document.getElementById('generateDiagnosticsBtn');
    if (generateDiagnosticsBtn) {
        const generateDiagnosticsLabel = generateDiagnosticsBtn.innerHTML;
        generateDiagnosticsBtn.onclick = async () => {
            try {
                generateDiagnosticsBtn.disabled = true;
                generateDiagnosticsBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${escapeHtml(t('Generating...'))}`;
                await downloadDiagnosticsFile();
                showStatus(t('Diagnostics bundle downloaded successfully!'), activeDownloader, 'success');
            } catch (error) {
                console.error('Error generating diagnostics:', error);
                showStatus(t('Failed to generate diagnostics: {error}', { error: error.message }), activeDownloader, 'error');
            } finally {
                generateDiagnosticsBtn.disabled = false;
                generateDiagnosticsBtn.innerHTML = generateDiagnosticsLabel;
            }
        };
    }

    // --- Report a problem ---
    const reportProblemModal = document.getElementById('reportProblemModal');
    const reportProblemForm = document.getElementById('reportProblemForm');
    const reportProblemMessage = document.getElementById('reportProblemMessage');
    const reportProblemEmail = document.getElementById('reportProblemEmail');
    const reportProblemIncludeDiagnostics = document.getElementById('reportProblemIncludeDiagnostics');
    const reportProblemStatus = document.getElementById('reportProblemStatus');
    const sendReportProblemBtn = document.getElementById('sendReportProblemBtn');
    const cancelReportProblemBtn = document.getElementById('cancelReportProblemBtn');
    const REPORT_EMAIL_KEY = 'gvl.reportEmail';
    let reportProblemSending = false;

    function setReportStatus(text, tone = '') {
        if (!reportProblemStatus) return;
        reportProblemStatus.textContent = text;
        if (tone) reportProblemStatus.dataset.tone = tone;
        else delete reportProblemStatus.dataset.tone;
    }

    // Consent is asked per report: the attachment box starts unticked, except
    // from the failure popup's "Report with diagnostics", where that is the
    // choice being made. It can still be unticked before sending.
    function openReportProblem({ message = '', includeDiagnostics = false } = {}) {
        if (!reportProblemModal || !reportProblemForm) return;
        reportProblemForm.classList.remove('is-sent');
        reportProblemMessage.value = message;
        reportProblemEmail.value = localStorage.getItem(REPORT_EMAIL_KEY) || '';
        reportProblemIncludeDiagnostics.checked = includeDiagnostics;
        if (cancelReportProblemBtn) cancelReportProblemBtn.textContent = t('Cancel');
        setReportStatus('');
        openModalWithFocus(reportProblemModal, reportProblemMessage);
        if (message) {
            window.setTimeout(() => reportProblemMessage.setSelectionRange(message.length, message.length), 0);
        }
    }

    function closeReportProblem() {
        if (!reportProblemModal || reportProblemSending) return;
        closeModalWithFocusRestore(reportProblemModal);
        // The settings modal underneath still needs the scroll lock.
        const settingsModalElement = document.getElementById('settingsModal');
        if (settingsModalElement && settingsModalElement.style.display === 'flex') {
            document.body.classList.add('modal-open');
        }
    }

    if (reportProblemModal && reportProblemForm) {
        document.getElementById('reportProblemBtn')?.addEventListener('click', () => openReportProblem());
        document.getElementById('aboutReportProblemBtn')?.addEventListener('click', () => openReportProblem());
        document.getElementById('closeReportProblemBtn')?.addEventListener('click', closeReportProblem);
        cancelReportProblemBtn?.addEventListener('click', closeReportProblem);
        reportProblemModal.addEventListener('click', (event) => {
            if (event.target === reportProblemModal) closeReportProblem();
        });
        // Capture phase, so Escape closes only this dialog and not settings too.
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && reportProblemModal.style.display === 'flex') {
                event.stopPropagation();
                closeReportProblem();
            }
        }, true);

        document.getElementById('reportProblemPreviewBtn')?.addEventListener('click', async () => {
            setReportStatus(t('Building the diagnostics report...'));
            try {
                await downloadDiagnosticsFile();
                setReportStatus(t('A copy was saved to your downloads. This is exactly what gets attached.'), 'ok');
            } catch (error) {
                setReportStatus(error.message, 'bad');
            }
        });

        reportProblemForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (reportProblemSending) return;
            const message = reportProblemMessage.value.trim();
            const email = reportProblemEmail.value.trim();
            if (!message) {
                setReportStatus(t('Describe what went wrong first.'), 'bad');
                reportProblemMessage.focus();
                return;
            }
            if (email && !reportProblemEmail.checkValidity()) {
                setReportStatus(t('That email address does not look right. Fix it or leave it empty.'), 'bad');
                reportProblemEmail.focus();
                return;
            }

            const includeDiagnostics = reportProblemIncludeDiagnostics.checked;
            const originalLabel = sendReportProblemBtn.innerHTML;
            reportProblemSending = true;
            sendReportProblemBtn.disabled = true;
            sendReportProblemBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${escapeHtml(t('Sending...'))}`;
            setReportStatus(includeDiagnostics ? t('Building the diagnostics report and sending...') : t('Sending...'));
            try {
                const response = await window.localApiAuth.authorizedFetch(localApiUrl('/api/report-problem'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        message,
                        email,
                        includeDiagnostics,
                        ...(includeDiagnostics ? buildDiagnosticsContext() : {}),
                    }),
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(serverError(result, t('The report could not be sent (HTTP {status}).', { status: response.status })));
                if (email) localStorage.setItem(REPORT_EMAIL_KEY, email);
                else localStorage.removeItem(REPORT_EMAIL_KEY);
                reportProblemForm.classList.add('is-sent');
                if (cancelReportProblemBtn) cancelReportProblemBtn.textContent = t('Close');
                let sentText;
                if (result.diagnosticsIncluded) {
                    sentText = email
                        ? t('Report and diagnostics sent. Replies go to {email}.', { email })
                        : t('Report and diagnostics sent. Thanks for telling us.');
                } else {
                    sentText = email
                        ? t('Report sent. Replies go to {email}.', { email })
                        : t('Report sent. Thanks for telling us.');
                }
                setReportStatus(sentText, 'ok');
            } catch (error) {
                setReportStatus(error.message, 'bad');
            } finally {
                reportProblemSending = false;
                sendReportProblemBtn.disabled = false;
                sendReportProblemBtn.innerHTML = originalLabel;
            }
        });
    }

    // --- Failure popup ---
    // When it opens is decided in public/failure-popup.js.
    const failurePopup = window.createFailurePopup();
    const failurePopupElement = document.getElementById('failurePopup');
    const failurePopupTitle = document.getElementById('failurePopupTitle');
    const failurePopupDesc = document.getElementById('failurePopupDesc');
    const failurePopupUpdate = document.getElementById('failurePopupUpdate');
    const failurePopupUpdateBtn = document.getElementById('failurePopupUpdateBtn');
    const failurePopupFixBtn = document.getElementById('failurePopupFixBtn');
    // A failure looks for a new version when the last look was this long ago.
    const FAILURE_UPDATE_CHECK_MS = 10 * 60 * 1000;
    let failurePopupFix = null;
    let failurePopupError = '';
    let failurePopupHelp = null;

    // The title and the line under it, for the cause and the count shown now.
    function renderFailurePopupText() {
        const help = failurePopupHelp;
        if (!help) return;
        const several = failurePopup.count > 1;
        failurePopupTitle.textContent = several
            ? t.plural(failurePopup.count, '{count} download failed', '{count} downloads failed')
            : help.title;
        failurePopupDesc.textContent = several ? help.title : help.description;
    }

    // A failed download was retried or removed, so it no longer counts.
    function forgetFailedDownload(itemId) {
        failurePopup.forget(itemId);
        if (failurePopup.open) renderFailurePopupText();
    }

    // errorMessage is the server's English text.
    function openFailurePopup(errorMessage, { itemId = null, cause = '', url = '' } = {}) {
        if (!failurePopupElement || !errorMessage) return;
        const help = buildFailureHelpConfig(errorMessage, { cause, url, itemId });
        if (signInFixShowsFailure(help, url)) return;
        if (!failurePopup.note(help.id, itemId)) return;
        rememberSignInFailure(help, url);
        failurePopupError = String(errorMessage);
        failurePopupHelp = help;
        renderFailurePopupText();
        failurePopupFix = help.action;
        failurePopupFixBtn.textContent = help.actionLabel;
        document.getElementById('failurePopupHelpLink').href = help.helpUrl;
        hideAppUpdateCard();
        renderFailurePopupUpdate();
        failurePopupElement.hidden = false;
        if (userSettings.autoCheckUpdates !== false && Date.now() - appUpdateLastAttempt >= FAILURE_UPDATE_CHECK_MS) void checkForAppUpdate();
    }

    function closeFailurePopup({ dismissed = false } = {}) {
        if (!failurePopup.open) return;
        failurePopup.close({ dismissed });
        failurePopupElement.hidden = true;
    }

    // Someone on an older version may be hitting an error that is already fixed.
    function renderFailurePopupUpdate() {
        if (!failurePopupUpdate || !failurePopup.open) return;
        const view = appUpdateState ? describeAppUpdate(appUpdateState) : {};
        failurePopupUpdate.hidden = view.action !== true;
        if (view.action === true) {
            document.getElementById('failurePopupUpdateTitle').textContent = view.title;
            failurePopupUpdateBtn.textContent = view.button;
        }
        failurePopupFixBtn.classList.toggle('primary', view.action !== true);
        failurePopupFixBtn.classList.toggle('secondary', view.action === true);
    }

    failurePopupUpdateBtn?.addEventListener('click', () => void installAppUpdate());
    failurePopupFixBtn?.addEventListener('click', () => {
        // Not "dismissed": if the fix does not help, the popup may come back.
        const fix = failurePopupFix;
        closeFailurePopup();
        fix?.();
    });
    document.getElementById('failurePopupReportBtn')?.addEventListener('click', () => {
        const message = `${t('A download failed with: {error}', { error: failurePopupError.slice(0, 500) })}\n\n`;
        closeFailurePopup({ dismissed: true });
        openReportProblem({ message, includeDiagnostics: true });
    });
    document.getElementById('failurePopupClose')?.addEventListener('click', () => closeFailurePopup({ dismissed: true }));
    document.addEventListener('keydown', (event) => {
        // An open dialog gets Escape first.
        if (event.key === 'Escape' && failurePopup.open && !document.body.classList.contains('modal-open')) {
            closeFailurePopup({ dismissed: true });
        }
    });

    if (dismissFailureHelpBtn) {
        dismissFailureHelpBtn.onclick = () => hideFailureHelp({ dismissed: true });
    }

    if (failureHelpPrimaryBtn) {
        failureHelpPrimaryBtn.onclick = () => {
            if (typeof failureHelpActionHandler === 'function') {
                failureHelpActionHandler();
            }
        };
    }

    if (runHealthCheckBtn) {
        runHealthCheckBtn.onclick = () => runSetupHealthCheck({ announce: true });
    }

    if (toggleHealthCheckBtn) {
        toggleHealthCheckBtn.onchange = async () => {
            if (!setupHealthSection) return;

            const willShow = toggleHealthCheckBtn.checked;
            setSetupHealthSectionVisibility(willShow);

            if (willShow) {
                await runSetupHealthCheck({ announce: true });
                setupHealthSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        };
    }

    // Reset speed button
    if (resetSpeedBtn) {
        resetSpeedBtn.onclick = () => {
            if (maxSpeedInput) maxSpeedInput.value = '0';
        };
    }

    window.onclick = (event) => {
        if (settingsModal && event.target === settingsModal) {
            closeModalWithFocusRestore(settingsModal);
        }
    };

    // --- Notifications ---
    function playNotificationSound() {
        if (completionSound) completionSound.play().catch(e => console.warn("Error playing notification sound:", e));
    }
    function showDesktopNotification(title, body) {
        if (!("Notification" in window)) {
            console.log("This browser does not support desktop notification");
            return;
        }
        if (Notification.permission === "granted") {
            new Notification(title, { body: body, icon: './assets/Logo 1.png' });
        } else if (Notification.permission !== "denied") {
            Notification.requestPermission().then(function (permission) {
                if (permission === "granted") {
                    new Notification(title, { body: body, icon: './assets/Logo 1.png' });
                }
            });
        }
    }
    if (("Notification" in window) && Notification.permission !== "granted" && Notification.permission !== "denied") {
        Notification.requestPermission();
    }

    // --- Helper Functions ---
    function shouldSkipDeleteConfirmation() {
        return userSettings.skipDeleteConfirmation === true;
    }

    // Aceternity UI Custom Confirmation Modal
    function confirmDelete(message, title = t('Confirm Deletion'), options = {}) {
        if (!options.always && shouldSkipDeleteConfirmation()) {
            return true;
        }

        return new Promise((resolve) => {
            const modal = document.getElementById('confirmationModal');
            const messageEl = document.getElementById('confirmationMessage');
            const titleEl = document.getElementById('confirmationTitle');
            const confirmBtn = document.getElementById('confirmationConfirmBtn');
            const cancelBtn = document.getElementById('confirmationCancelBtn');

            // Set content
            titleEl.textContent = title;
            messageEl.textContent = message;

            // Remove existing listeners
            const newConfirmBtn = confirmBtn.cloneNode(true);
            const newCancelBtn = cancelBtn.cloneNode(true);
            confirmBtn.parentNode.replaceChild(newConfirmBtn, confirmBtn);
            cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);

            // Show modal
            openModalWithFocus(modal, newConfirmBtn);

            // Add new listeners
            newConfirmBtn.addEventListener('click', () => {
                closeModalWithFocusRestore(modal);
                resolve(true);
            });

            newCancelBtn.addEventListener('click', () => {
                closeModalWithFocusRestore(modal);
                resolve(false);
            });

            // Close on backdrop click
            modal.addEventListener('click', function backdropClick(e) {
                if (e.target === modal) {
                    closeModalWithFocusRestore(modal);
                    modal.removeEventListener('click', backdropClick);
                    resolve(false);
                }
            });

            // Close on Escape key
            const escapeHandler = (e) => {
                if (e.key === 'Escape') {
                    closeModalWithFocusRestore(modal);
                    document.removeEventListener('keydown', escapeHandler);
                    resolve(false);
                }
            };
            document.addEventListener('keydown', escapeHandler);
        });
    }

    // Aceternity UI Custom Alert Modal
    function showAlert(message, title = t('Notification')) {
        return new Promise((resolve) => {
            const modal = document.getElementById('alertModal');
            const messageEl = document.getElementById('alertMessage');
            const titleEl = document.getElementById('alertTitle');
            const okBtn = document.getElementById('alertCloseBtn');

            // Set content
            titleEl.textContent = title;
            messageEl.textContent = message;

            // Remove existing listeners
            const newOkBtn = okBtn.cloneNode(true);
            okBtn.parentNode.replaceChild(newOkBtn, okBtn);

            // Show modal
            openModalWithFocus(modal, newOkBtn);

            // Add new listener
            newOkBtn.addEventListener('click', () => {
                closeModalWithFocusRestore(modal);
                resolve();
            });

            // Close on backdrop click
            modal.addEventListener('click', function backdropClick(e) {
                if (e.target === modal) {
                    closeModalWithFocusRestore(modal);
                    modal.removeEventListener('click', backdropClick);
                    resolve();
                }
            });

            // Close on Escape key
            const escapeHandler = (e) => {
                if (e.key === 'Escape') {
                    closeModalWithFocusRestore(modal);
                    document.removeEventListener('keydown', escapeHandler);
                    resolve();
                }
            };
            document.addEventListener('keydown', escapeHandler);
        });
    }

    function isAnotherModalOpen() {
        return Array.from(document.querySelectorAll('.modal')).some(
            modal => modal !== supportModal && getComputedStyle(modal).display !== 'none'
        );
    }

    function scheduleSupportPopupCheck() {
        window.clearTimeout(supportPopupTimer);
        supportPopupTimer = window.setTimeout(showSupportPopupIfEligible, SUPPORT_POPUP_DELAY_MS);
    }

    function noteCompletedDownloadForSupportPopup() {
        supportPrompt.recordCompleted();
        supportPopupWaiting = true;
        scheduleSupportPopupCheck();
    }

    // Every way of closing the popup other than the donate button counts as "dismissed".
    function closeSupportPopup({ donated = false } = {}) {
        if (!supportModal) return;
        if (supportPopupOpen && !donated) reportSupportPrompt('dismissed', supportPrompt);
        supportPopupOpen = false;
        closeModalWithFocusRestore(supportModal);
    }

    function fillSupportPopup() {
        if (supportModalCount) supportModalCount.textContent = t.formatNumber(supportPrompt.completed);
        // The Linux build says so itself: there it is no longer "coming soon".
        if (supportModalLinuxStatus && /Linux/.test(navigator.userAgent)) {
            supportModalLinuxStatus.textContent = t('Available');
            supportModalLinuxStatus.className = 'support-modal-pill is-available';
        }
    }

    // The count runs up from zero as the popup opens, so the eye lands on it.
    function countUpSupportPopup() {
        const total = supportPrompt.completed;
        if (!supportModalCount || total < 2) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const started = performance.now();
        const step = (now) => {
            const progress = Math.min(1, (now - started) / SUPPORT_COUNT_UP_MS);
            const eased = 1 - Math.pow(1 - progress, 3);
            supportModalCount.textContent = t.formatNumber(Math.round(total * eased));
            if (progress < 1) window.requestAnimationFrame(step);
        };
        supportModalCount.textContent = t.formatNumber(0);
        window.requestAnimationFrame(step);
    }

    function showSupportPopupIfEligible() {
        if (!supportModal) return;
        // Versions up to 3.2.13 had a "Don't show again" button. That choice still stands.
        if (userSettings.supportPopupDisabled === true) return;
        if (!supportPrompt.due()) return;
        // Ask when someone is looking and the work is done, never in the middle of a batch.
        if (!document.hasFocus()) return;
        if (hasBusyDownloads() || isAnotherModalOpen()) {
            // Nothing announces that the last download has stopped (it may fail or be
            // cancelled) or that a dialog has closed, so look again shortly.
            window.clearTimeout(supportPopupTimer);
            supportPopupTimer = window.setTimeout(showSupportPopupIfEligible, SUPPORT_POPUP_RETRY_MS);
            return;
        }

        supportPopupWaiting = false;
        supportPrompt.markShown();
        supportPopupOpen = true;
        reportSupportPrompt('shown', supportPrompt);
        fillSupportPopup();
        openModalWithFocus(supportModal, supportModalDonateBtn || closeSupportModalBtn);
        countUpSupportPopup();
    }

    // Downloads often finish while the window is in the background. Ask when the user returns.
    window.addEventListener('focus', () => {
        if (supportPopupWaiting) scheduleSupportPopupCheck();
    });

    if (supportModal) {
        if (closeSupportModalBtn) {
            closeSupportModalBtn.addEventListener('click', closeSupportPopup);
        }

        if (supportModalDismissBtn) {
            supportModalDismissBtn.addEventListener('click', closeSupportPopup);
        }

        if (supportModalDonateBtn) {
            supportModalDonateBtn.addEventListener('click', () => {
                window.open(SUPPORT_DONATION_URL, '_blank', 'noopener,noreferrer');
                supportPrompt.markDonated();
                reportSupportPrompt('donate', supportPrompt);
                closeSupportPopup({ donated: true });
            });
        }

        supportModal.addEventListener('click', (event) => {
            if (event.target === supportModal) {
                closeSupportPopup();
            }
        });

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && supportModal.style.display === 'flex') {
                closeSupportPopup();
            }
        });
    }

    if (playlistSelectionModal) {
        const closeSelection = () => closePlaylistSelectionFlow();
        closePlaylistSelectionBtn?.addEventListener('click', closeSelection);
        cancelPlaylistSelectionBtn?.addEventListener('click', closeSelection);
        playlistSelectAllBtn?.addEventListener('click', () => {
            const checkboxes = Array.from(playlistSelectionList?.querySelectorAll('input[type="checkbox"]') || []);
            const selectAll = checkboxes.some((checkbox) => !checkbox.checked);
            checkboxes.forEach((checkbox) => {
                checkbox.checked = selectAll;
            });
            updatePlaylistSelectionState();
        });
        playlistSelectionList?.addEventListener('change', updatePlaylistSelectionState);
        confirmPlaylistSelectionBtn?.addEventListener('click', async () => {
            if (!pendingPlaylistSelectionRequest) {
                closePlaylistSelectionFlow();
                return;
            }
            const selectedIds = getSelectedPlaylistItemIds();
            if (selectedIds.length === 0) {
                showStatus(t('Select at least one playlist item before queueing.'), 'youtube', 'error');
                return;
            }
            const request = pendingPlaylistSelectionRequest;
            closePlaylistSelectionFlow();
            try {
                await startDownloadCommon(
                    request.url,
                    request.format,
                    request.quality,
                    request.source,
                    request.playlistAction,
                    request.concurrency,
                    request.singleConcurrency,
                    {
                        selectedPlaylistItems: selectedIds,
                        preferHdr: request.preferHdr
                    }
                );
            } catch (error) {
                showStatus(t('Could not queue selected playlist items: {error}', { error: error.displayMessage || error.message }), 'youtube', 'error');
            }
        });
        playlistSelectionModal.addEventListener('click', (event) => {
            if (event.target === playlistSelectionModal) {
                closeSelection();
            }
        });
    }

    // --- Logo Click Handler ---
    const logoContainer = document.querySelector('.logo-container');
    if (logoContainer) {
        logoContainer.style.cursor = 'pointer';
        const activateLogo = () => {
            showTab('youtube');
        };
        logoContainer.addEventListener('click', activateLogo);
        makeElementKeyboardClickable(logoContainer, activateLogo, t('Open downloads'));
    }

    // --- Initializations ---
    applyTheme(userSettings.themePreset || 'light');
    applyUIScale(userSettings.uiScale || 1.0); // Add this line
    // Settings restored from a backup may hold a different title bar choice than the desktop app saved.
    void syncWindowChrome();

    if (document.getElementById('youtubeDownloader')) {
        showTab(activeDownloader);
        void loadRecoverableDownloads();
        // Before reconcile, so its status check waits for this answer.
        switchOnUsageStatsAfterUpdate();
        void reconcileUsageStats();
    } else if (contactUsTab) {
        showTab('youtube');
    }

    // Ensure DOM is fully loaded before populating settings
    setTimeout(() => {
        // Re-find elements in case they weren't available initially
        if (!keepPcAwakeCheckbox) {
            keepPcAwakeCheckbox = document.getElementById('keepPcAwake');
        }
        populateSettingsModal();

        // Final check - if checkbox still not found, log error
        if (!keepPcAwakeCheckbox) {
            console.error('Keep PC awake checkbox could not be found or created!');
            console.log('Available checkboxes:', document.querySelectorAll('input[type="checkbox"]'));
        } else {
            console.log('Keep PC awake checkbox successfully initialized:', keepPcAwakeCheckbox);
        }
    }, 100);

    // Folder picker logic
    if (chooseFolderBtn && downloadFolderInput) {
        chooseFolderBtn.onclick = async () => {
            if (window.electronAPI && window.electronAPI.openFolderDialog) {
                const folderPath = await window.electronAPI.openFolderDialog();
                if (folderPath) {
                    downloadFolderInput.value = folderPath;
                }
            } else {
                console.error('Folder picker not available. window.electronAPI:', window.electronAPI);
                showAlert(t('Folder picker not available. Make sure you are running in Electron.'), t('Not Available'));
            }
        };
    }
    if (defaultFolderBtn && downloadFolderInput) {
        defaultFolderBtn.onclick = async () => {
            if (window.electronAPI && window.electronAPI.getDefaultDownloadFolder) {
                const defaultPath = await window.electronAPI.getDefaultDownloadFolder();
                if (defaultPath) {
                    downloadFolderInput.value = defaultPath;
                }
            } else {
                console.error('Default folder not available. window.electronAPI:', window.electronAPI);
                showAlert(t('Default folder not available. Make sure you are running in Electron.'), t('Not Available'));
            }
        };
    }
    if (openFolderBtn && downloadFolderInput) {
        openFolderBtn.onclick = async () => {
            const folderPath = downloadFolderInput.value;
            if (!folderPath) {
                showAlert(t('No folder selected.'), t('No Selection'));
                return;
            }
            if (window.electronAPI && window.electronAPI.openPathInExplorer) {
                const result = await window.electronAPI.openPathInExplorer(folderPath, folderPath);
                if (!result?.success) {
                    await showAlert(t('Unable to open this folder: {error}', { error: serverError(result, t('Unknown error')) }), t('Open Folder Failed'));
                }
            } else {
                console.error('Open folder not available. window.electronAPI:', window.electronAPI);
                showAlert(t('Open folder not available. Make sure you are running in Electron.'), t('Not Available'));
            }
        };
    }

    // Paste button logic
    if (pasteYoutubeUrlBtn && youtubeUrlInput) {
        pasteYoutubeUrlBtn.onclick = () => navigator.clipboard.readText().then(clipboardText => {
            setUrlFieldText(window.linkCheck.tidyLink(clipboardText));
            scheduleYoutubePreview({ immediate: true, showErrors: true });
        });
    }
    // Auto-paste URL on window focus
    let lastClipboardUrl = '';

    async function readClipboardText() {
        try {
            // Use electronAPI if available, otherwise use navigator.clipboard
            if (window.electronAPI && window.electronAPI.readClipboardText) {
                return (await window.electronAPI.readClipboardText()) || '';
            }
            if (navigator.clipboard && navigator.clipboard.readText) {
                return (await navigator.clipboard.readText()) || '';
            }
        } catch (err) {
            // Clipboard access may be denied.
            console.warn('Could not read clipboard:', err.message);
        }
        return '';
    }

    async function checkClipboardAndPaste() {
        try {
            let clipboardText = await readClipboardText();

            if (!clipboardText) return;
            clipboardText = clipboardText.trim();

            // Check if it's a URL (any URL as requested)
            const isUrl = /^https?:\/\/.+/i.test(clipboardText);
            if (!isUrl) return;

            // Skip if we already processed this URL
            if (clipboardText === lastClipboardUrl) return;
            lastClipboardUrl = clipboardText;

            // Get the active input field based on current tab
            const activeInput = activeDownloader === 'youtube' ? youtubeUrlInput : null;

            // Only paste if the input field is empty
            if (activeInput && !activeInput.value.trim()) {
                setUrlFieldText(clipboardText);
                console.log('[Auto-paste] URL pasted from clipboard:', clipboardText);
            }
        } catch (err) {
            // Silently fail - clipboard access may be denied
            console.warn('Could not read clipboard:', err.message);
        }
    }

    // Check clipboard on window focus
    window.addEventListener('focus', checkClipboardAndPaste);

    // Also check when switching tabs
    if (youtubeTab) youtubeTab.addEventListener('click', () => setTimeout(checkClipboardAndPaste, 100));

    // Delete all buttons with confirmation
    if (clearYoutubeDownloadsBtn && youtubeDownloadLinksArea) {
        clearYoutubeDownloadsBtn.onclick = async () => {
            const confirmed = await confirmDelete(t('Remove all items from the list and stop unfinished downloads? Completed files will be kept.'), t('Clear All Downloads'));
            if (confirmed) {
                clearYoutubeDownloadsBtn.disabled = true;
                try {
                    for (const itemId of [...downloadItemsState.keys()]) {
                        await handleRemoveDownloadItem(itemId, 'youtube');
                    }
                } finally {
                    clearYoutubeDownloadsBtn.disabled = false;
                }
            }
        };
    }

    // Mini-widgets DOM references
    const headerSpeedSlider = document.getElementById('headerSpeedSlider');
    const speedValue = document.getElementById('speedValue');
    const headerThemeSelect = document.getElementById('headerThemeSelect');
    const queuedCount = document.getElementById('queuedCount');
    const downloadingCount = document.getElementById('downloadingCount');
    const downloadedCount = document.getElementById('downloadedCount');

    // Update download stats widget
    // The counter labels ("Queued", "Downloading", "Downloaded") take icons
    // and numbers only when they do not fit next to the other header controls.
    // Label length differs by language, so this is measured, not a breakpoint.
    const headerStats = document.querySelector('.header .download-stats');
    const headerButtons = document.querySelector('.header .header-buttons');
    const headerLogoText = document.querySelector('.header .logo-text');
    function fitHeaderStats() {
        if (!headerStats) return;
        headerStats.classList.remove('is-compact');
        // Crowded when the counters overflow or squeeze the app's name into "GetVideosLoca...".
        const crowded = headerStats.scrollWidth > headerStats.clientWidth + 1 ||
            (headerButtons && headerButtons.scrollWidth > headerButtons.clientWidth + 1) ||
            (headerLogoText && headerLogoText.scrollWidth > headerLogoText.clientWidth + 1);
        headerStats.classList.toggle('is-compact', crowded);
    }
    if (headerStats && typeof ResizeObserver === 'function') {
        new ResizeObserver(() => fitHeaderStats()).observe(document.querySelector('.header') || headerStats);
    }
    window.addEventListener('resize', fitHeaderStats);
    document.fonts?.ready?.then(fitHeaderStats);
    fitHeaderStats();

    let lastReportedActiveCount = null;
    function updateDownloadStats() {
        let queuedItems = 0;
        let downloadingItems = 0;
        let completedItems = 0;
        let pausedItems = 0;
        for (const item of downloadItemsState.values()) {
            if (item.status === 'queued') queuedItems += 1;
            else if (item.status === 'downloading') downloadingItems += 1;
            else if (item.status === 'complete') completedItems += 1;
            else if (item.status === 'paused') pausedItems += 1;
        }

        if (queuedCount) queuedCount.textContent = t.formatNumber(queuedItems);
        if (downloadingCount) downloadingCount.textContent = t.formatNumber(downloadingItems);
        if (downloadedCount) downloadedCount.textContent = t.formatNumber(completedItems);
        [[queuedCount, queuedItems], [downloadingCount, downloadingItems], [downloadedCount, completedItems]]
            .forEach(([counter, value]) => counter?.closest('.stat-item')?.classList.toggle('is-active', value > 0));
        fitHeaderStats();

        const totalCount = downloadItemsState.size;
        if (emptyDownloadState) {
            emptyDownloadState.style.display = totalCount === 0 ? 'flex' : 'none';
        }
        if (clearYoutubeDownloadsBtn) {
            clearYoutubeDownloadsBtn.style.display = totalCount > 0 ? 'block' : 'none';
        }

        // Calculate active downloads (queued + downloading + paused)
        const activeCount = queuedItems + downloadingItems + pausedItems;
        window.__GVL_ACTIVE_DOWNLOAD_COUNT = activeCount;

        // Update the main process for tray icon and close confirmation. It
        // rebuilds the tray menu, so only tell it when the number changes.
        if (activeCount !== lastReportedActiveCount && window.electronAPI && window.electronAPI.updateDownloadCount) {
            lastReportedActiveCount = activeCount;
            window.electronAPI.updateDownloadCount(activeCount).catch(err => {
                console.warn('Failed to update download count:', err);
            });
        }

        // Manage power save blocker based on active downloads
        managePowerSaveBlocker();
    }

    async function managePowerSaveBlocker() {
        if (!userSettings.keepPcAwake || !window.electronAPI) {
            console.log("Power save blocker disabled or electronAPI missing");
            return;
        }

        const activeDownloads = Array.from(downloadItemsState.values()).filter(
            item => item.status === 'downloading' || item.status === 'queued'
        ).length;

        console.log("Active downloads count:", activeDownloads);
        console.log("Power save blocker currently active:", isPowerSaveBlockerActive);

        if (activeDownloads > 0 && !isPowerSaveBlockerActive) {
            // Start power save blocker
            try {
                console.log("Attempting to start power save blocker...");
                const result = await window.electronAPI.startPowerSaveBlocker();
                console.log("Start power save blocker result:", result);

                if (result.success) {
                    isPowerSaveBlockerActive = true;
                    console.log('✅ Power save blocker activated - keeping PC awake during downloads');
                } else {
                    console.warn('⚠️ Power save blocker start returned success=false:', result.message);
                    // Even if it says "already active", update our state to match
                    isPowerSaveBlockerActive = true;
                }
            } catch (error) {
                console.error('❌ Failed to start power save blocker:', error);
            }
        } else if (activeDownloads === 0 && isPowerSaveBlockerActive) {
            // Stop power save blocker
            try {
                console.log("Attempting to stop power save blocker...");
                const result = await window.electronAPI.stopPowerSaveBlocker();
                console.log("Stop power save blocker result:", result);

                if (result.success) {
                    isPowerSaveBlockerActive = false;
                    console.log('✅ Power save blocker deactivated - PC can sleep normally');
                } else {
                    console.warn('⚠️ Power save blocker stop returned success=false:', result.message);
                    // Even if there was an issue, update our state
                    isPowerSaveBlockerActive = false;
                }
            } catch (error) {
                console.error('❌ Failed to stop power save blocker:', error);
                // Reset state on error
                isPowerSaveBlockerActive = false;
            }
        } else {
            console.log("No state change needed - Downloads:", activeDownloads, "Blocker active:", isPowerSaveBlockerActive);
        }
    }





    // Slider position → Speed mapping (minimum 2 MB/s = 2000 KB/s):
    // 0 → 0 (unlimited)
    // 1-80 → 2000-10000 KB/s (2-10 MB/s, step 100 KB/s)
    // 80-160 → 10000-100000 KB/s (10-100 MB/s, step ~1 MB/s)
    // 160-200 → 100000-500000 KB/s (100-500 MB/s, step 10 MB/s)

    function sliderToSpeed(sliderVal) {
        if (sliderVal === 0) return 0; // Unlimited
        if (sliderVal <= 80) return 2000 + (sliderVal - 1) * 100; // 2-10 MB/s
        if (sliderVal <= 160) return 10000 + (sliderVal - 80) * 1125; // 10-100 MB/s
        return 100000 + (sliderVal - 160) * 10000; // 100-500 MB/s
    }

    function speedToSlider(speed) {
        if (speed === 0) return 0;
        if (speed < 2000) return 1; // Minimum 2 MB/s
        if (speed <= 10000) return 1 + Math.round((speed - 2000) / 100);
        if (speed <= 100000) return 80 + Math.round((speed - 10000) / 1125);
        return 160 + Math.round((speed - 100000) / 10000);
    }

    // Helper to format speed for display
    function formatSpeedDisplay(kbps) {
        if (kbps === 0) return '∞';
        if (kbps >= 1000) {
            return formatFixed(kbps / 1000, 0) + ' MB/s';
        }
        return t.formatNumber(kbps) + ' KB/s';
    }

    if (headerSpeedSlider && speedValue) {
        // Set slider max to accommodate our mapping (200 for 500 MB/s)
        headerSpeedSlider.max = 200;
        headerSpeedSlider.step = 1;
        headerSpeedSlider.value = speedToSlider(userSettings.maxSpeed || 0);
        speedValue.textContent = formatSpeedDisplay(userSettings.maxSpeed || 0);

        headerSpeedSlider.addEventListener('input', (e) => {
            const sliderVal = parseInt(e.target.value, 10);
            const speed = sliderToSpeed(sliderVal);
            speedValue.textContent = formatSpeedDisplay(speed);
        });

        headerSpeedSlider.addEventListener('change', (e) => {
            const sliderVal = parseInt(e.target.value, 10);
            const speed = sliderToSpeed(sliderVal);
            if (maxSpeedInput) maxSpeedInput.value = speed;
            userSettings.maxSpeed = speed;
            saveUserSettingsToStorage();
            // Don't call saveSettings() here - it causes unnecessary logging
            // Settings are already saved to localStorage above
        });
    }

    // Theme Selector Widget
    if (headerThemeSelect) {
        headerThemeSelect.value = userSettings.themePreset || 'light';
        headerThemeSelect.addEventListener('change', (e) => {
            const theme = e.target.value;
            if (themePresetSelect) themePresetSelect.value = theme;
            userSettings.themePreset = theme;
            saveUserSettingsToStorage();
            applyTheme(theme);
            // No saveSettings() here: it reads the whole Settings form, so it would
            // also save changes the user made there and then closed without saving.
        });
    }

    // Download Badge Widget
    // function updateDownloadBadge() {
    //     const count = document.querySelectorAll('.download-item').length;
    //     if (downloadCount) downloadCount.textContent = count;
    //     if (downloadBadge) {
    //         if (count > 0) downloadBadge.classList.add('active');
    //         else downloadBadge.classList.remove('active');
    //     }
    // }
    // Call updateDownloadBadge after rendering download items
    // Example: after renderHistoryGroups, updateDownloadBadge();






    // Tool update functions
    window.checkToolsStatus = async function () {
        console.log('=== Checking Tools Status ===');
        try {
            const response = await window.localApiAuth.authorizedFetch('/tools-status');
            const status = await response.json();

            console.log('📋 Tools Status:', status);

            // Display in a nice format
            const ytdlpInfo = status.ytdlp;
            const ffmpegInfo = status.ffmpeg;

            console.log(`🎬 yt-dlp: ${ytdlpInfo.version} (last checked: ${ytdlpInfo.daysSinceLastCheck} days ago)`);
            console.log(`🎥 FFmpeg: ${ffmpegInfo.version} (last checked: ${ffmpegInfo.daysSinceLastCheck} days ago)`);

            return status;
        } catch (error) {
            console.error('❌ Error checking tools status:', error);
            return null;
        }
    };

    window.updateTools = async function () {
        console.log('=== Updating Tools ===');
        try {
            console.log('🔄 Starting tool updates...');

            const response = await window.localApiAuth.authorizedFetch('/update-tools', { method: 'POST' });
            const result = await response.json();

            console.log('📊 Update Results:', result);

            // Display results
            if (result.ytdlp) {
                if (result.ytdlp.updated) {
                    console.log(`✅ yt-dlp updated: ${result.ytdlp.oldVersion} → ${result.ytdlp.newVersion}`);
                } else {
                    console.log(`ℹ️ yt-dlp: ${result.ytdlp.reason || result.ytdlp.error || 'No update needed'}`);
                }
            }

            if (result.ffmpeg) {
                if (result.ffmpeg.hasUpdate) {
                    console.log(`🔄 FFmpeg update available: ${result.ffmpeg.latestVersion}`);
                    console.log(`💡 Note: FFmpeg requires manual download from https://ffmpeg.org/download.html`);
                } else {
                    console.log(`ℹ️ FFmpeg: ${result.ffmpeg.reason || 'No update needed'}`);
                }
            }

            if (result.error) {
                console.error('❌ Update error:', result.error);
            }

            return result;
        } catch (error) {
            console.error('❌ Error updating tools:', error);
            return null;
        }
    };

    window.forceUpdateTools = async function () {
        console.log('=== Force Updating Tools ===');
        try {
            // Clear last update check to force update
            console.log('🔄 Clearing update check timestamps...');

            // Force update by clearing timestamps (this will be handled server-side)
            const response = await window.localApiAuth.authorizedFetch('/force-update-tools', { method: 'POST' });
            const result = await response.json();

            console.log('📊 Force Update Results:', result);
            return result;
        } catch (error) {
            console.error('❌ Error force updating tools:', error);
            return null;
        }
    };









    // Fix playlist detection logic in handleWebSocketMessage and history categorization
    // ... ensure you use:
    // let subtabKey = source;
    // if (source === 'youtube') {
    //     if (currentItemState && currentItemState.isPlaylist) {
    //         subtabKey = 'youtubePlaylists';
    //     } else {
    //         subtabKey = 'youtubeSingles';
    //     }
    // }
    // ... and use the same logic when saving to history

    // After any download list change, call updateDownloadBadge()
    // For example, after adding/removing download items, call updateDownloadBadge();

    const hasRunSetupHealth = Boolean(localStorage.getItem(SETUP_HEALTH_RUN_KEY));
    setSetupHealthSectionVisibility(false);
    if (hasRunSetupHealth && latestSetupHealthResult) {
        renderSetupHealthResult(latestSetupHealthResult);
    } else {
        renderSetupHealthLoading(t('Run the setup health check to verify your local downloader setup.'));
    }

    // ===== HISTORY SUB-TABS =====
    const historyTabs = document.querySelectorAll('.history-tab');
    const historyLists = {
        youtubePlaylists: document.getElementById('historyYoutubePlaylists'),
        youtubeSingles: document.getElementById('historyYoutubeSingles')
    };
    const historyEmptyState = document.getElementById('historyEmptyState');
    const emptyStateDownloadBtn = document.getElementById('emptyStateDownloadBtn');

    if (emptyStateDownloadBtn) {
        emptyStateDownloadBtn.onclick = () => {
            const youtubeTab = document.getElementById('youtubeTab');
            if (youtubeTab) youtubeTab.click();
            const urlInput = document.getElementById('youtubeUrl');
            if (urlInput) urlInput.focus();
        };
    }
    const historySummaryPrimary = document.getElementById('historySummaryPrimary');
    const historySummarySecondary = document.getElementById('historySummarySecondary');
    const historySummaryTertiary = document.getElementById('historySummaryTertiary');

    function getActiveHistoryTabKey() {
        return document.querySelector('.history-tab.active')?.dataset.history || 'youtubeSingles';
    }

    function updateHistorySummary(groupedItems) {
        const singlesCount = groupedItems.youtubeSingles?.length || 0;
        const playlistCount = groupedItems.youtubePlaylists?.length || 0;
        const playlistVideoCount = (groupedItems.youtubePlaylists || []).reduce((total, folder) => {
            return total + (folder.videos?.length || 0);
        }, 0);
        const activeTabKey = getActiveHistoryTabKey();

        if (!historySummaryPrimary || !historySummaryTertiary) return;

        if (activeTabKey === 'youtubePlaylists') {
            historySummaryPrimary.textContent = t.plural(playlistCount, '{count} playlist', '{count} playlists');
            historySummaryTertiary.textContent = t.plural(playlistVideoCount, '{count} video total', '{count} videos total');
            return;
        }

        historySummaryPrimary.textContent = t.plural(singlesCount, '{count} video', '{count} videos');
        historySummaryTertiary.textContent = '';
    }

    function activateHistoryTab(tabKey) {
        Object.values(historyLists).forEach(list => {
            if (list) {
                list.style.display = 'none';
                list.classList.remove('active');
            }
        });
        historyTabs.forEach(btn => btn.classList.remove('active'));
        const list = historyLists[tabKey];
        const btn = document.querySelector(`.history-tab[data-history="${tabKey}"]`);
        if (list) {
            list.style.display = 'grid';
            list.classList.add('active');
        }
        if (btn) btn.classList.add('active');

        const activeItems = lastRenderedHistoryGroups?.[tabKey] || [];
        if (historyEmptyState) {
            historyEmptyState.style.display = activeItems.length === 0 ? 'flex' : 'none';
        }

        // Clear selection when switching tabs and update count
        if (bulkSelectionMode) {
            selectedHistoryItems.clear();
            // Uncheck all checkboxes in the previously visible list
            document.querySelectorAll('.history-item-checkbox:checked, .history-folder-checkbox:checked').forEach(cb => {
                cb.checked = false;
            });
            updateSelectedCount();
        }

        updateHistorySummary(lastRenderedHistoryGroups);
    }

    // History Management Variables
    let historySearchTerm = '';
    let bulkSelectionMode = false;
    let selectedHistoryItems = new Set();
    let currentTimeFilter = 'all';
    let currentSort = 'newest';
    let allHistoryItems = [];
    let lastRenderedHistoryGroups = {
        youtubePlaylists: [],
        youtubeSingles: []
    };
    let backendHistoryItems = null;
    let historyIndexHydrated = false;
    let historyIndexSyncedFromLocal = false;
    let historyIndexLoadPromise = null;
    let historyIndexSyncPromise = null;
    let historyIndexRevision = 0;

    function readStoredHistory() {
        return JSON.parse(localStorage.getItem('ytdHistory') || '[]');
    }

    async function loadHistoryIndexFromBackend(force = false) {
        if (!force && Array.isArray(backendHistoryItems)) {
            return backendHistoryItems;
        }

        if (historyIndexLoadPromise) {
            return historyIndexLoadPromise;
        }

        historyIndexLoadPromise = (async () => {
            const requestRevision = historyIndexRevision;
            try {
                const response = await window.localApiAuth.authorizedFetch(`/history-index?clientId=${encodeURIComponent(clientId)}`);
                if (!response.ok) {
                    throw new Error(`History index request failed with ${response.status}`);
                }

                const data = await response.json();
                const nextBackendItems = Array.isArray(data.items) ? data.items : [];
                if (requestRevision === historyIndexRevision || !Array.isArray(backendHistoryItems)) {
                    backendHistoryItems = nextBackendItems;
                    if (nextBackendItems.length > 0) {
                        localStorage.setItem('ytdHistory', JSON.stringify(nextBackendItems));
                    }
                }
                historyIndexHydrated = true;
                return Array.isArray(backendHistoryItems) ? backendHistoryItems : nextBackendItems;
            } catch (error) {
                console.debug('History index fetch fallback:', error.message);
                return null;
            } finally {
                historyIndexLoadPromise = null;
            }
        })();

        return historyIndexLoadPromise;
    }

    async function syncHistoryIndexToBackend(historyItems = readStoredHistory(), revision = historyIndexRevision) {
        try {
            const response = await window.localApiAuth.authorizedFetch('/history-index/sync', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    clientId,
                    history: historyItems
                })
            });

            if (!response.ok) {
                throw new Error(`History sync failed with ${response.status}`);
            }

            const data = await response.json();
            const nextBackendItems = Array.isArray(data.items) ? data.items : historyItems;
            if (revision === historyIndexRevision) {
                backendHistoryItems = nextBackendItems;
                historyIndexHydrated = true;
            }
            historyIndexHydrated = true;
            historyIndexSyncedFromLocal = true;
            return Array.isArray(backendHistoryItems) ? backendHistoryItems : nextBackendItems;
        } catch (error) {
            console.debug('History index sync fallback:', error.message);
            return historyItems;
        }
    }

    function queueHistoryIndexSync(historyItems = readStoredHistory(), revision = historyIndexRevision) {
        historyIndexSyncPromise = syncHistoryIndexToBackend(historyItems, revision)
            .catch(() => historyItems)
            .finally(() => {
                historyIndexSyncPromise = null;
            });

        return historyIndexSyncPromise;
    }

    function persistStoredHistory(historyItems, { refresh = true } = {}) {
        const nextHistory = Array.isArray(historyItems) ? historyItems.slice(0, 500) : [];
        historyIndexRevision += 1;
        localStorage.setItem('ytdHistory', JSON.stringify(nextHistory));
        backendHistoryItems = nextHistory.slice();
        historyIndexHydrated = true;
        queueHistoryIndexSync(nextHistory, historyIndexRevision);
        if (refresh) {
            filterAndRenderHistory();
        }
        return nextHistory;
    }

    async function getHistorySourceItems() {
        const localHistory = readStoredHistory();
        const backendItems = await loadHistoryIndexFromBackend();

        if ((!Array.isArray(backendItems) || backendItems.length === 0) && localHistory.length > 0 && !historyIndexSyncedFromLocal) {
            await syncHistoryIndexToBackend(localHistory);
        }

        if (Array.isArray(backendHistoryItems) && backendHistoryItems.length > 0) {
            return backendHistoryItems;
        }

        return localHistory;
    }

    // Performance: Debounce function
    function debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    // Performance: Throttle function
    function throttle(func, limit) {
        let inThrottle;
        return function (...args) {
            if (!inThrottle) {
                func.apply(this, args);
                inThrottle = true;
                setTimeout(() => inThrottle = false, limit);
            }
        };
    }

    // Debounced history filter for better performance
    const debouncedFilterHistory = debounce(() => {
        filterAndRenderHistory();
    }, 300);

    // History Search and Filter Functions
    function setupHistoryManagement() {
        const historySearchInput = document.getElementById('historySearch');
        const clearSearchBtn = document.getElementById('clearSearchBtn');
        const timeFilter = document.getElementById('timeFilter');
        const sortBy = document.getElementById('sortBy');
        const bulkSelectBtn = document.getElementById('bulkSelectBtn');

        if (historySearchInput) {
            historySearchInput.addEventListener('input', (e) => {
                historySearchTerm = e.target.value.toLowerCase().trim();
                debouncedFilterHistory();
            });
            historySearchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    historySearchInput.value = '';
                    historySearchTerm = '';
                    filterAndRenderHistory();
                }
            });
        }
        if (clearSearchBtn) {
            clearSearchBtn.addEventListener('click', () => {
                if (historySearchInput) historySearchInput.value = '';
                historySearchTerm = '';
                filterAndRenderHistory();
            });
        }
        if (timeFilter) {
            timeFilter.addEventListener('change', (e) => {
                currentTimeFilter = e.target.value;
                filterAndRenderHistory();
            });
        }
        if (sortBy) {
            sortBy.addEventListener('change', (e) => {
                currentSort = e.target.value;
                filterAndRenderHistory();
            });
        }
        if (bulkSelectBtn) {
            bulkSelectBtn.addEventListener('click', toggleBulkSelectionMode);
        }
        setupBulkActionButtons();
    }

    function filterHistoryByTime(items) {
        return window.gvlHistoryView.filterByTime(items, currentTimeFilter);
    }

    function filterHistoryBySearch(items) {
        if (!historySearchTerm) return items;
        return items.filter(item => {
            const title = String(item.name || '').toLowerCase();
            const meta = formatHistoryFullTimestamp(item.mtime).toLowerCase();
            return title.includes(historySearchTerm) || meta.includes(historySearchTerm);
        });
    }

    function sortHistoryItems(items) {
        return window.gvlHistoryView.sortItems(items, currentSort);
    }

    async function filterAndRenderHistory() {
        const allHistory = await getHistorySourceItems();

        let filteredItems = allHistory;

        filteredItems = filterHistoryByTime(filteredItems);
        filteredItems = filterHistoryBySearch(filteredItems);
        filteredItems = sortHistoryItems(filteredItems);

        // Playlist videos are shown as one folder per playlist.
        const { folders: playlistFolders, singles: singleItems } =
            window.gvlHistoryView.groupPlaylists(filteredItems, currentSort, t('Playlist'));

        const groupedItems = {
            youtubePlaylists: playlistFolders,
            youtubeSingles: singleItems.filter(item => item.type === 'youtubeSingles' || item.type === 'youtube')
        };

        lastRenderedHistoryGroups = groupedItems;
        renderHistoryGroups(groupedItems);
        updateHistorySummary(groupedItems);
        updateItemCount(filteredItems.length);
    }

    // Building a row waits on the file system, so a second render can start
    // before the first has finished. Only the latest one may fill the lists,
    // or rows from two different orders end up mixed together.
    let historyRenderToken = 0;

    async function renderHistoryGroups(groupedItems) {
        const renderToken = ++historyRenderToken;
        const rootFolder = getDownloadFolder();

        const activeTabKey = getActiveHistoryTabKey();
        const activeTabItems = groupedItems[activeTabKey]?.length || 0;
        if (historyEmptyState) {
            historyEmptyState.style.display = activeTabItems === 0 ? 'flex' : 'none';
        }

        const renderedLists = {};
        for (const [type, items] of Object.entries(groupedItems)) {
            if (!historyLists[type]) continue;
            const elements = [];
            for (const [index, item] of items.entries()) {
                // Check if this is a folder (playlist folder)
                const element = item.isFolder && item.videos && item.videos.length > 0
                    ? await createFolderElement(item, index, rootFolder)
                    : await createHistoryItemElement(item, index, rootFolder);
                if (renderToken !== historyRenderToken) return;
                if (element) elements.push(element);
            }
            renderedLists[type] = elements;
        }

        Object.entries(historyLists).forEach(([type, list]) => {
            if (list) list.replaceChildren(...(renderedLists[type] || []));
        });
        if (bulkSelectionMode) {
            applyBulkMode();
        }
        updateDownloadStats(); // Update download badge after rendering history groups
    }

    function formatHistoryTimestamp(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        return t.formatDate(date, { dateStyle: 'medium' });
    }

    function formatHistoryFullTimestamp(value) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        return t.formatDate(date, { dateStyle: 'short', timeStyle: 'medium' });
    }

    async function createHistoryItemElement(item, index, rootFolder) {
        try {
            let absPath;

            // Priority: use fullPath if available (most reliable), otherwise resolve from path
            if (item.fullPath) {
                absPath = item.fullPath;
            } else {
                const itemFolder = item.folder || rootFolder;
                if (item.path.startsWith('/downloads/')) {
                    let relativePath = decodeURIComponent(item.path.replace('/downloads/', ''));
                    // If relativePath is already absolute, use it directly
                    const isAbsolute = /^[a-zA-Z]:[\\\/]/.test(relativePath) || relativePath.startsWith('/');
                    if (isAbsolute) {
                        absPath = relativePath;
                    } else if (window.electronAPI?.resolvePath) {
                        absPath = await window.electronAPI.resolvePath(itemFolder, relativePath);
                    } else {
                        absPath = itemFolder + '\\' + relativePath.replace(/\//g, '\\');
                    }
                } else if (item.path.startsWith('http')) {
                    return null;
                } else {
                    absPath = item.path;
                }
            }

            let fileExists = true;
            if (window.electronAPI?.pathExists) {
                fileExists = await window.electronAPI.pathExists(absPath);
            }

            const containingFolder = window.electronAPI?.getDirname && absPath
                ? await window.electronAPI.getDirname(absPath)
                : item.folder || rootFolder;
            const historyItemRoot = containingFolder || item.folder || rootFolder;
            let containingFolderExists = Boolean(containingFolder);
            if (containingFolderExists && window.electronAPI?.pathExists) {
                containingFolderExists = await window.electronAPI.pathExists(containingFolder);
            }

            let thumbnailSrc = item.thumbnail || LOCAL_THUMBNAIL_PLACEHOLDER;
            const escapedThumbnailSrc = escapeHtml(thumbnailSrc);
            const escapedName = escapeHtml(item.name);
            const escapedMissingSuffix = !fileExists ? `<span class="history-missing-badge">${escapeHtml(t('Missing'))}</span>` : '';
            const escapedMtime = escapeHtml(formatHistoryTimestamp(item.mtime));
            const escapedMtimeFull = escapeHtml(formatHistoryFullTimestamp(item.mtime));
            const playTitle = escapeHtml(t('Play Video'));
            const playLabel = escapeHtml(t('Play video'));
            const folderTitle = escapeHtml(t('Open Folder'));
            const folderLabel = escapeHtml(t('Open folder'));
            const deleteTitle = escapeHtml(t('Delete File'));
            const deleteLabel = escapeHtml(t('Delete file'));
            const escapedSize = escapeHtml(item.size);
            const escapedAbsPath = escapeHtml(absPath);
            const escapedHistoryItemRoot = escapeHtml(historyItemRoot);
            const escapedContainingFolder = escapeHtml(containingFolder);

            const div = document.createElement('div');
            div.className = 'history-item';
            div.dataset.index = index;
            div.dataset.originalIndex = findOriginalIndex(item);
            if (!fileExists) {
                div.classList.add('file-missing');
            }
            div.innerHTML = `
                    <div class="history-thumb-wrap">
                        <img class="history-thumb" src="${escapedThumbnailSrc}" alt="" loading="lazy">
                    </div>
                    <div class="history-info">
                        <div class="history-title" title="${escapedName}">${escapedName}</div>
                        <div class="history-meta-row">
                            <div class="history-meta">${escapedMissingSuffix}<span title="${escapedMtimeFull}">${escapedMtime}</span><span class="history-meta-dot" aria-hidden="true">·</span><span>${escapedSize}</span></div>
                            <div class="history-actions">
                                <button class="history-action-btn play" title="${playTitle}" aria-label="${playLabel}" data-action="play" data-root="${escapedHistoryItemRoot}" data-path="${escapedAbsPath}" data-index="${index}" ${!fileExists ? 'disabled' : ''}>
                                    <i class="fas fa-play"></i>
                                </button>
                                <button class="history-action-btn folder" title="${folderTitle}" aria-label="${folderLabel}" data-action="folder" data-root="${escapedHistoryItemRoot}" data-path="${escapedContainingFolder}" data-index="${index}" ${!containingFolderExists ? 'disabled' : ''}>
                                    <i class="fas fa-folder-open"></i>
                                </button>
                                <button class="history-action-btn delete" title="${deleteTitle}" aria-label="${deleteLabel}" data-action="delete" data-root="${escapedHistoryItemRoot}" data-path="${escapedAbsPath}" data-index="${index}">
                                    <i class="fas fa-trash"></i>
                                </button>
                            </div>
                        </div>
                    </div>`;
            const historyThumb = div.querySelector('.history-thumb');
            if (historyThumb) {
                historyThumb.addEventListener('error', () => {
                    historyThumb.src = LOCAL_THUMBNAIL_PLACEHOLDER;
                }, { once: true });
            }
            return div;
        } catch (error) {
            console.error(`Error creating history item element:`, error);
            return null;
        }
    }

    async function createFolderElement(folderItem, index, rootFolder) {
        try {
            const folderPath = folderItem.path || folderItem.folder;
            let absPath = folderPath;

            // Resolve absolute path if needed
            if (folderPath && window.electronAPI?.resolvePath) {
                // Check if path is relative (doesn't start with drive letter or /)
                const isRelative = !/^[a-zA-Z]:[\\/]/.test(folderPath) && !folderPath.startsWith('/');
                if (isRelative) {
                    absPath = await window.electronAPI.resolvePath(rootFolder, folderPath);
                } else {
                    absPath = folderPath;
                }
            }

            let folderExists = true;
            if (window.electronAPI?.pathExists) {
                folderExists = await window.electronAPI.pathExists(absPath);
            }

            const folderDiv = document.createElement('div');
            folderDiv.className = 'history-folder';
            folderDiv.dataset.index = index;
            folderDiv.dataset.folderPath = absPath;
            folderDiv.dataset.expanded = 'false';
            folderDiv.dataset.originalIndex = findOriginalIndex(folderItem);
            folderDiv.dataset.playlistId = folderItem.playlistId; // Store playlistId for folder deletion

            const videoCount = folderItem.videoCount || (folderItem.videos ? folderItem.videos.length : 0);
            const folderName = folderItem.name || t('Playlist Folder');
            const escapedFolderName = escapeHtml(folderName);
            const escapedFolderMtime = escapeHtml(formatHistoryTimestamp(folderItem.mtime));
            const escapedFolderMtimeFull = escapeHtml(formatHistoryFullTimestamp(folderItem.mtime));
            const escapedFolderSize = escapeHtml(folderItem.size);

            folderDiv.innerHTML = `
                <div class="history-folder-header">
                    <button class="history-folder-toggle" type="button">
                        <i class="fas fa-chevron-right" aria-hidden="true"></i>
                    </button>
                    <span class="history-folder-icon" aria-hidden="true"><i class="fas fa-folder"></i></span>
                    <div class="history-folder-info">
                        <div class="history-title">${escapedFolderName}</div>
                        <div class="history-meta"><span title="${escapedFolderMtimeFull}">${escapedFolderMtime}</span>${escapedFolderSize ? `<span class="history-meta-dot" aria-hidden="true">·</span><span>${escapedFolderSize}</span>` : ''}</div>
                    </div>
                    <span class="history-folder-count">${escapeHtml(t.plural(videoCount, '{count} video', '{count} videos'))}</span>
                </div>
                <div class="history-folder-content"></div>
            `;

            const header = folderDiv.querySelector('.history-folder-header');
            header.setAttribute('aria-expanded', 'false');
            const contentDiv = folderDiv.querySelector('.history-folder-content');

            const toggleExpansion = async (e) => {
                // Don't toggle expansion if in bulk mode or if clicking checkbox
                if (bulkSelectionMode || e.target.type === 'checkbox') {
                    return;
                }
                e.stopPropagation(); // Prevent bubbling if needed

                const isExpanded = folderDiv.dataset.expanded === 'true';

                if (!isExpanded && contentDiv.children.length === 0) {
                    // Load videos when first expanded
                    if (folderItem.videos && folderItem.videos.length > 0) {
                        for (let i = 0; i < folderItem.videos.length; i++) {
                            const video = folderItem.videos[i];
                            // Pass rootFolder to correctly resolve paths if needed
                            const videoElement = await createHistoryItemElement(video, `${index}_${i}`, rootFolder);
                            if (videoElement) {
                                contentDiv.appendChild(videoElement);
                            }
                        }
                    }
                }

                folderDiv.dataset.expanded = isExpanded ? 'false' : 'true';
                header.setAttribute('aria-expanded', String(!isExpanded));
            };

            // Toggle on click of the toggle button OR the header
            const toggleBtn = folderDiv.querySelector('.history-folder-toggle');
            if (toggleBtn) {
                toggleBtn.setAttribute('aria-label', t('Toggle {name}', { name: folderName }));
                toggleBtn.addEventListener('click', toggleExpansion);
            }
            header.addEventListener('click', toggleExpansion);
            makeElementKeyboardClickable(header, () => toggleExpansion({
                target: header,
                stopPropagation() { }
            }), t('Toggle {name}', { name: folderName }));


            if (!folderExists) {
                folderDiv.classList.add('file-missing');
            }

            return folderDiv;
        } catch (error) {
            console.error(`Error creating folder element:`, error);
            return null;
        }
    }

    function findOriginalIndex(targetItem) {
        const allHistory = readStoredHistory();
        if (targetItem.isFolder) {
            // For folders, find the first playlist item that belongs to this folder
            // Folders don't exist in history, but their playlist items do
            return allHistory.findIndex(item =>
                item.isPlaylistItem &&
                item.playlistId === targetItem.playlistId &&
                item.folder === targetItem.folder
            );
        } else {
            // Match regular items by name, mtime, and path
            return allHistory.findIndex(item =>
                item.name === targetItem.name &&
                item.mtime === targetItem.mtime &&
                item.path === targetItem.path
            );
        }
    }

    function updateItemCount(count) {
        const itemCountEl = document.getElementById('itemCount');
        if (itemCountEl) {
            itemCountEl.textContent = t.plural(count, '{count} item', '{count} items');
        }
    }

    // Bulk Selection Functions
    function toggleBulkSelectionMode() {
        bulkSelectionMode = !bulkSelectionMode;
        const bulkActionsDiv = document.getElementById('historyBulkActions');
        const bulkSelectBtn = document.getElementById('bulkSelectBtn');
        const clearHistoryBtn = document.getElementById('clearHistoryBtn');
        if (bulkSelectionMode) {
            if (bulkActionsDiv) bulkActionsDiv.style.display = 'flex';
            if (bulkSelectBtn) {
                bulkSelectBtn.innerHTML = `<i class="fas fa-times"></i> ${escapeHtml(t('Exit Bulk'))}`;
                bulkSelectBtn.classList.add('danger-btn');
            }
            if (clearHistoryBtn) clearHistoryBtn.style.display = 'none';
            applyBulkMode();
        } else {
            if (bulkActionsDiv) bulkActionsDiv.style.display = 'none';
            if (bulkSelectBtn) {
                bulkSelectBtn.innerHTML = `<i class="fas fa-check-square"></i> ${escapeHtml(t('Bulk Select'))}`;
                bulkSelectBtn.classList.remove('danger-btn');
            }
            if (clearHistoryBtn) clearHistoryBtn.style.display = '';
            removeBulkMode();
        }
    }

    function applyBulkMode() {
        selectedHistoryItems.clear();
        document.querySelectorAll('.history-item').forEach((item) => {
            item.classList.add('bulk-mode');
            const existingCheckbox = item.querySelector('.history-item-checkbox');
            if (existingCheckbox) existingCheckbox.remove();

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'history-item-checkbox';
            checkbox.dataset.originalIndex = item.dataset.originalIndex;
            checkbox.addEventListener('change', handleHistoryItemSelection);

            // Prevent checkbox click from triggering item click twice if bubbling issues arise, 
            // but relying on the item click handler is cleaner for the user experience.
            checkbox.addEventListener('click', (e) => e.stopPropagation());

            item.appendChild(checkbox);

            // Add click listener to the container for selection
            item.addEventListener('click', handleItemContainerClick);

            // Disable all action buttons in the item
            const itemButtons = item.querySelectorAll('button');
            itemButtons.forEach(btn => {
                btn.disabled = true;
                btn.style.opacity = '0.5';
                btn.style.pointerEvents = 'none';
            });
        });
        // Apply bulk mode to folder elements
        document.querySelectorAll('.history-folder').forEach((folder) => {
            folder.classList.add('bulk-mode');
            const existingCheckbox = folder.querySelector('.history-folder-checkbox');
            if (existingCheckbox) existingCheckbox.remove();

            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'history-folder-checkbox';
            checkbox.dataset.originalIndex = folder.dataset.originalIndex;
            checkbox.addEventListener('change', handleFolderSelection);

            checkbox.addEventListener('click', (e) => e.stopPropagation());

            // Insert checkbox at the beginning of the folder header
            const header = folder.querySelector('.history-folder-header');
            if (header) {
                header.insertBefore(checkbox, header.firstChild);

                // Add click handler to folder header for selection in bulk mode
                const folderHeaderClickHandler = (e) => {
                    // Only handle selection if bulk mode is active
                    if (!bulkSelectionMode) {
                        return; // Don't interfere if bulk mode is off
                    }
                    // Don't trigger selection if clicking the checkbox, toggle button, or action buttons
                    if (e.target === checkbox || e.target.type === 'checkbox' || e.target.closest('.history-folder-toggle') || e.target.closest('.history-action-btn')) {
                        return;
                    }
                    // Toggle checkbox state
                    e.stopPropagation(); // Prevent toggleExpansion from firing
                    checkbox.checked = !checkbox.checked;
                    checkbox.dispatchEvent(new Event('change'));
                };
                // Use capture phase to fire before toggleExpansion
                header.addEventListener('click', folderHeaderClickHandler, true);
                // Store handler reference on the header for potential cleanup
                header._bulkModeClickHandler = folderHeaderClickHandler;
            }

            // Disable all action buttons in the folder (especially the folder open button)
            const folderButtons = folder.querySelectorAll('.history-action-btn');
            folderButtons.forEach(btn => {
                btn.disabled = true;
                btn.style.opacity = '0.5';
                btn.style.pointerEvents = 'none';
            });

            // Disable folder toggle during bulk mode
            const toggleBtn = folder.querySelector('.history-folder-toggle');
            if (toggleBtn) {
                toggleBtn.disabled = true;
                toggleBtn.style.opacity = '0.5';
                toggleBtn.style.pointerEvents = 'none';
            }
        });
        updateSelectedCount();
        updateSelectAllButtonState(false);
    }

    function removeBulkMode() {
        document.querySelectorAll('.history-item').forEach((item) => {
            item.classList.remove('bulk-mode');
            item.classList.remove('selected'); // Remove selected state
            const checkbox = item.querySelector('.history-item-checkbox');
            if (checkbox) checkbox.remove();

            // Remove click listener
            item.removeEventListener('click', handleItemContainerClick);

            // Re-enable action buttons
            const itemButtons = item.querySelectorAll('button');
            itemButtons.forEach(btn => {
                btn.disabled = false;
                btn.style.opacity = '1';
                btn.style.pointerEvents = 'auto';
            });
        });
        // Remove bulk mode from folder elements
        document.querySelectorAll('.history-folder').forEach((folder) => {
            folder.classList.remove('bulk-mode');
            folder.classList.remove('selected'); // Remove selected state
            const checkbox = folder.querySelector('.history-folder-checkbox');
            if (checkbox) checkbox.remove();

            // Remove the bulk mode click handler if it exists
            const header = folder.querySelector('.history-folder-header');
            if (header && header._bulkModeClickHandler) {
                header.removeEventListener('click', header._bulkModeClickHandler, true);
                delete header._bulkModeClickHandler;
            }

            // Re-enable action buttons
            const folderButtons = folder.querySelectorAll('.history-action-btn');
            folderButtons.forEach(btn => {
                btn.disabled = false;
                btn.style.opacity = '1';
                btn.style.pointerEvents = 'auto';
            });

            // Re-enable folder toggle
            const toggleBtn = folder.querySelector('.history-folder-toggle');
            if (toggleBtn) {
                toggleBtn.disabled = false;
                toggleBtn.style.opacity = '1';
                toggleBtn.style.pointerEvents = 'auto';
            }
        });
        selectedHistoryItems.clear();
        updateSelectedCount();
    }

    // Handler for clicking the history item container in bulk mode
    function handleItemContainerClick(e) {
        // Find the checkbox within this item
        const checkbox = this.querySelector('.history-item-checkbox');
        if (checkbox) {
            checkbox.checked = !checkbox.checked;
            checkbox.dispatchEvent(new Event('change'));
        }
    }

    // Duplicate removeBulkMode removed

    function handleHistoryItemSelection(e) {
        const item = e.target.closest('.history-item');
        const originalIndex = parseInt(e.target.dataset.originalIndex);
        if (e.target.checked) {
            selectedHistoryItems.add(originalIndex);
            item.classList.add('selected');
        } else {
            selectedHistoryItems.delete(originalIndex);
            item.classList.remove('selected');
        }
        updateSelectedCount();
    }

    function handleFolderSelection(e) {
        const folder = e.target.closest('.history-folder');
        const originalIndex = parseInt(e.target.dataset.originalIndex);
        if (originalIndex >= 0) { // Only proceed if we found a valid index
            if (e.target.checked) {
                selectedHistoryItems.add(originalIndex);
                folder.classList.add('selected');
            } else {
                selectedHistoryItems.delete(originalIndex);
                folder.classList.remove('selected');
            }
            updateSelectedCount();
        }
    }

    function updateSelectedCount() {
        const countSpan = document.getElementById('selectedCount');
        if (countSpan) {
            // Only count checkboxes that are in the currently active/visible history list
            const activeList = document.querySelector('.history-list.active, .history-list[style*="grid"]');
            let visibleCheckboxes = [];
            if (activeList) {
                visibleCheckboxes = activeList.querySelectorAll('.history-item-checkbox:checked, .history-folder-checkbox:checked');
            } else {
                // Fallback: find the visible list
                const visibleList = Array.from(document.querySelectorAll('.history-list')).find(list =>
                    list.style.display !== 'none' && list.style.display !== ''
                );
                if (visibleList) {
                    visibleCheckboxes = visibleList.querySelectorAll('.history-item-checkbox:checked, .history-folder-checkbox:checked');
                }
            }
            const count = visibleCheckboxes.length;
            countSpan.textContent = t('{count} selected', { count: t.formatNumber(count) });
        }
        // Update Select All button state - only checkboxes in the active tab
        const activeList = document.querySelector('.history-list.active, .history-list[style*="grid"]');
        let checkboxes = [];
        if (activeList) {
            checkboxes = Array.from(activeList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
        } else {
            const visibleList = Array.from(document.querySelectorAll('.history-list')).find(list =>
                list.style.display !== 'none' && list.style.display !== ''
            );
            if (visibleList) {
                checkboxes = Array.from(visibleList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
            }
        }
        if (checkboxes.length > 0) {
            const allChecked = checkboxes.every(cb => cb.checked);
            updateSelectAllButtonState(allChecked);
        }
    }

    function setupBulkActionButtons() {
        document.addEventListener('click', (e) => {
            if (e.target.closest('#selectAllHistoryBtn')) {
                toggleSelectAll();
            } else if (e.target.closest('#deleteSelectedBtn')) {
                deleteSelectedItems();
            } else if (e.target.closest('#cancelSelectionBtn')) {
                toggleBulkSelectionMode();
            }
        });
    }

    function toggleSelectAll() {
        // Only work with checkboxes in the currently active/visible history list
        const activeList = document.querySelector('.history-list.active, .history-list[style*="grid"]');
        let checkboxes = [];
        if (activeList) {
            checkboxes = Array.from(activeList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
        } else {
            const visibleList = Array.from(document.querySelectorAll('.history-list')).find(list =>
                list.style.display !== 'none' && list.style.display !== ''
            );
            if (visibleList) {
                checkboxes = Array.from(visibleList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
            }
        }
        const allChecked = checkboxes.length > 0 && checkboxes.every(cb => cb.checked);

        if (allChecked) {
            // Deselect all
            deselectAllItems();
        } else {
            // Select all
            selectAllItems();
        }
    }

    function updateSelectAllButtonState(allSelected) {
        const selectAllBtn = document.getElementById('selectAllHistoryBtn');
        if (!selectAllBtn) return;

        const icon = selectAllBtn.querySelector('i');
        if (allSelected) {
            selectAllBtn.innerHTML = `<i class="fas fa-square"></i> ${escapeHtml(t('Deselect All'))}`;
        } else {
            selectAllBtn.innerHTML = `<i class="fas fa-check-square"></i> ${escapeHtml(t('Select All'))}`;
        }
    }

    function selectAllItems() {
        // Only select checkboxes in the currently active/visible history list
        const activeList = document.querySelector('.history-list.active, .history-list[style*="grid"]');
        let checkboxes = [];
        if (activeList) {
            checkboxes = Array.from(activeList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
        } else {
            const visibleList = Array.from(document.querySelectorAll('.history-list')).find(list =>
                list.style.display !== 'none' && list.style.display !== ''
            );
            if (visibleList) {
                checkboxes = Array.from(visibleList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
            }
        }
        checkboxes.forEach(cb => {
            if (!cb.checked) {
                cb.checked = true;
                cb.dispatchEvent(new Event('change'));
            }
        });
        updateSelectAllButtonState(true);
    }

    // Clear History Logic with 3-button modal
    function setupClearHistoryButton() {
        const clearBtn = document.getElementById('clearHistoryBtn');
        if (clearBtn) {
            clearBtn.addEventListener('click', async () => {
                const activeTabBtn = document.querySelector('.history-tab.active');
                if (!activeTabBtn) return;

                const type = activeTabBtn.dataset.history;
                const isPlaylistTab = type === 'youtubePlaylists';

                // Show custom 3-button modal
                const result = await showClearHistoryModal(isPlaylistTab);

                if (result === 'cancel') return;

                let history = readStoredHistory();

                if (result === 'clearAll') {
                    // Clear all history
                    persistStoredHistory([]);
                    showNotification(t('All history cleared.'), 'success');
                } else if (result === 'clearTab') {
                    // Clear only current tab - filter out items that belong to current tab
                    history = history.filter(item => {
                        if (type === 'youtubePlaylists') {
                            // Keep everything that's NOT a playlist item or folder
                            return !(item.isPlaylistItem && item.playlistId) && !item.isFolder;
                        } else {
                            // youtubeSingles - keep if it's a playlist item or folder
                            const isPlaylist = (item.isPlaylistItem && item.playlistId) || item.isFolder;
                            return isPlaylist;
                        }
                    });
                    persistStoredHistory(history);
                    showNotification(isPlaylistTab ? t('Video Playlists history cleared.') : t('Video Singles history cleared.'), 'success');
                }
            });
        }
    }

    // Custom 3-button clear history modal
    function showClearHistoryModal(isPlaylistTab) {
        return new Promise((resolve) => {
            // Remove existing modal if any
            const existing = document.getElementById('clearHistoryModal');
            if (existing) existing.remove();
            const clearTabTitle = escapeHtml(isPlaylistTab ? t('Clear Video Playlists') : t('Clear Video Singles'));
            const clearTabDesc = escapeHtml(isPlaylistTab ? t('Remove video playlists only') : t('Remove video singles only'));

            const modal = document.createElement('div');
            modal.id = 'clearHistoryModal';
            modal.className = 'modal';
            modal.style.cssText = `
                display: flex;
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.6);
                backdrop-filter: blur(4px);
                z-index: 9999;
                align-items: center;
                justify-content: center;
                animation: fadeIn 0.2s ease;
            `;

            modal.innerHTML = `
                <div class="modal-content close-confirmation-modal clear-history-modal">
                    <div class="confirmation-icon">
                        <i class="fas fa-trash-alt"></i>
                    </div>
                    <h2 class="clear-history-title">${escapeHtml(t('Clear History'))}</h2>
                    <p class="clear-history-text">
                        ${escapeHtml(t('What would you like to clear?'))}<br>
                        <small>${escapeHtml(t('This action cannot be undone.'))}</small>
                    </p>
                    <div class="close-actions-grid">
                        <button id="clearTabBtn" class="action-btn primary-btn-glow">
                            <i class="fas fa-folder-minus"></i>
                            <div>
                                <span class="btn-title">${clearTabTitle}</span>
                                <span class="btn-desc">${clearTabDesc}</span>
                            </div>
                        </button>
                        <button id="clearAllBtn" class="action-btn danger-btn-outline">
                            <i class="fas fa-trash"></i>
                            <div>
                                <span class="btn-title">${escapeHtml(t('Clear All'))}</span>
                                <span class="btn-desc">${escapeHtml(t('Remove entire history'))}</span>
                            </div>
                        </button>
                    </div>
                    <div class="close-cancel-row">
                        <button id="cancelClearBtn" class="text-btn">${escapeHtml(t('Cancel'))}</button>
                    </div>
                </div>
            `;

            document.body.appendChild(modal);

            // Button handlers
            modal.querySelector('#clearTabBtn').onclick = () => {
                modal.remove();
                resolve('clearTab');
            };
            modal.querySelector('#clearAllBtn').onclick = () => {
                modal.remove();
                resolve('clearAll');
            };
            modal.querySelector('#cancelClearBtn').onclick = () => {
                modal.remove();
                resolve('cancel');
            };

            // Close on backdrop click
            modal.onclick = (e) => {
                if (e.target === modal) {
                    modal.remove();
                    resolve('cancel');
                }
            };

            // Close on Escape
            const escHandler = (e) => {
                if (e.key === 'Escape') {
                    modal.remove();
                    document.removeEventListener('keydown', escHandler);
                    resolve('cancel');
                }
            };
            document.addEventListener('keydown', escHandler);
        });
    }

    /**
     * Shows a short message in the status pill under Download Now.
     * @param {string} message - The message to display.
     * @param {'info' | 'success' | 'error' | 'warning'} type - The type of notification.
     */
    function showNotification(message, type = 'info') {
        // The status pill is where the app shows its messages.
        showStatus(message, null, type);
    }



    // Call setup
    setupClearHistoryButton();

    function deselectAllItems() {
        // Only deselect checkboxes in the currently active/visible history list
        const activeList = document.querySelector('.history-list.active, .history-list[style*="grid"]');
        let checkboxes = [];
        if (activeList) {
            checkboxes = Array.from(activeList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
        } else {
            const visibleList = Array.from(document.querySelectorAll('.history-list')).find(list =>
                list.style.display !== 'none' && list.style.display !== ''
            );
            if (visibleList) {
                checkboxes = Array.from(visibleList.querySelectorAll('.history-item-checkbox, .history-folder-checkbox'));
            }
        }
        checkboxes.forEach(cb => {
            if (cb.checked) {
                cb.checked = false;
                cb.dispatchEvent(new Event('change'));
            }
        });
        updateSelectAllButtonState(false);
    }

    async function deleteSelectedItems() {
        // Get selected items from the currently active/visible history list
        const activeList = document.querySelector('.history-list.active, .history-list[style*="grid"]');
        let visibleCheckedItems = [];
        if (activeList) {
            visibleCheckedItems = Array.from(activeList.querySelectorAll('.history-item-checkbox:checked, .history-folder-checkbox:checked'));
        } else {
            const visibleList = Array.from(document.querySelectorAll('.history-list')).find(list =>
                list.style.display !== 'none' && list.style.display !== ''
            );
            if (visibleList) {
                visibleCheckedItems = Array.from(visibleList.querySelectorAll('.history-item-checkbox:checked, .history-folder-checkbox:checked'));
            }
        }

        if (visibleCheckedItems.length === 0) {
            await showAlert(t('No items selected for deletion.'), t('No Selection'));
            return;
        }

        // Get the original indices from the checked items
        const indicesToDelete = visibleCheckedItems.map(cb => parseInt(cb.dataset.originalIndex)).filter(idx => idx >= 0);

        const confirmMessage = t.plural(indicesToDelete.length, 'Delete {count} selected item permanently?', 'Delete {count} selected items permanently?');
        const confirmed = await confirmDelete(confirmMessage, t('Delete Selected Items'));
        if (!confirmed) return;

        const history = readStoredHistory();
        const sortedIndicesToDelete = indicesToDelete.sort((a, b) => b - a);
        let deletedCount = 0;
        let removedCount = 0;

        // First, collect all items to delete
        // Distinguish between folder selections (delete entire folder) and individual item selections (delete only selected items)
        const itemsToDelete = new Map(); // Map<index, item>
        const folderPlaylistIds = new Set(); // Track playlist IDs for folders that were explicitly selected via folder checkbox

        // Check which checkboxes were selected - folder checkboxes vs individual item checkboxes
        const selectedFolderCheckboxes = visibleCheckedItems.filter(cb => cb.classList.contains('history-folder-checkbox'));
        const selectedItemCheckboxes = visibleCheckedItems.filter(cb => cb.classList.contains('history-item-checkbox'));

        // If folder checkboxes are selected, mark those playlist IDs for full folder deletion
        for (const folderCb of selectedFolderCheckboxes) {
            const index = parseInt(folderCb.dataset.originalIndex);
            if (index >= 0 && index < history.length) {
                const item = history[index];
                if (item && item.playlistId) {
                    folderPlaylistIds.add(item.playlistId);
                }
            }
        }

        // Add all selected items to deletion map
        for (const index of sortedIndicesToDelete) {
            if (index >= 0 && index < history.length) {
                const item = history[index];
                if (item) {
                    itemsToDelete.set(index, item);
                }
            }
        }

        // For folders that were explicitly selected (via folder checkbox), find all playlist items with the same playlistId
        // Only do this for folders that were selected via folder checkbox, not for individual items
        if (folderPlaylistIds.size > 0) {
            for (let i = 0; i < history.length; i++) {
                const item = history[i];
                if (item && item.isPlaylistItem && item.playlistId && folderPlaylistIds.has(item.playlistId)) {
                    // Add all items from this folder to deletion
                    if (!itemsToDelete.has(i)) {
                        itemsToDelete.set(i, item);
                    }
                }
            }
        }

        // Sort indices in descending order for safe deletion
        const sortedIndices = Array.from(itemsToDelete.keys()).sort((a, b) => b - a);

        // Get folder paths to delete (only delete folders if the entire folder was selected)
        // Only delete folders if they were selected via folder checkbox, not if only individual items were selected
        const foldersToDelete = new Set();
        for (const index of sortedIndices) {
            const item = itemsToDelete.get(index);
            // Only delete the folder if this playlistId was in folderPlaylistIds (meaning folder checkbox was selected)
            if (item && item.isPlaylistItem && item.playlistId && item.folder && folderPlaylistIds.has(item.playlistId)) {
                // Store the folder path for deletion (we'll resolve it properly)
                foldersToDelete.add(item.folder);
            }
        }

        // Delete folders first
        for (const folderPath of foldersToDelete) {
            try {
                let absPath = folderPath;
                if (folderPath && window.electronAPI?.resolvePath) {
                    // Check if path is relative
                    const isRelative = !/^[a-zA-Z]:[\\/]/.test(folderPath) && !folderPath.startsWith('/');
                    if (isRelative) {
                        absPath = await window.electronAPI.resolvePath(getDownloadFolder(), folderPath);
                    }
                }
                if (absPath && window.electronAPI?.deleteFolder) {
                    const containingFolder = window.electronAPI?.getDirname
                        ? await window.electronAPI.getDirname(absPath)
                        : getDownloadFolder();
                    const result = await window.electronAPI.deleteFolder(containingFolder, absPath);
                    if (result.success) deletedCount++;
                }
            } catch (error) {
                console.error(`Failed to delete folder ${folderPath}:`, error);
            }
        }

        // Delete individual files and remove from history
        for (const index of sortedIndices) {
            const item = itemsToDelete.get(index);
            if (item) {
                try {
                    // If this item is part of a folder that was fully deleted (folder checkbox selected),
                    // skip individual file deletion as the folder was already deleted
                    // Otherwise, delete the individual file
                    const isPartOfDeletedFolder = item.isPlaylistItem && item.playlistId && folderPlaylistIds.has(item.playlistId);
                    if (!isPartOfDeletedFolder) {
                        // Delete individual file
                        if (window.electronAPI?.deleteFile) {
                            let absPath;
                            if (item.fullPath) {
                                absPath = item.fullPath;
                            } else if (item.path && item.path.startsWith('/downloads/')) {
                                const relativePath = decodeURIComponent(item.path.replace('/downloads/', ''));
                                absPath = await window.electronAPI.resolvePath(item.folder || getDownloadFolder(), relativePath);
                            } else if (item.path) {
                                absPath = item.path;
                            }
                            if (absPath) {
                                const containingFolder = window.electronAPI?.getDirname
                                    ? await window.electronAPI.getDirname(absPath)
                                    : item.folder || getDownloadFolder();
                                const result = await window.electronAPI.deleteFile(containingFolder, absPath);
                                if (result.success) deletedCount++;
                            }
                        }
                    }
                } catch (error) {
                    console.error(`Failed to delete file for item ${index}:`, error);
                }
            }
            // Remove from history
            history.splice(index, 1);
            removedCount++;
        }
        persistStoredHistory(history, { refresh: false });
        selectedHistoryItems.clear();
        toggleBulkSelectionMode();
        filterAndRenderHistory();
        let message;
        if (deletedCount === 1) {
            message = t.plural(removedCount, 'Successfully deleted {deleted} item and removed {count} item from history.', 'Successfully deleted {deleted} item and removed {count} items from history.', { deleted: deletedCount });
        } else if (deletedCount > 1) {
            message = t.plural(removedCount, 'Successfully deleted {deleted} items and removed {count} item from history.', 'Successfully deleted {deleted} items and removed {count} items from history.', { deleted: deletedCount });
        } else {
            message = t.plural(removedCount, 'Removed {count} item from history.', 'Removed {count} items from history.');
        }
        await showAlert(message, t('Deletion Complete'));
    }

    // clearHistoryBtn is now handled by setupClearHistoryButton() with 3-button modal

    // History action buttons event listener
    document.addEventListener('click', async (e) => {
        const actionBtn = e.target.closest('.history-action-btn');
        if (!actionBtn) return;

        const action = actionBtn.dataset.action;
        const rootPath = actionBtn.dataset.root;
        const filePath = actionBtn.dataset.path;
        const index = parseInt(actionBtn.dataset.index);

        if (action === 'play') {
            if (window.electronAPI?.openMediaFile) {
                const result = await window.electronAPI.openMediaFile(rootPath, filePath);
                if (!result?.success) {
                    await showAlert(t('Unable to play this video: {error}', { error: serverError(result, t('Unknown error')) }), t('Playback Failed'));
                }
            } else {
                await showAlert(t('Video playback is only available in the desktop app.'), t('Not Available'));
            }
        } else if (action === 'folder') {
            if (window.electronAPI?.openPathInExplorer) {
                const result = await window.electronAPI.openPathInExplorer(rootPath, filePath);
                if (!result?.success) {
                    await showAlert(t('Unable to open this folder: {error}', { error: serverError(result, t('Unknown error')) }), t('Open Folder Failed'));
                }
            } else {
                await showAlert(t('Opening folders is only available in the desktop app.'), t('Not Available'));
            }
        } else if (action === 'delete') {
            const confirmed = await confirmDelete(t('Are you sure you want to delete this file?'), t('Delete File'));
            if (confirmed) {
                try {
                    if (window.electronAPI?.deleteFile) {
                        const result = await window.electronAPI.deleteFile(rootPath, filePath);
                        if (result.success) {
                            // Remove from history
                            const history = readStoredHistory();
                            const historyItem = actionBtn.closest('.history-item');
                            const originalIndex = parseInt(historyItem.dataset.originalIndex);
                            if (originalIndex >= 0 && originalIndex < history.length) {
                                history.splice(originalIndex, 1);
                                persistStoredHistory(history);
                            }
                        } else {
                            await showAlert(t('Failed to delete file: {error}', { error: serverError(result, t('Unknown error')) }), t('Deletion Failed'));
                        }
                    }
                } catch (error) {
                    console.error('Error deleting file:', error);
                    await showAlert(t('Error deleting file: {error}', { error: error.message }), t('Error'));
                }
            }
        }
    });

    // Wire the history tabs
    historyTabs.forEach(btn =>
        btn.addEventListener('click', () => {
            activateHistoryTab(btn.dataset.history);
            filterAndRenderHistory();
        })
    );

    // Initial history setup
    activateHistoryTab('youtubeSingles');
    setupHistoryManagement();
    filterAndRenderHistory();

    async function scanDownloadFolderAndUpdateHistory() {
        if (!window.electronAPI || !window.electronAPI.listDownloadFolder) return;
        const folder = getDownloadFolder();
        const files = await window.electronAPI.listDownloadFolder(folder);
    }

    function renderFromLocalStorage() {
        filterAndRenderHistory();
    }

    if (downloadFolderInput) {
        downloadFolderInput.addEventListener('change', scanDownloadFolderAndUpdateHistory);
    }

    scanDownloadFolderAndUpdateHistory();

    // UI Scale slider event listener
    const uiScaleInput = document.getElementById('uiScale');
    const uiScaleValue = document.getElementById('uiScaleValue');

    if (uiScaleInput && uiScaleValue) {
        uiScaleInput.addEventListener('input', (e) => {
            const scaleValue = parseFloat(e.target.value);
            uiScaleValue.textContent = formatUIScaleLabel(scaleValue);
            applyUIScale(scaleValue);
        });

        uiScaleInput.addEventListener('change', (e) => {
            const scaleValue = clampNumber(parseFloat(e.target.value), UI_SCALE_MIN, UI_SCALE_MAX);
            e.target.value = scaleValue;
            userSettings.uiScale = scaleValue;
            saveUserSettingsToStorage();
            uiScaleValue.textContent = formatUIScaleLabel(scaleValue);
        });
    }

    // ===== ONBOARDING WIZARD SYSTEM =====
    initOnboarding();

    // ===== SCROLL TO TOP BUTTON =====

    // ===== UPDATE CHECK & CHANGELOG SYSTEM =====
const UPDATE_LAST_SEEN_KEY = 'gvl_lastSeenVersion';
const UPDATE_POPUP_DELAY_MS = 2500;
// The server stamps the running version into <html data-app-version>; this is
// only a fallback. Keep the changelog below in step with each release.
const DEFAULT_APP_VERSION = '3.4.0';
const FALLBACK_APP_CHANGELOG = {
    version: '3.4.0',
    title: t("What's new in {version}", { version: '3.4.0' }),
    date: 'January 2027',
    required: false,
    badge: '',
    summary: '',
    items: [
        { icon: 'fa-life-ring', title: t("Clear help when a download fails"), desc: t("The app says what went wrong in plain words, with one button for the next step.") },
        { icon: 'fa-window-maximize', title: t("A cleaner window"), desc: t("One compact top bar and no extra menu. Settings can bring the Windows title bar back.") },
        { icon: 'fa-link', title: t("Reddit links without signing in"), desc: t("Paste a Reddit post and its video downloads, with no Reddit account.") }
    ]
};
let updatePopupTimer = null;

function getCurrentAppVersion() {
    const rawVersion = document.documentElement.dataset.appVersion?.trim() || '';
    return rawVersion || DEFAULT_APP_VERSION;
}

function getValidAppChangelog() {
    const changelog = window.APP_CHANGELOG || FALLBACK_APP_CHANGELOG;
    if (!changelog || !Array.isArray(changelog.items) || changelog.items.length === 0) {
        return FALLBACK_APP_CHANGELOG;
    }

    const normalizedItems = changelog.items
        .filter(item => item && typeof item === 'object')
        .map((item) => ({
            icon: String(item.icon || 'fa-circle-info'),
            title: String(item.title || t('Update')),
            desc: String(item.desc || t('Latest improvements are now available.'))
        }));

    return {
        version: String(changelog.version || getCurrentAppVersion()),
        title: String(changelog.title || t("What's New in v{version}", { version: getCurrentAppVersion() })),
        date: String(changelog.date || ''),
        required: changelog.required === true,
        badge: String(changelog.badge || ''),
        summary: String(changelog.summary || ''),
        items: normalizedItems.length > 0 ? normalizedItems : FALLBACK_APP_CHANGELOG.items
    };
}

function showLatestChangesPopup(options = {}) {
    const immediate = options.immediate === true;
    const force = options.force === true;
    const version = getCurrentAppVersion();
    const lastSeen = localStorage.getItem(UPDATE_LAST_SEEN_KEY);

    if (!force && lastSeen === version) {
        return false;
    }

    const changelog = getValidAppChangelog();
    // Only announce notes written for this version; a patch without its own
    // notes should not re-show the previous release's list.
    if (!force && changelog.version !== version) {
        return false;
    }
    window.clearTimeout(updatePopupTimer);

    const openPopup = () => showUpdatePopup(changelog, version, UPDATE_LAST_SEEN_KEY);
    if (immediate) {
        openPopup();
    } else {
        updatePopupTimer = window.setTimeout(openPopup, UPDATE_POPUP_DELAY_MS);
    }

    return true;
}

function initUpdateCheck() {
    if (!localStorage.getItem('ytdTutorialCompleted')) {
        return;
    }

    showLatestChangesPopup();
}

window.resetLastSeenVersion = function resetLastSeenVersion() {
    localStorage.removeItem(UPDATE_LAST_SEEN_KEY);
    const currentValue = localStorage.getItem(UPDATE_LAST_SEEN_KEY);
    console.log(`[UpdateCheck] ${UPDATE_LAST_SEEN_KEY} reset. Current value:`, currentValue);
    return currentValue;
};

window.showLatestChangesPopup = function showLatestChangesPopupFromConsole() {
    const shown = showLatestChangesPopup({ immediate: true, force: true });
    console.log(`[UpdateCheck] Forced popup trigger result: ${shown ? 'shown' : 'skipped'}`);
    return shown;
};

function showUpdatePopup(changelog, version, storageKey) {
    const modal = document.getElementById('updateModal');
    const content = document.getElementById('updateContent');
    if (!modal || !content) return;

    const itemsHtml = changelog.items.map(item => `
        <div class="update-item">
            <div class="update-item-icon">
                <i class="fas ${item.icon}"></i>
            </div>
            <div class="update-item-text">
                <div class="update-item-title">${item.title}</div>
                <div class="update-item-desc">${item.desc}</div>
            </div>
        </div>
    `).join('');
    const requiredBadgeHtml = changelog.required
        ? `<span class="update-required-badge">${changelog.badge || escapeHtml(t('Required'))}</span>`
        : '';
    const summaryHtml = changelog.summary
        ? `<p class="onboarding-step-subtitle update-summary">${changelog.summary}</p>`
        : `<p class="onboarding-step-subtitle">${escapeHtml(t("You've been updated to version {version}. Here's what's new.", { version }))}</p>`;

    content.innerHTML = `
        <div class="onboarding-progress-bar">
            <div class="onboarding-progress-fill update-progress-fill"></div>
        </div>
        <button class="onboarding-close-btn update-close-btn" id="updateCloseBtn" type="button" aria-label="${escapeHtml(t("Close what's new"))}">
            <i class="fas fa-times" aria-hidden="true"></i>
        </button>
        <div class="onboarding-scroll-area">
            <div class="onboarding-step-view">
                <div class="onboarding-success-icon update-success-icon">
                    <i class="fas fa-arrow-up-from-bracket"></i>
                </div>
                <div class="update-title-row">
                    <h2 class="onboarding-step-title">${changelog.title}</h2>
                    ${requiredBadgeHtml}
                </div>
                ${summaryHtml}
                <div class="update-items-list">
                    ${itemsHtml}
                </div>
                ${userSettings?.usageStats === true ? `<p class="update-fine-print">${escapeHtml(usageStatsFinePrint())}</p>` : ''}
            </div>
        </div>
        <div class="onboarding-nav-bar">
            <div class="onboarding-nav-info">v${version}</div>
            <div class="onboarding-nav-actions">
                <button class="onboarding-btn primary" id="updateDismissBtn" type="button">Got it</button>
            </div>
        </div>
    `;

    // The template keeps the English label; swap in the translation here.
    const dismissButton = document.getElementById('updateDismissBtn');
    if (dismissButton) dismissButton.textContent = t('Got it');

    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';

    modal.onclick = (e) => {
        if (e.target === modal) dismissUpdate(modal, storageKey, version);
    };

    const dismiss = () => dismissUpdate(modal, storageKey, version);
    document.getElementById('updateDismissBtn')?.addEventListener('click', dismiss);
    document.getElementById('updateCloseBtn')?.addEventListener('click', dismiss);

    document.addEventListener('keydown', function handler(e) {
        if (e.key === 'Escape' && modal.style.display === 'flex') {
            dismissUpdate(modal, storageKey, version);
            document.removeEventListener('keydown', handler);
        }
    });
}

function dismissUpdate(modal, storageKey, version) {
    modal.style.display = 'none';
    document.body.style.overflow = '';
    localStorage.setItem(storageKey, version);
    flushSettingsToDisk();
}

// ===== SCROLL TO TOP BUTTON =====
    initScrollToTop();
    // Initialize only after the update constants and onboarding state exist.
    initUpdateCheck();
});

function initScrollToTop() {
    const scrollToTopBtn = document.getElementById('scrollToTopBtn');
    if (!scrollToTopBtn) return;

    // With the compact top bar the content scrolls in its own box, not the page.
    const scrollBox = document.documentElement.classList.contains('compact-titlebar')
        ? document.getElementById('appScroll')
        : null;
    const scrollTarget = scrollBox || window;

    // Show/hide button based on scroll position
    function toggleScrollButton() {
        if ((scrollBox ? scrollBox.scrollTop : window.pageYOffset) > 300) {
            scrollToTopBtn.classList.add('show');
        } else {
            scrollToTopBtn.classList.remove('show');
        }
    }

    // Scroll to top when button is clicked
    scrollToTopBtn.addEventListener('click', () => {
        scrollTarget.scrollTo({
            top: 0,
            behavior: 'smooth'
        });
    });

    // Listen for scroll events
    scrollTarget.addEventListener('scroll', toggleScrollButton);

    // Initial check
    toggleScrollButton();
}

// Onboarding Wizard System
function initOnboarding() {
    const modal = document.getElementById('onboardingModal');
    const content = document.getElementById('onboardingContent');

    if (!modal || !content) return;

    let currentStep = 0;

    const onboardingState = {
        downloadFolder: getPersistedDownloadFolder(),
        format: userSettings?.defaultFormat || 'mp4',
        quality: userSettings?.defaultQuality || 'highest',
        rememberChoices: userSettings?.rememberDownloadChoices !== false,
        // Anonymous usage statistics. New installs start with this on; the
        // backend stays off until the first step is passed or skipped. There is
        // no switch here, only small print: the switch is in Settings.
        usageStats: userSettings?.usageStats === true,
        notifications: {
            sound: userSettings?.notificationSound ?? true,
            desktop: userSettings?.notificationPopup ?? false
        }
    };

    const TOTAL_STEPS = 5;

    const steps = [
        { id: 'welcome', label: t('Go to welcome step') },
        { id: 'location', label: t('Go to location step') },
        { id: 'format', label: t('Go to format step') },
        { id: 'notifications', label: t('Go to notifications step') },
        { id: 'complete', label: t('Go to complete step') }
    ];

    function flashHighlight(element, duration = 1500) {
        if (!element) return;
        element.classList.add('onboarding-flash-highlight');
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setTimeout(() => {
            element.classList.remove('onboarding-flash-highlight');
        }, duration);
    }

    function getFolderDisplay() {
        const saved = getPersistedDownloadFolder();
        if (saved) {
            onboardingState.downloadFolder = saved;
            return saved;
        }
        return t('Downloads folder');
    }

    function persistOnboardingSettings(settingsPatch) {
        userSettings = {
            ...(userSettings || loadSettings()),
            ...settingsPatch
        };
        saveUserSettingsToStorage();
        window.userSettings = userSettings;
    }

    function persistDownloadFolder(folderPath) {
        const persistedFolderPath = persistDownloadFolderPath(folderPath);
        onboardingState.downloadFolder = persistedFolderPath;
    }

    function getQualityOptions(format) {
        return ['mp4', 'mkv'].includes(format)
            ? [
                ['highest', t('Best available (up to 8K)')],
                ['2160', '4K (2160p)'],
                ['1440', '2K (1440p)'],
                ['1080', 'Full HD (1080p)'],
                ['720', 'HD (720p)']
            ]
            : [
                ['highest', t('Highest quality')],
                ['320', '320 kbps'],
                ['256', '256 kbps'],
                ['192', '192 kbps']
            ];
    }

    function populateOnboardingQuality(format, preferredQuality) {
        const qualityInput = document.getElementById('onboardingQuality');
        if (!qualityInput) return;

        const qualityOptions = getQualityOptions(format);
        qualityInput.replaceChildren(...qualityOptions.map(([quality, label]) => {
            const option = document.createElement('option');
            option.value = quality;
            option.textContent = label;
            return option;
        }));
        qualityInput.value = qualityOptions.some(([quality]) => quality === preferredQuality)
            ? preferredQuality
            : qualityOptions[0][0];
        onboardingState.quality = qualityInput.value;
    }

    function shortenPath(path, maxLen = 45) {
        if (!path || path.length <= maxLen) return path;
        return '...' + path.slice(-(maxLen - 3));
    }

    function escapeOnboardingText(rawText) {
        return String(rawText ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function renderSetupProgress(activeIndex) {
        return steps.map((step, index) => {
            const stateClass = index < activeIndex
                ? 'is-complete'
                : index === activeIndex
                    ? 'is-active'
                    : '';
            const label = index < activeIndex
                ? '<i class="fas fa-check" aria-hidden="true"></i>'
                : String(index + 1);
            return `<button class="setup-step-pill onboarding-step-dot ${stateClass}" type="button" data-step="${index}" aria-label="${escapeOnboardingText(step.label)}" ${index > activeIndex ? 'disabled' : ''}>${label}</button>`;
        }).join('');
    }

    function renderSetupShell({ index, title, subtitle, visualIcon, body, actions }) {
        return `
            <div class="setup-shell">
                <header class="setup-header">
                    <img class="setup-brand-logo" src="/public/Logo1.ico" alt="GetVideosLocally" />
                    <div class="setup-progress" aria-label="${escapeOnboardingText(t('Setup progress'))}">
                        ${renderSetupProgress(index)}
                    </div>
                    <button class="setup-close onboarding-close-btn" type="button" aria-label="${escapeOnboardingText(t('Close setup'))}">
                        <i class="fas fa-xmark" aria-hidden="true"></i>
                    </button>
                </header>
                <main class="setup-main">
                    <section class="setup-copy">
                        <p class="setup-kicker">${escapeOnboardingText(t('Step {step} of {total}', { step: t.formatNumber(index + 1), total: t.formatNumber(TOTAL_STEPS) }))}</p>
                        <h2 class="setup-title">${title}</h2>
                        <p class="setup-subtitle">${subtitle}</p>
                        <div class="setup-body">${body}</div>
                    </section>
                    <div class="setup-visual" aria-hidden="true">
                        <div class="setup-visual-orbit"></div>
                        <div class="setup-visual-core"><i class="fas ${visualIcon}"></i></div>
                    </div>
                </main>
                <footer class="setup-footer">
                    <span class="setup-footer-note">${escapeOnboardingText(t('You can change these options later in Settings.'))}</span>
                    <div class="setup-actions">${actions}</div>
                </footer>
            </div>
        `;
    }

    function renderWelcome() {
        const body = `
            <div class="setup-feature-list">
                <span><i class="fas fa-bolt"></i> ${escapeOnboardingText(t('Fast downloads with yt-dlp and FFmpeg'))}</span>
                <span><i class="fas fa-shield-halved"></i> ${escapeOnboardingText(t('Private processing on your computer'))}</span>
                <span><i class="fas fa-film"></i> ${escapeOnboardingText(t('Video, audio, playlists, and batch downloads'))}</span>
            </div>
            ${onboardingState.usageStats ? `<p class="setup-fine-print">${escapeOnboardingText(usageStatsFinePrint())}</p>` : ''}`;
        const actions = `
            <button class="setup-btn setup-btn-ghost" data-action="skip">${escapeOnboardingText(t('Skip setup'))}</button>
            <button class="setup-btn setup-btn-primary" data-action="next">${escapeOnboardingText(t('Get started'))} <i class="fas fa-arrow-right"></i></button>`;
        return renderSetupShell({
            index: 0,
            title: escapeOnboardingText(t('Welcome to GetVideosLocally')),
            subtitle: escapeOnboardingText(t('Download videos and audio from more than {count} supported sites—fast, private, and entirely on your computer.', { count: t.formatNumber(1000) })),
            visualIcon: 'fa-play',
            body,
            actions
        });
    }

    function renderLocation() {
        const currentFolder = getFolderDisplay();
        const shortFolder = shortenPath(currentFolder);
        const body = `
            <div class="setup-form-group">
                <label for="onboardingFolder">${escapeOnboardingText(t('Download location'))}</label>
                <div class="setup-folder-row">
                    <div class="setup-path-field"><i class="far fa-folder"></i><input type="text" id="onboardingFolder" readonly value="${escapeOnboardingText(shortFolder)}" /></div>
                    <button class="setup-btn setup-btn-outline" id="onboardingChooseFolder" type="button"><i class="far fa-folder-open"></i> ${escapeOnboardingText(t('Choose'))}</button>
                </div>
            </div>
            <div class="setup-tip"><i class="fas fa-circle-info"></i><span>${escapeOnboardingText(t("We'll create the folder for you if it doesn't exist yet."))}</span></div>
            <p class="setup-location-status" id="onboardingFolderStatus" aria-live="polite"></p>`;
        const actions = `
            <button class="setup-btn setup-btn-outline" data-action="prev"><i class="fas fa-arrow-left"></i> ${escapeOnboardingText(t('Back'))}</button>
            <button class="setup-btn setup-btn-primary" data-action="next">${escapeOnboardingText(t('Continue'))} <i class="fas fa-arrow-right"></i></button>`;
        return renderSetupShell({
            index: 1,
            title: escapeOnboardingText(t('Where should we save your downloads?')),
            subtitle: escapeOnboardingText(t('Choose a folder on your computer. You can always change this later in Settings.')),
            visualIcon: 'fa-folder-open',
            body,
            actions
        });
    }

    function renderFormat() {
        const currentFormat = document.getElementById('format')?.value || onboardingState.format;
        const qualityOptions = getQualityOptions(currentFormat);
        const selectedQuality = qualityOptions.some(([quality]) => quality === onboardingState.quality)
            ? onboardingState.quality
            : qualityOptions[0][0];
        const formats = [
            ['mp4', 'fa-film', t('MP4 Video'), t('Best compatibility')],
            ['mp3', 'fa-music', t('MP3 Audio'), t('Music and podcasts')],
            ['mkv', 'fa-file-video', t('MKV Video'), t('Multi-track video')],
            ['flac', 'fa-headphones', t('FLAC Audio'), t('Lossless audio')]
        ];
        const body = `
            <div class="setup-format-grid" id="onboardingFormatChoices">
                ${formats.map(([format, icon, label, description]) => `
                    <button class="setup-format-option onboarding-choice-card ${currentFormat === format ? 'selected' : ''}" type="button" data-format="${format}">
                        <i class="fas ${icon}"></i>
                        <span><strong>${escapeOnboardingText(label)}</strong><small>${escapeOnboardingText(description)}</small></span>
                        <i class="fas fa-circle-check setup-option-check"></i>
                    </button>`).join('')}
            </div>
            <div class="setup-quality-row">
                <label for="onboardingQuality">${escapeOnboardingText(t('Preferred quality'))}</label>
                <select id="onboardingQuality" data-dropdown-tone="setup">
                    ${qualityOptions.map(([quality, label]) => `<option value="${quality}" ${selectedQuality === quality ? 'selected' : ''}>${escapeOnboardingText(label)}</option>`).join('')}
                </select>
            </div>
            <div class="setup-toggle-list setup-remember-choices">
                <label class="setup-toggle-row">
                    <span class="setup-toggle-copy"><i class="fas fa-clock-rotate-left"></i><span><strong>${escapeOnboardingText(t('Remember my last choices'))}</strong><small>${escapeOnboardingText(t('Keep the format, quality and concurrent downloads you last used. When off, every launch starts with the choices above.'))}</small></span></span>
                    <span class="setup-switch"><input type="checkbox" id="onboardingRememberChoices" ${onboardingState.rememberChoices ? 'checked' : ''}><span></span></span>
                </label>
            </div>`;
        const actions = `
            <button class="setup-btn setup-btn-outline" data-action="prev"><i class="fas fa-arrow-left"></i> ${escapeOnboardingText(t('Back'))}</button>
            <button class="setup-btn setup-btn-primary" data-action="next">${escapeOnboardingText(t('Continue'))} <i class="fas fa-arrow-right"></i></button>`;
        return renderSetupShell({
            index: 2,
            title: escapeOnboardingText(t('What do you download most?')),
            subtitle: escapeOnboardingText(t('Choose your default format. You can switch formats for any download later.')),
            visualIcon: 'fa-sliders',
            body,
            actions
        });
    }

    function renderNotifications() {
        const soundEnabled = document.getElementById('notificationSound')?.checked ?? onboardingState.notifications.sound;
        const desktopEnabled = document.getElementById('notificationPopup')?.checked ?? onboardingState.notifications.desktop;
        const body = `
            <div class="setup-toggle-list">
                <label class="setup-toggle-row">
                    <span class="setup-toggle-copy"><i class="fas fa-volume-high"></i><span><strong>${escapeOnboardingText(t('Sound alerts'))}</strong><small>${escapeOnboardingText(t('Play a sound when downloads complete'))}</small></span></span>
                    <span class="setup-switch"><input type="checkbox" id="onboardingSoundToggle" ${soundEnabled ? 'checked' : ''}><span></span></span>
                </label>
                <label class="setup-toggle-row">
                    <span class="setup-toggle-copy"><i class="fas fa-desktop"></i><span><strong>${escapeOnboardingText(t('Desktop notifications'))}</strong><small>${escapeOnboardingText(t('Show a system notification when done'))}</small></span></span>
                    <span class="setup-switch"><input type="checkbox" id="onboardingDesktopToggle" ${desktopEnabled ? 'checked' : ''}><span></span></span>
                </label>
            </div>`;
        const actions = `
            <button class="setup-btn setup-btn-outline" data-action="prev"><i class="fas fa-arrow-left"></i> ${escapeOnboardingText(t('Back'))}</button>
            <button class="setup-btn setup-btn-primary" data-action="next">${escapeOnboardingText(t('Continue'))} <i class="fas fa-arrow-right"></i></button>`;
        return renderSetupShell({
            index: 3,
            title: escapeOnboardingText(t('Stay in the loop')),
            subtitle: escapeOnboardingText(t('Choose how GetVideosLocally should let you know when a download finishes.')),
            visualIcon: 'fa-bell',
            body,
            actions
        });
    }

    function renderComplete() {
        const formatLabels = { mp4: t('MP4 Video'), mp3: t('MP3 Audio'), mkv: t('MKV Video'), flac: t('FLAC Audio'), wav: t('WAV Audio'), m4a: t('M4A Audio'), opus: t('Opus Audio'), webm: t('WEBM Video'), mov: t('MOV Video') };
        const formatLabel = escapeOnboardingText(formatLabels[onboardingState.format] || onboardingState.format.toUpperCase());
        const qualityLabel = escapeOnboardingText(getQualityOptions(onboardingState.format)
            .find(([quality]) => quality === onboardingState.quality)?.[1] || t('Highest quality'));
        const onLabel = escapeOnboardingText(t('On'));
        const offLabel = escapeOnboardingText(t('Off'));
        const folder = escapeOnboardingText(shortenPath(onboardingState.downloadFolder || getFolderDisplay(), 35));
        const soundOn = document.getElementById('onboardingSoundToggle')?.checked ?? onboardingState.notifications.sound;
        const desktopOn = document.getElementById('onboardingDesktopToggle')?.checked ?? onboardingState.notifications.desktop;
        const body = `
            <dl class="setup-summary">
                <div><dt>${escapeOnboardingText(t('Download folder'))}</dt><dd>${folder}</dd></div>
                <div><dt>${escapeOnboardingText(t('Default format'))}</dt><dd>${formatLabel}</dd></div>
                <div><dt>${escapeOnboardingText(t('Preferred quality'))}</dt><dd>${qualityLabel}</dd></div>
                <div><dt>${escapeOnboardingText(t('Sound alerts'))}</dt><dd>${soundOn ? onLabel : offLabel}</dd></div>
                <div><dt>${escapeOnboardingText(t('Desktop notifications'))}</dt><dd>${desktopOn ? onLabel : offLabel}</dd></div>
            </dl>`;
        const actions = `
            <button class="setup-btn setup-btn-outline" data-action="prev"><i class="fas fa-arrow-left"></i> ${escapeOnboardingText(t('Back'))}</button>
            <button class="setup-btn setup-btn-primary" data-action="finish">${escapeOnboardingText(t('Start downloading'))} <i class="fas fa-arrow-right"></i></button>`;
        return renderSetupShell({
            index: 4,
            title: escapeOnboardingText(t("You're all set!")),
            subtitle: escapeOnboardingText(t('Your preferences are saved. Paste a video URL to start your first download.')),
            visualIcon: 'fa-check',
            body,
            actions
        });
    }

    function renderStep(index) {
        const renderers = [renderWelcome, renderLocation, renderFormat, renderNotifications, renderComplete];
        content.innerHTML = renderers[index]();
        content.scrollTop = 0;
        content.querySelector('.setup-main')?.scrollTo({ top: 0, left: 0 });
        attachStepListeners(index);
    }

    function applyLocationChoice() {
        const folderInput = document.getElementById('onboardingFolder');
        if (folderInput && folderInput.value && !folderInput.value.includes('...')) {
            onboardingState.downloadFolder = folderInput.value;
        } else {
            onboardingState.downloadFolder = getFolderDisplay();
        }
    }

    function applyFormatChoice() {
        const rememberToggle = document.getElementById('onboardingRememberChoices');
        if (rememberToggle) {
            onboardingState.rememberChoices = rememberToggle.checked;
            const el = document.getElementById('rememberDownloadChoices');
            if (el) el.checked = rememberToggle.checked;
        }
        persistOnboardingSettings({ rememberDownloadChoices: onboardingState.rememberChoices });
        const selected = document.querySelector('.onboarding-choice-card.selected');
        if (selected) {
            const format = selected.dataset.format;
            onboardingState.format = format;
            const onboardingQuality = document.getElementById('onboardingQuality');
            onboardingState.quality = onboardingQuality?.value || 'highest';
            const formatSelect = document.getElementById('format');
            if (formatSelect) {
                formatSelect.value = format;
                formatSelect.dispatchEvent(new Event('change'));
            }
            const qualitySelect = document.getElementById('quality');
            if (qualitySelect && Array.from(qualitySelect.options).some(option => option.value === onboardingState.quality)) {
                qualitySelect.value = onboardingState.quality;
            }
            persistOnboardingSettings({
                defaultFormat: onboardingState.format,
                defaultQuality: onboardingState.quality
            });
        }
    }

    function applyNotificationChoices() {
        const soundToggle = document.getElementById('onboardingSoundToggle');
        const desktopToggle = document.getElementById('onboardingDesktopToggle');

        if (soundToggle) {
            onboardingState.notifications.sound = soundToggle.checked;
            const el = document.getElementById('notificationSound');
            if (el) el.checked = soundToggle.checked;
        }
        if (desktopToggle) {
            onboardingState.notifications.desktop = desktopToggle.checked;
            const el = document.getElementById('notificationPopup');
            if (el) el.checked = desktopToggle.checked;
        }
        persistOnboardingSettings({
            notificationSound: onboardingState.notifications.sound,
            notificationPopup: onboardingState.notifications.desktop
        });
    }

    // Sends the statistics answer to the backend. Before this runs on a new
    // install the backend is off, so switching the toggle off in the setup
    // guide means nothing is ever recorded or sent.
    function commitUsageStatsChoice() {
        const current = userSettings?.usageStats === true;
        if (!window.usageStatsConsent.isChoicePending(localStorage, userSettings) && onboardingState.usageStats === current) return;
        void applyUsageStatsChoice(onboardingState.usageStats).then(applied => {
            // The answer did not reach the backend and was undone.
            if (!applied) onboardingState.usageStats = userSettings?.usageStats === true;
        });
    }

    function attachStepListeners(index) {
        content.querySelector('[data-action="next"]')?.addEventListener('click', () => {
            if (index === 0) commitUsageStatsChoice();
            if (index === 1) applyLocationChoice();
            if (index === 2) applyFormatChoice();
            if (index === 3) applyNotificationChoices();
            if (index < TOTAL_STEPS - 1) {
                currentStep++;
                renderStep(currentStep);
            }
        });

        content.querySelector('[data-action="prev"]')?.addEventListener('click', () => {
            if (index > 0) {
                currentStep--;
                renderStep(currentStep);
            }
        });

        content.querySelector('[data-action="skip"]')?.addEventListener('click', closeModal);

        content.querySelector('[data-action="finish"]')?.addEventListener('click', () => {
            closeModal();
            setTimeout(() => {
                const urlInput = document.getElementById('youtubeUrl');
                if (urlInput) {
                    flashHighlight(urlInput);
                    urlInput.focus();
                }
            }, 300);
        });

        content.querySelector('.onboarding-close-btn')?.addEventListener('click', closeModal);

        if (index === 1) {
            document.getElementById('onboardingChooseFolder')?.addEventListener('click', async () => {
                const chooseButton = document.getElementById('onboardingChooseFolder');
                const status = document.getElementById('onboardingFolderStatus');
                const setStatus = (message, state = '') => {
                    if (!status) return;
                    status.textContent = message;
                    status.dataset.state = state;
                };

                if (!window.electronAPI?.openFolderDialog) {
                    setStatus(t('The folder picker is unavailable. Restart the desktop app and try again.'), 'error');
                    return;
                }

                if (chooseButton) {
                    chooseButton.disabled = true;
                    chooseButton.setAttribute('aria-busy', 'true');
                    chooseButton.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${escapeOnboardingText(t('Choosing'))}`;
                }
                setStatus(t('Waiting for a folder selection…'));

                try {
                    const selectedFolderPath = await window.electronAPI.openFolderDialog();
                    if (!selectedFolderPath) {
                        setStatus(t('No folder selected. Your current location is unchanged.'));
                        return;
                    }

                    const normalizedFolderPath = normalizeDownloadFolderPath(selectedFolderPath);
                    persistDownloadFolder(normalizedFolderPath);
                    const folderInput = document.getElementById('onboardingFolder');
                    if (folderInput) {
                        folderInput.value = shortenPath(normalizedFolderPath);
                        folderInput.title = normalizedFolderPath;
                    }
                    setStatus(t('Saved to Settings.'), 'success');
                } catch (folderPickerError) {
                    console.error('Folder selection failed:', folderPickerError);
                    setStatus(t('We could not open the folder picker. Please try again.'), 'error');
                } finally {
                    if (chooseButton) {
                        chooseButton.disabled = false;
                        chooseButton.removeAttribute('aria-busy');
                        chooseButton.innerHTML = `<i class="far fa-folder-open"></i> ${escapeOnboardingText(t('Choose'))}`;
                    }
                }
            });
        }

        if (index === 2) {
            content.querySelectorAll('.onboarding-choice-card').forEach(card => {
                card.addEventListener('click', () => {
                    content.querySelectorAll('.onboarding-choice-card').forEach(c => c.classList.remove('selected'));
                    card.classList.add('selected');
                    onboardingState.format = card.dataset.format;
                    populateOnboardingQuality(onboardingState.format, onboardingState.quality);
                });
            });
            document.getElementById('onboardingQuality')?.addEventListener('change', event => {
                onboardingState.quality = event.target.value;
            });
        }

        if (index === 3) {
            const soundToggle = document.getElementById('onboardingSoundToggle');
            const desktopToggle = document.getElementById('onboardingDesktopToggle');
            if (soundToggle) soundToggle.addEventListener('change', () => {
                onboardingState.notifications.sound = soundToggle.checked;
            });
            if (desktopToggle) desktopToggle.addEventListener('change', () => {
                onboardingState.notifications.desktop = desktopToggle.checked;
            });
        }

        content.querySelectorAll('.onboarding-step-dot').forEach(dot => {
            dot.addEventListener('click', () => {
                const targetStep = parseInt(dot.dataset.step);
                if (!isNaN(targetStep) && targetStep < currentStep) {
                    currentStep = targetStep;
                    renderStep(currentStep);
                }
            });
        });

        modal.onclick = (e) => {
            if (e.target === modal) closeModal();
        };
    }

    function openModal() {
        onboardingState.usageStats = userSettings?.usageStats === true;
        currentStep = 0;
        renderStep(currentStep);
        modal.style.display = 'flex';
        document.body.style.overflow = 'hidden';
        const settingsModal = document.getElementById('settingsModal');
        if (settingsModal) settingsModal.style.display = 'none';
    }

    function closeModal() {
        modal.style.display = 'none';
        document.body.style.overflow = '';
        // Skipping or closing the guide answers the statistics step with what
        // its toggle shows. This must run before the guide is marked as done.
        commitUsageStatsChoice();
        localStorage.setItem('ytdTutorialCompleted', 'true');
        flushSettingsToDisk();
        applyNotificationChoices();
        window.dispatchEvent(new Event('gvl:onboarding-finished'));
    }

    window.openOnboarding = openModal;

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.style.display === 'flex') {
            closeModal();
        }
    });

    const onboardingCompleted = localStorage.getItem('ytdTutorialCompleted');
    if (!onboardingCompleted) {
        setTimeout(() => openModal(), 1000);
    }
}

// Ensure default download folder is set correctly on first launch
window.addEventListener('DOMContentLoaded', async () => {
    const downloadFolderInput = document.getElementById('downloadFolder');

    // Get the app's downloads folder (for first startup) and user's Downloads folder (for default button)
    let appDownloadsPath = '';
    let userDownloadsPath = '';

    // Try to get paths from Electron API
    if (window.electronAPI && window.electronAPI.getDefaultDownloadFolder) {
        try {
            userDownloadsPath = await window.electronAPI.getDefaultDownloadFolder();
        } catch (e) {
            console.error('Failed to get default download folder:', e);
        }
    }

    // Get app directory path for first startup
    if (window.electronAPI && window.electronAPI.getUserDataPath) {
        try {
            const userDataPath = await window.electronAPI.getUserDataPath();
            // Use a 'downloads' folder inside the app's userData directory
            appDownloadsPath = userDataPath.replace(/\\/g, '/') + '/downloads';
        } catch (e) {
            console.error('Failed to get userData path:', e);
            // Fallback: use userDownloadsPath if available
            appDownloadsPath = userDownloadsPath || '';
        }
    } else {
        // Fallback if no Electron API - will be set by userDownloadsPath if available
        appDownloadsPath = userDownloadsPath || '';
    }

    if (downloadFolderInput) {
        const savedFolder = getPersistedDownloadFolder();
        const isFirstLaunch = !localStorage.getItem('hasLaunchedBefore');
        const initialFolder = savedFolder || (isFirstLaunch
            ? appDownloadsPath || userDownloadsPath
            : userDownloadsPath || appDownloadsPath);

        persistDownloadFolderPath(initialFolder);
        localStorage.setItem('hasLaunchedBefore', 'true');
    }
    // ==================== CLOSE CONFIRMATION MODAL LOGIC ====================
    if (window.electronAPI && window.electronAPI.onShowCloseConfirmation) {
        const closeConfirmationModal = document.getElementById('closeConfirmationModal');
        const closeConfirmExitBtn = document.getElementById('closeConfirmExitBtn');
        const closeConfirmTrayBtn = document.getElementById('closeConfirmTrayBtn');
        const closeConfirmCancelBtn = document.getElementById('closeConfirmCancelBtn');
        const closeConfirmationMessage = document.getElementById('closeConfirmationMessage');

        // Listen for close confirmation request from Main Process
        window.electronAPI.onShowCloseConfirmation((activeCount) => {
            if (closeConfirmationModal && closeConfirmationMessage) {
                // Update message with count
                closeConfirmationMessage.textContent = t.plural(activeCount, '{count} download is currently in progress. What would you like to do?', '{count} downloads are currently in progress. What would you like to do?');

                // Show modal
                openModalWithFocus(closeConfirmationModal, closeConfirmTrayBtn || closeConfirmCancelBtn);

                // Animate entry
                const modalContent = closeConfirmationModal.querySelector('.modal-content');
                if (modalContent) {
                    modalContent.style.animation = 'none';
                    modalContent.offsetHeight; /* trigger reflow */
                    modalContent.style.animation = 'scaleIn 0.3s ease-out forwards';
                }
            }
        });

        // ACTION: Cancel & Exit
        if (closeConfirmExitBtn) {
            closeConfirmExitBtn.onclick = () => {
                if (window.electronAPI.sendCloseAction) {
                    window.electronAPI.sendCloseAction('exit');
                }
                closeModalWithFocusRestore(closeConfirmationModal);
            };
        }

        // ACTION: Minimize to Tray
        if (closeConfirmTrayBtn) {
            closeConfirmTrayBtn.onclick = () => {
                if (window.electronAPI.sendCloseAction) {
                    window.electronAPI.sendCloseAction('minimize-to-tray');
                }
                closeModalWithFocusRestore(closeConfirmationModal);
            };
        }

        // ACTION: Cancel (Go Back)
        if (closeConfirmCancelBtn) {
            closeConfirmCancelBtn.onclick = () => {
                if (window.electronAPI.sendCloseAction) {
                    window.electronAPI.sendCloseAction('cancel');
                }
                closeModalWithFocusRestore(closeConfirmationModal);
            };
        }

        // Close on outside click (treat as cancel)
        window.onclick = (event) => {
            if (event.target === closeConfirmationModal) {
                if (window.electronAPI.sendCloseAction) {
                    window.electronAPI.sendCloseAction('cancel');
                }
                closeModalWithFocusRestore(closeConfirmationModal);
            }
            // Existing window.onclick logic for other modals...
            const onboardingModal = document.getElementById('onboardingModal');
            if (event.target === onboardingModal) {
                if (window.openOnboarding) {
                    const closeModal = () => {
                        onboardingModal.style.display = 'none';
                        document.body.style.overflow = '';
                        localStorage.setItem('ytdTutorialCompleted', 'true');
                        flushSettingsToDisk();
                    };
                    closeModal();
                }
            }
            const settingsModal = document.getElementById('settingsModal');
            if (event.target === settingsModal) {
                closeModalWithFocusRestore(settingsModal);
            }
            const confirmationModal = document.getElementById('confirmationModal');
            if (event.target === confirmationModal) {
                closeModalWithFocusRestore(confirmationModal);
            }
        };
    }
});
