const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createChoiceSender,
  defaultUsageStats,
  isChoicePending,
  needsSwitchOnAfterUpdate,
  reconcileAction,
  withUsageStatsChoice,
} = require("../public/usage-stats-consent");
const { createUsageTelemetry, STATE_FILE_NAME } = require("../backend/services/usage-telemetry");

const projectRoot = path.join(__dirname, "..");
const rendererSource = fs.readFileSync(path.join(projectRoot, "script.js"), "utf8");
const indexHtml = fs.readFileSync(path.join(projectRoot, "index.html"), "utf8");
const onboardingSource = rendererSource.slice(
  rendererSource.indexOf("function initOnboarding()"),
  rendererSource.indexOf("// Ensure default download folder"),
);

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

const NEW_INSTALL = () => memoryStorage();
const EXISTING_INSTALL = () => memoryStorage({ ytdTutorialCompleted: "true" });

test("statistics start on by default", () => {
  assert.equal(defaultUsageStats(), true);
});

test("an install updated from 3.3.0 or earlier is switched on once", () => {
  // Updated from a version where statistics were off by default.
  assert.equal(needsSwitchOnAfterUpdate(EXISTING_INSTALL(), { usageStats: false }), true);
  assert.equal(needsSwitchOnAfterUpdate(EXISTING_INSTALL(), { usageStats: true }), true);
  // Once switched on, a later "off" from Settings stays.
  const switched = withUsageStatsChoice({ usageStats: false }, true);
  assert.equal(needsSwitchOnAfterUpdate(EXISTING_INSTALL(), switched), false);
  assert.equal(needsSwitchOnAfterUpdate(EXISTING_INSTALL(), withUsageStatsChoice(switched, false)), false);
  // A new install is handled by the setup guide instead.
  assert.equal(needsSwitchOnAfterUpdate(NEW_INSTALL(), { usageStats: true }), false);
  // Storage that cannot be read counts as an existing install.
  const broken = { getItem() { throw new Error("blocked"); } };
  assert.equal(needsSwitchOnAfterUpdate(broken, {}), true);
});

test("a new install waits for the setup guide; an existing install never does", () => {
  assert.equal(isChoicePending(NEW_INSTALL(), { usageStats: true }), true);
  assert.equal(isChoicePending(NEW_INSTALL(), { usageStats: true, usageStatsDecided: true }), false);
  assert.equal(isChoicePending(EXISTING_INSTALL(), { usageStats: false }), false);
});

test("an answer is recorded with the legacy mirror key", () => {
  const settings = { language: "de", usageStats: true };
  assert.deepEqual(withUsageStatsChoice(settings, false), {
    language: "de",
    usageStats: false,
    errorTelemetry: false,
    usageStatsDecided: true,
  });
  assert.equal(withUsageStatsChoice(undefined, true).usageStats, true);
  assert.equal(withUsageStatsChoice({}, "yes").usageStats, false);
  assert.equal(settings.usageStats, true, "the input is not changed");
});

test("off wins when the window and backend disagree, except while the setup guide is pending", () => {
  // New install before the setup guide: the default "on" is kept, the backend stays off.
  assert.equal(reconcileAction({ storage: NEW_INSTALL(), settings: { usageStats: true }, serverEnabled: false }), "none");
  // After the answer, a backend that lost its state turns the window off too.
  assert.equal(
    reconcileAction({ storage: NEW_INSTALL(), settings: { usageStats: true, usageStatsDecided: true }, serverEnabled: false }),
    "turn-local-off",
  );
  assert.equal(reconcileAction({ storage: EXISTING_INSTALL(), settings: { usageStats: true }, serverEnabled: false }), "turn-local-off");
  // A backend that is on while the user's setting is off is always turned off.
  assert.equal(reconcileAction({ storage: NEW_INSTALL(), settings: { usageStats: false }, serverEnabled: true }), "turn-server-off");
  assert.equal(reconcileAction({ storage: EXISTING_INSTALL(), settings: { usageStats: false }, serverEnabled: true }), "turn-server-off");
  // A stored "off" with a backend that is off needs nothing from reconcile.
  assert.equal(reconcileAction({ storage: EXISTING_INSTALL(), settings: { usageStats: false }, serverEnabled: false }), "none");
});

