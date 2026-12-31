const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSupportPrompt } = require('../public/support-prompt');

const DAY_MS = 24 * 60 * 60 * 1000;

function storage() {
    const values = new Map();
    return { getItem: key => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, value) };
}

function clock(start = Date.UTC(2026, 0, 1)) {
    let current = start;
    const now = () => current;
    now.addDays = days => { current += days * DAY_MS; };
    return now;
}

function finish(prompt, times) {
    for (let i = 0; i < times; i += 1) prompt.recordCompleted();
}

// Shows the popup, then reports how many whole days pass before it is due again.
function daysUntilDueAgain(prompt, now) {
    prompt.markShown();
    for (let days = 0; days <= 400; days += 1) {
        if (prompt.due()) return days;
        now.addDays(1);
    }
    return Infinity;
}

test('the first ask waits for the third finished download', () => {
    const prompt = createSupportPrompt({ storage: storage(), now: clock() });
    assert.equal(prompt.due(), false);
    finish(prompt, 2);
    assert.equal(prompt.due(), false);
    finish(prompt, 1);
    assert.equal(prompt.due(), true);
});

test('each "Maybe later" makes the next wait longer, and it stops growing at a month', () => {
    const now = clock();
    const prompt = createSupportPrompt({ storage: storage(), now });
    finish(prompt, 3);
    const waits = [];
    for (let ask = 0; ask < 7; ask += 1) waits.push(daysUntilDueAgain(prompt, now));
    assert.deepEqual(waits, [3, 7, 14, 30, 30, 30, 30]);
});

test('heavy use does not bring it back before the wait is over', () => {
    const now = clock();
    const prompt = createSupportPrompt({ storage: storage(), now });
    finish(prompt, 3);
    prompt.markShown();
    finish(prompt, 500);
    now.addDays(2);
    assert.equal(prompt.due(), false);
    now.addDays(1);
    assert.equal(prompt.due(), true);
});

test('someone who used the donate button is left alone for half a year', () => {
    const now = clock();
    const prompt = createSupportPrompt({ storage: storage(), now });
    finish(prompt, 3);
    prompt.markShown();
    prompt.markDonated();
    finish(prompt, 100);
    now.addDays(179);
    assert.equal(prompt.due(), false);
    now.addDays(1);
    assert.equal(prompt.due(), true);
});

test('the half year starts when the donate button is used, not when the popup opened', () => {
    const now = clock();
    const prompt = createSupportPrompt({ storage: storage(), now });
    finish(prompt, 3);
    prompt.markShown();
    now.addDays(2);
    prompt.markDonated();
    now.addDays(179);
    assert.equal(prompt.due(), false);
    now.addDays(1);
    assert.equal(prompt.due(), true);
    // The next time it opens, the wait runs from that opening.
    prompt.markShown();
    now.addDays(179);
    assert.equal(prompt.due(), false);
    now.addDays(1);
    assert.equal(prompt.due(), true);
});

test('the count, the last ask and the number of asks survive a restart', () => {
    const saved = storage();
    const now = clock();
    const first = createSupportPrompt({ storage: saved, now });
    finish(first, 3);
    first.markShown();
    now.addDays(3);
    first.markShown();

    const restarted = createSupportPrompt({ storage: saved, now });
    assert.equal(restarted.completed, 3);
    now.addDays(6);
    assert.equal(restarted.due(), false, 'the second wait is a week, not three days');
    now.addDays(1);
    assert.equal(restarted.due(), true);
});

test('downloads already in the history are counted once, when counting starts', () => {
    const saved = storage();
    const first = createSupportPrompt({ storage: saved, now: clock(), knownCompleted: 42 });
    assert.equal(first.completed, 42);
    assert.equal(first.due(), true);
    finish(first, 1);

    // The history has grown by one as well: it must not be added a second time.
    const restarted = createSupportPrompt({ storage: saved, now: clock(), knownCompleted: 43 });
    assert.equal(restarted.completed, 43);
    assert.equal(createSupportPrompt({ storage: storage(), now: clock(), knownCompleted: NaN }).completed, 0);
});

test('a user who saw the popup in an earlier version is not asked again on updating', () => {
    const saved = storage();
    const now = clock();
    const prompt = createSupportPrompt({ storage: saved, now, legacyShown: true, knownCompleted: 9 });
    assert.equal(prompt.due(), false);
    now.addDays(2);
    assert.equal(prompt.due(), false);
    now.addDays(1);
    assert.equal(prompt.due(), true);

    // The carried-over wait is set once, not on every start.
    now.addDays(5);
    const restarted = createSupportPrompt({ storage: saved, now, legacyShown: true, knownCompleted: 9 });
    assert.equal(restarted.due(), true);
});

test('a saved state from before the growing wait counts as one ask', () => {
    const saved = storage();
    const now = clock();
    saved.setItem('gvl_supportPrompt', JSON.stringify({ completed: 12, shownAt: now(), completedAtShown: 12, donatedAt: null }));
    const prompt = createSupportPrompt({ storage: saved, now });
    assert.equal(prompt.completed, 12);
    now.addDays(2);
    assert.equal(prompt.due(), false);
    now.addDays(1);
    assert.equal(prompt.due(), true);
});

