import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { GemEventViewModelBuilder } from "../scripts/domain/gems/events/GemEventViewModelBuilder.js";
import { buildGemEventsPaneContext } from "../scripts/core/ui/gemEventsPaneContext.js";
import { clearFoundryStubs, deepClone, installFoundryStubs } from "./support/foundryStubs.js";
import { createTestActor, createTestItem } from "./support/testDocuments.js";

/**
 * The real view model (GemEventViewModelBuilder) through the real presenter:
 * the contract of architecture.md §20.1 as the pane receives it.
 */
const MODULE = Constants.MODULE_ID;

const EVENTS = {
  version: 2,
  automations: [
    { id: "ins", event: "inserted", enabled: true, condition: { type: "hostEquipped" }, limit: "every", consequences: [
      { id: "grant", type: "grant", question: "", count: 1, mode: "player", permanence: "untilExtracted",
        options: [
          { id: "o-frost", ref: { type: "effect", id: "frost" }, label: "" },
          { id: "o-fire", ref: { type: "effect", id: "fire" }, label: "" }
        ] },
      { id: "secret", type: "message", value: "{gem} hums: {granted}.", visibility: "gm" }
    ] },
    { id: "dmg", event: "damageTaken", enabled: true, condition: null, limit: "oncePerRound", consequences: [
      { id: "temp", type: "tempGrant", question: "", count: 1, mode: "random", duration: { type: "rounds", rounds: 2 },
        options: [{ id: "o-skin", ref: { type: "effect", id: "skin" }, label: "" }] },
      { id: "heal", type: "damage", value: "1d4", damageType: "healing" }
    ] },
    { id: "out", event: "extracted", enabled: true, condition: null, limit: "every", consequences: [
      { id: "bye", type: "message", value: "{gem} goes dark.", visibility: "everyone" }
    ] }
  ]
};

const EFFECTS = [
  { _id: "frost", name: "Ward of Frost", transfer: true, changes: [] },
  { _id: "fire", name: "Ward of Fire", transfer: true, changes: [] },
  { _id: "skin", name: "Stoneskin", transfer: true, changes: [] }
];

