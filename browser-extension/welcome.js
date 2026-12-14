"use strict";

// The page the extension opens once installed (and from the popup's Connect
// button): pin it, connect it to the app, see how to use it.

const msg = (name, substitutions) => chrome.i18n.getMessage(name, substitutions) || name;
const $ = (id) => document.getElementById(id);

for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = msg(element.dataset.i18n);
}
document.documentElement.lang = chrome.i18n.getUILanguage();
document.documentElement.dir = msg("@@bidi_dir") || "ltr";

const ask = (message) => chrome.runtime.sendMessage(message);

function show(state) {
  $("connectIdle").hidden = state !== "idle";
  $("connectWaiting").hidden = state !== "waiting";
  $("connectFailed").hidden = state !== "failed";
  $("connectDone").hidden = state !== "done";
  $("connectIntro").hidden = state === "done";
  $("connectStep").classList.toggle("is-done", state === "done");
  if (state === "done") $("connectStep").classList.remove("is-focus");
}

async function connect() {
  show("waiting");
  const result = await ask({ type: "connect" });
  show(result?.ok ? "done" : "failed");
}

$("connectBtn").addEventListener("click", () => void connect());
$("retryBtn").addEventListener("click", () => void connect());

(async () => {
  const status = (await ask({ type: "status" })) || {};
  if (status.connected) {
    show("done");
    return;
  }
  show(status.connecting ? "waiting" : "idle");
  if (location.hash === "#connect") {
    $("connectStep").classList.add("is-focus");
    $("connectStep").scrollIntoView({ block: "center" });
    $("connectBtn").focus();
  }
  // A connection started from the popup finishes here too.
  if (status.connecting) {
    const timer = setInterval(async () => {
      const now = (await ask({ type: "status" })) || {};
      if (now.connected) show("done");
      else if (!now.connecting) show("idle");
      if (now.connected || !now.connecting) clearInterval(timer);
    }, 1500);
  }
})();
