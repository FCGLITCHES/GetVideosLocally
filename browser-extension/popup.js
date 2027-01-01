"use strict";

const { ALL_SITES, AUDIO_TYPES, VIDEO_TYPES, appKeepsApart, isSharedHost, isTurnedOff, isWebPage, originsFor, registrableDomain, signInAccess } = self.GVL;
const msg = (name, substitutions) => chrome.i18n.getMessage(name, substitutions) || name;
const $ = (id) => document.getElementById(id);

for (const element of document.querySelectorAll("[data-i18n]")) {
  element.textContent = msg(element.dataset.i18n);
}
for (const element of document.querySelectorAll("[data-i18n-label]")) {
  element.setAttribute("aria-label", msg(element.dataset.i18nLabel));
}
document.documentElement.lang = chrome.i18n.getUILanguage();
document.documentElement.dir = msg("@@bidi_dir") || "ltr";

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

// ---------- The video on this page ----------

const clock = (seconds) => {
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (!parts[0]) parts.shift();
  return parts.map((part, index) => (index ? String(part).padStart(2, "0") : String(part))).join(":");
};

// Opening this popup lets the extension read the page in view. Pages the
// browser protects (its own, the stores) refuse that. The page is looked at a
// few times while it settles: a title or a length often arrives a moment after
// the video, and sites that change page in place keep the last title until then.
async function findVideos(tabId, show) {
  let last = null;
  let same = 0;
  // A very busy page may take a while to answer: do not leave a blank picture.
  const slow = setTimeout(() => show([]), 1800);
  for (let round = 0; round < 10; round += 1) {
    let answer = null;
    try {
      const [injected] = await chrome.scripting.executeScript({ target: { tabId }, files: ["page-video.js"], injectImmediately: true });
      answer = injected?.result || null;
    } catch (_) {
      break;
    }
    const videos = !answer?.found ? [] : answer.videos || [answer];
    const text = JSON.stringify(videos);
    same = text === last ? same + 1 : 0;
    // Nothing yet: say so only after a second look.
    if (!same && videos.length) {
      clearTimeout(slow);
      show(videos, answer.at || 0);
    } else if (!videos.length && round === 2) show([]);
    last = text;
    const complete = videos.length > 1 || (videos[0]?.title && videos[0].picture && videos[0].duration);
    if (answer?.loaded && same >= (complete || !videos.length ? 3 : 6)) break;
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  clearTimeout(slow);
  if (last === null || last === "[]") show([]);
}

// A page names its own pictures, so only ordinary web addresses are loaded,
// never one on this computer or the home network.
function safePicture(value) {
  if (/^data:image\/(jpeg|png|webp);/.test(value || "")) return value;
  try {
    const { protocol, hostname, username } = new URL(value);
    const outside = hostname.includes(".") && !/^[\d.]+$/.test(hostname) && !hostname.includes(":") && !/\.(local|localhost|internal|lan|home|arpa)\.?$/i.test(hostname);
    return protocol === "https:" && outside && !username ? value : "";
  } catch (_) {
    return "";
  }
}

function fillPicture(image, source) {
  const picture = safePicture(source);
  if (image.dataset.source === picture) return;
  image.dataset.source = picture;
  // A picture that does not load leaves the play sign in its place.
  image.hidden = true;
  image.onload = () => { image.hidden = false; };
  if (picture) image.src = picture;
  else image.removeAttribute("src");
}

// The card. When the page has more than one video they are listed: as rows, or
// as one big picture with the others in a strip under it.
function videoCard({ web, url, domain, changed }) {
  let videos = [];
  let at = 0;
  let touched = false;
  // What Download is called here when nothing is going on.
  let label = msg("download");

  let view = "list";
  const setView = (name) => {
    view = name === "pictures" ? "pictures" : "list";
    $("card").dataset.view = videos.length > 1 ? view : "";
    $("viewList").setAttribute("aria-pressed", String(view === "list"));
    $("viewPictures").setAttribute("aria-pressed", String(view === "pictures"));
  };
  const pickView = (name) => {
    setView(name);
    void chrome.storage.local.set({ view });
    $("videos").children[at]?.scrollIntoView({ block: "nearest", inline: "center" });
  };
  $("viewList").onclick = () => pickView("list");
  $("viewPictures").onclick = () => pickView("pictures");
  for (const id of ["viewList", "viewPictures"]) $(id).title = $(id).getAttribute("aria-label");
  void chrome.storage.local.get("view").then((saved) => setView(saved.view), () => {});

  const addressOf = (video) => (isWebPage(video?.url) ? video.url : url);

  function showOne() {
    const video = videos[at];
    $("card").dataset.state = video ? "found" : web ? "none" : "no-page";
    $("videoTitle").textContent = video ? video.title || domain : msg(web ? "noVideo" : "notAPage");
    $("duration").hidden = !video?.duration;
    $("duration").textContent = video?.duration ? clock(video.duration) : "";
    label = msg(web && !video ? "tryAnyway" : "download");
    $("download").classList.toggle("primary", Boolean(video));
    fillPicture($("picture"), video?.picture);
    $("count").textContent = `${at + 1} / ${videos.length}`;
    $("previous").disabled = at === 0;
    $("next").disabled = at >= videos.length - 1;
    for (const [index, button] of [...$("videos").children].entries()) button.setAttribute("aria-pressed", String(index === at));
    changed(addressOf(video));
  }

  function choose(index) {
    touched = true;
    at = Math.max(0, Math.min(videos.length - 1, index));
    showOne();
    $("videos").children[at]?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
  }

  function fillStrip() {
    const many = videos.length > 1;
    setView(view);
    for (const id of ["videos", "views", "previous", "next"]) $(id).hidden = !many;
    if (!many) return $("videos").replaceChildren();
    const old = [...$("videos").children];
    $("videos").replaceChildren(...videos.map((video, index) => {
      // The same button stays when only other videos changed: no flicker.
      const button = old.find((one) => one.dataset.url === video.url) || document.createElement("button");
      if (!button.dataset.url) {
        button.type = "button";
        button.dataset.url = video.url;
        button.append(document.createElement("img"), document.createElement("span"), document.createElement("time"));
        button.firstChild.alt = "";
        button.firstChild.referrerPolicy = "no-referrer";
      }
      button.onclick = () => choose(index);
      button.title = video.title || domain;
      button.children[1].textContent = video.title || domain;
      button.children[2].textContent = video.duration ? clock(video.duration) : "";
      fillPicture(button.firstChild, video.picture);
      return button;
    }));
  }

  $("previous").onclick = () => choose(at - 1);
  $("next").onclick = () => choose(at + 1);
  // A mouse wheel moves the strip sideways too.
  $("videos").addEventListener("wheel", (event) => {
    if (view === "list" || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    $("videos").scrollLeft += event.deltaY * (document.documentElement.dir === "rtl" ? -1 : 1);
  }, { passive: false });

  return {
    show(list, start = 0) {
      const current = touched ? videos[at]?.url : null;
      const first = !videos.length;
      videos = list;
      const kept = current ? list.findIndex((video) => video.url === current) : -1;
      at = kept >= 0 ? kept : Math.max(0, Math.min(list.length - 1, start));
      fillStrip();
      showOne();
      if (first) $("videos").children[at]?.scrollIntoView({ block: "nearest", inline: "center" });
    },
    address: () => addressOf(videos[at]),
    label: () => label,
  };
}

// ---------- What it downloads as ----------

const QUALITY_NAMES = { 4320: "8K", 2160: "4K", 1440: "2K" };
const VIDEO_HEIGHTS = ["highest", "4320", "2160", "1440", "1080", "720", "480", "360"];
const AUDIO_RATES = ["highest", "320", "256", "192", "128"];
const isAudio = (format) => AUDIO_TYPES.includes(format) || format === "audio";
function qualityName(format, quality) {
  if (!quality) return msg("qualityAuto");
  if (quality === "highest") return msg("qualityBest");
  return isAudio(format) ? `${quality} kbps` : QUALITY_NAMES[quality] || `${quality}p`;
}

function fillSelect(select, options, value) {
  select.replaceChildren(...options.map(({ value: name, text, group }) => {
    if (!group) return new Option(text, name);
    const element = document.createElement("optgroup");
    element.label = text;
    element.append(...group.map((item) => new Option(item.text, item.value)));
    return element;
  }));
  select.value = value;
  if (select.selectedIndex < 0) select.selectedIndex = 0;
}

// The two menus, and what they stand for when Download is pressed.
// Smart download on: no menus, the app decides. An app before 3.4 knows no
// file types, only video or audio and the older quality list.
function setUpChoices(status, web) {
  const fileType = $("fileType");
  const quality = $("quality");
  const named = (format) => ({ value: format, text: format.toUpperCase() });
  const older = !status.features?.includes("choices");
  const smart = () => !older && status.choices?.smart !== false;

  const fillQuality = (value) => {
    const format = fileType.value;
    // Nothing is thrown away in these two, so there is one quality.
    const values = older ? ["", "2160", "1080", "720", "480"] : ["flac", "wav"].includes(format) ? ["highest"] : isAudio(format) ? AUDIO_RATES : VIDEO_HEIGHTS;
    fillSelect(quality, values.map((name) => ({ value: name, text: qualityName(format, name) })), value);
    quality.disabled = values.length < 2 || (older && isAudio(format));
  };
  if (older) {
    fillSelect(fileType, [{ value: "video", text: msg("typeVideo") }, { value: "audio", text: msg("typeAudio") }], "video");
    fillQuality(status.quality || "");
  } else {
    const start = status.picked || status.choices || { format: "mp4", quality: "highest" };
    fillSelect(fileType, [
      { text: msg("typeVideo"), group: VIDEO_TYPES.map(named) },
      { text: msg("typeAudio"), group: AUDIO_TYPES.map(named) },
    ], start.format);
    fillQuality(start.quality);
  }

  const show = () => {
    const on = smart();
    // Nothing to choose on a page that cannot be downloaded, or before the
    // browser is connected: the app asks by itself then.
    $("choices").hidden = on || !web || !status.hasKey;
    // The first apps with a browser link know video and audio, no quality.
    quality.hidden = older && !status.features?.includes("quality");
    $("smartToggle").checked = on;
    // The hint also names what one click saves as.
    $("smartTip").textContent = status.choices ? msg("smartHint", [`${status.choices.format.toUpperCase()} · ${qualityName(status.choices.format, status.choices.quality)}`]) : "";
  };
  // The switch is the app's own setting, so the app has to be open.
  $("smart").hidden = older || !status.connected || !status.choices;
  show();

  const remember = () => {
    if (older) void ask({ type: "set-quality", quality: quality.value });
    else void ask({ type: "set-pick", pick: { format: fileType.value, quality: quality.value } });
  };
  fileType.addEventListener("change", () => {
    fillQuality(quality.value);
    remember();
  });
  quality.addEventListener("change", remember);
  $("smartToggle").addEventListener("change", async (event) => {
    const on = event.target.checked;
    status.choices = { ...status.choices, smart: on };
    show();
    const answer = await ask({ type: "set-smart", smart: on }).catch(() => null);
    if (answer?.ok) status.choices = answer.choices;
    else {
      status.choices = { ...status.choices, smart: !on };
      setStatus(msg("failed"), "bad");
    }
    show();
  });

  return () => {
    if ($("choices").hidden) return { kind: "video" };
    return older ? { kind: fileType.value } : { kind: "video", pick: { format: fileType.value, quality: quality.value } };
  };
}

// After a click the button itself tells the rest: sent, then the percent of
// what the app is downloading. Picking another video frees the button again.
function downloadButton() {
  const button = $("download");
  let busyWith = "";
  let round = 0;
  let idle = () => msg("download");
  let usable = false;

  function show(label, percent = "") {
    button.classList.toggle("is-sent", Boolean(label));
    $("downloadLabel").textContent = label || idle();
    $("fill").style.width = percent || "0";
    button.disabled = !usable || Boolean(busyWith);
  }

  return {
    setUp(label, ready) {
      idle = label;
      usable = ready;
      if (!busyWith) show("");
    },
    // The video in the card, which may be another one than the one just sent.
    at(address) {
      if (busyWith && busyWith !== address) {
        busyWith = "";
        round += 1;
        setStatus("");
      }
      if (!busyWith) show("");
    },
    start(address) {
      busyWith = address;
      round += 1;
      button.disabled = true;
      return round;
    },
    isCurrent: (mine) => mine === round,
    free() {
      busyWith = "";
      show("");
    },
    sent() {
      show(msg("sentShort"));
    },
    async follow(mine) {
      let seen = false;
      let quiet = 0;
      while (quiet < (seen ? 3 : 12)) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const { badge = "" } = (await ask({ type: "progress" }).catch(() => null)) || {};
        if (mine !== round) return;
        quiet += 1;
        // Dots: it waits behind other downloads.
        if (badge) {
          quiet = 0;
          seen = true;
        }
        if (/^\d+%$/.test(badge)) show(badge, badge);
      }
      this.free();
    },
  };
}

// The button's tooltip names the shortcut the browser really has for it, and
// the version, which tells which update this browser has.
async function showShortcut() {
  const commands = (await chrome.commands?.getAll?.().catch(() => [])) || [];
  const keys = commands.find((command) => command.name === "download-video")?.shortcut;
  $("download").title = [keys ? msg("shortcutTip", [keys]) : "", `v${chrome.runtime.getManifest().version}`].filter(Boolean).join(" · ");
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

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || "";
  const web = isWebPage(url);
  const domain = web ? registrableDomain(new URL(url).hostname) : "";

  // The button waits for the background worker's answer below, so the first
  // download always knows whether the sign-in question is still open.
  const button = downloadButton();
  const card = videoCard({ web, url, domain, changed: (address) => button.at(address) });
  button.setUp(() => card.label(), false);
  if (web) void findVideos(tab.id, card.show);
  else card.show([]);

  // Filled in below, once the background worker has answered.
  let status = null;
  let chosen = () => ({ kind: "video" });

  $("download").addEventListener("click", async () => {
    const address = card.address();
    const mine = button.start(address);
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
          setStatus(msg("sending"));
        });
    } else {
      setStatus(msg("sending"));
    }
    const result = await ask({ type: "send", url: address, ...chosen(), afterAccess: firstAsk }).catch(() => null);
    // Another video was picked meanwhile: its card has the button now.
    if (!button.isCurrent(mine)) return;
    if (result?.sent) {
      setStatus("");
      button.sent();
      if (status?.features?.includes("progress")) void button.follow(mine);
      else setTimeout(() => window.close(), 1200);
    } else if (result?.queued) {
      // Kept until the app answers. More links can be added meanwhile.
      setStatus(msg("queued"), "ok");
      showQueue((await ask({ type: "status" }).catch(() => null))?.queued || 0);
      button.free();
    } else if (result?.opened) {
      setStatus(msg("openedApp"), "ok");
    } else {
      setStatus(result?.reason === "blocked" ? msg("blocked") : msg("failed"), "bad");
      button.free();
    }
  });

  status = (await ask({ type: "status" }).catch(() => null)) || {};
  showConnection(status);
  chosen = setUpChoices(status, web);
  button.setUp(() => card.label(), web);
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
    $("signInTip").textContent = msg("syncHint", [domain]);
    const granted = await chrome.permissions.contains(signInAccess(originsFor(domain)));
    const chosen = status.syncAll || status.syncSites?.includes(domain);
    $("syncToggle").checked = Boolean(chosen && !isTurnedOff(domain, status) && granted);
    $("signIn").hidden = false;

    $("syncToggle").addEventListener("change", (event) => {
      const enabled = event.target.checked;
      // The permission prompt must open straight from the click.
      const permission = enabled
        ? chrome.permissions.request(signInAccess(originsFor(domain)))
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
