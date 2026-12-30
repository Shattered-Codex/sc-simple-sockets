import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, test } from "node:test";
import Handlebars from "handlebars";
import { JSDOM } from "jsdom";

import { buildGemEventsPaneContext, looksLikeUuid, timeLeft } from "../scripts/core/ui/gemEventsPaneContext.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const TYPES = ["grant", "regrant", "tempGrant", "status", "effect", "removeStatus", "removeEffect", "activity", "event", "message", "macro", "damage", "resource"];

/** The logic's menu for an event (architecture-cr6 §2.2), with SC Resources off. */
function menu(event) {
  return TYPES.map((type) => {
    const reason = !event ? "choose-event-first"
      : type === "grant" && event !== "inserted" ? "grant-only-inserted"
        : type === "regrant" && ["inserted", "extracted"].includes(event) ? "regrant-socketed-only"
          : (type === "event" || type === "resource") ? "needs-sc-resources"
            : type === "macro" && ["damageTaken", "healed", "droppedToZero"].includes(event) ? "macro-not-on-hp" : null;
    return { type, available: !reason, reason };
  });
}

function catalog(overrides = {}) {
  return {
    events: [
      { id: "inserted", group: "socket", label: "Inserted", available: true },
      { id: "extracted", group: "socket", label: "Extracted", available: true },
      { id: "longRest", group: "rest", label: "Long rest", available: true },
      { id: "damageTaken", group: "hp", label: "Takes damage", available: true },
      { id: "turnStart", group: "turn", label: "Starts its turn", available: false, reason: "comingSoon" }
    ],
    statuses: [{ id: "prone", label: "Prone" }],
    damageTypes: [{ id: "fire", label: "Fire", healing: false }, { id: "healing", label: "Healing", healing: true }],
    gemActivities: [{ id: "entangle", name: "Entangle", img: "e.webp" }],
    ownEffects: [{ consequenceId: "c2", name: "Sap of the Grove", img: "" }],
    limits: { automations: 20, consequences: 20 },
    scripts: { mode: "approved", canApprove: false },
    sc: { active: false, emit: false, eventsList: [], resourcesList: [], resourceOps: [] },
    ...overrides
  };
}

function automation(overrides = {}) {
  const event = overrides.event ?? "inserted";
  return {
    id: "a1",
    event,
    enabled: true,
    condition: null,
    limit: "every",
    problems: [],
    menu: menu(event),
    consequences: [
      { id: "c1", type: "grant", count: 1, mode: "player", permanence: "untilExtracted", sentence: "The player chooses 1 of 2",
        options: [{ id: "o1", name: "Emerald Ward", img: "" }, { id: "o2", name: "Thornskin", img: "", missing: true }], problems: [] }
    ],
    ...overrides
  };
}

function viewModel(overrides = {}) {
  return { mode: "edit", canEdit: true, isSocketedCopy: false, catalog: catalog(), automations: [automation()], instance: null, ...overrides };
}

const edit = (vm = viewModel(), viewer = {}) => buildGemEventsPaneContext(vm, { isGM: true, ...viewer });

