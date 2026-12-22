"use strict";

const { ALL_SITES, appKeepsApart, isSharedHost, isTurnedOff, isWebPage, originsFor, registrableDomain, signInAccess } = self.GVL;
const msg = (name, substitutions) => chrome.i18n.getMessage(name, substitutions) || name;
const $ = (id) => document.getElementById(id);

for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = msg(element.dataset.i18n);
}
document.documentElement.lang = chrome.i18n.getUILanguage();
document.documentElement.dir = msg("@@bidi_dir") || "ltr";
// The version in the corner tells which update this browser has.
$("version").textContent = `v${chrome.runtime.getManifest().version}`;

const ask = (message) => chrome.runtime.sendMessage(message);
// Lets the background worker know when this popup closes.
chrome.runtime.connect({ name: "popup" });

function setStatus(text, tone = "") {
  $("status").textContent = text;
  $("status").dataset.tone = tone;
}

// Links saved while the app was closed, with a way to drop them.
function showQueue(count) {
  $("queueLine").hidden = !count;
  $("queueText").textContent = count ? msg("queueWaiting", [String(count)]) : "";
}

// The quality buttons: one stays picked and is used for every video sent
// from this browser (the popup, a right-click or the shortcut).
function showQuality(quality) {
  for (const button of $("qualityChoices").querySelectorAll("button")) {
    const picked = button.dataset.quality === quality;
    button.setAttribute("aria-checked", String(picked));
    button.tabIndex = picked ? 0 : -1;
  }
}

function setUpQuality(status) {
  // Only an app that understands a quality gets the buttons.
  if (!status.features?.includes("quality")) return;
  $("qualityRow").hidden = false;
  $("qualityChoices").querySelector('[data-quality=""]').title = msg("qualityAutoHint");
  showQuality(status.quality || "");
  const buttons = [...$("qualityChoices").querySelectorAll("button")];
  for (const button of buttons) {
    button.addEventListener("click", () => {
      showQuality(button.dataset.quality);
      void ask({ type: "set-quality", quality: button.dataset.quality });
    });
    // Arrow keys move between the choices, as in any group of radio buttons.
    button.addEventListener("keydown", (event) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const turn = document.documentElement.dir === "rtl" && event.key.match(/Left|Right/) ? -step : step;
      const next = buttons[(buttons.indexOf(button) + turn + buttons.length) % buttons.length];
      next.focus();
      next.click();
    });
  }
}

// Shows the shortcut the browser really has for "download this page".
async function showShortcut() {
  const commands = (await chrome.commands?.getAll?.().catch(() => [])) || [];
  const keys = commands.find((command) => command.name === "download-video")?.shortcut;
  if (!keys) return;
  $("shortcutTip").textContent = msg("shortcutTip", [keys]);
  $("shortcutTip").hidden = false;
}

// The setup page walks through connecting step by step, and stays open while
// the browser and the app ask their questions (this popup would close).
function openSetupPage() {
  void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html#connect") });
  window.close();
}

// `line` is the quiet form: a title and a small button side by side.
function showSetup({ title, text = "", button, action, getApp = false, line = false }) {
  $("setupCard").hidden = false;
  $("setupCard").classList.toggle("is-line", line);
  $("setupTitle").textContent = title;
  $("setupText").textContent = text;
  $("setupBtn").textContent = button;
  $("setupBtn").classList.toggle("primary", !line);
  $("setupBtn").onclick = action;
  $("getAppLink").hidden = !getApp;
  // Connecting comes first, so it is the one filled button.
  document.body.classList.toggle("needs-setup", !line);
}

function showConnection({ running, connected, connecting, hasKey }) {
  const badge = $("connection");
  badge.dataset.tone = connected ? "ok" : "";
  $("connectionText").textContent = connected ? msg("connectedShort") : connecting ? msg("connectingShort") : running ? msg("notConnectedShort") : msg("appClosedShort");
  $("setupCard").hidden = true;
  document.body.classList.remove("needs-setup");
  if (connected) return;

  if (connecting) {
    showSetup({ title: msg("setupConnectTitle"), text: msg("connecting"), button: msg("showSteps"), action: openSetupPage });
  } else if (hasKey && !running) {
    // Connected before: the app is just closed.
    showSetup({
      title: msg("closedTitle"),
      button: msg("openApp"),
      line: true,
      action: () => {
        void ask({ type: "open-app" });
        window.close();
      },
    });
  } else if (running) {
    showSetup({ title: msg("setupConnectTitle"), button: msg("connect"), action: openSetupPage });
  } else {
    showSetup({ title: msg("setupStartTitle"), text: msg("setupStartText"), button: msg("setupButton"), action: openSetupPage, getApp: true });
  }
}

