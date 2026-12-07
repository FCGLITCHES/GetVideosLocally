// Several links can be pasted into the URL field at once. These helpers split
// that text into separate links and decide how each one is queued.
(function (root) {
    const LINK_PATTERN = /^https?:\/\/.+/i;

    // Links separated by spaces or line breaks, in the order given, without repeats.
    function extractDownloadUrls(text) {
        const seen = new Set();
        const urls = [];
        for (const part of String(text || '').split(/\s+/)) {
            const candidate = part.replace(/[,;]+$/, '');
            if (!LINK_PATTERN.test(candidate) || seen.has(candidate)) continue;
            seen.add(candidate);
            urls.push(candidate);
        }
        return urls;
    }

    // A single-line field drops line breaks, which would glue pasted links
    // together, so several links are kept apart with spaces.
    function normalizeUrlFieldText(text) {
        const urls = extractDownloadUrls(text);
        return urls.length > 1 ? urls.join(' ') : String(text || '').trim();
    }

    // What the field holds after `pasted` replaces the selection, or null when
    // the result is not several links and the normal paste should run.
    function mergePastedLinks(current, pasted, selectionStart, selectionEnd) {
        const value = String(current || '');
        const start = Number.isInteger(selectionStart) ? selectionStart : value.length;
        const end = Number.isInteger(selectionEnd) ? Math.max(selectionEnd, start) : start;
        const combined = `${value.slice(0, start)} ${pasted} ${value.slice(end)}`;
        return extractDownloadUrls(combined).length > 1 ? normalizeUrlFieldText(combined) : null;
    }

    // In a batch nobody picks playlist items by hand: a link to a whole playlist
    // or channel downloads in full, and a video link that only carries a list=
    // parameter downloads that one video.
    function batchPlaylistAction(url) {
        let parsed;
        try { parsed = new URL(url); } catch (_) { return 'single'; }
        if (parsed.searchParams.has('v')) return 'single';
        if (parsed.searchParams.has('list')) return 'full';
        return /\/playlist(?:\/|$)|\/videos\/?$|\/channel\/|\/user\//.test(parsed.pathname) ? 'full' : 'single';
    }

    const api = { extractDownloadUrls, normalizeUrlFieldText, mergePastedLinks, batchPlaylistAction };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.downloadLinks = api;
})(typeof window === 'undefined' ? globalThis : window);
