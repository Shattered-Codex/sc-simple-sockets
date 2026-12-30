import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import {
  buildGrantFormContext,
  kindLabel,
  problemsByField,
  readGrantForm,
  showGrantProblems
} from "../scripts/core/ui/gemGrantForm.js";
import { gemEventLabelKeys, gemEventProblemMessage } from "../scripts/core/ui/gemEventLabels.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const GRANT = {
  id: "g1",
  type: "grant",
  question: "",
  options: [{ id: "o-aura", ref: { type: "effect", id: "aura" }, label: "" }],
  count: 1,
  mode: "player",
  permanence: "untilExtracted"
};

const TEMP = { id: "t", type: "tempGrant", question: "", options: [], count: 1, mode: "player", duration: { type: "untilShortRest" } };

const SOURCES = {
  effects: [{ id: "aura", name: "Aura", img: "aura.webp" }, { id: "ward", name: "Ward", img: "" }],
  activities: [{ id: "scrying", name: "Scrying", img: "" }, { id: "glow", name: "Glow", img: "" }]
};

let ids = 0;
const newId = () => `new${++ids}`;

describe("gem grant form", () => {
  beforeEach(() => {
    installFoundryStubs();
    ids = 0;
  });
  afterEach(() => clearFoundryStubs());

  test("the dialog names the grant by its consequence type", () => {
    assert.equal(kindLabel("grant"), "Grant from the gem");
    assert.equal(kindLabel("tempGrant"), "Temporary grant");
  });

  describe("reading the form", () => {
    test("checked pool rows become options: saved ones keep their id, new ones get one; the patch has no type", () => {
      const data = readGrantForm("grant", {
        "pool.0.ref": "effect:aura", "pool.0.id": "o-aura", "pool.0.on": true, "pool.0.label": " Aura ward ",
        "pool.1.ref": "effect:ward", "pool.1.id": "", "pool.1.on": false, "pool.1.label": "",
        "pool.2.ref": "activity:scrying", "pool.2.id": "", "pool.2.on": true, "pool.2.label": "",
        count: 2, mode: "random", permanence: "permanent", question: "  Pick one  "
      }, { newId });
      assert.deepEqual(data, {
        question: "Pick one",
        options: [
          { id: "o-aura", ref: { type: "effect", id: "aura" }, label: "Aura ward" },
          { id: "new1", ref: { type: "activity", id: "scrying" }, label: "" }
        ],
        count: 2,
        mode: "random",
        permanence: "permanent"
      });
    });

    test("a temporary grant reads its duration; rounds only when it lasts rounds", () => {
      const base = { "pool.0.ref": "effect:ward", "pool.0.on": true, count: 1, mode: "player" };
      assert.deepEqual(readGrantForm("tempGrant", { ...base, "duration.type": "rounds", "duration.rounds": 3 }, { newId }).duration,
        { type: "rounds", rounds: 3 });
      assert.deepEqual(readGrantForm("tempGrant", { ...base, "duration.type": "untilLongRest", "duration.rounds": 3 }, { newId }).duration,
        { type: "untilLongRest" });
      assert.deepEqual(readGrantForm("tempGrant", { ...base, "duration.type": "bogus" }, { newId }).duration,
        { type: "untilShortRest" });
    });

    test("another type reads nothing", () => {
      assert.deepEqual(readGrantForm("message", { text: "Hi" }), {});
    });
  });

  describe("form context", () => {
    test("the pool lists effects and activities; the count says how many are selected and when it grants all", () => {
      const draft = { ...GRANT, count: 2, options: [
        { id: "a", ref: { type: "effect", id: "aura" }, label: "" },
        { id: "b", ref: { type: "activity", id: "glow" }, label: "Glow" }
      ] };
      const { pool } = buildGrantFormContext({ kind: "grant", draft, sources: SOURCES });
      assert.deepEqual(pool.effects.map((row) => [row.ref, row.on]), [["effect:aura", true], ["effect:ward", false]]);
      assert.deepEqual(pool.activities.map((row) => [row.ref, row.on, row.label]), [["activity:scrying", false, ""], ["activity:glow", true, "Glow"]]);
      assert.equal(pool.count.of, "of 2 selected");
      assert.equal(pool.count.all, "Same as the total: grants all, no prompt and no roll.");
      assert.deepEqual([pool.count.canDecrease, pool.count.canIncrease], [true, false]);
      assert.ok(pool.permanence);
      assert.equal(pool.duration, undefined);
    });

    test("each row says its kind, and the question shows what the prompt asks when it is empty", () => {
      const draft = { ...GRANT, count: 2, options: [] };
      const { pool } = buildGrantFormContext({ kind: "grant", draft, sources: SOURCES });
      assert.deepEqual([...pool.effects, ...pool.activities].map((row) => row.kindLabel), ["effect", "effect", "activity", "activity"]);
      assert.equal(pool.question.placeholder, "Choose 2");
    });

    test("an option the gem no longer has stays on its own row, with its problem, so it can be unchecked", () => {
      const draft = { ...GRANT, options: [
        { id: "a", ref: { type: "effect", id: "aura" }, label: "" },
        { id: "b", ref: { type: "effect", id: "gone" }, label: "Old Ward" }
      ] };
      const problems = [{ field: "options.1.ref", code: "grant-option-missing", params: {} }];
      const context = buildGrantFormContext({ kind: "grant", draft, sources: SOURCES, problems });
      const missing = context.pool.effects.find((row) => row.missing);
      assert.equal(missing.name, "Old Ward");
      assert.equal(missing.on, true);
      assert.equal(missing.errorFor, "options.1.ref");
      assert.equal(missing.error, "No longer on this gem. Uncheck it or pick another.");
      assert.equal(context.hasErrors, true);
    });

    test("a temporary grant has a duration instead of a permanence, and the extra-grant note", () => {
      const draft = { ...TEMP, duration: { type: "rounds", rounds: 2 } };
      const { pool } = buildGrantFormContext({ kind: "tempGrant", draft, sources: SOURCES });
      assert.equal(pool.permanence, undefined);
      assert.deepEqual(pool.duration.options.map((option) => [option.value, option.checked]),
        [["untilShortRest", false], ["untilLongRest", false], ["rounds", true]]);
      assert.equal(pool.duration.isRounds, true);
      assert.match(pool.duration.roundsHint, /^Ends after 2 rounds of combat at the start of a new round\./);
      assert.match(pool.info, /^A temporary grant is extra/);
    });

    test("a warning on a row explains it without blocking Apply", () => {
      const draft = { ...TEMP, options: [{ id: "x", ref: { type: "effect", id: "aura" }, label: "" }] };
      const problems = [{ field: "options.0.ref", code: "temp-overlaps-grant", severity: "warning", params: {} }];
      const context = buildGrantFormContext({ kind: "tempGrant", draft, sources: SOURCES, problems });
      const row = context.pool.effects.find((entry) => entry.ref === "effect:aura");
      assert.equal(row.warning, "Also in the main grant: when it is already granted, it is skipped here.");
      assert.equal(context.hasErrors, false);
    });

    test("a random roll explains that it posts nothing by itself; a gem without effects or activities says so", () => {
      assert.match(buildGrantFormContext({ kind: "grant", draft: { ...GRANT, mode: "random" }, sources: SOURCES }).pool.mode.hint,
        /^A roll posts nothing by itself/);
      assert.equal(buildGrantFormContext({ kind: "grant", draft: { ...GRANT, options: [] }, sources: {} }).pool.empty,
        "This gem has no passive effects or activities.");
    });
  });

  describe("messages", () => {
    test("errors on fields the form does not show go to the top of the dialog", () => {
      const split = problemsByField([{ field: "type", code: "grant-only-inserted", params: {} }], "grant");
      assert.deepEqual(split.step, ["A grant only works when the gem is inserted."]);
    });

    test("every code the logic returns for a grant has UI text", () => {
      const codes = ["grant-pool-empty", "grant-count-invalid", "grant-option-missing", "grant-option-not-passive",
        "grant-option-duplicate", "grant-option-id-empty", "grant-option-id-duplicate", "grant-duplicate", "grant-only-inserted",
        "regrant-needs-grant", "regrant-permanent", "regrant-socketed-only",
        "temp-pool-empty", "temp-count-invalid", "temp-option-missing", "temp-option-not-passive", "temp-option-duplicate",
        "temp-option-id-empty", "temp-option-id-duplicate", "temp-rounds-invalid", "temp-overlaps-grant", "temp-not-extracted", "temp-exists"];
      const keys = new Set(gemEventLabelKeys());
      for (const code of codes) assert.ok(keys.has(`Validation.${code}`), `no text for ${code}`);
    });

    test("an unknown code falls back to the problem's own message", () => {
      assert.equal(gemEventProblemMessage({ code: "something-new", params: {}, message: "From the logic" }), "From the logic");
    });
  });

  test("problems are shown in place: slots filled or hidden, fields marked, Apply follows", () => {
    const dom = new JSDOM(`<form>
      <div data-step-errors></div>
      <input name="question" value=""><p data-error-for="question" hidden></p>
      <p data-error-for="options" hidden></p>
      <input name="duration.rounds" value="0"><p data-error-for="duration.rounds" hidden></p>
      <button type="submit" data-step-apply></button>
    </form>`);
    const root = dom.window.document.querySelector("form");
    showGrantProblems(root, [
      { field: "options", code: "temp-pool-empty", params: {} },
      { field: "duration.rounds", code: "temp-rounds-invalid", params: {} }
    ], "tempGrant");
    assert.equal(root.querySelector('[data-error-for="options"]').textContent, "Pick at least one effect or activity.");
    assert.equal(root.querySelector('[data-error-for="duration.rounds"]').hidden, false);
    assert.equal(root.querySelector('[name="duration.rounds"]').getAttribute("aria-invalid"), "true");
    assert.equal(root.querySelector('[data-error-for="question"]').hidden, true);
    assert.equal(root.querySelector("[data-step-apply]").disabled, true);

    showGrantProblems(root, [{ field: "options.0.ref", code: "temp-overlaps-grant", severity: "warning" }], "tempGrant");
    assert.equal(root.querySelector('[data-error-for="options"]').hidden, true);
    assert.equal(root.querySelector("[data-step-apply]").disabled, false, "a warning alone never blocks Apply");
    dom.window.close();
  });
});

