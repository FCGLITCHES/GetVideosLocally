"use strict";

// Shared by the background worker and the popup.
(function (root) {
  // Ports the app may listen on, in order. Keep in step with EXTENSION_PORTS
  // in the app's server.js.
  const PORTS = Array.from({ length: 10 }, (_, index) => 9875 + index);

  // File types the app saves. Keep in step with VIDEO_FORMATS and
  // AUDIO_FORMATS in the app's backend/routes/extension-routes.js.
  const VIDEO_TYPES = ["mp4", "mkv", "mov", "webm"];
  const AUDIO_TYPES = ["mp3", "m4a", "opus", "flac", "wav"];

  // Second-level labels that are part of a country suffix (example.co.uk).
  const SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "ne", "or", "go", "gob", "nic"]);

  // Addresses where every name under them is somebody else's site: shared
  // hosting, page builders, home addresses. foo.github.io and bar.github.io
  // have nothing to do with each other, so each is a site of its own. From the
  // private section of the Public Suffix List; "*." stands for any one name.
  // Keep in step with SHARED_HOSTS in the app's backend/utils/cookie-jar.js.
  const SHARED_HOSTS = new Set([
    "appspot.com", "*.r.appspot.com", "blogspot.com", "web.app", "firebaseapp.com", "cloudfunctions.net", "*.run.app", "translate.goog",
    "github.io", "githubusercontent.com", "gitlab.io", "codeberg.page", "srht.site",
    "netlify.app", "vercel.app", "vercel.dev", "now.sh", "pages.dev", "workers.dev", "r2.dev", "trycloudflare.com",
    "herokuapp.com", "fly.dev", "onrender.com", "up.railway.app", "deno.dev", "surge.sh", "csb.app",
    "repl.co", "replit.app", "*.replit.dev", "hf.space", "streamlit.app", "lovable.app", "bolt.host",
    "azurewebsites.net", "azurestaticapps.net", "web.core.windows.net", "blob.core.windows.net",
    "cloudfront.net", "s3.amazonaws.com", "ondigitalocean.app", "*.digitaloceanspaces.com",
    "wixsite.com", "wixstudio.com", "myshopify.com", "webflow.io", "framer.app", "framer.website", "framer.media",
    "carrd.co", "square.site", "bubbleapps.io", "notion.site", "gitbook.io", "readthedocs.io",
    "pythonanywhere.com", "yolasite.com", "altervista.org",
    "ngrok.io", "ngrok.app", "ngrok-free.app",
    "duckdns.org", "ddns.net", "hopto.org", "zapto.org", "no-ip.org", "dyndns.org", "synology.me", "myqnapcloud.com",
    "is-a.dev", "eu.org", "pp.ua",
  ]);

  // How many labels at the end of a host make up a shared address; 0 for none.
  function sharedHostLength(labels) {
    for (let count = Math.min(labels.length, 4); count >= 2; count -= 1) {
      const tail = labels.slice(-count);
      if (SHARED_HOSTS.has(tail.join(".")) || SHARED_HOSTS.has(`*.${tail.slice(1).join(".")}`)) return count;
    }
    return 0;
  }

  const labelsOf = (host) => String(host || "").toLowerCase().replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);

  // True for a shared address itself, which is nobody's one site: github.io,
  // or a.run.app, where "*.run.app" makes every name in that place a region
  // that many people's sites sit under (service.a.run.app).
  function isSharedHost(host) {
    const labels = labelsOf(host);
    return labels.length > 0 && sharedHostLength(labels) === labels.length;
  }

  // The shared address a host sits on ("github.io" for foo.github.io), or "".
  function sharedHostOf(host) {
    const labels = labelsOf(host);
    const shared = sharedHostLength(labels);
    return shared ? labels.slice(-shared).join(".") : "";
  }

  // The site a host was counted under before 1.2.1, when a shared address was
  // one site: github.io for foo.github.io. The same as today for other hosts.
  function formerSite(host) {
    const labels = labelsOf(host);
    if (labels.length <= 2) return labels.join(".");
    const tld = labels[labels.length - 1];
    const take = tld.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]) ? 3 : 2;
    return labels.slice(-take).join(".");
  }

  // The site a host belongs to, the way the app groups saved sign-ins.
  function registrableDomain(host) {
    const labels = labelsOf(host);
    // An IP address is its own site: 192.168.1.5 and 10.0.1.5 are different.
    if (labels.length > 2 && labels.every((label) => /^\d+$/.test(label))) return labels.join(".");
    const shared = sharedHostLength(labels);
    if (shared) return labels.slice(-(shared + 1)).join(".");
    return formerSite(host);
  }

  // True when a site's sign-in is turned off: the site itself, or the shared
  // address it sits on, turned off as one site before 1.2.1. That older choice
  // holds for every site on the address until one is turned on by itself.
  function isTurnedOff(domain, { syncSites = [], syncOff = [] } = {}) {
    if (syncOff.includes(domain)) return true;
    const former = formerSite(domain);
    return former !== domain && syncOff.includes(former) && !syncSites.includes(domain);
  }

  // A site on a shared address is only sent to an app that keeps such sites
  // apart. An older app would file it under the whole address and replace the
  // sign-ins saved for the other sites there. `features` is what the app said
  // it understands.
  function appKeepsApart(domain, features) {
    return !sharedHostOf(domain) || (Array.isArray(features) && features.includes("shared-hosts"));
  }

  function isWebPage(url) {
    try {
      const parsed = new URL(url);
      return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !["127.0.0.1", "localhost"].includes(parsed.hostname);
    } catch (_) {
      return false;
    }
  }

  // Host permissions that let the extension read one site's cookies.
  function originsFor(domain) {
    return [`https://${domain}/*`, `https://*.${domain}/*`, `http://${domain}/*`, `http://*.${domain}/*`];
  }

  // Host permissions for every site: asked once, at the first download, so
  // the sign-in of each site a person downloads from can stay up to date.
  const ALL_SITES = ["https://*/*", "http://*/*"];

  // What the browser is asked for before a site's sign-in may be read: the
  // sites themselves and, in Firefox, the kind of data that then leaves the
  // extension for the app. The Firefox build lists it as optional in its
  // manifest (data_collection_permissions); other browsers have no such list.
  const DATA_KINDS = (() => {
    try {
      const kinds = chrome.runtime.getManifest().browser_specific_settings?.gecko?.data_collection_permissions?.optional;
      return Array.isArray(kinds) ? kinds : [];
    } catch (_) {
      return [];
    }
  })();
  function signInAccess(origins) {
    return DATA_KINDS.length ? { origins, data_collection: DATA_KINDS } : { origins };
  }

  root.GVL = { ALL_SITES, AUDIO_TYPES, PORTS, SHARED_HOSTS, VIDEO_TYPES, appKeepsApart, isSharedHost, isTurnedOff, isWebPage, originsFor, registrableDomain, sharedHostOf, signInAccess };
})(typeof self !== "undefined" ? self : globalThis);