function install({ isGM, visibility }) {
  installFoundryStubs({
    isGM,
    user: { id: isGM ? "gm" : "player", name: isGM ? "GM" : "Ana", isGM, active: true },
    settings: {
      [`${MODULE}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"],
      [`${MODULE}.concealUnidentifiedGems`]: true,
      ...(visibility ? { [`${MODULE}.gemEventsPlayerVisibility`]: visibility } : {})
    }
  });
  CONFIG.DND5E = {
    abilities: { int: { label: "Intelligence" }, wis: { label: "Wisdom" } },
    damageTypes: { fire: { label: "Fire" } },
    healingTypes: { healing: { label: "Healing" }, temphp: { label: "Temporary HP" } }
  };
}

function createGem(events = EVENTS, extraFlags = {}) {
  const actor = createTestActor({ id: "actor-1", name: "Hero", items: [] });
  const source = {
    name: "Perfect Sunstone",
    type: "loot",
    system: {
      type: { value: "gem" },
      identified: true,
      activities: { scrying: { _id: "scrying", type: "cast", name: "Scrying", spell: { ability: "" } } }
    },
    effects: deepClone(EFFECTS),
    flags: { [MODULE]: { ...(events ? { [Constants.FLAG_GEM_EVENTS]: deepClone(events) } : {}), ...deepClone(extraFlags) } }
  };
  const gem = createTestItem({
    id: "gem-1", name: source.name, type: "loot", actor, parent: actor,
    system: deepClone(source.system), flags: deepClone(source.flags), effects: deepClone(EFFECTS)
  });
  Object.defineProperty(gem, "_source", { configurable: true, get: () => deepClone(source) });
  return gem;
}

describe("gem automations: real view model through the pane presenter", () => {
  afterEach(() => clearFoundryStubs());

  const build = (item = createGem()) => GemEventViewModelBuilder.build({ item, user: game.user });

  describe("GM", () => {
    beforeEach(() => install({ isGM: true }));

    test("edits: cards in order, the logic's sentences, condition, limit and a menu with the logic's reasons", () => {
      const context = buildGemEventsPaneContext(build(), { isGM: true });

      assert.equal(context.visible, true);
      assert.equal(context.canEdit, true);
      assert.equal(context.pill.showDot, true);
      assert.equal(context.banner, null);
      assert.deepEqual(context.automations.map((card) => [card.id, card.event, card.hasError]),
        [["ins", "inserted", false], ["dmg", "damageTaken", false], ["out", "extracted", false]]);
      const [inserted, damage, extracted] = context.automations;

      assert.deepEqual(inserted.consequences.map((row) => [row.id, row.type]), [["grant", "grant"], ["secret", "message"]]);
      assert.ok(context.automations.every((card) => card.consequences.every((row) => row.sentence.length > 0)));
      assert.deepEqual(inserted.consequences[0].options.map((option) => option.name), ["Ward of Frost", "Ward of Fire"]);
      assert.equal(inserted.consequences[0].editGrant, "Edit grant…");
      assert.deepEqual(inserted.condition.options.filter((option) => option.selected).map((option) => option.value), ["hostEquipped"]);
      assert.equal(inserted.limit, null);

      assert.equal(damage.tone, "harm");
      assert.deepEqual(damage.limit.options.filter((option) => option.selected).map((option) => option.value), ["oncePerRound"]);
      const menu = Object.fromEntries(damage.menu.items.map((item) => [item.type, item]));
      assert.equal(menu.grant.reason, "Only when inserted");
      assert.equal(menu.macro.reason, "Not on hit point events");
      assert.equal(menu.resource.reason, "Needs SC Resources");
      assert.equal(menu.damage.disabled, false);
      assert.equal(damage.consequences[1].summary, "Gain 1d4 Healing");

      const extractedMenu = Object.fromEntries(extracted.menu.items.map((item) => [item.type, item]));
      assert.equal(extractedMenu.tempGrant.reason, "Not when extracted");
      assert.equal(extractedMenu.message.disabled, false);
    });

    test("a gem with only a permanent record shows the decision, through the real pane entry point", async () => {
      const { GemEventsPane } = await import("../scripts/core/ui/GemEventsPane.js");
      const fixed = { pool: [{ type: "effect", id: "frost" }, { type: "effect", id: "fire" }], granted: [{ type: "effect", id: "frost" }],
        names: ["Ward of Frost"], mode: "random", userId: null, at: Date.UTC(2026, 11, 7), stepId: "grant" };
      const context = GemEventsPane.buildContext(createGem(null, { gemEventsFixed: fixed }));

      assert.equal(context.visible, true);
      assert.match(context.permanent.text, /^Permanent: this gem grants Ward of Frost\. Rolled on /);
    });

    test("an unknown stored condition reaches the select and its message, and counts as a problem", () => {
      const events = deepClone(EVENTS);
      events.automations[0].condition = { type: "isNight" };
      const context = buildGemEventsPaneContext(build(createGem(events)), { isGM: true });

      assert.notEqual(context.banner, null);
      const [inserted] = context.automations;
      assert.deepEqual(inserted.condition.options.filter((option) => option.selected).map((option) => option.value), ["isNight"]);
      assert.match(inserted.condition.error, /isNight/);
      assert.equal(inserted.hasError, true);
    });
  });

  describe("player", () => {
    test("hidden by default: no pane", () => {
      install({ isGM: false });
      assert.equal(buildGemEventsPaneContext(build(), { isGM: false }).visible, false);
    });

    test("read-only when allowed: no controls, no GM-only message", () => {
      install({ isGM: false, visibility: "readonly" });
      game.settings.settings.set(`${MODULE}.gemEventsPlayerVisibility`, {});
      const context = buildGemEventsPaneContext(build(), { isGM: false });

      assert.equal(context.visible, true);
      assert.equal(context.canEdit, false);
      assert.equal(context.header, null);
      const [inserted] = context.automations;
      assert.equal(inserted.toggle, null);
      assert.equal(inserted.menu, null);
      assert.ok(!inserted.consequences.some((row) => row.id === "secret"));
    });
  });
});
