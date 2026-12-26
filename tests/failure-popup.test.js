const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createFailurePopup } = require("../public/failure-popup");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

function popupAt(start = 0) {
  const clock = { now: start };
  return { clock, popup: createFailurePopup({ now: () => clock.now, quietMs: 1000 }) };
}

test("many failures give one popup that counts each download once", () => {
  const { popup } = popupAt();
  assert.equal(popup.note("network", "a"), true);
  popup.note("network", "a");
  popup.note("auth", "b");
  popup.note("auth");
  assert.equal(popup.open, true);
  assert.equal(popup.count, 2);
});

test("a dismissed cause stays quiet for a while and a new cause does not", () => {
  const { popup, clock } = popupAt();
  popup.note("network", "a");
  popup.close({ dismissed: true });
  clock.now = 999;
  assert.equal(popup.note("network", "b"), false);
  assert.equal(popup.open, false);
  assert.equal(popup.note("auth", "c"), true);
  assert.equal(popup.count, 1, "the count starts again");
  popup.close();
  clock.now = 1000;
  assert.equal(popup.note("network", "d"), true);
});

test("a cause the user just closed does not take over an open popup", () => {
  const { popup } = popupAt();
  popup.note("network", "a");
  popup.close({ dismissed: true });
  assert.equal(popup.note("auth", "b"), true);
  assert.equal(popup.note("network", "c"), false);
  assert.equal(popup.open, true);
  assert.equal(popup.count, 1);
  assert.equal(popup.note("auth", "d"), true);
  assert.equal(popup.count, 2);
});

test("a download that was retried no longer counts", () => {
  const { popup } = popupAt();
  popup.note("network", "a");
  popup.forget("a");
  popup.note("network", "b");
  assert.equal(popup.count, 1);
});

test("closing it because the user moved on does not quiet the cause", () => {
  const { popup } = popupAt();
  popup.note("network", "a");
  popup.close();
  assert.equal(popup.note("network", "a"), true);
});

test("closing it when it is not open does nothing", () => {
  const { popup } = popupAt();
  popup.close({ dismissed: true });
  assert.equal(popup.note("network"), true);
});

test("the page has the popup, its buttons and the script it needs", () => {
  const html = read("index.html");
  assert.ok(html.indexOf("/public/failure-popup.js") > -1);
  assert.ok(html.indexOf("/public/failure-popup.js") < html.indexOf('src="script.js"'));
  for (const id of ["failurePopup", "failurePopupUpdateBtn", "failurePopupFixBtn", "failurePopupDiagnosticsBtn", "failurePopupReportBtn"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(read("script.js"), /if \(!restored\) openFailurePopup\(/, "downloads that failed before a restart stay quiet");
});
