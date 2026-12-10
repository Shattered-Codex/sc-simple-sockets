import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { Constants } from "../scripts/core/Constants.js";
import { GemConcealmentService } from "../scripts/domain/gems/GemConcealmentService.js";
import { GemEventSchema } from "../scripts/domain/gems/events/GemEventSchema.js";
import { GemEventEditorService } from "../scripts/core/services/GemEventEditorService.js";
import { GemPoolMarksUI, markKind, markTooltip } from "../scripts/core/ui/GemPoolMarksUI.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const globals = ["Element", "HTMLElement", "MutationObserver", "document", "requestAnimationFrame"];
let saved;
const flush = () => new Promise((resolve) => setTimeout(resolve, 40));
/** Waits for the observer's next frame(s) until `done()` holds, or a second passes (a loaded run is slower). */
const until = async (done) => {
  for (let waited = 0; waited < 1000 && !done(); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
};

const automation = (event, consequence) => ({ id: `${event}-auto`, event, enabled: true, condition: null, limit: "every", consequences: [{ id: `${event}-c`, ...consequence }] });
const option = (id, type, ref) => ({ id, ref: { type, id: ref }, label: "" });

/** A gem sheet with two effects and two activities, in the dnd5e layout. */
function fixture(flags) {
  const item = { documentName: "Item", uuid: "Item.gem", _source: { flags: { [Constants.MODULE_ID]: flags }, effects: [], system: { activities: {} } } };
  const root = document.createElement("div");
  root.innerHTML = `
    <section class="tab" data-tab="effects">
      <div class="item effect" data-effect-id="e1"><div class="item-name effect-name"><span class="name name-stacked">Armor Ward</span></div></div>
      <div class="item effect" data-effect-id="e2"><div class="item-name effect-name"><span class="name name-stacked">Jade Gleam</span></div></div>
    </section>
    <section class="tab" data-tab="activities">
      <div class="item activity" data-activity-id="a1"><div class="item-name activity-name"><span class="name name-stacked">Jade Strike</span></div></div>
      <div class="item activity" data-activity-id="a2"><div class="item-name activity-name"><span class="name name-stacked">Ward Signal</span></div></div>
    </section>`;
  document.body.append(root);
  return { item, root, sheet: { item, element: root } };
}

const marksOf = (root) => [...root.querySelectorAll(".sc-sockets-pool-mark")].map((badge) => ({
  row: badge.closest("[data-effect-id], [data-activity-id]")?.dataset.effectId ?? badge.closest("[data-activity-id]")?.dataset.activityId,
  state: badge.classList.contains("is-chosen") ? "chosen" : "option",
  text: badge.querySelector(".sc-sockets-pool-mark__text")?.textContent,
  tooltip: badge.dataset.tooltip,
  label: badge.getAttribute("aria-label")
}));

beforeEach(() => {
  saved = Object.fromEntries(globals.map((key) => [key, globalThis[key]]));
  installFoundryStubs({ user: { id: "gm", isGM: true } });
  const dom = new JSDOM("<!doctype html><body></body>");
  for (const key of globals) globalThis[key] = dom.window[key] ?? ((callback) => setTimeout(callback, 16));
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) globalThis[key] = value;
  clearFoundryStubs();
});

test("a gem without event flags gets no marks, and costs no drawing", () => {
  const { root, sheet } = fixture({ gemSubtype: "gem" });
  let drawn = 0;
  const draw = GemPoolMarksUI.draw;
  GemPoolMarksUI.draw = function (...args) { drawn += 1; return draw.apply(this, args); };
  try {
    GemPoolMarksUI.render(sheet, root);
  } finally {
    GemPoolMarksUI.draw = draw;
  }
  assert.equal(drawn, 0);
  assert.equal(root.querySelectorAll(".sc-sockets-pool-mark, .sc-sockets-pool-reserve").length, 0);
});

