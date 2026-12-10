import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import { Constants } from "../scripts/core/Constants.js";
import { GemEventInstanceService } from "../scripts/core/services/GemEventInstanceService.js";
import { GemEventViewModelBuilder } from "../scripts/domain/gems/events/GemEventViewModelBuilder.js";
import { GemEventsPane } from "../scripts/core/ui/GemEventsPane.js";
import { GemSheetExtension } from "../scripts/core/GemSheetExtension.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("GemEventsPane: Ask again on a socketed copy", () => {
  let originalAskAgain;

  beforeEach(() => {
    installFoundryStubs({ isGM: true });
    originalAskAgain = GemEventInstanceService.askAgain;
  });

  afterEach(() => {
    GemEventInstanceService.askAgain = originalAskAgain;
    clearFoundryStubs();
  });

  /** Clicks Ask again on a temporary gem sheet; returns the socketRef sent and the renders. */
  async function askAgainWith(result) {
    const hostItem = { uuid: "Actor.a.Item.host" };
    const sheet = {
      renders: [],
      rendered: true,
      parts: { [GemSheetExtension.DETAILS_PART_ID]: {} },
      render(options) { this.renders.push(options ?? null); },
      item: { [Constants.PROP_SOCKET_SOURCE]: { hostItem, slotIndex: 2, gemInstanceId: "gi-1" } }
    };
    const sent = [];
    GemEventInstanceService.askAgain = async (socketRef) => { sent.push(socketRef); return result; };

    // A fresh pane per sheet, as each render of the host sheet produces.
    const dom = new JSDOM(`<section><div data-sc-sockets="gem-events">
      <ol><li data-gem-automation="a1"><ol><li data-gem-consequence="grant">
        <button type="button" data-gem-event-action="askAgain">Ask again</button>
      </li></ol></li></ol></div></section>`);
    GemEventsPane.bind(sheet, dom.window.document.querySelector("section"));
    dom.window.document.querySelector('[data-gem-event-action="askAgain"]').click();
    for (let tick = 0; tick < 5; tick += 1) await settle();
    dom.window.close();
    return { sent, renders: sheet.renders };
  }

  test("a changed grant re-renders only the +Details part of the inspected sheet, with the socket it came from", async () => {
    const { sent, renders } = await askAgainWith({ success: true, changed: true });
    assert.deepEqual(sent, [{ hostUuid: "Actor.a.Item.host", slotIndex: 2, gemInstanceId: "gi-1" }]);
    assert.deepEqual(renders, [{ parts: [GemSheetExtension.DETAILS_PART_ID] }]);
  });

  test("two socketed gems without a uuid have panes of their own: an Ask again that waits does not hold up the other", async () => {
    const hostItem = { uuid: "Actor.a.Item.host" };
    const sent = [];
    // The first player never answers.
    GemEventInstanceService.askAgain = (socketRef) => { sent.push(socketRef.slotIndex); return new Promise(() => {}); };
    const doms = [];
    for (const slotIndex of [0, 1]) {
      const sheet = { rendered: true, parts: {}, render() {}, item: { [Constants.PROP_SOCKET_SOURCE]: { hostItem, slotIndex, gemInstanceId: `gi-${slotIndex}` } } };
      const dom = new JSDOM(`<section><div data-sc-sockets="gem-events">
        <button type="button" data-gem-event-action="askAgain">Ask again</button></div></section>`);
      GemEventsPane.bind(sheet, dom.window.document.querySelector("section"));
      dom.window.document.querySelector('[data-gem-event-action="askAgain"]').click();
      for (let tick = 0; tick < 3; tick += 1) await settle();
      doms.push(dom);
    }
    assert.deepEqual(sent, [0, 1]);
    for (const dom of doms) dom.window.close();
  });

  test("a cancelled prompt, a refusal or an unchanged grant renders nothing", async () => {
    assert.deepEqual((await askAgainWith({ success: false, reason: "choice-cancelled" })).renders, []);
    assert.deepEqual((await askAgainWith({ success: false, reason: "ask-again-pending" })).renders, []);
    assert.deepEqual((await askAgainWith({ success: true, changed: false })).renders, []);
  });
});

