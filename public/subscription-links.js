// Which links can be followed, and the address a followed link is checked at.
// Shared by the window (to offer "Follow") and the server (to store the link).
(function (root) {
    const YOUTUBE_HOST = /^(?:www\.|m\.|music\.)?youtube\.com$/i;
    // Channel tabs that hold uploads. Any other tab (Home, Playlists, About...)
    // or the bare channel address follows the Videos tab.
    const UPLOAD_TABS = new Set(['videos', 'shorts', 'streams']);
    const COLLECTION_PATH = /\/playlist(?:\/|$)|\/videos\/?$|\/channel\/|\/user\/|\/c\/|\/@/i;

    function parseLink(text) {
        try {
            const parsed = new URL(String(text || '').trim());
            return /^https?:$/.test(parsed.protocol) ? parsed : null;
        } catch {
            return null;
        }
    }

    function youtubeTarget(parsed) {
        const list = parsed.searchParams.get('list');
        if (list) {
            // Mixes ("RD...") are made up on the fly for each viewer and never end.
            if (!/^[\w-]+$/.test(list) || /^RD/.test(list)) return null;
            return { url: `https://www.youtube.com/playlist?list=${list}`, kind: 'playlist', site: 'youtube', tab: null };
        }
        const parts = parsed.pathname.split('/').filter(Boolean);
        let base = null;
        let rest = [];
        if (parts[0] && parts[0].startsWith('@') && parts[0].length > 1) {
            base = parts.slice(0, 1);
            rest = parts.slice(1);
        } else if (['channel', 'c', 'user'].includes((parts[0] || '').toLowerCase()) && parts[1]) {
            base = [parts[0].toLowerCase(), parts[1]];
            rest = parts.slice(2);
        }
        if (!base) return null;
        const requested = (rest[0] || '').toLowerCase();
        const tab = UPLOAD_TABS.has(requested) ? requested : 'videos';
        return { url: `https://www.youtube.com/${base.join('/')}/${tab}`, kind: 'channel', site: 'youtube', tab };
    }

    // { url, kind: 'channel' | 'playlist', site, tab } for a link that can be
    // followed, or null. Links to other sites are checked by the server, which
    // asks yt-dlp whether they hold several videos.
    function followTarget(text) {
        const parsed = parseLink(text);
        if (!parsed) return null;
        parsed.hash = '';
        const host = parsed.hostname.toLowerCase();
        if (YOUTUBE_HOST.test(host)) return youtubeTarget(parsed);
        if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
            return parsed.searchParams.get('list') ? youtubeTarget(parsed) : null;
        }
        return { url: parsed.href, kind: 'playlist', site: null, tab: null };
    }

    // True when the window should offer "Follow" for this link.
    function canFollow(text) {
        const target = followTarget(text);
        if (!target) return false;
        if (target.site === 'youtube') return true;
        const parsed = parseLink(text);
        return parsed.searchParams.has('list') || COLLECTION_PATH.test(parsed.pathname);
    }

    // "2 hours ago" in the app's language, from the browser's own wording.
    function timeAgo(thenMs, nowMs, lang, t) {
        const seconds = Math.round((thenMs - nowMs) / 1000);
        if (seconds > -60) return t('just now');
        const units = [['day', 86400], ['hour', 3600], ['minute', 60]];
        const [unit, size] = units.find(([, length]) => -seconds >= length);
        try {
            return new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'long' }).format(Math.round(seconds / size), unit);
        } catch {
            return new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'long' }).format(Math.round(seconds / size), unit);
        }
    }

    // The line under a followed channel's name, such as
    // "Checked 2 hours ago · 3 new". t is the window's translator.
    function followStatusText(subscription, nowMs, t) {
        if (subscription.checking) return t('Checking for new videos…');
        if (subscription.paused) return t('Paused');
        const checkedAt = Date.parse(subscription.lastCheckedAt || '');
        if (!Number.isFinite(checkedAt)) return t('Not checked yet');
        const when = timeAgo(checkedAt, nowMs, t.lang || 'en', t);
        const result = subscription.lastResult || {};
        if (result.ok === false) return t('Could not check {time}. Trying again later.', { time: when });
        const found = Number(result.newCount) > 0
            ? t.plural(Number(result.newCount), '{count} new', '{count} new')
            : t('Nothing new');
        return `${t('Checked {time}', { time: when })} · ${found}`;
    }

    // What the coloured dot beside the status line shows.
    function followState(subscription) {
        if (subscription.checking) return 'checking';
        if (subscription.paused) return 'paused';
        if (subscription.lastResult?.ok === false) return 'failed';
        return Number(subscription.lastResult?.newCount) > 0 ? 'new' : 'ok';
    }

    const AUDIO_FORMATS = new Set(['mp3', 'wav', 'm4a', 'opus', 'flac']);
    const VIDEO_QUALITY_NAMES = { 4320: '8K', 2160: '4K', 1440: '2K' };

    // The small tags under a followed channel's name: the format and quality
    // its videos download in, how often it is checked and how many videos it
    // has downloaded so far.
    function followTags(subscription, t) {
        const tags = [];
        const format = String(subscription.format || '').toLowerCase();
        if (format) tags.push({ kind: 'format', text: format.toUpperCase() });
        const quality = String(subscription.quality || '');
        if (quality === 'highest') {
            tags.push({ kind: 'quality', text: t('Best') });
        } else if (/^\d+$/.test(quality)) {
            tags.push({ kind: 'quality', text: AUDIO_FORMATS.has(format) ? `${quality} kbps` : VIDEO_QUALITY_NAMES[quality] || `${quality}p` });
        }
        const every = {
            1: t('Every hour'),
            3: t('Every 3 hours'),
            6: t('Every 6 hours'),
            12: t('Every 12 hours'),
            24: t('Once a day')
        }[subscription.checkEveryHours];
        if (every) tags.push({ kind: 'schedule', text: every });
        const total = Number(subscription.totalQueued) || 0;
        if (total > 0) tags.push({ kind: 'total', text: t('Downloaded: {count}', { count: total }) });
        return tags;
    }

    // "YouTube", or the site's address without "www.".
    function followSiteName(subscription) {
        if (subscription.site === 'youtube') return 'YouTube';
        const parsed = parseLink(subscription.url);
        return parsed ? parsed.hostname.replace(/^www\./i, '') : '';
    }

    const api = { followTarget, canFollow, followStatusText, followSiteName, followState, followTags, timeAgo };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.subscriptionLinks = api;
})(typeof window === 'undefined' ? globalThis : window);