test("only the pool's documents get the neutral Option mark, with the choices they belong to", () => {
  const { root, sheet } = fixture({ gemEvents: { version: 2, automations: [
    automation("inserted", { type: "grant", mode: "player", count: 1, permanence: "untilExtracted", options: [option("o1", "effect", "e1"), option("o2", "activity", "a1")] }),
    automation("damageTaken", { type: "tempGrant", mode: "player", count: 1, duration: { type: "untilShortRest" }, options: [option("o3", "effect", "e1"), option("o4", "effect", "e9")] })
  ] } });
  GemPoolMarksUI.render(sheet, root);
  const marks = marksOf(root);
  assert.deepEqual(marks.map(({ row, state, text }) => ({ row, state, text })), [
    { row: "e1", state: "option", text: "Option" },
    { row: "a1", state: "option", text: "Option" }
  ]);
  assert.equal(marks[0].tooltip,
    "Part of a choice. It goes to the item only if the player chooses it or the roll draws it. Choices: When inserted; When the bearer takes damage (temporary).");
  assert.equal(marks[1].tooltip,
    "Part of a choice. It goes to the item only if the player chooses it or the roll draws it. Choices: When inserted.");
  assert.equal(marks[0].label, `Option: ${marks[0].tooltip}`);
  // Effects and activities outside every pool go to the item as before: no mark.
  assert.equal(root.querySelector('[data-effect-id="e2"] .sc-sockets-pool-mark'), null);
  assert.equal(root.querySelector('[data-activity-id="a2"] .sc-sockets-pool-mark'), null);
});

test("a decided permanent marks its choice Chosen and lists what it left out in each tab's reserve", () => {
  const { root, item } = fixture({});
  GemPoolMarksUI.draw(root, item, {
    effects: new Map([["e1", { state: "chosen", sources: [{ kind: "grant", event: "inserted", automationId: null }] }]]),
    activities: new Map([["a1", { state: "pool", sources: [{ kind: "tempGrant", event: "shortRest", automationId: "x" }] }]]),
    reserve: [
      { type: "effect", id: "e9", name: "Fleet Step", img: "icons/fleet.webp" },
      { type: "activity", id: "a9", name: "Old Signal", img: "" }
    ]
  });
  const marks = marksOf(root);
  assert.deepEqual(marks.map(({ row, state, text }) => ({ row, state, text })), [
    { row: "e1", state: "chosen", text: "Chosen" },
    { row: "a1", state: "option", text: "Option" }
  ]);
  assert.equal(marks[0].tooltip, "Chosen for good. It goes to the item whenever the item accepts it. The GM can ask for a new choice.");
  const strips = [...root.querySelectorAll(".sc-sockets-pool-reserve")];
  assert.deepEqual(strips.map((strip) => strip.closest("[data-tab]").dataset.tab), ["effects", "activities"]);
  assert.deepEqual(strips.map((strip) => [...strip.querySelectorAll("li")].map((li) => li.textContent)), [["Fleet Step"], ["Old Signal"]]);
  assert.equal(strips[0].querySelector("img").getAttribute("src"), "icons/fleet.webp");
  assert.ok(strips[1].querySelector("li > i.fa-play"), "no image: the activity placeholder");
  const help = strips[0].querySelector(".sc-sockets-pool-reserve__help");
  assert.equal(help.tabIndex, 0);
  assert.equal(help.dataset.tooltip,
    "Left out by the permanent choice. They are kept with the gem and come back if the GM asks for a new choice.");
});

test("drawing again replaces the marks, and a gem that lost its events is cleaned once", async () => {
  const flags = { gemEvents: { version: 2, automations: [
    automation("inserted", { type: "grant", mode: "player", count: 1, permanence: "untilExtracted", options: [option("o1", "effect", "e1")] })
  ] } };
  const { root, sheet, item } = fixture(flags);
  GemPoolMarksUI.render(sheet, root);
  GemPoolMarksUI.render(sheet, root);
  assert.equal(root.querySelectorAll(".sc-sockets-pool-mark").length, 1);

  // A re-rendered row (Tidy) gets its mark back.
  const row = root.querySelector('[data-effect-id="e1"]');
  row.replaceWith(row.cloneNode(true));
  await until(() => root.querySelector('[data-effect-id="e1"] .sc-sockets-pool-mark'));
  assert.equal(root.querySelectorAll(".sc-sockets-pool-mark").length, 1);

  delete item._source.flags[Constants.MODULE_ID].gemEvents;
  GemPoolMarksUI.render(sheet, root);
  assert.equal(root.querySelectorAll(".sc-sockets-pool-mark, .sc-sockets-pool-reserve").length, 0);
  assert.equal(root.dataset.scSocketsPoolMarks, undefined);
});

test("an event without a title of its own shows its name or id in the choices", () => {
  assert.match(markTooltip({ state: "pool", sources: [{ kind: "tempGrant", event: "sc-resources.custom" }] }), /Choices: sc-resources\.custom \(temporary\)\.$/);
});