// The template is compiled with the Handlebars of the Foundry install next to this data folder; the module
// has no Handlebars of its own, so without that install these tests are skipped.
const TEMPLATE_ROOT = new URL("../", import.meta.url).pathname;
const Handlebars = await (async () => {
  try {
    const { createRequire } = await import("node:module");
    return createRequire(`${TEMPLATE_ROOT}../../../../app/package.json`)("handlebars");
  } catch {
    return null;
  }
})();

describe("grant dialog template", { skip: Handlebars ? false : "Foundry's Handlebars is not installed next to this module" }, () => {
  const root = TEMPLATE_ROOT;
  beforeEach(() => installFoundryStubs());
  afterEach(() => clearFoundryStubs());

  const render = async (kind, draft) => {
    const { readFileSync } = await import("node:fs");
    const template = Handlebars.compile(readFileSync(`${root}templates/gem-events/grant-dialog.hbs`, "utf8"));
    const html = template({ ...buildGrantFormContext({ kind, draft, sources: SOURCES }), applyDisabled: false });
    const dom = new JSDOM(`<form>${html}</form>`);
    return dom.window.document.querySelector("form");
  };

  test("the form keeps its field names, actions and validation slots", async () => {
    const form = await render("grant", { ...GRANT, options: [
      { id: "o-aura", ref: { type: "effect", id: "aura" }, label: "" },
      { id: "o-glow", ref: { type: "activity", id: "glow" }, label: "Glow" }
    ] });
    const names = [...form.querySelectorAll("[name]")].map((field) => field.name);
    for (const name of ["pool.0.ref", "pool.0.id", "pool.0.on", "pool.0.label", "count", "mode", "question", "permanence"]) assert.ok(names.includes(name), name);
    assert.deepEqual([...form.querySelectorAll("[data-action]")].map((node) => node.dataset.action),
      ["editLabel", "editLabel", "countDown", "countUp", "cancel"]);
    for (const slot of ["options", "count", "question"]) assert.ok(form.querySelector(`[data-error-for="${slot}"]`), slot);
    assert.ok(form.querySelector("[data-step-errors]") && form.querySelector("[data-step-apply]"));
    // Mode and permanence stay real radios in a labelled radiogroup.
    const groups = [...form.querySelectorAll('[role="radiogroup"]')].map((group) => [group.getAttribute("aria-label"), group.querySelectorAll('input[type="radio"]').length]);
    assert.deepEqual(groups, [["Decided by", 2], ["Lasts", 2]]);
  });

  test("a custom label is on demand: hidden until written, opened by the row's pencil", async () => {
    const form = await render("grant", { ...GRANT, options: [
      { id: "o-aura", ref: { type: "effect", id: "aura" }, label: "" },
      { id: "o-glow", ref: { type: "activity", id: "glow" }, label: "Glow" }
    ] });
    const aura = form.querySelector('[name="pool.0.label"]');
    const glow = [...form.querySelectorAll('[name$=".label"]')].find((field) => field.value === "Glow");
    assert.equal(aura.hidden, true);
    assert.equal(glow.hidden, false);
    const pencil = form.querySelector(`[aria-controls="${aura.id}"]`);
    assert.equal(pencil.getAttribute("aria-expanded"), "false");
    assert.equal(pencil.getAttribute("aria-label"), "Label on the prompt (empty: its name)");
    // An unchecked row has neither the pencil nor the field.
    assert.equal(form.querySelectorAll('[data-action="editLabel"]').length, 2);
    assert.equal(form.querySelector('[name="question"]').placeholder, "Choose 1");
  });
});
