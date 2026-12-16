"use strict";

const { ALL_SITES, isWebPage, originsFor, registrableDomain } = self.GVL;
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

// The setup page walks through connecting step by step, and stays open while
// the browser and the app ask their questions (this popup would close).
function openSetupPage() {
  void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html#connect") });
  window.close();
}

function showSetup({ kicker, title, text, button, action, getApp = false }) {
  $("setupCard").hidden = false;
  $("setupKicker").textContent = kicker;
  $("setupTitle").textContent = title;
  $("setupText").textContent = text;
  $("setupBtn").textContent = button;
  $("setupBtn").onclick = action;
  $("getAppLink").hidden = !getApp;
}

function showConnection({ running, connected, connecting, hasKey }) {
  const badge = $("connection");
  badge.dataset.tone = connected ? "ok" : "";
  $("connectionText").textContent = connected ? msg("connectedShort") : connecting ? msg("connectingShort") : running ? msg("notConnectedShort") : msg("appClosedShort");
  $("setupCard").hidden = true;
  if (connected) return;

  if (connecting) {
    showSetup({ kicker: msg("setupKicker"), title: msg("setupConnectTitle"), text: msg("connecting"), button: msg("showSteps"), action: openSetupPage });
  } else if (hasKey && !running) {
    // Connected before: the app is just closed.
    showSetup({
      kicker: "",
      title: msg("closedTitle"),
      text: msg("closedText"),
      button: msg("openApp"),
      action: () => {
        void ask({ type: "open-app" });
        window.close();
      },
    });
  } else if (running) {
    showSetup({ kicker: msg("setupKicker"), title: msg("setupConnectTitle"), text: msg("setupConnectText"), button: msg("connect"), action: openSetupPage });
  } else {
    showSetup({ kicker: msg("setupKicker"), title: msg("setupStartTitle"), text: msg("setupStartText"), button: msg("setupButton"), action: openSetupPage, getApp: true });
  }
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
        void chrome.permissions.request({ origins: ALL_SITES })
          .catch(() => false)
          .then((granted) => ask({ type: "sync-all", granted }))
          .then((answer) => {
            status.syncAll = Boolean(answer?.syncAll);
            if (status.syncAll && !status.syncOff?.includes(domain)) $("syncToggle").checked = true;
            setStatus(msg("sending"));
          });
      } else {
        setStatus(msg("sending"));
      }
      const result = await ask({ type: "send", url, kind, afterAccess: firstAsk });
      if (result?.sent) {
        setStatus(msg("sent"), "ok");
        setTimeout(() => window.close(), 1200);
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

  if (web) {
    $("signIn").hidden = false;
    $("syncLabel").textContent = msg("syncLabel", [domain]);
    $("syncHint").textContent = msg("syncHint", [domain]);
    const granted = await chrome.permissions.contains({ origins: originsFor(domain) });
    const chosen = status.syncAll || status.syncSites?.includes(domain);
    $("syncToggle").checked = Boolean(chosen && !status.syncOff?.includes(domain) && granted);

    $("syncToggle").addEventListener("change", (event) => {
      const enabled = event.target.checked;
      // The permission prompt must open straight from the click.
      const permission = enabled
        ? chrome.permissions.request({ origins: originsFor(domain) })
        : Promise.resolve(true);
      void permission.then(async (allowed) => {
        if (!allowed) {
          event.target.checked = false;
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
