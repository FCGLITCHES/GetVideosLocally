"use strict";

// Shared by the background worker and the popup.
(function (root) {
  // Ports the app may listen on, in order. Keep in step with EXTENSION_PORTS
  // in the app's server.js.
  const PORTS = Array.from({ length: 10 }, (_, index) => 9875 + index);

  // Second-level labels that are part of a country suffix (example.co.uk).
  const SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "ne", "or", "go", "gob", "nic"]);

  // The site a host belongs to, the way the app groups saved sign-ins.
  function registrableDomain(host) {
    const labels = String(host || "").toLowerCase().replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
    if (labels.length <= 2) return labels.join(".");
    const tld = labels[labels.length - 1];
    const take = tld.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]) ? 3 : 2;
    return labels.slice(-take).join(".");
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

  root.GVL = { ALL_SITES, PORTS, isWebPage, originsFor, registrableDomain, signInAccess };
})(typeof self !== "undefined" ? self : globalThis);
