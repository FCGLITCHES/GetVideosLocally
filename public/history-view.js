// Filtering, sorting and playlist grouping for the History tab.
// Kept free of the DOM so the same code runs in the window and in the tests.
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.gvlHistoryView = api;
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const UNIT_STEPS = {
        b: 0, byte: 0, bytes: 0,
        k: 1, kb: 1, kib: 1,
        m: 2, mb: 2, mib: 2,
        g: 3, gb: 3, gib: 3,
        t: 4, tb: 4, tib: 4
    };
    const UNIT_NAMES = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

    // History stores sizes as text such as "884.6 MB" or "1.12 GB". Comparing
    // the leading number alone would put 884.6 MB above 1.12 GB.
    function sizeToBytes(size) {
        if (typeof size === 'number') {
            return Number.isFinite(size) && size > 0 ? size : 0;
        }
        if (typeof size !== 'string') return 0;
        const match = size.trim().replace(',', '.').match(/^(\d+(?:\.\d+)?)\s*([a-z]+)?/i);
        if (!match) return 0;
        const amount = parseFloat(match[1]);
        if (!Number.isFinite(amount)) return 0;
        const step = UNIT_STEPS[(match[2] || 'b').toLowerCase()];
        if (step === undefined) return 0;
        return amount * Math.pow(1024, step);
    }

    // Same wording as the sizes the backend writes ("1.12 GB").
    function formatBytes(bytes) {
        if (!Number.isFinite(bytes) || bytes <= 0) return '';
        const step = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNIT_NAMES.length - 1);
        return `${parseFloat((bytes / Math.pow(1024, step)).toFixed(2))} ${UNIT_NAMES[step]}`;
    }

    function timeOf(item) {
        const time = new Date(item && item.mtime).getTime();
        return Number.isNaN(time) ? 0 : time;
    }

    function nameOf(item) {
        return String((item && item.name) || '');
    }

    const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

    const COMPARERS = {
        newest: (a, b) => b.time - a.time,
        oldest: (a, b) => a.time - b.time,
        name: (a, b) => nameOrder.compare(a.name, b.name) || b.time - a.time,
        size: (a, b) => b.bytes - a.bytes || b.time - a.time
    };

    function ordered(entries, sort) {
        const compare = COMPARERS[sort];
        if (!compare) return entries.map(entry => entry.item);
        // Array.prototype.sort is stable, so equal entries keep their order.
        return entries.slice().sort(compare).map(entry => entry.item);
    }

    function cutoffFor(filter, now) {
        const cutoff = new Date(now.getTime());
        switch (filter) {
            case 'today':
                cutoff.setHours(0, 0, 0, 0);
                return cutoff;
            case 'week':
                cutoff.setDate(cutoff.getDate() - 7);
                return cutoff;
            case 'month':
                cutoff.setDate(cutoff.getDate() - 30);
                return cutoff;
            default:
                return null;
        }
    }

    function filterByTime(items, filter, now) {
        const cutoff = cutoffFor(filter, now || new Date());
        if (!cutoff) return items;
        const earliest = cutoff.getTime();
        return items.filter(item => {
            const time = new Date(item && item.mtime).getTime();
            return !Number.isNaN(time) && time >= earliest;
        });
    }

    function sortItems(items, sort) {
        return ordered(items.map(item => ({
            item,
            time: timeOf(item),
            name: nameOf(item),
            bytes: sizeToBytes(item && item.size)
        })), sort);
    }

    // Splits sorted items into playlist folders and single videos. A folder is
    // placed by its own title, total size and dates, not by whichever of its
    // videos happened to come first.
    function groupPlaylists(sortedItems, sort, fallbackName) {
        const groups = new Map();
        const singles = [];

        for (const item of sortedItems) {
            if (!(item && item.isPlaylistItem && item.playlistId)) {
                singles.push(item);
                continue;
            }
            let group = groups.get(item.playlistId);
            if (!group) {
                group = {
                    isFolder: true,
                    name: '',
                    playlistId: item.playlistId,
                    folder: item.folder,
                    mtime: item.mtime,
                    videos: [],
                    newest: -Infinity,
                    oldest: Infinity,
                    bytes: 0
                };
                groups.set(item.playlistId, group);
            }
            if (!group.name && item.playlistTitle) group.name = item.playlistTitle;
            group.videos.push(item);
            group.bytes += sizeToBytes(item.size);
            const time = timeOf(item);
            if (time > group.newest) {
                group.newest = time;
                group.mtime = item.mtime;
            }
            if (time < group.oldest) group.oldest = time;
        }

        const entries = Array.from(groups.values()).map(group => {
            const name = group.name || fallbackName || '';
            return {
                item: {
                    isFolder: true,
                    name,
                    playlistId: group.playlistId,
                    folder: group.folder,
                    mtime: group.mtime,
                    size: formatBytes(group.bytes),
                    videos: group.videos
                },
                // "Oldest first" places a playlist by its earliest video.
                time: sort === 'oldest' ? group.oldest : group.newest,
                name,
                bytes: group.bytes
            };
        });

        return { folders: ordered(entries, sort), singles };
    }

    return { sizeToBytes, formatBytes, filterByTime, sortItems, groupPlaylists };
});
