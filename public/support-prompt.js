(function (root) {
    // Decides when the "Enjoying GetVideosLocally?" popup may appear. It waits until the
    // app has been useful a few times, then leaves a long gap before asking again.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const STORAGE_KEY = 'gvl_supportPrompt';
    const DEFAULT_RULES = {
        firstAfterDownloads: 3,   // finished downloads before the first ask
        againAfterDays: 30,       // gap after "Maybe later" or closing the popup
        againAfterDownloads: 10,  // and this many more finished downloads
        afterDonateDays: 180      // gap once the donate button has been used
    };

    const count = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    const time = value => (Number.isFinite(value) && value > 0 ? value : null);

    function createSupportPrompt({ storage, now = Date.now, legacyShown = false, rules = {} }) {
        const limits = { ...DEFAULT_RULES, ...rules };
        let saved = null;
        try { saved = JSON.parse(storage.getItem(STORAGE_KEY) || 'null'); } catch (_) { saved = null; }
        const hadState = Boolean(saved) && typeof saved === 'object';
        const state = {
            completed: count(saved?.completed),
            shownAt: time(saved?.shownAt),
            completedAtShown: count(saved?.completedAtShown),
            donatedAt: time(saved?.donatedAt)
        };

        const persist = () => {
            try { storage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {
                // No storage: the rules still hold for as long as the window stays open.
            }
        };

        // Earlier versions asked once per release. Someone who has already seen the popup
        // is not asked again straight after updating: their gap starts now.
        if (!hadState && legacyShown) {
            state.shownAt = now();
            persist();
        }

        function recordCompleted() {
            state.completed += 1;
            persist();
        }

        function due() {
            if (state.shownAt === null) return state.completed >= limits.firstAfterDownloads;
            const gapDays = state.donatedAt === null ? limits.againAfterDays : limits.afterDonateDays;
            const waitedLongEnough = now() - state.shownAt >= gapDays * DAY_MS;
            const usedEnoughSince = state.completed - state.completedAtShown >= limits.againAfterDownloads;
            return waitedLongEnough && usedEnoughSince;
        }

        function markShown() {
            state.shownAt = now();
            state.completedAtShown = state.completed;
            persist();
        }

        function markDonated() {
            state.donatedAt = now();
            persist();
        }

        return { recordCompleted, due, markShown, markDonated, get completed() { return state.completed; } };
    }

    if (typeof module === 'object' && module.exports) module.exports = { createSupportPrompt };
    else root.createSupportPrompt = createSupportPrompt;
})(typeof window === 'undefined' ? globalThis : window);
