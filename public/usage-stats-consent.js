(function (root) {
    // Anonymous usage statistics: the on/off rules the window follows.
    //
    // Statistics are on by default. The only switch is in Settings.
    //
    // A new install is one that has never finished or skipped the setup guide
    // (no "ytdTutorialCompleted"). Its first step says, in small print, that
    // statistics are on and can be turned off in Settings. The backend stays
    // off (it records, stores and sends nothing) until that step is passed or
    // skipped.
    //
    // An install that got past the setup guide in 3.3.0 or earlier, when
    // statistics were off by default, has no "usageStatsDecided". It is
    // switched on once, and the "What's new" window says so in small print.
    // After that, whatever the user picks in Settings stays.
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
    function defaultUsageStats() {
        return true;
    }

    // True for an install updated from a version where statistics were off by
    // default, that has not been switched on by this rule yet.
    function needsSwitchOnAfterUpdate(storage, settings) {
        return !isNewInstall(storage) && settings?.usageStatsDecided !== true;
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

    // Sends the user's answers to the backend one at a time, in the order they
    // were given, so a quick on-then-off cannot arrive as off-then-on.
    //   post(next)            sends one answer; resolves true when the backend took it
    //   send(next, previous)  next/previous are what the window shows after and
    //                         before the answer. Resolves to null when nothing
    //                         needs undoing, or to the state to show again when
    //                         the newest answer failed: the last one the backend
    //                         took, or what was shown before the unsent answers.
    //   enqueue(work)         runs work (for example a status check) after the
    //                         answers sent before it
    //   revision()            changes with every answer, so a status read before
    //                         an answer can be recognised as out of date
    function createChoiceSender(post) {
        let queue = Promise.resolve();
        let revision = 0;
        let unsent = 0;
        let fallback = null;

        function enqueue(work) {
            const run = queue.then(work);
            queue = run.then(() => {}, () => {});
            return run;
        }

        function send(next, previous) {
            const mine = ++revision;
            if (unsent === 0) fallback = previous;
            unsent++;
            return enqueue(async () => {
                let ok = false;
                try {
                    ok = (await post(next)) === true;
                } catch (_) {
                    ok = false;
                }
                unsent--;
                if (ok) fallback = next;
                // A newer answer is waiting; it decides what the window shows.
                if (mine !== revision) return null;
                return ok ? null : fallback;
            });
        }

        return { enqueue, revision: () => revision, send };
    }

    const api = { createChoiceSender, defaultUsageStats, isChoicePending, isNewInstall, needsSwitchOnAfterUpdate, reconcileAction, withUsageStatsChoice };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.usageStatsConsent = api;
})(typeof window === 'undefined' ? globalThis : window);