test("the dnd5e item sheet hooks are registered once and removed on deactivate", () => {
  const hooks = new Map();
  Hooks.on = (name, callback) => hooks.set(name, callback);
  Hooks.off = (name) => hooks.delete(name);
  GemPoolMarksUI.activate();
  GemPoolMarksUI.activate();
  assert.deepEqual([...hooks.keys()].sort(), ["renderItemSheet", "renderItemSheet5e"]);
  GemPoolMarksUI.deactivate();
  assert.equal(hooks.size, 0);
});

test("the Tidy 5e layout gets the same marks and reserve strip, when its tabs list the gem's documents", () => {
  const item = { documentName: "Item", _source: { flags: {} } };
  const root = document.createElement("div");
  root.innerHTML = `
    <section class="tidy-tab-contents" data-tab="effects">
      <div class="tidy-table-row effect" data-effect-id="e1"><div class="tidy-table-cell primary"><div class="item-name"><span class="cell-text">Armor Ward</span></div></div></div>
    </section>
    <section class="tidy-tab-contents" data-tab="activities">
      <div class="tidy-table-row activity" data-activity-id="a1"><div class="tidy-table-cell primary"><div class="item-name"><span class="cell-text">Jade Strike</span></div></div></div>
    </section>`;
  document.body.append(root);
  GemPoolMarksUI.draw(root, item, {
    effects: new Map([["e1", { state: "pool", sources: [{ kind: "grant", event: "inserted", automationId: "x" }] }]]),
    activities: new Map([["a1", { state: "chosen", sources: [] }]]),
    reserve: [{ type: "activity", id: "a9", name: "Ward Signal", img: "" }]
  });
  assert.equal(root.querySelector('[data-effect-id="e1"] .tidy-table-cell.primary .item-name > .sc-sockets-pool-mark.is-option .sc-sockets-pool-mark__text')?.textContent, "Option");
  assert.equal(root.querySelector('[data-activity-id="a1"] .tidy-table-cell.primary .item-name > .sc-sockets-pool-mark.is-chosen .sc-sockets-pool-mark__text')?.textContent, "Chosen");
  assert.equal(root.querySelector('[data-tab="activities"] > .sc-sockets-pool-reserve li')?.textContent, "Ward Signal");
  assert.equal(root.querySelector('[data-tab="effects"] > .sc-sockets-pool-reserve'), null);
});

test("a grant that gives its whole pool is Automatic, not an option; a mixed mark says which grant gives all", () => {
  const whole = { state: "pool", sources: [{ kind: "grant", event: "inserted", automationId: "x", whole: true }] };
  assert.equal(markKind(whole), "automatic");
  assert.equal(markTooltip(whole),
    "Part of a grant that gives its whole pool, with no choice and no roll, when the item accepts all of it. Grants: When inserted.");
  const mixed = { state: "pool", sources: [{ kind: "grant", event: "inserted", automationId: "x", whole: true }, { kind: "tempGrant", event: "shortRest", automationId: "y", whole: false }] };
  assert.equal(markKind(mixed), "option");
  assert.equal(markTooltip(mixed),
    "Part of grants; it does not go on its own. It goes to the item when a grant gives it: by a choice or a roll, or with the whole pool where marked. Grants: When inserted, all of the pool; After a short rest (temporary).");
  // Without the field, a mark stays an option.
  assert.equal(markKind({ state: "pool", sources: [{ kind: "grant", event: "inserted" }] }), "option");

  const { root, item } = fixture({});
  GemPoolMarksUI.draw(root, item, { effects: new Map([["e1", whole]]), activities: new Map(), reserve: [] });
  const badge = root.querySelector(".sc-sockets-pool-mark");
  assert.ok(badge.classList.contains("is-automatic"));
  assert.equal(badge.querySelector(".sc-sockets-pool-mark__text").textContent, "Automatic");
});

test("marks sit in the row's name block, a column of their own after the name", () => {
  const { root, item } = fixture({});
  GemPoolMarksUI.draw(root, item, { effects: new Map([["e1", { state: "pool", sources: [] }]]), activities: new Map(), reserve: [] });
  const badge = root.querySelector(".sc-sockets-pool-mark");
  assert.ok(badge.parentElement.matches('[data-effect-id="e1"] .item-name'));
  assert.equal(badge.previousElementSibling?.textContent, "Armor Ward");
});

