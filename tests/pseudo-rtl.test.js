const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildPseudoLocale, pseudoText } = require("../scripts/pseudo-rtl-check");

const RLO = "\u202E";
const PDF = "\u202C";

test("pseudo right-to-left text keeps placeholders and markup working", () => {
  assert.equal(pseudoText("Download Now"), `${RLO}Download Now${PDF}`);
  assert.equal(pseudoText("Saved to {folder}"), `${RLO}Saved to ${PDF}{folder}`);
  assert.equal(pseudoText("<strong>Note:</strong> slow"), `<strong>${RLO}Note:${PDF}</strong>${RLO} slow${PDF}`);
});

test("the pseudo language covers every English string, plural forms included", () => {
  const english = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "i18n", "en.json"), "utf8"));
  const source = buildPseudoLocale("he");
  const self = {};
  new Function("self", source)(self);
  const messages = self.GVL_LOCALES.he;
  for (const [key, value] of Object.entries(english)) {
    if (key.startsWith("_")) continue;
    assert.ok(key in messages, `missing ${key}`);
    if (value && typeof value === "object") {
      for (const form of Object.keys(value)) assert.ok(messages[key][form].includes(RLO), `${key} (${form})`);
    } else if (/[A-Za-z]/.test(key.replace(/\{\w+\}|<[^>]+>/g, ""))) {
      assert.ok(messages[key].includes(RLO), key);
    }
  }
});
