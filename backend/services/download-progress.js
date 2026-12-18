"use strict";

// The last percent each running download reported, so the browser extension
// can show overall progress on its toolbar button.

// Finished downloads are dropped when the extension asks. With no extension
// asking, this cap keeps the list small: the oldest entry goes first.
const MAX_TRACKED = 200;

function createDownloadProgress() {
  const percents = new Map();

  // Called with every message the server sends to a window.
  function note(message) {
    if (!message || message.type !== "progress" || typeof message.itemId !== "string") return;
    const percent = Number(message.percent);
    if (!Number.isFinite(percent)) return;
    if (!percents.has(message.itemId) && percents.size >= MAX_TRACKED) {
      percents.delete(percents.keys().next().value);
    }
    percents.set(message.itemId, Math.min(100, Math.max(0, percent)));
  }

  // `activeIds`: downloads running now. `waiting`: downloads still queued.
  // A download that has not reported yet counts as 0%.
  function summary(activeIds, waiting = 0) {
    const running = new Set(activeIds);
    for (const itemId of percents.keys()) {
      if (!running.has(itemId)) percents.delete(itemId);
    }
    const queued = Math.max(0, Number(waiting) || 0);
    if (!running.size) return { active: 0, queued, percent: 0 };
    let total = 0;
    for (const itemId of running) total += percents.get(itemId) || 0;
    return { active: running.size, queued, percent: Math.floor(total / running.size) };
  }

  return { note, summary };
}

module.exports = { createDownloadProgress, MAX_TRACKED };
