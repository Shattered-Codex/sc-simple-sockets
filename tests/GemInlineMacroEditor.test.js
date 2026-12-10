import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createHandlebars } from "./support/handlebars.js";

const TEMPLATE = readFileSync(new URL("../templates/gem-events/macro-editor.hbs", import.meta.url), "utf8");

/** Minimal ApplicationV2 for loading the editor outside Foundry. */
class FakeApplicationV2 {
  static DEFAULT_OPTIONS = {};
  constructor(options = {}) { this.options = options; this.id = options.id; this.state = 1; this.closed = false; }
  render() { return this; }
  close() { this.closed = true; this.state = -1; return this; }
  async _prepareContext() { return {}; }
}

async function load() {
  globalThis.foundry.applications.api = { ApplicationV2: FakeApplicationV2, HandlebarsApplicationMixin: (Base) => Base };
  return (await import("../scripts/core/ui/GemInlineMacroEditor.js")).GemInlineMacroEditor;
}

/** The world's rules as the trust service gives them. */
function trust({ mode = "approved", approved = [], canApprove = true, approve = async () => true } = {}) {
  return { mode: () => mode, isApproved: (text) => approved.includes(text), canApprove: () => canApprove, approve };
}

describe("GemInlineMacroEditor", () => {
  let warnings;
  beforeEach(() => {
    installFoundryStubs({ isGM: true });
    warnings = [];
    globalThis.ui = { notifications: { warn: (message) => warnings.push(message), error: (message) => warnings.push(message) } };
  });
  afterEach(() => {
    delete globalThis.ui;
    clearFoundryStubs();
  });

  test("the state says whether the text as typed runs: off, all, approved, unapproved (may approve), pending (a GM must), empty", async () => {
    const Editor = await load();
    assert.equal(Editor.status("x", trust({ mode: "off" })).state, "off");
    assert.equal(Editor.status("x", trust({ mode: "all" })).state, "all");
    assert.equal(Editor.status("return 1;", trust({ approved: ["return 1;"] })).state, "approved");
    const mine = Editor.status("return 2;", trust());
    assert.deepEqual([mine.state, mine.canApprove], ["unapproved", true]);
    assert.equal(Editor.status("return 2;", trust({ canApprove: false })).state, "pending");
    assert.equal(Editor.status("  ", trust()).state, "empty");
    assert.match(Editor.status("x", trust({ mode: "off" })).text, /off in this world/);
  });

  test("Save hands the trimmed text to onSave and closes; the write approves it, not the editor", async () => {
    const Editor = await load();
    const saved = [];
    let approvals = 0;
    const editor = new Editor({ target: "t1", trust: trust({ approve: async () => { approvals += 1; return true; } }),
      onSave: async (script) => { saved.push(script); return { success: true }; } });
    assert.equal(await editor.save("  return 1;  "), true);
    assert.deepEqual(saved, ["return 1;"]);
    assert.equal(approvals, 0);
    assert.equal(editor.closed, true);
  });

  test("a refused or failing save keeps the window open and says so; text past the limit is never sent", async () => {
    const Editor = await load();
    const refused = new Editor({ target: "t2", trust: trust(), onSave: async () => ({ success: false, message: "GM only" }) });
    assert.equal(await refused.save("return 1;"), false);
    assert.equal(refused.closed, false);
    assert.deepEqual(warnings, ["GM only"]);

    let sent = 0;
    const long = new Editor({ target: "t3", trust: trust(), maxLength: 5, onSave: async () => { sent += 1; } });
    assert.equal(await long.save("return 123;"), false);
    assert.equal(sent, 0);
    assert.match(warnings.at(-1), /at most 5 characters/);
  });

  test("a save whose approval was not confirmed stays open and says so; where approval is not expected it closes", async () => {
    const Editor = await load();
    const unconfirmed = new Editor({ target: "t4", trust: trust(), onSave: async () => ({ success: true, scriptApproved: false }) });
    assert.equal(await unconfirmed.save("return 1;"), false);
    assert.equal(unconfirmed.closed, false);
    assert.match(warnings.at(-1), /could not be approved/);

    const player = new Editor({ target: "t5", trust: trust({ canApprove: false }), onSave: async () => ({ success: true, scriptApproved: false }) });
    assert.equal(await player.save("return 1;"), true, "a user who may not approve saves for a GM to approve later");
    assert.equal(player.closed, true);
  });

  /** The editor's window as the real template draws it for this user. */
  async function drawn(editor) {
    const html = createHandlebars().compile(TEMPLATE)(await editor._prepareContext({}));
    return new JSDOM(`<form>${html}</form>`).window.document;
  }

  test("a player reads the macro: a readonly field (not disabled), no Save, no variable buttons, Close", async () => {
    const Editor = await load();
    game.user.isGM = false;
    const editor = new Editor({ target: "p1", script: "return actor.name;", trust: trust({ canApprove: false }),
      variables: [{ name: "actor", kind: "Actor", description: "The bearer" }], onSave: async () => ({ success: true }) });
    assert.equal(editor.readOnly, true);
    const doc = await drawn(editor);
    const field = doc.querySelector('textarea[name="script"]');
    assert.ok(field, "the script, in a field");
    assert.equal(field.value, "return actor.name;");
    assert.equal(field.readOnly, true);
    assert.equal(field.disabled, false, "readonly keeps it focusable, read aloud and selectable");
    assert.ok(field.getAttribute("aria-label"));
    assert.equal(doc.querySelector("code-mirror"), null);
    assert.equal(doc.querySelector('[data-action="save"]'), null);
    assert.equal(doc.querySelector('[data-action="insertVariable"]'), null);
    assert.equal(doc.querySelector('[data-action="approve"]'), null);
    assert.match(doc.querySelector('[data-action="cancel"]').textContent, /Close/);
    assert.match(doc.querySelector(".sc-sockets-gem-macro__readonly").textContent, /Only a GM/);
  });

  test("a GM edits it: the code editor, Save and the variables", async () => {
    const Editor = await load();
    const editor = new Editor({ target: "g1", script: "return 1;", trust: trust(),
      variables: [{ name: "actor", kind: "Actor", description: "The bearer" }], onSave: async () => ({ success: true }) });
    assert.equal(editor.readOnly, false);
    const doc = await drawn(editor);
    assert.ok(doc.querySelector('code-mirror[name="script"]'));
    assert.equal(doc.querySelector("textarea"), null);
    assert.ok(doc.querySelector('[data-action="save"]'));
    assert.ok(doc.querySelector('[data-action="insertVariable"]'));
  });

  test("a player's save is refused before onSave, with a word; nothing is inserted either", async () => {
    const Editor = await load();
    game.user.isGM = false;
    let sent = 0;
    const editor = new Editor({ target: "p2", script: "return 1;", trust: trust({ canApprove: false }),
      variables: [{ name: "actor" }], onSave: async () => { sent += 1; return { success: true }; } });
    assert.equal(await editor.save("return 2;"), false);
    assert.equal(sent, 0);
    assert.equal(editor.closed, false);
    assert.match(warnings.at(-1), /Only a GM can change this macro/);
    assert.equal(editor.insertVariable("actor"), false);
  });

  test("a GM who opens it to read (a socketed copy) gets the same read-only window", async () => {
    const Editor = await load();
    let sent = 0;
    const editor = new Editor({ target: "g2", script: "return 1;", trust: trust(), readOnly: true, onSave: async () => { sent += 1; } });
    assert.equal(editor.readOnly, true);
    assert.equal(await editor.save("return 2;"), false);
    assert.equal(sent, 0);
    assert.ok((await drawn(editor)).querySelector("textarea[readonly]"));
  });

  test("a GM reading a not-yet-approved macro (a socketed copy) gets no Approve: no button, and the action approves nothing", async () => {
    const Editor = await load();
    let approvals = 0;
    const editor = new Editor({ target: "g3", script: "return 1;", readOnly: true,
      trust: trust({ approve: async () => { approvals += 1; return true; } }), onSave: async () => ({ success: true }) });
    const context = await editor._prepareContext({});
    assert.equal(context.mayApprove, false);
    // It still says it is not approved, but asks nothing it does not offer (no "save it, or Approve").
    assert.equal(context.status.state, "pending");
    assert.equal(context.status.canApprove, false);
    assert.doesNotMatch(context.status.text, /save it|Approve/);
    const doc = await drawn(editor);
    assert.equal(doc.querySelector('[data-action="approve"]'), null);
    assert.equal(doc.querySelector('[data-action="save"]'), null);
    // A GM is told why it reads only here (a socketed copy), not that only a GM may change it.
    assert.match(doc.querySelector(".sc-sockets-gem-macro__readonly").textContent, /in a socket/);
    assert.equal(await editor.save("return 2;"), false);
    assert.match(warnings.at(-1), /in a socket/);
    await Editor.DEFAULT_OPTIONS.actions.approve.call(editor);
    assert.equal(approvals, 0);
    assert.equal(editor.refreshStatus().canApprove, false);

    // The same GM editing it still may approve.
    const editing = new Editor({ target: "g4", script: "return 1;", trust: trust({ approve: async () => { approvals += 1; return true; } }) });
    assert.ok((await drawn(editing)).querySelector('[data-action="approve"]'));
  });

  test("a read-only window opened again shows the script as stored now, not the older text", async () => {
    const Editor = await load();
    game.user.isGM = false;
    const first = Editor.open({ target: "same-ro", script: "return 'old';", trust: trust({ canApprove: false }) });
    const again = Editor.open({ target: "same-ro", script: "return 'new';", trust: trust({ canApprove: false }) });
    assert.equal(again, first);
    assert.equal(first.config.script, "return 'new';");
    assert.equal((await drawn(first)).querySelector('textarea[name="script"]').value, "return 'new';");
    first.close();
    first._onClose?.();
  });

  test("one window per consequence: opening it again brings the same one back, answering to the new caller", async () => {
    const Editor = await load();
    const first = Editor.open({ target: "same", trust: trust(), onSave: () => "first" });
    const again = Editor.open({ target: "same", trust: trust(), onSave: () => "second" });
    assert.equal(again, first);
    assert.equal(await first.config.onSave(), "second");
    first.close();
    first._onClose?.();
    assert.notEqual(Editor.open({ target: "same", trust: trust() }), first);
  });
});
