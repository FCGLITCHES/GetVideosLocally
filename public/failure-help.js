// What to tell someone when a download fails: one plain title, one short line
// and the one button that fixes it. Words a ten-year-old can follow.
//
// `cause` is the label from backend/services/failure-detail.js. When a message
// has none, the cause is read from its wording. `action` names what the button
// does; script.js runs it.
(function (root) {
    const CAUSE_GROUPS = {
        bot_check: ['bot_check'],
        site_check: ['captcha', 'cloudflare_challenge'],
        sign_in: ['login_required', 'http_401', 'http_403'],
        sign_in_expired: ['cookies_expired', 'cookies_invalid_file'],
        age: ['age_restricted'],
        members: ['members_only', 'payment_required'],
        private: ['private_video'],
        slow_down: ['rate_limited', 'circuit_open'],
        country: ['geo_blocked'],
        locked: ['drm_protected'],
        wrong_page: ['unsupported_url', 'playlist_empty'],
        bad_link: ['invalid_url'],
        no_video: ['no_media_found', 'only_images', 'photo_failed'],
        gone: ['video_removed', 'video_unavailable', 'http_404', 'http_410'],
        not_live_yet: ['live_not_started'],
        live_over: ['live_ended'],
        disk_full: ['disk_full'],
        folder: ['file_access_denied', 'folder_missing', 'bad_filename'],
        file_open: ['file_locked', 'rename_failed'],
        antivirus: ['antivirus_blocked', 'tool_blocked'],
        update_tools: ['tool_missing', 'tool_replaced', 'ffmpeg_missing', 'js_challenge', 'js_runtime_missing', 'impersonation_needed', 'stream_403', 'extract_failed', 'bad_json', 'no_formats', 'ytdlp_crash', 'tool_arguments'],
        quality: ['format_unavailable'],
        connection: ['dns_failed', 'offline', 'timed_out', 'tls_failed', 'connection_refused', 'connection_reset', 'incomplete_download', 'sponsorblock_unreachable', 'page_download_failed'],
        proxy: ['proxy_failed'],
        site_down: ['http_5xx']
    };
    const GROUP_BY_CAUSE = new Map(Object.entries(CAUSE_GROUPS).flatMap(([group, causes]) => causes.map((cause) => [cause, group])));

    // For messages without a cause: older saved failures and the app's own
    // advice texts (backend/services/error-classifier.js). First match wins.
    const WORDING = [
        ['bot_check', /youtube is blocking downloads from your network|confirm you.?re not a bot/i],
        ['sign_in_expired', /saved cookie session was rejected|imported cookies appear to be expired|cookies are no longer valid|cookies file is invalid|failed despite cookies/i],
        ['site_check', /not a bot|not a robot|captcha|anti-bot challenge/i],
        ['age', /age.?restricted|confirm your age/i],
        ['members', /members.only|subscriber.only/i],
        ['private', /\bprivate\b/i],
        ['update_tools', /stream protection|media stream was refused|unable to download video data: http error 403/i],
        ['locked', /\bdrm\b/i],
        ['country', /in your (?:country|region|location)|geo.?restrict|region.(?:locked|blocked)/i],
        ['slow_down', /\b429\b|too many requests|rate.?limit/i],
        ['sign_in', /requires? log.?in|log.?in required|sign in to confirm|authentication required|import cookies|http error 40[13]|403 forbidden/i],
        ['bad_link', /enter a valid http|not a valid url|invalid url/i],
        ['wrong_page', /unsupported (?:url|site|webpage)|no suitable extractor/i],
        ['no_video', /no video could be found|no media found|there is no video/i],
        ['gone', /video unavailable|has been removed|no longer available|http error 404/i],
        ['disk_full', /no space left|not enough space|disk (?:is )?full/i],
        ['quality', /requested format is not available/i],
        ['connection', /network error|timed out|timeout|connection reset|name resolution/i]
    ];

    const SIGN_IN_GROUPS = new Set(['bot_check', 'sign_in', 'sign_in_expired', 'age', 'members', 'private']);

    function causeGroup(cause, message) {
        const text = String(message || '');
        const known = GROUP_BY_CAUSE.get(cause);
        // YouTube asks the same question when a sign-in was sent and turned down.
        if (known === 'bot_check' && /session was rejected/i.test(text)) return 'sign_in_expired';
        if (known) return known;
        return WORDING.find(([, pattern]) => pattern.test(text))?.[0] || 'generic';
    }

    // site: its name ("YouTube"), or '' when unknown.
    function describe(cause, message, { site = '', t = (text, vars) => String(text).replace(/\{(\w+)\}/g, (all, name) => (vars && name in vars ? String(vars[name]) : all)) } = {}) {
        const group = causeGroup(cause, message);
        const name = site || t('The site');
        const show = { action: 'sign_in', actionLabel: t('Show me how to fix it') };
        const retry = { action: 'retry', actionLabel: t('Try again') };
        const open = { action: 'open_page', actionLabel: t('Open it in my browser') };
        const paste = { action: 'new_link', actionLabel: t('Paste another link') };
        const folder = { action: 'choose_folder', actionLabel: t('Choose another folder') };
        const texts = {
            bot_check: { title: t('{site} wants to know you are a real person', { site: name }), description: t('It is easy to fix, and you only do it once. We will show you each step.'), ...show },
            site_check: { title: t('{site} wants to check you are a person', { site: name }), description: t('Open the page, do the check, then close that window. We will try again for you.'), action: 'verify', actionLabel: t('Do the check') },
            sign_in: { title: t('{site} wants you to sign in first', { site: name }), description: t('It is easy to fix, and you only do it once. We will show you each step.'), ...show },
            sign_in_expired: { title: site ? t('Your {site} sign-in stopped working', { site }) : t('Your saved sign-in stopped working'), description: t('Sign in again in your browser and send it here. We will show you each step.'), ...show },
            age: { title: t('This video is for adults only'), description: t('{site} only shows it to a signed-in account that is old enough.', { site: name }), ...show },
            members: { title: t('This video is for members only'), description: t('Are you a member? Sign in with that account and we will get the video for you.'), ...show },
            private: { title: t('This video is private'), description: t('Only people the owner chose can watch it. If you are one of them, sign in with that account.'), ...show },
            slow_down: { title: t('{site} needs a short break', { site: name }), description: t('Wait about an hour. Trying over and over does not help.'), ...retry },
            country: { title: t('This video is blocked in your country'), description: t('The site does not show it where you are, so the app cannot get it either.'), ...open },
            locked: { title: t('This video is locked'), description: t('Sites like Netflix and Spotify lock what they play, so no app can save it.'), ...paste },
            wrong_page: { title: t('That link is not a video page'), description: t('Open the video itself, copy the link at the top of your browser, and paste it here.'), ...paste },
            bad_link: { title: t('That link is not complete'), description: t('Copy the whole link from the top of your browser and paste it here.'), ...paste },
            no_video: { title: t('There is no video on that page'), description: t('Check that the link opens a video and not a photo, a profile or a list.'), ...open },
            gone: { title: t('This video is gone'), description: t('It was deleted or hidden. If it still plays in your browser, try again.'), ...open },
            not_live_yet: { title: t('This live video has not started yet'), description: t('Come back when it is live, then try again.'), ...retry },
            live_over: { title: t('This live video has just ended'), description: t('The recording can take a while to appear. Try again later.'), ...retry },
            disk_full: { title: t('Your disk is full'), description: t('Delete some files, or save to a folder on another drive.'), ...folder },
            folder: { title: t('Windows did not let us save there'), description: t('Choose a folder that is yours, such as Downloads.'), ...folder },
            file_open: { title: t('Another program is using the file'), description: t('Close your video player, then try again.'), ...retry },
            antivirus: { title: t('Your antivirus stopped the download'), description: t('Allow GetVideosLocally in your antivirus, then try again.'), ...retry },
            update_tools: { title: t('{site} changed something', { site: name }), description: t('A quick update usually fixes it. We will update and then try again for you.'), action: 'update_tools', actionLabel: t('Update and try again') },
            quality: { title: t('This video does not come in that quality'), description: t('Choose another quality, then start it again.'), action: 'choose_quality', actionLabel: t('Choose another quality') },
            connection: { title: t('The connection dropped'), description: t('Check that your internet works, then try again.'), ...retry },
            proxy: { title: t('Your VPN or proxy got in the way'), description: t('Turn it off, then try again.'), ...retry },
            site_down: { title: t('{site} is having trouble right now', { site: name }), description: t('It is not you. Wait a few minutes, then try again.'), ...retry },
            generic: { title: t('That download did not work'), description: t('Try it once more. If it fails again, send us the problem and we will look at it.'), ...retry }
        };
        return { id: group, signIn: SIGN_IN_GROUPS.has(group), ...texts[group] };
    }

    // The full answer on our website. Its entries carry these group names, so a
    // new group needs an entry there too (src/content/help.js in the site).
    function helpUrl(group, lang = 'en') {
        const page = `https://getvideoslocally.com/help?lang=${encodeURIComponent(lang)}`;
        return group ? `${page}#${group.replace(/_/g, '-')}` : page;
    }

    const api = { CAUSE_GROUPS, SIGN_IN_GROUPS, causeGroup, describe, helpUrl };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.failureHelp = api;
})(typeof window === 'undefined' ? globalThis : window);
