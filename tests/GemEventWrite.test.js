import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import { runGemEventWrite } from "../scripts/core/ui/gemEventWrite.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

/** Minimal ApplicationV2 for loading GemGrantDialog outside Foundry. */
class FakeApplicationV2 {
  static DEFAULT_OPTIONS = {};
  constructor() {
    this.closed = false;
    this.renders = 0;
  }
  render() { this.renders += 1; return this; }
  close() { this.closed = true; return this; }
}

/** Loads the dialog on the shared stubs plus the two application classes it extends. */
async function loadGrantDialog() {
  globalThis.foundry.applications.api = { ApplicationV2: FakeApplicationV2, HandlebarsApplicationMixin: (Base) => Base };
  const { GemGrantDialog } = await import("../scripts/core/ui/GemGrantDialog.js");
  return GemGrantDialog;
}

const FORM = { "pool.0.ref": "effect:aura", "pool.0.id": "o1", "pool.0.on": true, "pool.0.label": "", count: 1, mode: "player", permanence: "untilExtracted", question: "" };

/** An open grant dialog on a valid grant whose `apply` returns `result`. */
async function openDialog(apply) {
  const GemGrantDialog = await loadGrantDialog();
  const dialog = new GemGrantDialog({
    kind: "grant",
    consequence: { id: "g", type: "grant", question: "", options: [{ id: "o1", ref: { type: "effect", id: "aura" }, label: "" }],
      count: 1, mode: "player", permanence: "untilExtracted" },
    validate: () => [],
    apply
  });
  const dom = new JSDOM('<form><button type="submit">Apply</button></form>');
  Object.defineProperty(dialog, "element", { value: dom.window.document.querySelector("form") });
  const submit = () => GemGrantDialog.DEFAULT_OPTIONS.form.handler.call(dialog, { preventDefault() {} }, dialog.element, { object: { ...FORM } });
  return { dialog, submit, button: dialog.element.querySelector("button") };
}

describe("gem event writes", () => {
  beforeEach(() => installFoundryStubs());
  afterEach(() => clearFoundryStubs());

  test("success is anything but false, { success: false } or a throw", async () => {
    for (const result of [undefined, null, true, { success: true }, { id: "doc" }]) {
      assert.deepEqual(await runGemEventWrite(() => result), { ok: true, message: "" }, JSON.stringify(result));
    }
  });

  test("false and { success: false } are refusals, with the message when given", async () => {
    assert.deepEqual(await runGemEventWrite(() => false), { ok: false, message: "" });
    assert.deepEqual(await runGemEventWrite(async () => ({ success: false, message: "GM only" })),
      { ok: false, message: "GM only" });
  });

  test("a throw is a failure that carries the error", async () => {
    const error = new Error("offline");
    const result = await runGemEventWrite(() => { throw error; });
    assert.equal(result.ok, false);
    assert.equal(result.message, "offline");
    assert.equal(result.error, error);
  });

  test("grant dialog: a refused Apply (no throw) keeps the dialog open and Apply usable", async () => {
    const warnings = [];
    globalThis.ui = { notifications: { warn: (message) => warnings.push(message) } };
    try {
      for (const refusal of [false, { success: false, message: "Only the GM edits gem events." }]) {
        const applied = [];
        const { dialog, submit, button } = await openDialog(async (data) => { applied.push(data); return refusal; });
        await submit();
        assert.equal(applied.length, 1);
        assert.equal(dialog.closed, false, "the draft must not be lost");
        assert.equal(button.disabled, false);
      }
      assert.deepEqual(warnings, [
        "The grant was not saved. Your changes are still in the dialog.",
        "Only the GM edits gem events."
      ]);
    } finally {
      delete globalThis.ui;
    }
  });

  test("grant dialog: a successful Apply closes it; a second submit while saving writes nothing", async () => {
    let release;
    const applied = [];
    const { dialog, submit } = await openDialog((data) => {
      applied.push(data);
      return new Promise((resolve) => { release = resolve; });
    });
    const first = submit();
    await submit();
    release(undefined);
    await first;
    assert.equal(applied.length, 1);
    assert.equal(dialog.closed, true);
    assert.deepEqual(applied[0], {
      question: "", options: [{ id: "o1", ref: { type: "effect", id: "aura" }, label: "" }], count: 1, mode: "player", permanence: "untilExtracted"
    });
  });
});
