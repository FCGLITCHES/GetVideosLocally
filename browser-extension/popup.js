"use strict";

const { isWebPage, originsFor, registrableDomain } = self.GVL;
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
  $("downloadVideo").disabled = !web;
  $("downloadAudio").disabled = !web;

  for (const [button, kind] of [[$("downloadVideo"), "video"], [$("downloadAudio"), "audio"]]) {
    button.addEventListener("click", async () => {
      $("downloadVideo").disabled = true;
      $("downloadAudio").disabled = true;
      setStatus(msg("sending"));
      const result = await ask({ type: "send", url, kind });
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

  const status = (await ask({ type: "status" })) || {};
  showConnection(status);

  if (web) {
    $("signIn").hidden = false;
    $("syncLabel").textContent = msg("syncLabel", [domain]);
    $("syncHint").textContent = msg("syncHint", [domain]);
    const granted = await chrome.permissions.contains({ origins: originsFor(domain) });
    $("syncToggle").checked = Boolean(status.syncSites?.includes(domain) && granted);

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
