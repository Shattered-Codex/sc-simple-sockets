import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Constants } from "../scripts/core/Constants.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// The gem choice prompt has its own SC theme: that one call may carry its
// own class instead, and nothing else in its file is exempt.
const OWN_THEME = new Map([["scripts/core/ui/GemChoicePrompt.js", "sc-sockets-gem-choice-dialog"]]);
// Files with dialogs from before #67: each must be found, so a scan that
// stopped matching would fail. No total count, so reverting #67 still passes.
const KNOWN = [
  "scripts/helpers/DialogHelper.js",
  "scripts/core/api/AddSocketWorkflow.js",
  "scripts/core/integrations/sc-more-activities/activities/socket-extraction/ScMoreActivitiesSocketExtractionActivityService.js",
  "scripts/core/integrations/sc-more-activities/activities/gem-reload/ScMoreActivitiesGemReloadActivityService.js",
  "scripts/core/integrations/sc-more-activities/activities/socket-recharge/ScMoreActivitiesSocketRechargeActivityService.js",
  "scripts/core/integrations/sc-more-activities/activities/socket-pool-recharge/ScMoreActivitiesSocketPoolRechargeActivityService.js"
];

const sources = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return sources(path);
  return entry.name.endsWith(".js") ? [path] : [];
});

/**
 * `text` with the same length and line breaks, but blank where it is not
 * code: comments always, and the inside of quotes and template literals
 * unless `keepStrings` (their `${…}` parts stay code). Positions found in
 * one mask hold in the other and in the source.
 */
function mask(text, { keepStrings = false } = {}) {
  const out = text.split("");
  const blank = (index) => { if (out[index] !== "\n") out[index] = " "; };
  const templates = []; // brace depth inside each open `${`
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (quote) {
      if (char === "\\") {
        if (!keepStrings) { blank(index); blank(index + 1); }
        index += 1;
        continue;
      }
      if (quote === "`" && char === "$" && next === "{") { index += 1; templates.push(0); quote = null; continue; }
      if (char === quote) { quote = null; continue; }
      if (!keepStrings) blank(index);
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") blank(index++);
      index -= 1;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      const stop = end === -1 ? text.length : end + 2;
      while (index < stop) blank(index++);
      index -= 1;
      continue;
    }
    if (templates.length && char === "{") templates[templates.length - 1] += 1;
    if (templates.length && char === "}") {
      if (templates[templates.length - 1] === 0) { templates.pop(); quote = "`"; continue; }
      templates[templates.length - 1] -= 1;
    }
    if (char === "'" || char === "\"" || char === "`") quote = char;
  }
  return out.join("");
}

/** The index of the bracket that closes the one opening at `start`, in masked code. */
function closing(code, start) {
  const open = code[start];
  const close = { "{": "}", "[": "]" }[open];
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    if (code[index] === open) depth += 1;
    else if (code[index] === close && --depth === 0) return index;
  }
  throw new Error("unbalanced");
}

/**
 * The checks on one call's object, `[start, end]` in the file. Returns why it
 * is not themed, or "" when it is: a single own `classes` array, no spread
 * that could replace it, holding the constant (or the file's own theme).
 */
function themeProblem(source, start, end, ownTheme = null) {
  const code = mask(source).slice(start, end + 1);
  const withStrings = mask(source, { keepStrings: true }).slice(start, end + 1);
  const keys = [];
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    const char = code[index];
    if (char === "{" || char === "[" || char === "(") depth += 1;
    else if (char === "}" || char === "]" || char === ")") depth -= 1;
    else if (depth === 1 && code.startsWith("...", index)) return "spreads another object";
    else if (depth === 1 && /^classes\s*:/.test(code.slice(index)) && !/[\w$.]/.test(code[index - 1])) keys.push(index);
  }
  if (keys.length !== 1) return keys.length ? "sets classes twice" : "has no classes";
  const open = code.indexOf("[", keys[0]);
  if (open === -1 || code.slice(keys[0], open).replace(/^classes\s*:/, "").trim()) return "has classes that are not an array";
  const array = code.slice(open, closing(code, open) + 1);
  if (/\bConstants\.DIALOG_THEME_CLASS\b/.test(array)) return "";
  if (ownTheme && withStrings.slice(open, closing(code, open) + 1).includes(`"${ownTheme}"`)) return "";
  return `has no ${Constants.DIALOG_THEME_CLASS}`;
}

