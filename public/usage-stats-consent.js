(function (root) {
    // Anonymous usage statistics: the on/off rules the window follows.
    //
    // New installs start with statistics on. A new install is one that has
    // never finished or skipped the setup guide (no "ytdTutorialCompleted").
    // The setup guide's first step shows the toggle switched on, and the
    // backend stays off (it records, stores and sends nothing) until the user
    // passes or skips that step, or changes the toggle in Settings.
    //
    // Installs that got past the setup guide before statistics were on by
    // default keep what they had. Their stored "off" cannot tell "never chose"
    // apart from "chose off", so they are never switched on.
    const TUTORIAL_KEY = 'ytdTutorialCompleted';

    function isNewInstall(storage) {
        try {
            return !storage.getItem(TUTORIAL_KEY);
        } catch (_) {
            // Storage that cannot be read is treated as an existing install, so
            // nothing is switched on by accident.
            return false;
        }
    }

    // The value new settings start with.
    function defaultUsageStats(storage) {
        return isNewInstall(storage);
    }

    // True while a new install has not answered the setup guide's statistics
    // step yet. Until then the backend must stay off.
    function isChoicePending(storage, settings) {
        return isNewInstall(storage) && settings?.usageStatsDecided !== true;
    }

    // The settings after the user's answer, from the setup guide or Settings.
    // errorTelemetry is a legacy key that mirrors usageStats.
    function withUsageStatsChoice(settings, enabled) {
        const next = enabled === true;
        return { ...(settings || {}), usageStats: next, errorTelemetry: next, usageStatsDecided: true };
    }

    // What to do when the backend's state and this window's setting differ.
    // "Off" wins on both sides, except that a new install's default "on" is
    // not turned off while it waits for the setup guide.
    //   'none'            nothing to do
    //   'turn-server-off' the backend is on but the user's setting is off
    //   'turn-local-off'  the backend is off (for example its file was removed)
    function reconcileAction({ storage, settings, serverEnabled }) {
        const localEnabled = settings?.usageStats === true;
        if (serverEnabled === true && !localEnabled) return 'turn-server-off';
        if (serverEnabled !== true && localEnabled && !isChoicePending(storage, settings)) return 'turn-local-off';
        return 'none';
    }

    const api = { defaultUsageStats, isChoicePending, isNewInstall, reconcileAction, withUsageStatsChoice };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.usageStatsConsent = api;
})(typeof window === 'undefined' ? globalThis : window);
