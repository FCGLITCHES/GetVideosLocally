(function (root) {
    // Decides when the failure popup may open. Every failed download is counted,
    // but the popup opens once: more failures while it is open only raise the
    // number in it, so a failing playlist gives one popup and not fifty. Once
    // closed, the same cause stays quiet for a while and a new cause opens it.
    const QUIET_MS = 30 * 60 * 1000;

    function createFailurePopup({ now = Date.now, quietMs = QUIET_MS } = {}) {
        const closedAt = new Map();
        let open = false;
        let items = new Set();
        let kind = null;

        function quiet(someKind) {
            const closed = closedAt.get(someKind);
            return closed !== undefined && now() - closed < quietMs;
        }

        // A failure happened. Returns true when the popup should be on screen.
        // itemId: the failed download, so one that fails again on a retry still
        // counts once. None for an error before anything was downloading, such
        // as a link that could not be read.
        function note(nextKind, itemId = null) {
            if (!open) {
                if (quiet(nextKind)) return false;
                open = true;
                items = new Set();
            } else if (nextKind !== kind && quiet(nextKind)) {
                // A cause the user just closed must not take over the open popup.
                return false;
            }
            kind = nextKind;
            if (itemId) items.add(itemId);
            return true;
        }

        // dismissed: the user closed it. Closing because they retried or moved
        // on does not quiet the cause.
        function close({ dismissed = false } = {}) {
            if (open && dismissed) closedAt.set(kind, now());
            open = false;
        }

        // A failed download was retried or removed, so it no longer counts.
        function forget(itemId) {
            items.delete(itemId);
        }

        return {
            note, close, forget,
            get open() { return open; },
            get count() { return items.size; }
        };
    }

    if (typeof module === 'object' && module.exports) module.exports = { createFailurePopup };
    else root.createFailurePopup = createFailurePopup;
})(typeof window === 'undefined' ? globalThis : window);