describe("GemEventsPane: a gem without automations costs one flag read", () => {
  let originalBuild;
  let builds;

  beforeEach(() => {
    originalBuild = GemEventViewModelBuilder.build;
    builds = 0;
    GemEventViewModelBuilder.build = (...args) => { builds += 1; return originalBuild(...args); };
  });

  afterEach(() => {
    GemEventViewModelBuilder.build = originalBuild;
    clearFoundryStubs();
  });

  test("the GM gets the empty pane, others and socketed copies get nothing, and the view model is never built", () => {
    installFoundryStubs({ isGM: true });
    const gem = { flags: {} };
    const gm = GemEventsPane.buildContext(gem);
    assert.equal(gm.visible, true);
    assert.ok(gm.empty);
    assert.equal(GemEventsPane.buildContext({ flags: {}, [Constants.PROP_SOCKET_SOURCE]: { hostItem: {} } }).visible, false);
    clearFoundryStubs();

    installFoundryStubs({ isGM: false });
    assert.equal(GemEventsPane.buildContext(gem).visible, false);
    assert.equal(builds, 0);
  });

  test("a gem with events goes through the view model", () => {
    installFoundryStubs({ isGM: true });
    GemEventsPane.buildContext({ flags: { [Constants.MODULE_ID]: { [Constants.FLAG_GEM_EVENTS]: { inserted: { steps: [] } } } } });
    assert.equal(builds, 1);
  });

  test("a gem with only a permanent record goes through the view model too", () => {
    installFoundryStubs({ isGM: true });
    GemEventsPane.buildContext({ flags: { [Constants.MODULE_ID]: { gemEventsFixed: { granted: [{ type: "effect", id: "frost" }] } } } });
    assert.equal(builds, 1);
  });
});

