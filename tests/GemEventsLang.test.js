import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { gemEventLabel, gemEventLabelKeys } from "../scripts/core/ui/gemEventLabels.js";

const ROOT = new URL("../", import.meta.url).pathname;
const FILES = ["lang/en.json", "lang/pt-BR.json"];
const PREFIX = "SCSockets.GemEvents.";
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const lookup = (tree, key) => key.split(".").reduce((node, part) => (node && typeof node === "object" ? node[part] : undefined), tree);

/** Keys built at run time, which a scan of the source cannot see. */
const DYNAMIC_KEYS = [
  // SocketsConfigApp#buildGemEventsFields: `SCSockets.GemEvents.Setting.${labelKey|hintKey}`.
  "Setting.Hidden", "Setting.HiddenHint", "Setting.ReadOnly", "Setting.ReadOnlyHint"
];

/** Every literal `SCSockets.GemEvents.<key>` written in the module's scripts and templates. */
function keysInSource() {
  const found = new Set();
  const visit = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(relative);
      else if (/\.(js|mjs|hbs)$/.test(entry.name)) {
        const text = fs.readFileSync(path.join(ROOT, relative), "utf8");
        for (const match of text.matchAll(/SCSockets\.GemEvents\.([A-Za-z0-9_.-]+)/g)) {
          // A key followed by `${…}` is built at run time (DYNAMIC_KEYS).
          if (!match[1].endsWith(".")) found.add(match[1]);
        }
      }
    }
  };
  visit("scripts");
  visit("templates");
  return [...found];
}

describe("gem events text in the lang files", () => {
  globalThis.game ??= {};

  for (const file of FILES) {
    test(`${file} has every key the UI uses: its labels, the keys written in the source, and the ones built at run time`, () => {
      const tree = read(file);
      const keys = new Set([...gemEventLabelKeys(), ...keysInSource(), ...DYNAMIC_KEYS]);
      const missing = [...keys].filter((key) => typeof lookup(tree, `${PREFIX}${key}`) !== "string");
      assert.deepEqual(missing, []);
    });
  }

  test("the English file says what the labels say, so the fallback and the lang never drift", () => {
    const tree = read("lang/en.json");
    const different = gemEventLabelKeys().filter((key) => lookup(tree, `${PREFIX}${key}`) !== gemEventLabel(key));
    assert.deepEqual(different, []);
  });

  test("the scan sees the setting's own keys", () => {
    const keys = keysInSource();
    for (const key of ["Setting.Section", "Setting.Name", "Setting.Hint", "Setting.NotSaved"]) assert.ok(keys.includes(key), key);
  });
});
