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

test('the first ask waits for the third finished download', () => {
    const prompt = createSupportPrompt({ storage: storage(), now: clock() });
    assert.equal(prompt.due(), false);
    finish(prompt, 2);
    assert.equal(prompt.due(), false);
    finish(prompt, 1);
    assert.equal(prompt.due(), true);
});

test('after it is shown, it needs both a month and ten more downloads', () => {
    const now = clock();
    const prompt = createSupportPrompt({ storage: storage(), now });
    finish(prompt, 3);
    prompt.markShown();
    assert.equal(prompt.due(), false);

    finish(prompt, 50);
    assert.equal(prompt.due(), false, 'heavy use alone does not bring it back');

    now.addDays(30);
    assert.equal(prompt.due(), true);

    prompt.markShown();
    now.addDays(90);
    assert.equal(prompt.due(), false, 'time alone does not bring it back');
    finish(prompt, 10);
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

test('the count and the last ask survive a restart', () => {
    const saved = storage();
    const now = clock();
    const first = createSupportPrompt({ storage: saved, now });
    finish(first, 3);
    first.markShown();

    const restarted = createSupportPrompt({ storage: saved, now });
    assert.equal(restarted.completed, 3);
    assert.equal(restarted.due(), false);
    finish(restarted, 10);
    now.addDays(30);
    assert.equal(restarted.due(), true);
});

test('a user who saw the popup in an earlier version is not asked again on updating', () => {
    const saved = storage();
    const now = clock();
    const prompt = createSupportPrompt({ storage: saved, now, legacyShown: true });
    finish(prompt, 9);
    assert.equal(prompt.due(), false);
    now.addDays(30);
    assert.equal(prompt.due(), false);
    finish(prompt, 1);
    assert.equal(prompt.due(), true);

    // The carried-over gap is set once, not on every start.
    now.addDays(5);
    const restarted = createSupportPrompt({ storage: saved, now, legacyShown: true });
    assert.equal(restarted.due(), true);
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
});