describe("GemEventsPane: editors, typed references and missing writes", () => {
  const CONFIG_WITH = (consequence) => ({ version: 2, automations: [{ id: "a1", event: "inserted", consequences: [consequence] }] });
  let originals;
  let opened;
  let updates;

  /** Binds the pane's actions on a minimal pane and returns them, recorded through a capturing bind. */
  async function actionsFor(config) {
    const { GemEventSchema } = await import("../scripts/domain/gems/events/GemEventSchema.js");
    const { GemEventEditorService } = await import("../scripts/core/services/GemEventEditorService.js");
    const { GemEventsPaneUI } = await import("../scripts/core/ui/GemEventsPaneUI.js");
    originals.push([GemEventSchema, "read", GemEventSchema.read], [GemEventSchema, "validateConsequence", GemEventSchema.validateConsequence],
      [GemEventEditorService, "updateConsequence", GemEventEditorService.updateConsequence], [GemEventsPaneUI, "bind", GemEventsPaneUI.bind]);
    GemEventSchema.read = () => config;
    GemEventSchema.validateConsequence = () => [];
    GemEventEditorService.updateConsequence = async (...args) => { updates.push(args.slice(1)); return { success: true }; };
    let captured = null;
    GemEventsPaneUI.bind = (_container, actions) => { captured = actions; };
    GemEventsPane.bind({ item: { uuid: "Item.gem", actor: null } }, {});
    return captured;
  }

  beforeEach(async () => {
    installFoundryStubs({ isGM: true });
    originals = [];
    opened = [];
    updates = [];
    class FakeApplicationV2 { static DEFAULT_OPTIONS = {}; render() { return this; } close() { return this; } }
    globalThis.foundry.applications.api = { ApplicationV2: FakeApplicationV2, HandlebarsApplicationMixin: (Base) => Base };
    const { GemGrantDialog } = await import("../scripts/core/ui/GemGrantDialog.js");
    originals.push([GemGrantDialog, "open", GemGrantDialog.open]);
    GemGrantDialog.open = (options) => { opened.push(options); };
  });

  afterEach(() => {
    for (const [target, key, value] of originals.reverse()) target[key] = value;
    delete globalThis.fromUuid;
    clearFoundryStubs();
  });

  for (const type of ["grant", "tempGrant"]) {
    test(`Edit grant on a ${type} just added opens the grant dialog, and Apply saves its fields on that consequence`, async () => {
      const consequence = { id: "c1", type, options: [], count: 1, mode: "player" };
      const actions = await actionsFor(CONFIG_WITH(consequence));
      const result = await actions.openEditor("a1", "c1", "editGrant");
      assert.equal(result.success, true);
      assert.equal(opened.length, 1);
      assert.equal(opened[0].kind, type);
      assert.equal(opened[0].consequence, consequence);
      await opened[0].apply({ options: [{ id: "o", ref: { type: "effect", id: "e" }, label: "" }], count: 1 });
      assert.deepEqual(updates, [["a1", "c1", { options: [{ id: "o", ref: { type: "effect", id: "e" }, label: "" }], count: 1 }]]);
    });
  }

  test("Write macro opens the macro editor with the world's script rules, and Save writes { script, value: \"\" } on that consequence", async () => {
    const { GemInlineMacroEditor } = await import("../scripts/core/ui/GemInlineMacroEditor.js");
    const { GemEventScriptTrust } = await import("../scripts/core/services/GemEventScriptTrust.js");
    const { GemInlineMacro } = await import("../scripts/core/services/GemInlineMacro.js");
    const editors = [];
    originals.push([GemInlineMacroEditor, "open", GemInlineMacroEditor.open], [GemEventScriptTrust, "mode", GemEventScriptTrust.mode]);
    GemInlineMacroEditor.open = (options) => { editors.push(options); };
    GemEventScriptTrust.mode = () => "approved";
    const actions = await actionsFor(CONFIG_WITH({ id: "c1", type: "macro", value: "", script: "return 1;" }));

    assert.equal((await actions.openEditor("a1", "c1", "writeMacro")).success, true);
    assert.equal(editors.length, 1);
    assert.equal(editors[0].script, "return 1;");
    assert.equal(editors[0].trust.mode(), "approved");
    assert.deepEqual(editors[0].variables, GemInlineMacro.variables);
    assert.ok(editors[0].maxLength > 0);
    await editors[0].onSave("return 2;");
    assert.deepEqual(updates, [["a1", "c1", { script: "return 2;", value: "" }]]);
  });

  test("two socketed copies of a gem, both without a uuid and with the same ids, open macro windows of their own, each with its script", async () => {
    const { GemInlineMacroEditor } = await import("../scripts/core/ui/GemInlineMacroEditor.js");
    const { GemEventSchema } = await import("../scripts/domain/gems/events/GemEventSchema.js");
    const { GemEventsPaneUI } = await import("../scripts/core/ui/GemEventsPaneUI.js");
    const windows = [];
    const open = GemInlineMacroEditor.open;
    originals.push([GemInlineMacroEditor, "open", open], [GemEventSchema, "read", GemEventSchema.read], [GemEventsPaneUI, "bind", GemEventsPaneUI.bind]);
    GemInlineMacroEditor.open = (options) => { const app = open.call(GemInlineMacroEditor, options); windows.push(app); return app; };
    // Each copy keeps its own version of the script, under the same automation and consequence ids.
    GemEventSchema.read = (item) => CONFIG_WITH({ id: "c1", type: "macro", value: "", script: item.script });
    let captured = null;
    GemEventsPaneUI.bind = (_container, actions) => { captured = actions; };
    const hostItem = { uuid: "Actor.a.Item.host" };
    const copy = (slotIndex, script) => {
      GemEventsPane.bind({ item: { uuid: null, script, [Constants.PROP_SOCKET_SOURCE]: { hostItem, slotIndex, gemInstanceId: `gi-${slotIndex}` } } }, {});
      return captured;
    };
    const first = copy(0, "return 'first';");
    const second = copy(1, "return 'second';");

    await first.openEditor("a1", "c1", "editMacro");
    await second.openEditor("a1", "c1", "viewMacro");
    assert.equal(windows.length, 2);
    assert.notEqual(windows[0], windows[1], "two windows, not the first one brought back");
    assert.notEqual(GemInlineMacroEditor.idFor(windows[0].config.target), GemInlineMacroEditor.idFor(windows[1].config.target));
    assert.equal(windows[0].config.script, "return 'first';");
    assert.equal(windows[1].config.script, "return 'second';");
    assert.equal(windows[1].config.readOnly, true);
    for (const app of windows) await app.close?.(), app._onClose?.();
  });

  test("a typed UUID is taken when it names what the row uses, and refused with a message otherwise", async () => {
    globalThis.fromUuid = async (uuid) => (uuid === "Macro.m1" ? { documentName: "Macro", name: "Bless", img: "b.webp" }
      : uuid === "Item.i1" ? { documentName: "Item", name: "Sword", img: "" } : null);
    const actions = await actionsFor(CONFIG_WITH({ id: "c1", type: "macro", value: "" }));
    assert.equal((await actions.setReference("a1", "c1", "Macro.m1")).success, true);
    const refused = await actions.setReference("a1", "c1", "Item.i1");
    assert.equal(refused.success, false);
    assert.match(refused.message, /Item\.i1/);
    assert.deepEqual(updates, [["a1", "c1", { value: "Macro.m1", name: "Bless", img: "b.webp" }]]);
  });

  test("a write the logic does not offer is refused with a message, never silently", async () => {
    const { GemEventEditorService } = await import("../scripts/core/services/GemEventEditorService.js");
    const actions = await actionsFor(CONFIG_WITH({ id: "c1", type: "message", value: "" }));
    const original = GemEventEditorService.setAutomation;
    GemEventEditorService.setAutomation = undefined;
    try {
      const result = await actions.setAutomation("a1", { enabled: false });
      assert.equal(result.success, false);
      assert.ok(result.message);
    } finally {
      GemEventEditorService.setAutomation = original;
    }
  });

  test("a reorder is read against the stored list when it runs: a step, the place of an entry, an end, a gone entry", async () => {
    const { GemEventEditorService } = await import("../scripts/core/services/GemEventEditorService.js");
    const actions = await actionsFor({ version: 2, automations: [
      { id: "a1", event: "inserted", consequences: [{ id: "c1", type: "message" }, { id: "c2", type: "message" }] },
      { id: "a2", event: "longRest", consequences: [] },
      { id: "a3", event: "shortRest", consequences: [] }
    ] });
    const moves = [];
    const originals2 = [GemEventEditorService.moveAutomation, GemEventEditorService.moveConsequence];
    GemEventEditorService.moveAutomation = async (_item, ...args) => { moves.push(["automation", ...args]); return { success: true }; };
    GemEventEditorService.moveConsequence = async (_item, ...args) => { moves.push(["consequence", ...args]); return { success: true }; };
    try {
      await actions.moveAutomation("a1", { step: 1 });
      await actions.moveAutomation("a3", { to: "a1" });
      await actions.moveConsequence("a1", "c2", { step: -1 });
      assert.deepEqual(await actions.moveAutomation("a1", { step: -1 }), { success: true, changed: false });
      assert.deepEqual(await actions.moveAutomation("a3", { step: 1 }), { success: true, changed: false });
      assert.equal((await actions.moveAutomation("a2", { to: "gone" })).success, false);
      assert.equal((await actions.moveAutomation("gone", { step: 1 })).success, false);
      assert.deepEqual(moves, [["automation", "a1", 1], ["automation", "a3", 0], ["consequence", "a1", "c2", 0]]);
    } finally {
      [GemEventEditorService.moveAutomation, GemEventEditorService.moveConsequence] = originals2;
    }
  });
});