test('broken or unwritable storage does not throw and does not ask early', () => {
    const broken = { getItem: () => '{not json', setItem: () => { throw new Error('quota'); } };
    const prompt = createSupportPrompt({ storage: broken, now: clock() });
    assert.equal(prompt.due(), false);
    finish(prompt, 3);
    assert.equal(prompt.due(), true);
    prompt.markShown();
    assert.equal(prompt.due(), false);
});

test('the window asks only when idle, focused and with no other dialog open', () => {
    const root = path.join(__dirname, '..');
    const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
    const script = read('script.js');
    const html = read('index.html');

    assert.ok(
        html.indexOf('/public/support-prompt.js') > -1 && html.indexOf('/public/support-prompt.js') < html.indexOf('src="script.js"'),
        'the timing module loads before script.js'
    );

    const start = script.indexOf('function showSupportPopupIfEligible()');
    assert.ok(start > -1);
    const end = script.indexOf('\n    }\n', start);
    assert.ok(end > start);
    const body = script.slice(start, end);
    for (const guard of ['supportPopupDisabled === true', 'supportPrompt.due()', 'hasBusyDownloads()', 'document.hasFocus()', 'isAnotherModalOpen()']) {
        assert.ok(body.includes(guard), `missing guard: ${guard}`);
    }
    assert.ok(body.indexOf('supportPrompt.markShown()') > body.indexOf('isAnotherModalOpen()'), 'it is marked shown only when it opens');
    // A download still running, or a dialog that is open, only delays the popup.
    assert.match(body, /if \(hasBusyDownloads\(\) \|\| isAnotherModalOpen\(\)\) \{[^}]*setTimeout\(showSupportPopupIfEligible, SUPPORT_POPUP_RETRY_MS\);\s*return;/);
});

test('the popup shows the download count and offers only "Maybe later" as a way out', () => {
    const root = path.join(__dirname, '..');
    const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
    const script = read('script.js');
    const html = read('index.html');
    const start = html.indexOf('<div id="supportModal"');
    const popup = html.slice(start, html.indexOf('<div id="reportProblemModal"', start));

    for (const id of ['supportModalCount', 'supportModalLinuxStatus', 'supportModalDonateBtn', 'supportModalDismissBtn', 'closeSupportModalBtn']) {
        assert.ok(popup.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.equal(/Don't Show Again|supportModalNeverBtn/.test(popup), false, 'no "Don\'t show again" button');
    assert.equal(script.includes('supportModalNeverBtn'), false);
    assert.equal(script.includes('supportPopupDisabled = true'), false, 'nothing switches the popup off for good any more');
    assert.match(script, /supportModalCount\.textContent = t\.formatNumber\(supportPrompt\.completed\)/);
    // The count runs up when the popup opens, and stays still for people who asked for less motion.
    const countUp = script.slice(script.indexOf('function countUpSupportPopup()'), script.indexOf('function showSupportPopupIfEligible()'));
    assert.match(countUp, /prefers-reduced-motion: reduce[^\n]*return;/);
    assert.match(countUp, /Math\.round\(total \* eased\)/);
    // Names of systems are not sent to the translators.
    for (const name of ['Windows', 'Linux', 'macOS']) assert.ok(popup.includes(`<span data-i18n-skip>${name}</span>`));
});

test('the popup reports shown, donate and dismissed to the statistics service', () => {
    const now = clock();
    const prompt = createSupportPrompt({ storage: storage(), now });
    assert.equal(prompt.timesShown, 0);
    prompt.markShown();
    prompt.markShown();
    assert.equal(prompt.timesShown, 2);

    const root = path.join(__dirname, '..');
    const read = file => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
    const script = read('script.js');
    const routes = read('backend/routes/api-routes.js');
    const donationUrl = new URL(script.match(/const SUPPORT_DONATION_URL = '([^']+)'/)[1]);
    const footerUrl = new URL(read('index.html').match(/href="([^"]+)" target="_blank" class="support-btn"/)[1]);
    assert.equal(donationUrl.searchParams.get('client_reference_id'), 'gvl-app');
    assert.equal(footerUrl.href, donationUrl.href);
    assert.match(script, /window\.open\(SUPPORT_DONATION_URL, '_blank', 'noopener,noreferrer'\)/);
    assert.ok(routes.includes('app.post("/api/usage-stats/support-prompt"'), 'the local route exists');
    assert.match(script, /supportPrompt\.markShown\(\);\s*supportPopupOpen = true;\s*reportSupportPrompt\('shown', supportPrompt\);/);
    assert.match(script, /supportPrompt\.markDonated\(\);\s*reportSupportPrompt\('donate', supportPrompt\);\s*closeSupportPopup\(\{ donated: true \}\);/);
    // Closing any other way is a dismissal, and it is reported once.
    assert.match(script, /if \(supportPopupOpen && !donated\) reportSupportPrompt\('dismissed', supportPrompt\);\s*supportPopupOpen = false;/);
    // Only the action and two counts are sent to the local backend.
    const start = script.indexOf('function reportSupportPrompt(');
    const body = script.slice(start, script.indexOf('\n}\n', start));
    assert.match(body, /JSON\.stringify\(\{ action, completed: supportPrompt\.completed, timesShown: supportPrompt\.timesShown \}\)/);
});
