// Several links can be pasted into the URL field at once. These helpers split
// that text into separate links and decide how each one is queued.
(function (root) {
    const LINK_PATTERN = /^https?:\/\/.+/i;

    function linkTokens(text) {
        return String(text || '').split(/\s+/)
            .map((part) => part.replace(/[,;]+$/, ''))
            .filter((candidate) => LINK_PATTERN.test(candidate));
    }

    // Links separated by spaces or line breaks, in the order given, without repeats.
    function extractDownloadUrls(text) {
        return [...new Set(linkTokens(text))];
    }

    // True when the text holds more than one link, even if some are repeats.
    function hasSeveralLinks(text) {
        return linkTokens(text).length > 1;
    }

    // A single-line field drops line breaks, which would glue pasted links
    // together, so several links are kept apart with spaces. Repeats collapse
    // into one, so the same link pasted twice leaves a single link.
    function normalizeUrlFieldText(text) {
        return hasSeveralLinks(text) ? extractDownloadUrls(text).join(' ') : String(text || '').trim();
    }

    // What the field holds after `pasted` replaces the selection, or null when
    // the result is not several links and the normal paste should run.
    function mergePastedLinks(current, pasted, selectionStart, selectionEnd) {
        const value = String(current || '');
        const start = Number.isInteger(selectionStart) ? selectionStart : value.length;
        const end = Number.isInteger(selectionEnd) ? Math.max(selectionEnd, start) : start;
        const combined = `${value.slice(0, start)} ${pasted} ${value.slice(end)}`;
        return hasSeveralLinks(combined) ? normalizeUrlFieldText(combined) : null;
    }

    // In a batch nobody picks playlist items by hand: a link to a whole playlist
    // or channel downloads in full, and a video link that only carries a list=
    // parameter downloads that one video.
    function batchPlaylistAction(url) {
        let parsed;
        try { parsed = new URL(url); } catch (_) { return 'single'; }
        const isVideoLink = parsed.searchParams.has('v')
            || /(^|\.)youtu\.be$/i.test(parsed.hostname)
            || /^\/shorts\//.test(parsed.pathname);
        if (isVideoLink) return 'single';
        if (parsed.searchParams.has('list')) return 'full';
        return /\/playlist(?:\/|$)|\/videos\/?$|\/channel\/|\/user\//.test(parsed.pathname) ? 'full' : 'single';
    }

    // A link sent from the browser. A video that is also in a playlist
    // (watch?v=...&list=...) downloads just that video, unless the person chose
    // whole playlists in Settings. Mixes YouTube makes on its own (list=RD...)
    // are endless radio lists, not playlists, so they never count.
    function browserPlaylistAction(url, preference) {
        const action = batchPlaylistAction(url);
        if (action !== 'single' || preference !== 'full') return action;
        try {
            const list = new URL(url).searchParams.get('list') || '';
            return list && !/^RD/.test(list) ? 'full' : 'single';
        } catch (_) {
            return 'single';
        }
    }

    // A link sent from the browser joins the links already in the field, so
    // several can be collected and started together with one Start. Text
    // without a link is replaced.
    function withBrowserLink(fieldText, url) {
        const waiting = extractDownloadUrls(fieldText);
        return waiting.includes(url) ? waiting : [...waiting, url];
    }

    // The field once a batch has been sent: the links that started are taken
    // out and anything added meanwhile (a link from the browser) stays. Null
    // when the field holds none of them, so it is left as it is.
    function withoutStartedLinks(fieldText, started) {
        const done = new Set(started);
        const links = extractDownloadUrls(fieldText);
        if (!links.some((link) => done.has(link))) return null;
        return links.filter((link) => !done.has(link)).join(' ');
    }

    // YouTube pages that only list videos: the home page, search results and
    // feeds. Sent from the browser, they would download a whole feed, so the
    // app asks for the video itself instead.
    function isYouTubeListingPage(url) {
        let parsed;
        try { parsed = new URL(url); } catch (_) { return false; }
        if (!/(^|\.)youtube\.com$/i.test(parsed.hostname) || parsed.searchParams.has('v')) return false;
        return /^\/?$|^\/results\/?$|^\/feed(\/|$)/i.test(parsed.pathname);
    }

    const api = { extractDownloadUrls, hasSeveralLinks, normalizeUrlFieldText, mergePastedLinks, batchPlaylistAction, browserPlaylistAction, isYouTubeListingPage, withBrowserLink, withoutStartedLinks };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.downloadLinks = api;
})(typeof window === 'undefined' ? globalThis : window);