test("settings defaults and the reconcile step use the shared rules", () => {
  assert.match(rendererSource, /usageStats: window\.usageStatsConsent\.defaultUsageStats\(\)/);
  // The one-time switch-on runs before reconcile, so reconcile waits for it.
  assert.match(rendererSource, /switchOnUsageStatsAfterUpdate\(\);\s*void reconcileUsageStats\(\);/);
  assert.match(rendererSource, /window\.usageStatsConsent\.reconcileAction\(/);
  assert.doesNotMatch(rendererSource, /usageStats: false, \/\/ Opt-in/);
  const consentScript = indexHtml.indexOf('src="/public/usage-stats-consent.js"');
  assert.ok(consentScript > -1 && consentScript < indexHtml.indexOf('src="script.js"'));
});

test("the setup guide's first step has small print and no statistics switch", () => {
  const welcome = onboardingSource.slice(
    onboardingSource.indexOf("function renderWelcome()"),
    onboardingSource.indexOf("function renderLocation()"),
  );
  assert.doesNotMatch(welcome, /type="checkbox"/);
  assert.doesNotMatch(onboardingSource, /onboardingUsageStats/);
  assert.match(welcome, /\$\{onboardingState\.usageStats \? `<p class="setup-fine-print">\$\{escapeOnboardingText\(usageStatsFinePrint\(\)\)\}<\/p>` : ''\}/);
  assert.match(rendererSource, /never file names or links\. Your IP address is not stored\. You can turn this off in Settings\./);
  assert.match(onboardingSource, /usageStats: userSettings\?\.usageStats === true/);
  // The switch is in Settings.
  assert.match(indexHtml, /<input type="checkbox" id="usageStats" name="usageStats">/);
});

test("the What's new window shows the small print while statistics are on", () => {
  assert.match(rendererSource, /\$\{userSettings\?\.usageStats === true \? `<p class="update-fine-print">\$\{escapeHtml\(usageStatsFinePrint\(\)\)\}<\/p>` : ''\}/);
});

test("the backend is told only after the first step is passed, skipped or closed", () => {
  // Every call that turns the backend on goes through one of these paths.
  const serverCalls = rendererSource.match(/setUsageStatsOnServer\(/g) || [];
  assert.equal(serverCalls.length, 3, "the definition, the ordered sender and reconcile (off only)");
  assert.match(rendererSource, /createChoiceSender\(\s*snapshot => setUsageStatsOnServer\(snapshot\.usageStats\)/);
  assert.match(rendererSource, /if \(newUsageStats !== oldUsageStats\) \{\s*void sendUsageStatsChoice\(previousUsageStats\);/);
  assert.match(rendererSource, /if \(action === 'turn-server-off'\) \{\s*await usageStatsSender\.enqueue\(\(\) => setUsageStatsOnServer\(false\)\);/);
  // A status read is dropped when the user answered while it was on its way.
  assert.match(rendererSource, /if \(!status \|\| usageStatsSender\.revision\(\) !== revision\) return;/);

  assert.match(onboardingSource, /if \(index === 0\) commitUsageStatsChoice\(\);/);
  const closeModal = onboardingSource.slice(onboardingSource.indexOf("function closeModal()"));
  const commit = closeModal.indexOf("commitUsageStatsChoice();");
  const done = closeModal.indexOf("localStorage.setItem('ytdTutorialCompleted', 'true');");
  assert.ok(commit > -1 && commit < done, "the answer is sent before the guide is marked as done");
  assert.match(onboardingSource, /function openModal\(\) \{\s*onboardingState\.usageStats = userSettings\?\.usageStats === true;/);
});

test("switching statistics off in the setup guide means nothing is ever recorded or sent", async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-usage-consent-"));
  const calls = [];
  const backend = createUsageTelemetry({
    userDataPath,
    appVersion: "3.2.15",
    env: { GVL_APP_PACKAGED: "1" },
    fetchImpl: async (url, options) => { calls.push({ url, options }); return { ok: true, status: 204 }; },
    timers: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {} },
    system: { os: "windows", os_version: "11", arch: "x64", locale: "en" },
    channel: "installer",
    logger: { warn() {}, log() {}, error() {} },
  });

  // First launch: the setup guide is open, the backend is off.
  await backend.init();
  assert.equal(backend.getStatus().enabled, false);
  assert.equal(backend.recordDownloadFinished({ result: "success", url: "https://youtu.be/x" }), false);

  // The user switches the toggle off and continues: the window sends "off".
  await backend.setEnabled(false);
  await backend.flush({ ignoreBackoff: true });
  await backend.shutdown();
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(userDataPath, STATE_FILE_NAME)), false);
});

test("leaving the switch on starts statistics only after the step is answered", async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "gvl-usage-consent-"));
  const calls = [];
  const backend = createUsageTelemetry({
    userDataPath,
    appVersion: "3.2.15",
    env: { GVL_APP_PACKAGED: "1" },
    fetchImpl: async (url, options) => { calls.push(JSON.parse(options.body)); return { ok: true, status: 204 }; },
    timers: { setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {} },
    system: { os: "windows", os_version: "11", arch: "x64", locale: "en" },
    channel: "installer",
    logger: { warn() {}, log() {}, error() {} },
  });
  await backend.init();
  await backend.flush({ ignoreBackoff: true });
  assert.equal(calls.length, 0, "nothing is sent before the answer");

  await backend.setEnabled(true);
  await backend.flush({ ignoreBackoff: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].events.map((event) => event.name), ["app_open"]);
  await backend.setEnabled(false);
  await backend.shutdown();
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const flushMicrotasks = () => new Promise((done) => setImmediate(done));

test("answers reach the backend one at a time, in the order they were given", async () => {
  const sent = [];
  const replies = [];
  const sender = createChoiceSender((next) => {
    sent.push(next.usageStats);
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  });
  const on = sender.send({ usageStats: true }, { usageStats: false });
  const off = sender.send({ usageStats: false }, { usageStats: true });
  await flushMicrotasks();
  assert.deepEqual(sent, [true], "the second answer waits for the first");
  replies[0].resolve(true);
  await flushMicrotasks();
  assert.deepEqual(sent, [true, false]);
  replies[1].resolve(true);
  assert.equal(await on, null);
  assert.equal(await off, null);
});

test("a failed answer restores the last state the backend took", async () => {
  const results = [true, false];
  const sender = createChoiceSender(async () => results.shift());
  const before = { usageStats: true, usageStatsDecided: true };
  const off = sender.send({ usageStats: false, usageStatsDecided: true }, before);
  const on = sender.send({ usageStats: true, usageStatsDecided: true }, { usageStats: false, usageStatsDecided: true });
  assert.equal(await off, null, "an answer with a newer one behind it never undoes anything");
  assert.deepEqual(await on, { usageStats: false, usageStatsDecided: true }, "back to the answer the backend took");

  const failing = createChoiceSender(async () => { throw new Error("offline"); });
  const first = failing.send({ usageStats: false }, before);
  const second = failing.send({ usageStats: true }, { usageStats: false });
  assert.equal(await first, null);
  assert.deepEqual(await second, before, "nothing was taken, so the state before both answers comes back");
  assert.deepEqual(await failing.send({ usageStats: false }, before), before, "a later answer starts from what is shown again");
});

test("status checks wait for answers in flight and can tell they are out of date", async () => {
  const order = [];
  const reply = deferred();
  const sender = createChoiceSender(async () => { order.push("post"); return reply.promise; });
  const revision = sender.revision();
  const answer = sender.send({ usageStats: true }, { usageStats: false });
  assert.notEqual(sender.revision(), revision, "every answer changes the revision");
  const check = sender.enqueue(async () => { order.push("get"); return { enabled: true }; });
  await flushMicrotasks();
  assert.deepEqual(order, ["post"], "the check waits for the answer");
  reply.resolve(true);
  assert.deepEqual(await check, { enabled: true });
  assert.deepEqual(order, ["post", "get"]);
  assert.equal(await answer, null);

  const broken = sender.enqueue(async () => { throw new Error("boom"); });
  await assert.rejects(broken);
  assert.equal(await sender.enqueue(async () => "still running"), "still running", "a failed step does not block the queue");
});

test("a failed answer is undone in the window and the user is told", () => {
  assert.match(rendererSource, /const restore = await usageStatsSender\.send\(usageStatsSnapshot\(userSettings\), previous\);/);
  assert.match(rendererSource, /window\.dispatchEvent\(new Event\('gvl:usage-stats-not-applied'\)\)/);
  assert.match(rendererSource, /addEventListener\('gvl:usage-stats-not-applied', \(\) => \{\s*showStatus\(t\('Could not update the usage statistics setting\.'\), 'youtube', 'error'\);/);
  assert.match(onboardingSource, /applyUsageStatsChoice\(onboardingState\.usageStats\)\.then\(applied => \{/);
});