describe("SC dialog theme", () => {
  test("the shared class is sc-sockets-dialog", () => {
    assert.equal(Constants.DIALOG_THEME_CLASS, "sc-sockets-dialog");
  });

  test("every DialogV2 confirm, prompt and wait the module opens carries it", () => {
    const calls = [];
    for (const file of sources(join(ROOT, "scripts"))) {
      const name = relative(ROOT, file).replaceAll("\\", "/");
      const source = readFileSync(file, "utf8");
      const code = mask(source);
      for (const match of code.matchAll(/DialogV2\s*\.\s*(confirm|prompt|wait|query|input)\s*\(/g)) {
        const where = `${name}:${source.slice(0, match.index).split("\n").length}`;
        const rest = code.slice(match.index + match[0].length);
        // A config passed through a variable could not be checked here.
        assert.match(rest, /^\s*\{/, `${where} passes its config inline`);
        const start = match.index + match[0].length + rest.indexOf("{");
        const problem = themeProblem(source, start, closing(code, start), OWN_THEME.get(name));
        assert.equal(problem, "", `${where} ${problem}`);
        calls.push(name);
      }
      assert.doesNotMatch(code, /new\s+(foundry\s*\.\s*applications\s*\.\s*api\s*\.\s*)?DialogV2\s*\(/, `${name} builds a DialogV2 directly`);
      assert.doesNotMatch(code, /\bDialogV2\s*\[/, `${name} calls DialogV2 through a computed name`);
    }
    for (const file of KNOWN) assert.ok(calls.includes(file), `no dialog found in ${file}`);
  });

  test("only code counts: comments, strings, a second classes key or a spread do not pass", () => {
    const check = (body, own = null) => {
      const source = `DialogV2.confirm(${body});`;
      const start = source.indexOf("{");
      return themeProblem(source, start, closing(mask(source), start), own);
    };
    assert.equal(check("{ title, classes: [Constants.DIALOG_THEME_CLASS] }"), "");
    assert.equal(check(`{ classes: ["dialog", Constants.DIALOG_THEME_CLASS], content: "https://a//b" } // note`), "");
    assert.equal(check("{ title, // classes: [Constants.DIALOG_THEME_CLASS]\n}"), "has no classes");
    assert.equal(check("{ title, /* classes: [Constants.DIALOG_THEME_CLASS] */ }"), "has no classes");
    assert.equal(check("{ content: `classes: [Constants.DIALOG_THEME_CLASS]` }"), "has no classes");
    assert.equal(check(`{ content: "classes: [Constants.DIALOG_THEME_CLASS]" }`), "has no classes");
    assert.equal(check("{ classes: [\"dialog\"], content: `${ { classes: [Constants.DIALOG_THEME_CLASS] } }` }"), "has no sc-sockets-dialog");
    assert.equal(check("{ classes: [Constants.DIALOG_THEME_CLASS], classes: [] }"), "sets classes twice");
    assert.equal(check("{ classes: [Constants.DIALOG_THEME_CLASS], ...options }"), "spreads another object");
    assert.equal(check("{ classes: themeOr([Constants.DIALOG_THEME_CLASS]) }"), "has classes that are not an array");
    assert.equal(check(`{ classes: ["Constants.DIALOG_THEME_CLASS"] }`), "has no sc-sockets-dialog");
    assert.equal(check(`{ classes: ["sc-sockets-gem-choice-dialog"] }`, "sc-sockets-gem-choice-dialog"), "");
    assert.equal(check(`{ classes: ["sc-sockets-gem-choice-dialog"] }`), "has no sc-sockets-dialog");
  });
});
