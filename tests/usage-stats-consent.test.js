const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  defaultUsageStats,
  isChoicePending,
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

test("statistics start on for new installs and stay as they were for existing ones", () => {
  assert.equal(defaultUsageStats(NEW_INSTALL()), true);
  assert.equal(defaultUsageStats(EXISTING_INSTALL()), false);
  const broken = { getItem() { throw new Error("blocked"); } };
  assert.equal(defaultUsageStats(broken), false);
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
  // Existing users who never chose (stored false) are left off.
  assert.equal(reconcileAction({ storage: EXISTING_INSTALL(), settings: { usageStats: false }, serverEnabled: false }), "none");
});

test("settings defaults and the reconcile step use the shared rules", () => {
  assert.match(rendererSource, /usageStats: window\.usageStatsConsent\.defaultUsageStats\(localStorage\)/);
  assert.match(rendererSource, /window\.usageStatsConsent\.reconcileAction\(/);
  assert.doesNotMatch(rendererSource, /usageStats: false, \/\/ Opt-in/);
  const consentScript = indexHtml.indexOf('src="/public/usage-stats-consent.js"');
  assert.ok(consentScript > -1 && consentScript < indexHtml.indexOf('src="script.js"'));
});

test("the setup guide's first step shows the statistics switch with its note", () => {
  const welcome = onboardingSource.slice(
    onboardingSource.indexOf("function renderWelcome()"),
    onboardingSource.indexOf("function renderLocation()"),
  );
  assert.match(welcome, /id="onboardingUsageStats" \$\{onboardingState\.usageStats \? 'checked' : ''\}/);
  assert.match(welcome, /t\('Share anonymous usage statistics'\)/);
  assert.match(welcome, /never anything personal, file names or links, and you can turn it off here or later in Settings\./);
  assert.match(onboardingSource, /usageStats: userSettings\?\.usageStats === true/);
});

test("the backend is told only after the first step is passed, skipped or closed", () => {
  // Every call that turns the backend on goes through one of these paths.
  const serverCalls = rendererSource.match(/setUsageStatsOnServer\(/g) || [];
  assert.equal(serverCalls.length, 4, "the definition, applyUsageStatsChoice, saveSettings and reconcile (off only)");
  assert.match(rendererSource, /if \(newUsageStats !== oldUsageStats\) \{\s*void setUsageStatsOnServer\(newUsageStats\);/);
  assert.match(rendererSource, /if \(action === 'turn-server-off'\) \{\s*await setUsageStatsOnServer\(false\);/);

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