// The switch says what it does only while it is off: that is when the
// person decides. Once it is on, the line is one label.
function showSyncHint() {
  $("syncHint").hidden = $("syncToggle").checked;
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || "";
  const web = isWebPage(url);
  const domain = web ? registrableDomain(new URL(url).hostname) : "";

  $("pageHost").textContent = web ? domain : msg("notAPage");
  $("pageHost").classList.toggle("is-empty", !web);
  // The buttons wait for the background worker's answer below, so the first
  // download always knows whether the sign-in question is still open.
  $("downloadVideo").disabled = true;
  $("downloadAudio").disabled = true;

  // Filled in below, once the background worker has answered.
  let status = null;

  for (const [button, kind] of [[$("downloadVideo"), "video"], [$("downloadAudio"), "audio"]]) {
    button.addEventListener("click", async () => {
      $("downloadVideo").disabled = true;
      $("downloadAudio").disabled = true;
      // The first download asks once to keep sign-ins up to date on every
      // site. The browser's question must open straight from this click.
      const firstAsk = Boolean(status?.connected && !status.syncAsked);
      if (firstAsk) {
        status.syncAsked = true;
        setStatus(msg("syncNeedsPermission", [domain]));
        void chrome.permissions.request(signInAccess(ALL_SITES))
          .catch(() => false)
          .then((granted) => ask({ type: "sync-all", granted }))
          .then((answer) => {
            status.syncAll = Boolean(answer?.syncAll);
            if (status.syncAll && !isTurnedOff(domain, status)) $("syncToggle").checked = true;
            showSyncHint();
            setStatus(msg("sending"));
          });
      } else {
        setStatus(msg("sending"));
      }
      const result = await ask({ type: "send", url, kind, afterAccess: firstAsk });
      if (result?.sent) {
        setStatus(msg("sent"), "ok");
        setTimeout(() => window.close(), 1200);
      } else if (result?.queued) {
        // Kept until the app answers. More links can be added meanwhile.
        setStatus(msg("queued"), "ok");
        showQueue((await ask({ type: "status" }).catch(() => null))?.queued || 0);
        $("downloadVideo").disabled = false;
        $("downloadAudio").disabled = false;
      } else if (result?.opened) {
        setStatus(msg("openedApp"), "ok");
      } else {
        setStatus(result?.reason === "blocked" ? msg("blocked") : msg("failed"), "bad");
        $("downloadVideo").disabled = false;
        $("downloadAudio").disabled = false;
      }
    });
  }

  status = (await ask({ type: "status" }).catch(() => null)) || {};
  showConnection(status);
  $("downloadVideo").disabled = !web;
  $("downloadAudio").disabled = !web;
  // Nothing to pick a quality for on a page that cannot be downloaded.
  if (web) setUpQuality(status);
  showQueue(status.queued || 0);
  void showShortcut();
  $("queueClear").addEventListener("click", async () => {
    await ask({ type: "clear-queue" });
    showQueue(0);
    setStatus("");
  });
  // Sends what is waiting if the app is up by now, and picks up progress.
  void ask({ type: "refresh" }).then((answer) => showQueue(answer?.queued || 0)).catch(() => {});

  // Sign-ins go to the app, so the switch waits until the browser is connected.
  // A shared address (github.io) is many people's sites: no switch for it.
  // Nor for a site on one while the app is too old to keep such sites apart.
  if (web && status.hasKey && !isSharedHost(domain) && appKeepsApart(domain, status.features)) {
    $("syncLabel").textContent = msg("syncLabel", [domain]);
    $("syncHint").textContent = msg("syncHint", [domain]);
    const granted = await chrome.permissions.contains(signInAccess(originsFor(domain)));
    const chosen = status.syncAll || status.syncSites?.includes(domain);
    $("syncToggle").checked = Boolean(chosen && !isTurnedOff(domain, status) && granted);
    showSyncHint();
    $("signIn").hidden = false;

    $("syncToggle").addEventListener("change", (event) => {
      const enabled = event.target.checked;
      // The permission prompt must open straight from the click.
      const permission = enabled
        ? chrome.permissions.request(signInAccess(originsFor(domain)))
        : Promise.resolve(true);
      showSyncHint();
      void permission.then(async (allowed) => {
        if (!allowed) {
          event.target.checked = false;
          showSyncHint();
          setStatus(msg("syncNeedsPermission", [domain]), "bad");
          return;
        }
        const result = await ask({ type: "set-sync", domain, enabled });
        if (!enabled) setStatus("");
        else if (result?.ok) setStatus(msg("syncSaved", [result.site || domain]), "ok");
        else if (result?.reason === "not-connected") setStatus(msg("syncNeedsConnect"), "bad");
        else if (result?.reason === "no-cookies") setStatus(msg("syncNoCookies", [domain]), "bad");
        else setStatus(msg("failed"), "bad");
      });
    });
  }
}

void init();