test("without the Effects tab, the effects' reserve joins the activities' strip, else goes to +Details", () => {
  const { root, item } = fixture({});
  root.querySelector('[data-tab="effects"]').remove();
  const reserve = [{ type: "effect", id: "e9", name: "Fleet Step", img: "" }, { type: "activity", id: "a9", name: "Ward Signal", img: "" }];
  GemPoolMarksUI.draw(root, item, { effects: new Map(), activities: new Map(), reserve });
  const strips = [...root.querySelectorAll(".sc-sockets-pool-reserve")];
  assert.equal(strips.length, 1);
  assert.deepEqual([...strips[0].querySelectorAll("li")].map((li) => li.textContent), ["Fleet Step", "Ward Signal"]);

  root.querySelector('[data-tab="activities"]').remove();
  root.insertAdjacentHTML("beforeend", '<section class="tab sc-sockets-gem-details" data-tab="sc-sockets-gem-details"></section>');
  GemPoolMarksUI.draw(root, item, { effects: new Map(), activities: new Map(), reserve });
  assert.equal(root.querySelectorAll(".sc-sockets-gem-details > .sc-sockets-pool-reserve li").length, 2);
});

test("a tab replaced with only a reserve in it gets its strip back", async () => {
  const flags = { gemEvents: { version: 2, automations: [] } };
  const { root, sheet, item } = fixture(flags);
  const reserve = [{ type: "effect", id: "e9", name: "Fleet Step", img: "" }];
  const draw = GemPoolMarksUI.draw;
  GemPoolMarksUI.draw = function (target, gem) { return draw.call(this, target, gem, { effects: new Map(), activities: new Map(), reserve }); };
  try {
    GemPoolMarksUI.render(sheet, root);
    const panel = root.querySelector('[data-tab="effects"]');
    panel.querySelectorAll("[data-effect-id]").forEach((row) => row.remove());
    await until(() => panel.querySelector(".sc-sockets-pool-reserve"));
    const fresh = panel.cloneNode(false);
    panel.replaceWith(fresh);
    await until(() => root.querySelector('[data-tab="effects"] > .sc-sockets-pool-reserve'));
    assert.equal(root.querySelectorAll('[data-tab="effects"] > .sc-sockets-pool-reserve').length, 1);
  } finally {
    GemPoolMarksUI.draw = draw;
    void item;
  }
});

test("a concealed gem shows no marks and no reserve to the player", () => {
  installFoundryStubs({ user: { id: "player", isGM: false }, settings: {
    [`${Constants.MODULE_ID}.concealUnidentifiedGems`]: true, [`${Constants.MODULE_ID}.gemLootSubtypes`]: ["gem"] } });
  const { root, item } = fixture({});
  item.system = { identified: false, type: { value: "gem" } };
  item.type = "loot";
  assert.equal(GemConcealmentService.isGemConcealed(item), true, "the fixture is a concealed gem");
  const concealed = { effects: new Map([["e1", { state: "pool", sources: [] }]]), activities: new Map(), reserve: [{ type: "effect", id: "e9", name: "Secret", img: "" }] };
  const before = root.innerHTML;
  GemPoolMarksUI.draw(root, item, concealed);
  if (root.querySelector(".sc-sockets-pool-mark, .sc-sockets-pool-reserve")) {
    assert.fail("concealed content was drawn");
  }
  assert.equal(root.innerHTML, before);
});

test("a permanent grant of its whole pool is Automatic, not Chosen, once decided", () => {
  const decidedWhole = { state: "chosen", sources: [{ kind: "grant", event: "inserted", automationId: "x", whole: true }] };
  assert.equal(markKind(decidedWhole), "automatic");
  assert.equal(markTooltip(decidedWhole), "Given with the whole pool for good. It goes to the item whenever the item accepts it. The GM can ask for a new choice.");
  const decidedChoice = { state: "chosen", sources: [{ kind: "grant", event: "inserted", automationId: null, whole: false }, { kind: "tempGrant", event: "shortRest", automationId: "y", whole: true }] };
  assert.equal(markKind(decidedChoice), "chosen");
});