describe("GemEventsPane: typed activity references", () => {
  let originals;
  let updates;

  beforeEach(async () => {
    installFoundryStubs({ isGM: true });
    originals = [];
    updates = [];
    const { GemEventSchema } = await import("../scripts/domain/gems/events/GemEventSchema.js");
    const { GemEventEditorService } = await import("../scripts/core/services/GemEventEditorService.js");
    originals.push([GemEventSchema, "read", GemEventSchema.read], [GemEventEditorService, "updateConsequence", GemEventEditorService.updateConsequence]);
    GemEventSchema.read = () => ({ version: 2, automations: [{ id: "a1", event: "longRest", consequences: [{ id: "c1", type: "activity", value: "" }] }] });
    GemEventEditorService.updateConsequence = async (...args) => { updates.push(args.slice(1)); return { success: true }; };
    // A dnd5e activity: a pseudo-document whose documentName is "Activity".
    const activity = { documentName: "Activity", uuid: "Compendium.world.my-spells.Item.abcdefghijklmnop.Activity.qrstuvwxyz123456", name: "Cast", img: "c.webp" };
    globalThis.fromUuid = async (uuid) => (uuid === activity.uuid || uuid === ".Activity.qrstuvwxyz123456" ? activity : null);
  });

  afterEach(() => {
    for (const [target, key, value] of originals.reverse()) target[key] = value;
    delete globalThis.fromUuid;
    clearFoundryStubs();
  });

  async function actions() {
    const { GemEventsPaneUI } = await import("../scripts/core/ui/GemEventsPaneUI.js");
    const bind = GemEventsPaneUI.bind;
    let captured = null;
    GemEventsPaneUI.bind = (_container, value) => { captured = value; };
    try {
      GemEventsPane.bind({ item: { uuid: "Item.gem", actor: null } }, {});
    } finally {
      GemEventsPaneUI.bind = bind;
    }
    return captured;
  }

  test("an activity's UUID from a compendium whose name has a hyphen, as a content link or relative, is kept as its own UUID", async () => {
    const pane = await actions();
    const uuid = "Compendium.world.my-spells.Item.abcdefghijklmnop.Activity.qrstuvwxyz123456";
    assert.equal((await pane.setReference("a1", "c1", uuid)).success, true);
    assert.equal((await pane.setReference("a1", "c1", `@UUID[${uuid}]{Cast}`)).success, true);
    assert.equal((await pane.setReference("a1", "c1", ".Activity.qrstuvwxyz123456")).success, true);
    assert.deepEqual(updates.map((update) => update[2].value), [uuid, uuid, uuid]);
    assert.equal((await pane.setReference("a1", "c1", "Item.nothing")).success, false);
  });

  test("an activity of this gem itself, typed relative or by UUID, is kept by its id: the gem item may be gone once socketed", async () => {
    const own = { documentName: "Activity", id: "entangle0000000", uuid: "Item.gem.Activity.entangle0000000", name: "Entangle", img: "e.webp",
      item: { uuid: "Item.gem" } };
    globalThis.fromUuid = async (uuid) => (uuid === ".Activity.entangle0000000" || uuid === own.uuid ? own : null);
    const pane = await actions();
    assert.equal((await pane.setReference("a1", "c1", ".Activity.entangle0000000")).success, true);
    assert.equal((await pane.setReference("a1", "c1", "Item.gem.Activity.entangle0000000")).success, true);
    assert.deepEqual(updates.map((update) => update[2]), [
      { value: "entangle0000000", name: "Entangle", img: "e.webp" },
      { value: "entangle0000000", name: "Entangle", img: "e.webp" }
    ]);
  });

  test("dropping this gem's own activity keeps it by its id too", async () => {
    const own = { documentName: "Activity", id: "entangle0000000", uuid: "Item.gem.Activity.entangle0000000", name: "Entangle", img: "", item: { uuid: "Item.gem" } };
    globalThis.fromUuid = async (uuid) => (uuid === own.uuid ? own : null);
    const pane = await actions();
    assert.equal((await pane.dropOnConsequence("a1", "c1", { type: "Activity", uuid: own.uuid })).success, true);
    assert.equal(updates[0][2].value, "entangle0000000");
  });

  test("the row reads that UUID back as a reference, not as a gem activity", async () => {
    const { looksLikeUuid } = await import("../scripts/core/ui/gemEventsPaneContext.js");
    assert.equal(looksLikeUuid("Compendium.world.my-spells.Item.abcdefghijklmnop.Activity.qrstuvwxyz123456"), true);
    assert.equal(looksLikeUuid("Actor.a1b2.Item.c3d4.Activity.e5f6"), true);
    assert.equal(looksLikeUuid("entangle"), false);
  });
});
