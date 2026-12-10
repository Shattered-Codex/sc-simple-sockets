import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";

const FILES = ["lang/en.json", "lang/pt-BR.json"];
const read = (file) => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));

/**
 * What Foundry does with a translation file (foundry.utils.expandObject):
 * every key with a dot becomes a path. A text that is also the parent of
 * another key cannot be expanded, and Foundry rejects the whole file.
 */
function expand(source, path = []) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    const parts = key.split(".");
    let node = out;
    parts.forEach((part, index) => {
      const at = [...path, ...parts.slice(0, index + 1)].join(".");
      if (index === parts.length - 1) {
        const next = value && typeof value === "object" ? expand(value, [...path, ...parts]) : value;
        if (Object.hasOwn(node, part) && (typeof node[part] !== "object" || typeof next !== "object")) {
          throw new Error(`"${at}" is both a text and a group`);
        }
        node[part] = typeof next === "object" && typeof node[part] === "object" ? { ...node[part], ...next } : next;
        return;
      }
      if (Object.hasOwn(node, part) && (node[part] === null || typeof node[part] !== "object")) {
        throw new Error(`"${at}" is a text and the parent of "${[...path, ...parts].join(".")}"`);
      }
      node = node[part] ??= {};
    });
  }
  return out;
}

const keysOf = (tree, prefix = "") => Object.entries(tree).flatMap(([key, value]) => (
  value && typeof value === "object" ? keysOf(value, `${prefix}${key}.`) : [`${prefix}${key}`]
));

describe("lang files", () => {
  for (const file of FILES) {
    test(`${file} expands the way Foundry reads it, with no text that is also a group`, () => {
      assert.doesNotThrow(() => expand(read(file)));
    });
  }

  test("the expansion catches a text that is also a parent", () => {
    assert.throws(() => expand({ Catalog: { shortRest: "Short rest", "shortRest.Hint": "…" } }), /Catalog\.shortRest/);
  });

  test("en and pt-BR have the same keys", () => {
    const [en, pt] = FILES.map((file) => new Set(keysOf(expand(read(file)))));
    assert.deepEqual([...en].filter((key) => !pt.has(key)), []);
    assert.deepEqual([...pt].filter((key) => !en.has(key)), []);
  });

  // Constants.formatCount picks `<key>One` for a count of 1: it must stand
  // beside its plural key and take the same values.
  for (const file of FILES) {
    test(`${file}: every singular "…One" text with {count} has a plural sibling with the same placeholders`, () => {
      const texts = new Map();
      const collect = (tree, prefix = "") => {
        for (const [key, value] of Object.entries(tree)) {
          if (value && typeof value === "object") collect(value, `${prefix}${key}.`);
          else texts.set(`${prefix}${key}`, value);
        }
      };
      collect(expand(read(file)));
      const placeholders = (text) => [...String(text).matchAll(/{[^}]+}/g)].map(([name]) => name).sort();
      const singulars = [...texts.keys()].filter((key) => key.endsWith("One") && texts.get(key).includes("{count}"));
      assert.ok(singulars.length >= 8);
      for (const key of singulars) {
        const plural = key.slice(0, -"One".length);
        assert.ok(texts.has(plural), `${key} has no ${plural}`);
        assert.deepEqual(placeholders(texts.get(key)), placeholders(texts.get(plural)), key);
      }
    });
  }
});