describe("gem automations pane context", () => {
  beforeEach(() => installFoundryStubs({ isGM: true }));
  afterEach(() => clearFoundryStubs());

  test("no view model, or a hidden one, hides the pane", () => {
    assert.equal(buildGemEventsPaneContext(null).visible, false);
    assert.equal(buildGemEventsPaneContext({ mode: "hidden" }).visible, false);
  });

  test("editing: the header adds automations, and is disabled at the cap with its reason", () => {
    const context = edit();
    assert.equal(context.canEdit, true);
    assert.equal(context.header.add.disabled, false);
    assert.equal(context.empty, null);

    const full = edit(viewModel({
      catalog: catalog({ limits: { automations: 1, consequences: 20 } })
    }));
    assert.equal(full.header.add.disabled, true);
    assert.match(full.header.add.hint, /1/);
  });

  test("the top of the pane is one line: title, info tooltip and Add automation, with no help paragraph", () => {
    const { header } = edit();
    assert.deepEqual(Object.keys(header).sort(), ["add", "info", "title"]);
    assert.equal(header.info, "Pick an event, then what happens, in order. Effects made here stay in the automation.");
  });

  test("a gem without automations shows the empty state, one short sentence, and the pill no dot", () => {
    const context = edit(viewModel({ automations: [] }));
    assert.deepEqual(context.empty, { text: "No automations yet: the gem works as it does today." });
    assert.equal(context.hasAutomations, false);
    assert.equal(context.pill.dot, "none");
  });

  test("a card reads its event: title, icon and tone, and a chip per consequence", () => {
    const [card] = edit().automations;
    assert.equal(card.title, "When inserted");
    assert.equal(card.tone, "socket");
    assert.match(card.icon, /right-to-bracket/);
    assert.deepEqual(card.chips.map((chip) => chip.label), ["Grant 1 of 2"]);
  });

  test("cards open as this sheet left them; a new automation without an event is always open", () => {
    const vm = viewModel({ automations: [automation(), automation({ id: "a2", event: "longRest" }), automation({ id: "a3", event: "", consequences: [] })] });
    const cards = edit(vm, { open: ["a2"] }).automations;
    assert.deepEqual(cards.map((card) => card.open), [false, true, true]);
    assert.equal(cards[2].title, "New automation: choose an event");
    assert.deepEqual(cards[2].chips.map((chip) => chip.label), ["No consequences"]);
  });

  test("the event select is grouped; an unavailable event is listed but disabled, and a stored unknown one stays selected", () => {
    const [card] = edit().automations;
    assert.deepEqual(card.eventSelect.groups.map((group) => group.label), ["Socket", "Rest", "Hit points", "Turn"]);
    const turn = card.eventSelect.groups[3].options[0];
    assert.equal(turn.disabled, true);
    assert.match(turn.label, /coming soon/);
    assert.equal(card.eventSelect.groups[0].options[0].selected, true);

    const [unknown] = edit(viewModel({ automations: [automation({ event: "nightfall" })] })).automations;
    assert.deepEqual(unknown.eventSelect.unknown, { value: "nightfall", label: "Unknown event “nightfall”" });
  });

  test("hit point events get the Limit select and a chip when it is not Every time; others get neither", () => {
    const vm = viewModel({ automations: [automation({ event: "damageTaken", limit: "oncePerRound", consequences: [] }), automation({ id: "a2", event: "longRest", limit: "oncePerRound" })] });
    const [hp, rest] = edit(vm).automations;
    assert.deepEqual(hp.limit.options.map((option) => option.selected), [false, true, false]);
    assert.ok(hp.chips.some((chip) => chip.label === "Once per round"));
    assert.equal(rest.limit, null);
    assert.ok(!rest.chips.some((chip) => chip.label === "Once per round"));
  });

  test("the condition: Always or host equipped, a stored unknown one kept, with its problem under the row", () => {
    const [card] = edit(viewModel({ automations: [automation({ condition: { type: "hostEquipped" } })] })).automations;
    assert.deepEqual(card.condition.options.map((option) => option.selected), [false, true]);
    assert.ok(card.chips.some((chip) => chip.label === "If equipped"));

    const [unknown] = edit(viewModel({ automations: [automation({
      condition: { type: "moonlit" },
      problems: [{ field: "condition", code: "condition-unknown", params: { type: "moonlit" } }]
    })] })).automations;
    assert.equal(unknown.condition.options[0].value, "moonlit");
    assert.equal(unknown.condition.options[0].selected, true);
    assert.match(unknown.condition.error, /moonlit/);
  });

  test("the Add consequence menu follows the logic: SC Resources' types after the grants, the ones that do not fit disabled with the reason", () => {
    const [card] = edit(viewModel({ automations: [automation({ event: "damageTaken", menu: menu("damageTaken") })] })).automations;
    assert.deepEqual(card.menu.items.map((item) => item.type), TYPES);
    const byType = Object.fromEntries(card.menu.items.map((item) => [item.type, item]));
    assert.equal(byType.grant.disabled, true);
    assert.equal(byType.grant.reason, "Only when inserted");
    assert.equal(byType.macro.reason, "Not on hit point events");
    assert.equal(byType.resource.reason, "Needs SC Resources");
    assert.equal(byType.damage.disabled, false);
    assert.equal(byType.damage.reason, "");
  });

  test("at the consequence cap every type is disabled and the menu says why", () => {
    const vm = viewModel({ catalog: catalog({ limits: { automations: 20, consequences: 1 } }) });
    const [card] = edit(vm).automations;
    assert.equal(card.menu.disabled, true);
    assert.ok(card.menu.items.every((item) => item.disabled));
  });

  test("grant rows: the logic's sentence, the permanence, the options (a missing one marked) and Edit grant", () => {
    const [row] = edit().automations[0].consequences;
    assert.equal(row.kind.grant, true);
    assert.equal(row.number, 1);
    assert.equal(row.sentence, "The player chooses 1 of 2");
    assert.equal(row.chipText, "Until extracted");
    assert.deepEqual(row.options.map((option) => [option.name, option.missing]), [["Emerald Ward", false], ["Thornskin", true]]);
    assert.equal(row.editGrant, "Edit grant…");
    assert.match(row.note, /insertion/);
  });

  test("a grant just added, with an empty pool, still offers Edit grant (grant and temporary grant)", () => {
    const grant = { id: "g", type: "grant", options: [], count: 1, mode: "player", permanence: "untilExtracted", problems: [] };
    const temp = { id: "t", type: "tempGrant", options: [], count: 1, mode: "player", duration: { type: "untilShortRest" }, problems: [] };
    const rows = edit(viewModel({ automations: [automation({ consequences: [grant, temp] })] })).automations[0].consequences;
    assert.deepEqual(rows.map((row) => [row.options.length, row.editGrant]), [[0, "Edit grant…"], [0, "Edit grant…"]]);
  });

  test("effect rows: an inline effect shows as a pill, with Where (on the gem by default, or on the character); on an Extracted automation only on the character", () => {
    const effect = { id: "c2", type: "effect", effect: { name: "Sap" }, name: "Sap", img: "sap.webp", target: "gem", problems: [] };
    const [kept] = edit(viewModel({ automations: [automation({ consequences: [effect] })] })).automations[0].consequences;
    assert.equal(kept.hasEffect, true);
    assert.equal(kept.effectName, "Sap");
    assert.equal(kept.chip, "Sap · on the gem");
    assert.deepEqual(kept.targetOptions.map((option) => [option.value, option.label, option.selected, option.disabled]),
      [["gem", "On the gem", true, false], ["actor", "On the character", false, false]]);
    assert.match(kept.targetHint, /leaves when the gem is extracted/);

    const onActor = { ...effect, id: "c5", target: "actor" };
    const [actor] = edit(viewModel({ automations: [automation({ consequences: [onActor] })] })).automations[0].consequences;
    assert.equal(actor.chip, "Sap · on the character");
    assert.match(actor.targetHint, /stays after the gem is extracted/);

    const blank = { id: "c3", type: "effect", effect: null, target: "actor", problems: [] };
    const [onExtract] = edit(viewModel({ automations: [automation({ event: "extracted", consequences: [blank] })] })).automations[0].consequences;
    assert.equal(onExtract.hasEffect, false);
    assert.equal(onExtract.chip, "Effect not made yet");
    assert.deepEqual(onExtract.targetOptions.map((option) => [option.value, option.selected, option.disabled]), [["gem", false, true], ["actor", true, false]]);
    assert.match(onExtract.targetHint, /Only on the character here/);

    // An enchantment cannot ride on the gem: the logic blocks "On the gem" with its reason.
    const enchant = { id: "c6", type: "effect", effect: { name: "Keen", type: "enchantment" }, target: "actor",
      targetBlocked: { gem: "effect-gem-type" }, problems: [] };
    const [blocked] = edit(viewModel({ automations: [automation({ consequences: [enchant] })] })).automations[0].consequences;
    assert.deepEqual(blocked.targetOptions.map((option) => [option.value, option.disabled]), [["gem", true], ["actor", false]]);
    assert.match(blocked.targetHint, /can't go through the gem \(an enchantment, or a condition with levels/);

    // An event changed to Extracted keeps "on the gem" selected, to show the invalid state, but not choosable.
    const stale = { id: "c4", type: "effect", effect: { name: "Sap" }, target: "gem", problems: [{ field: "target", code: "effect-gem-on-extracted" }] };
    const [kept2] = edit(viewModel({ automations: [automation({ event: "extracted", consequences: [stale] })] })).automations[0].consequences;
    assert.deepEqual(kept2.targetOptions.map((option) => [option.value, option.selected, option.disabled]), [["gem", true, true], ["actor", false, false]]);
    assert.match(kept2.problem, /does not work when the gem is extracted/);
  });

  test("message rows: the text, who sees it (Everyone, GM, Owner) and the tokens of the event", () => {
    const message = { id: "c3", type: "message", value: "{gem} glows", visibility: "gm", problems: [] };
    const [row] = edit(viewModel({ automations: [automation({ event: "damageTaken", consequences: [message] })] })).automations[0].consequences;
    assert.equal(row.value, "{gem} glows");
    assert.deepEqual(row.visibilityOptions.map((option) => [option.value, option.selected]), [["everyone", false], ["gm", true], ["owner", false]]);
    assert.match(row.tokens, /\{amount\}/);
  });

  test("a macro of its own offers View macro to whoever only reads the pane, never to the GM who edits it", () => {
    const own = { id: "m1", type: "macro", script: "return 1;", scriptState: "approved", sentence: "Runs a macro", problems: [] };
    const reference = { id: "m2", type: "macro", value: "Macro.abc", name: "Bless", sentence: "Runs Bless", problems: [] };
    const vm = (canEdit, extra = {}) => viewModel({ mode: canEdit ? "edit" : "readonly", canEdit, ...extra,
      automations: [automation({ consequences: [own, reference] })] });
    const rows = (context) => context.automations[0].consequences;

    const player = rows(buildGemEventsPaneContext(vm(false), { isGM: false }));
    assert.equal(player[0].viewMacro.label, "View macro");
    assert.equal(player[1].viewMacro, null, "a GM's macro by reference has no text of its own to show");
    assert.equal(rows(edit(vm(true)))[0].viewMacro, null);
    // A GM on a socketed copy reads it too: the copy is not edited there.
    assert.equal(rows(buildGemEventsPaneContext(vm(false, { isSocketedCopy: true }), { isGM: true }))[0].viewMacro.label, "View macro");
  });

  test("macro rows: a GM's macro by reference or a typed UUID; a macro of its own shows its state, and a GM may approve it from the row", () => {
    const pending = { id: "m1", type: "macro", script: "return 1;", scriptState: "unapproved", problems: [] };
    const off = { id: "m4", type: "macro", script: "return 1;", scriptState: "script-disabled", problems: [] };
    const ok = { id: "m5", type: "macro", script: "return 2;", scriptState: "approved", problems: [] };
    const reference = { id: "m2", type: "macro", value: "Macro.abc", name: "Bless", problems: [] };
    const empty = { id: "m3", type: "macro", value: "", problems: [] };
    const gm = catalog({ scripts: { mode: "approved", canApprove: true } });
    const rows = edit(viewModel({ catalog: gm, automations: [automation({ event: "longRest", consequences: [pending, reference, empty, off, ok] })] }))
      .automations[0].consequences;
    assert.equal(rows[0].macroScript.stateLabel, "Awaiting a GM's approval");
    assert.equal(rows[0].macroScript.approve, "Approve");
    assert.equal(rows[3].macroScript.stateLabel, "Macros of their own are off in this world");
    assert.equal(rows[3].macroScript.approve, "");
    assert.equal(rows[4].macroScript.stateLabel, "Runs");
    assert.equal(rows[1].macroRef.name, "Bless");
    assert.deepEqual(rows[2].writeMacro, { label: "Write macro" });
    assert.match(rows[2].referencePlaceholder, /UUID/);

    // Without the right to approve, the row only says it waits; writing stays open.
    const [noApprove] = edit(viewModel({ automations: [automation({ event: "longRest", consequences: [pending] })] })).automations[0].consequences;
    assert.equal(noApprove.macroScript.approve, "");
  });

  test("fire event rows follow SC Resources' emit: off with its reason without it; a stored event it no longer lists is shown unavailable", () => {
    const fire = { id: "e1", type: "event", value: "gone-event", problems: [] };
    const noEmit = catalog({ sc: { active: true, emit: false, eventsList: [{ id: "pulse", label: "Pulse" }], resourcesList: [], resourceOps: [] } });
    const [row] = edit(viewModel({ catalog: noEmit, automations: [automation({ consequences: [fire] })] })).automations[0].consequences;
    assert.equal(row.scEventDisabled, true);
    assert.equal(row.scEventReason, "This SC Resources version can't do this");
    const stored = row.scEventOptions.find((option) => option.value === "gone-event");
    assert.deepEqual([stored.selected, stored.disabled, stored.label], [true, true, "gone-event (unavailable)"]);

    const withEmit = catalog({ sc: { active: true, emit: true, eventsList: [{ id: "pulse", label: "Pulse" }], resourcesList: [], resourceOps: [] } });
    const [usable] = edit(viewModel({ catalog: withEmit, automations: [automation({ consequences: [fire] })] })).automations[0].consequences;
    assert.equal(usable.scEventDisabled, false);
    assert.equal(usable.scEventReason, "");
  });

  test("resource rows offer only the operations SC Resources has, keep a stored one it lost as unavailable, and take any typed resource id", () => {
    const sc = { active: true, eventsList: [], resourcesList: [{ id: "fury", label: "Fury" }], resourceOps: ["add", "subtract"] };
    const resource = { id: "r1", type: "resource", resourceId: "fury", operation: "set", value: "2", problems: [] };
    const [row] = edit(viewModel({ catalog: catalog({ sc }), automations: [automation({ consequences: [resource] })] })).automations[0].consequences;
    assert.deepEqual(row.operationOptions.map((option) => [option.value, option.selected, Boolean(option.disabled)]),
      [["add", false, false], ["subtract", false, false], ["set", true, true]]);
    assert.equal(row.summary, "Set Fury to 2");
    assert.equal(row.resourceDisabled, false);
    assert.deepEqual(row.resourceSuggestions, [{ value: "fury", label: "Fury" }]);

    const typed = { id: "r2", type: "resource", resourceId: "homebrew-pool", operation: "add", value: "1", problems: [] };
    const [free] = edit(viewModel({ catalog: catalog({ sc }), automations: [automation({ consequences: [typed] })] })).automations[0].consequences;
    assert.equal(free.resourceId, "homebrew-pool");
    assert.equal(free.summary, "Add 1 to homebrew-pool");

    assert.deepEqual([free.requireMax, free.requireMaxLabel], [false, "Only if it has a maximum"]);
    const strict = { ...typed, requireMax: true };
    assert.equal(edit(viewModel({ catalog: catalog({ sc }), automations: [automation({ consequences: [strict] })] })).automations[0].consequences[0].requireMax, true);

    const noOps = { ...sc, resourceOps: [] };
    const [off] = edit(viewModel({ catalog: catalog({ sc: noOps }), automations: [automation({ consequences: [typed] })] })).automations[0].consequences;
    assert.equal(off.resourceDisabled, true);
    assert.equal(off.resourceReason, "This SC Resources version can't do this");
  });

  test("each maximum checkbox references its own description across rows and open panes", () => {
    const render = Handlebars.compile(readFileSync(new URL("../templates/gem-events/events-pane-consequence.hbs", import.meta.url), "utf8"));
    const sc = { active: true, resourceOps: ["add"] };
    const resource = { id: "resource", type: "resource", resourceId: "fury", operation: "add", value: "1" };
    const vm = viewModel({ catalog: catalog({ sc }), automations: [automation({ consequences: [resource, resource] })] });
    const html = ["first-pane", "second-pane"].flatMap((hintPrefix) =>
      edit(vm, { hintPrefix }).automations[0].consequences.map((row) => render(row)));
    const dom = new JSDOM(html.join(""));
    try {
      const { document } = dom.window;
      const checkboxes = [...document.querySelectorAll('[data-gem-field="requireMax"]')];
      const ids = checkboxes.map((checkbox) => checkbox.getAttribute("aria-describedby"));
      assert.equal(ids.length, 4);
      assert.equal(new Set(ids).size, 4);
      for (const id of ids) {
        assert.equal(document.getElementById(id)?.textContent, "Does nothing when the character lacks this resource or it has no maximum.");
      }
    } finally {
      dom.window.close();
    }
  });

  test("damage rows group damage and healing, keep an unknown type selectable, and say what they do", () => {
    const damage = { id: "d1", type: "damage", value: "1d4", damageType: "healing", problems: [] };
    const [row] = edit(viewModel({ automations: [automation({ consequences: [damage] })] })).automations[0].consequences;
    assert.deepEqual(row.damageTypeGroups.map((group) => group.label), ["Damage", "Healing"]);
    assert.equal(row.summary, "Gain 1d4 Healing");
    assert.equal(row.chip, "Heal 1d4");

    const odd = { id: "d2", type: "damage", value: "", damageType: "sonic", problems: [] };
    const [unknown] = edit(viewModel({ automations: [automation({ consequences: [odd] })] })).automations[0].consequences;
    assert.equal(unknown.damageTypeGroups.at(-1).options[0].value, "sonic");
  });

  test("activity rows: an activity of the gem by id in a select, any other by UUID as a pill", () => {
    const fromGem = { id: "x1", type: "activity", value: "entangle", consume: false, problems: [] };
    const dropped = { id: "x2", type: "activity", value: "Item.abc.Activity.def", name: "Fireball", img: "f.webp", problems: [] };
    const [gemRow, refRow] = edit(viewModel({ automations: [automation({ consequences: [fromGem, dropped] })] })).automations[0].consequences;
    assert.equal(gemRow.activityRef, null);
    assert.ok(gemRow.activityOptions.some((option) => option.value === "entangle" && option.selected));
    assert.equal(gemRow.consume, false);
    assert.deepEqual(refRow.activityRef, { name: "Fireball", img: "f.webp", clear: "Clear" });
    assert.match(gemRow.referencePlaceholder, /UUID/);

    // A name stored for an earlier reference never names the gem activity that will run.
    const switched = { id: "x3", type: "activity", value: "entangle", name: "Fireball", img: "f.webp", problems: [] };
    const [row] = edit(viewModel({ automations: [automation({ consequences: [switched] })] })).automations[0].consequences;
    assert.equal(row.chip, "Entangle");
    const missing = { id: "x4", type: "activity", value: "gone", name: "Fireball", problems: [] };
    const [lost] = edit(viewModel({ automations: [automation({ consequences: [missing] })] })).automations[0].consequences;
    assert.equal(lost.chip, "gone");
    assert.equal(looksLikeUuid("entangle"), false);
    assert.equal(looksLikeUuid("Item.abc.Activity.def"), true);
  });

  test("remove effect rows: empty means the effects this gem applied, narrowed by one of its own effects", () => {
    const remove = { id: "r", type: "removeEffect", value: "", effectOf: "c2", problems: [] };
    const [row] = edit(viewModel({ automations: [automation({ consequences: [remove] })] })).automations[0].consequences;
    assert.equal(row.removeOwn, true);
    assert.deepEqual(row.ownEffectOptions.map((option) => [option.value, option.selected]), [["", false], ["c2", true]]);
    assert.equal(row.chip, "Remove Sap of the Grove");

    // A name typed after a drop is what the row removes, not the dropped effect's stored name.
    const typed = { id: "r2", type: "removeEffect", value: "Bless", name: "Haste", problems: [] };
    const [byName] = edit(viewModel({ automations: [automation({ consequences: [typed] })] })).automations[0].consequences;
    assert.equal(byName.chip, "Remove Bless");
  });

  test("problems: a row shows its message, the card and the pill turn to errors, and the banner counts them", () => {
    const macro = { id: "m", type: "macro", value: "", problems: [{ field: "type", code: "macro-not-on-hp" }] };
    const context = edit(viewModel({ automations: [automation({ event: "damageTaken", consequences: [macro] })] }));
    const [card] = context.automations;
    assert.equal(card.hasError, true);
    assert.equal(card.consequences[0].hasError, true);
    assert.match(card.consequences[0].problem, /hit point events/);
    assert.equal(context.pill.dot, "error");
    assert.match(context.banner.text, /^1 problem/);
  });

  test("a warning explains without turning the row into an error", () => {
    const resource = { id: "r", type: "resource", resourceId: "fury", operation: "add", value: "1",
      problems: [{ field: "type", code: "needs-sc-resources", severity: "warning" }] };
    const context = edit(viewModel({ automations: [automation({ consequences: [resource] })] }));
    const [row] = context.automations[0].consequences;
    assert.equal(row.hasError, false);
    assert.equal(row.hasWarning, true);
    assert.equal(context.banner, null);
  });
});

describe("gem automations pane context, read-only", () => {
  afterEach(() => clearFoundryStubs());

  const readOnly = (vm, viewer) => buildGemEventsPaneContext({ mode: "view", canEdit: false, catalog: catalog(), ...vm }, viewer);

  test("a player sees the automations that run, without problems or controls", () => {
    installFoundryStubs({ isGM: false });
    const broken = { id: "b", type: "macro", value: "", problems: [{ code: "macro-missing" }] };
    const context = readOnly({
      automations: [
        automation(),
        automation({ id: "off", event: "longRest", enabled: false }),
        automation({ id: "err", event: "longRest", problems: [{ field: "event", code: "event-unknown" }] }),
        automation({ id: "mixed", event: "longRest", consequences: [broken] })
      ]
    }, { isGM: false });
    assert.equal(context.readOnly, true);
    assert.equal(context.header, null);
    assert.deepEqual(context.automations.map((card) => card.id), ["a1"]);
    assert.equal(context.automations[0].toggle, null);
    assert.equal(context.automations[0].menu, null);
  });

  test("a pane with nothing to show is hidden", () => {
    installFoundryStubs({ isGM: false });
    assert.equal(readOnly({ automations: [automation({ enabled: false })] }, { isGM: false }).visible, false);
  });

  test("a socketed copy: the GM sees the lock, what is active here, the insertion outcome and Ask again on the grant", () => {
    installFoundryStubs({ isGM: true });
    const context = readOnly({
      isSocketedCopy: true,
      askAgain: true,
      instance: { outcome: "ran", grant: { granted: [{ name: "Emerald Ward" }], result: "Chosen by Ana: Emerald Ward", unavailable: [] },
        temporary: [{ name: "Stoneskin", expires: { type: "rounds", roundsLeft: 2 } }] },
      automations: [automation(), automation({ id: "dmg", event: "damageTaken", last: { text: "kept Ward" }, consequences: [{ id: "m", type: "message", value: "hi", sentence: "Chat: hi", problems: [] }] })]
    }, { isGM: true, hostName: "Longsword" });
    assert.match(context.locked.text, /Longsword/);
    assert.deepEqual(context.active.chips.map((chip) => [chip.tone, chip.label]), [["accent", "Emerald Ward"], ["temp", "Stoneskin · 2 rounds left"]]);
    assert.equal(context.active.askAgain, null);
    const [inserted, damage] = context.automations;
    assert.ok(inserted.chips.some((chip) => chip.label === "Ran"));
    assert.equal(inserted.consequences[0].askAgain.label, "Ask again");
    assert.ok(damage.chips.some((chip) => chip.label === "Last: kept Ward"));
  });

  test("Ask again moves to the Active here strip when no grant row is shown", () => {
    installFoundryStubs({ isGM: true });
    const context = readOnly({
      isSocketedCopy: true,
      askAgain: true,
      instance: { outcome: "ran", grant: { granted: [{ name: "Emerald Ward" }], unavailable: [] } },
      automations: []
    }, { isGM: true });
    assert.equal(context.active.askAgain.label, "Ask again");
  });

  test("the permanent decision: who decided for the GM, what it grants for players", () => {
    installFoundryStubs({ isGM: true });
    const locked = { granted: [{ name: "Ward of Frost" }], decidedBy: { mode: "random" }, at: 0 };
    assert.match(readOnly({ locked, automations: [] }, { isGM: true }).permanent.text, /Rolled/);
    assert.match(readOnly({ locked, automations: [] }, { isGM: false }).permanent.text, /always grants Ward of Frost/);
  });
});

describe("timeLeft", () => {
  beforeEach(() => installFoundryStubs({ isGM: true }));
  afterEach(() => clearFoundryStubs());

  test("rounds, rests, and nothing when it cannot be told", () => {
    assert.equal(timeLeft({ type: "rounds", roundsLeft: 1 }), "1 round left");
    assert.equal(timeLeft({ type: "rounds", roundsLeft: 3 }), "3 rounds left");
    assert.equal(timeLeft({ type: "untilLongRest" }), "until the next long rest");
    assert.equal(timeLeft({ type: "rounds" }), "");
    assert.equal(timeLeft(null), "");
  });
});
