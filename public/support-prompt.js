(function (root) {
    // Decides when the support popup may appear. It waits until the app has been useful
    // a few times. Each "Maybe later" makes the next wait longer, up to a month, so in
    // the long run nobody is asked more than once a month.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const STORAGE_KEY = 'gvl_supportPrompt';
    const DEFAULT_RULES = {
        firstAfterDownloads: 3,         // finished downloads before the first ask
        laterGapsDays: [3, 7, 14, 30],  // wait after the 1st, 2nd, 3rd ask; the last one repeats
        afterDonateDays: 180            // wait once the donate button has been used
    };

    const count = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
    const time = value => (Number.isFinite(value) && value > 0 ? value : null);

    // knownCompleted: finished downloads already in the history when counting starts,
    // so the number shown to someone who has used the app for a while is not zero.
    function createSupportPrompt({ storage, now = Date.now, legacyShown = false, knownCompleted = 0, rules = {} }) {
        const limits = { ...DEFAULT_RULES, ...rules };
        let saved = null;
        try { saved = JSON.parse(storage.getItem(STORAGE_KEY) || 'null'); } catch (_) { saved = null; }
        const hadState = Boolean(saved) && typeof saved === 'object';
        const shownAt = time(saved?.shownAt);
        const state = {
            completed: hadState ? count(saved.completed) : count(knownCompleted),
            shownAt,
            timesShown: shownAt === null ? 0 : Math.max(1, count(saved?.timesShown)),
            donatedAt: time(saved?.donatedAt)
        };

        const persist = () => {
            try { storage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {
                // No storage: the rules still hold for as long as the window stays open.
            }
        };

        if (!hadState) {
            // Earlier versions asked once per release. Someone who has already seen the
            // popup is not asked again straight after updating: it counts as one ask.
            if (legacyShown) {
                state.shownAt = now();
                state.timesShown = 1;
            }
            if (legacyShown || state.completed > 0) persist();
        }

        function recordCompleted() {
            state.completed += 1;
            persist();
        }

        function gapDays() {
            if (state.donatedAt !== null) return limits.afterDonateDays;
            const gaps = limits.laterGapsDays;
            return gaps[Math.min(state.timesShown, gaps.length) - 1];
        }

        function due() {
            if (state.shownAt === null) return state.completed >= limits.firstAfterDownloads;
            // The wait after a donation starts when the donate button was used, which can
            // be some time after the popup opened.
            const since = state.donatedAt === null ? state.shownAt : Math.max(state.shownAt, state.donatedAt);
            return now() - since >= gapDays() * DAY_MS;
        }

        function markShown() {
            state.shownAt = now();
            state.timesShown += 1;
            persist();
        }

        function markDonated() {
            state.donatedAt = now();
            persist();
        }

        return {
            recordCompleted, due, markShown, markDonated,
            get completed() { return state.completed; },
            get timesShown() { return state.timesShown; }
        };
    }

    if (typeof module === 'object' && module.exports) module.exports = { createSupportPrompt };
    else root.createSupportPrompt = createSupportPrompt;
})(typeof window === 'undefined' ? globalThis : window);