test("keyboard: marks and the reserve help take focus and carry their explanation as a note", () => {
  const { root, item } = fixture({});
  GemPoolMarksUI.draw(root, item, {
    effects: new Map([["e1", { state: "pool", sources: [{ kind: "grant", event: "inserted", automationId: "x", whole: false }] }]]),
    activities: new Map(), reserve: [{ type: "effect", id: "e9", name: "Fleet Step", img: "" }]
  });
  const badge = root.querySelector(".sc-sockets-pool-mark");
  assert.equal(badge.tabIndex, 0);
  const note = badge.querySelector(".sc-sockets-pool-mark__note");
  assert.equal(note.getAttribute("aria-hidden"), "true");
  assert.equal(note.textContent, badge.dataset.tooltip);
  assert.equal(badge.getAttribute("aria-label"), `Option: ${badge.dataset.tooltip}`);
  const help = root.querySelector(".sc-sockets-pool-reserve__help");
  assert.equal(help.querySelector(".sc-sockets-pool-reserve__note").textContent, help.dataset.tooltip);
});

test("the GM gets Undo choice on a loose decided gem, never on the socketed copy nor for a player", async () => {
  const decided = { gemEventsFixed: { stepId: "s", pool: [{ type: "effect", id: "e9" }, { type: "effect", id: "e1" }], granted: [{ type: "effect", id: "e1" }], names: ["Armor Ward"], mode: "player", reserve: { effects: [{ _id: "e9", name: "Fleet Step" }], activities: {} } } };
  const marks = { effects: new Map(), activities: new Map(), reserve: [{ type: "effect", id: "e9", name: "Fleet Step", img: "" }] };
  const { root, item } = fixture(decided);
  assert.ok(GemEventSchema.readFixed(item), "the fixture has a decision");
  GemPoolMarksUI.draw(root, item, marks);
  const button = root.querySelector(".sc-sockets-pool-reserve__undo");
  assert.ok(button?.classList.contains("always-interactive"));
  assert.equal(button.textContent, "Undo choice");

  const calls = [];
  const applications = (globalThis.foundry.applications ??= {});
  const api = (applications.api ??= {});
  const dialog = api.DialogV2;
  const undo = GemEventEditorService.undoDecision;
  api.DialogV2 = { confirm: async (options) => { calls.push(["confirm", options.content]); return true; } };
  GemEventEditorService.undoDecision = async (target) => { calls.push(["undo", target === item]); return { success: false, message: "This gem has no choice to undo." }; };
  const warnings = [];
  globalThis.ui = { notifications: { warn: (text) => warnings.push(text) } };
  try {
    button.click();
    await flush();
  } finally {
    GemEventEditorService.undoDecision = undo;
    api.DialogV2 = dialog;
  }
  assert.deepEqual(calls, [["confirm", "<p>The reserve goes back to the gem and the next insertion asks again.</p>"], ["undo", true]]);
  assert.deepEqual(warnings, ["This gem has no choice to undo."]);

  // A failed save (the service throws) still warns, with the generic message.
  GemEventEditorService.undoDecision = async () => { throw new Error("hook cancelled"); };
  api.DialogV2 = { confirm: async () => true };
  const errors = console.error;
  console.error = () => {};
  try {
    root.querySelector(".sc-sockets-pool-reserve__undo").click();
    await flush();
  } finally {
    console.error = errors;
    GemEventEditorService.undoDecision = undo;
    api.DialogV2 = dialog;
  }
  assert.deepEqual(warnings, ["This gem has no choice to undo.", "The choice was not undone: the gem still has it."]);

  // A failure after the save (the decision is gone): no warning that would say otherwise.
  GemEventEditorService.undoDecision = async (target) => {
    delete target._source.flags[Constants.MODULE_ID].gemEventsFixed;
    throw new Error("render failed");
  };
  api.DialogV2 = { confirm: async () => true };
  console.error = () => {};
  try {
    root.querySelector(".sc-sockets-pool-reserve__undo").click();
    await flush();
  } finally {
    console.error = errors;
    GemEventEditorService.undoDecision = undo;
    api.DialogV2 = dialog;
  }
  assert.equal(warnings.length, 2);
  item._source.flags[Constants.MODULE_ID].gemEventsFixed = decided.gemEventsFixed;

  item[Constants.PROP_SOCKET_SOURCE] = { hostUuid: "Item.host" };
  GemPoolMarksUI.draw(root, item, marks);
  assert.equal(root.querySelector(".sc-sockets-pool-reserve__undo"), null, "socketed copy");
  delete item[Constants.PROP_SOCKET_SOURCE];

  game.user.isGM = false;
  GemPoolMarksUI.draw(root, item, marks);
  assert.equal(root.querySelector(".sc-sockets-pool-reserve__undo"), null, "player");
});
