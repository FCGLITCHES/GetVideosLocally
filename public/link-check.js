// Looks at a pasted link before anything is downloaded and spots the ones that
// cannot work, so people hear about it at the link box and not as an error.
(function (root) {
    // Services that lock what they play.
    const LOCKED = [
        [/(^|\.)netflix\.com$/, 'Netflix'],
        [/(^|\.)primevideo\.com$/, 'Prime Video'],
        [/(^|\.)disneyplus\.com$/, 'Disney+'],
        [/(^|\.)(?:hbomax|max)\.com$/, 'HBO Max'],
        [/(^|\.)hulu\.com$/, 'Hulu'],
        [/^open\.spotify\.com$/, 'Spotify'],
        [/^(?:tv|music)\.apple\.com$/, 'Apple'],
        [/(^|\.)paramountplus\.com$/, 'Paramount+'],
        [/(^|\.)peacocktv\.com$/, 'Peacock'],
        [/(^|\.)crunchyroll\.com$/, 'Crunchyroll']
    ];
    // Sites where the bare address, or one of these pages, is never one video.
    const LISTS = [
        [/(^|\.)youtube\.com$/, /^\/(?:results|feed)?(?:\/|$)/],
        [/(^|\.)tiktok\.com$/, /^\/(?:(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:foryou|following|explore|live)\/?)?$/i],
        [/(^|\.)instagram\.com$/, /^\/(?:explore|accounts|direct|reels)?\/?$/],
        [/(^|\.)facebook\.com$/, /^\/(?:home\.php|watch\/?|reel\/?)?$/],
        [/(^|\.)(?:x|twitter)\.com$/, /^\/(?:home|explore|notifications|messages)?\/?$/],
        [/(^|\.)reddit\.com$/, /^\/(?:hot|new|top|popular)?\/?$/],
        [/(^|\.)(?:twitch\.tv|vimeo\.com|pinterest\.com|dailymotion\.com)$/, /^\/$/]
    ];
    const ID = /^[\w-]{11}$/;

    // Takes the one link out of copied text ("Watch this! https://...") and adds
    // a missing https:// ("youtube.com/watch?v=..."). Anything else is unchanged.
    function tidyLink(text) {
        const value = String(text || '').trim();
        if (/^https?:\/\/[^\s<>"]+$/i.test(value)) return value;
        const links = value.match(/https?:\/\/[^\s<>"]+/gi) || [];
        if (links.length === 1) return links[0].replace(/[),.;!?'’]+$/, '');
        if (!links.length && /^(?:[\w-]+\.)+[a-z]{2,}\/\S+$/i.test(value)) return `https://${value}`;
        return value;
    }

    // null when the link looks fine, otherwise { id, site? }:
    //   locked      a service that locks its videos
    //   list        a home page or feed, with no one video on it
    //   incomplete  part of the link is missing
    function checkLink(text) {
        const value = String(text || '').trim();
        if (!/^https?:\/\//i.test(value) || /\s/.test(value)) return null;
        let parsed;
        try { parsed = new URL(value); } catch (_) { return { id: 'incomplete' }; }
        const host = parsed.hostname.toLowerCase();
        // A cut-off site name; a computer on the home network (http://nas/a.mp4) is fine.
        if (/^[^.[]+$/.test(host) && host !== 'localhost' && !parsed.port && !parsed.search && parsed.pathname === '/') return { id: 'incomplete' };
        const has = (name) => Boolean(parsed.searchParams.get(name));
        const locked = LOCKED.find(([pattern]) => pattern.test(host));
        if (locked) return { id: 'locked', site: locked[1] };
        if (/(^|\.)youtu\.be$/.test(host)) {
            return ID.test(parsed.pathname.split('/')[1] || '') || has('list') ? null : { id: 'incomplete' };
        }
        const youtube = /(^|\.)youtube\.com$/.test(host);
        if (youtube && /^\/watch\/?$/.test(parsed.pathname)) {
            return ID.test(parsed.searchParams.get('v') || '') || has('list') ? null : { id: 'incomplete' };
        }
        const shorts = youtube && /^\/(?:shorts|live)\/([^/]*)/.exec(parsed.pathname);
        if (shorts) return ID.test(shorts[1]) ? null : { id: 'incomplete' };
        // A video opened over a list keeps the list's path: /?v=..., /watch?v=...
        const hasVideo = ['v', 'video_id', 'story_fbid', 'clip', 'modal_id'].some(has);
        const list = LISTS.find(([pattern]) => pattern.test(host));
        return list && !hasVideo && list[1].test(parsed.pathname) ? { id: 'list' } : null;
    }

    // What sites add to a link for counting visits; the rest may name the video.
    const TRACKING = /^(?:utm_|ig_|_)|^(?:si|t|q|feature|igshid?|fbclid|gclid|mibextid|is_from_webapp|sender_\w+|web_id|ref|ref_\w+|share_\w+|s)$/i;

    // The same video, however its link is written (youtu.be, extra parameters).
    function sameVideo(a, b) {
        const key = (value) => {
            try {
                const parsed = new URL(value);
                const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|music)\./, '');
                const id = host === 'youtu.be' ? parsed.pathname.slice(1, 12)
                    : host === 'youtube.com' ? parsed.searchParams.get('v') || /^\/(?:shorts|live)\/([\w-]{11})/.exec(parsed.pathname)?.[1] : '';
                if (id) return `youtube:${id}`;
                const rest = [...parsed.searchParams].filter(([name]) => !TRACKING.test(name)).map((pair) => pair.join('=')).sort();
                return [`${host}${parsed.pathname.replace(/\/+$/, '')}`, ...rest].join('&');
            } catch (_) {
                return null;
            }
        };
        return key(a) !== null && key(a) === key(b);
    }

    const api = { checkLink, sameVideo, tidyLink };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.linkCheck = api;
})(typeof window === 'undefined' ? globalThis : window);
