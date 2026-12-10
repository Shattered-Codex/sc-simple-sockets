import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Constants } from "../scripts/core/Constants.js";
import { GemEventSchema } from "../scripts/domain/gems/events/GemEventSchema.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createTestActor } from "./support/testDocuments.js";

const MODULE = Constants.MODULE_ID;
const BASE = "../scripts/core/integrations/sc-more-activities/";
const ref = (type, id) => ({ type, id });

/** A permanent choice as a socketing leaves it: frost granted, fire and bolt in the reserve. */
const decision = () => ({
  stepId: "grant",
  pool: [ref("effect", "fire"), ref("effect", "frost"), ref("activity", "bolt")],
  granted: [ref("effect", "frost")],
  names: ["Ward of Frost"],
  mode: "player",
  reserve: {
    effects: [{ _id: "fire", name: "Ward of Fire" }],
    activities: { bolt: { _id: "bolt", type: "attack", name: "Bolt" } }
  }
});

function createActorWithGems(gems, { owner = true } = {}) {
  const actor = createTestActor({
    id: "actor-1",
    name: "Hero",
    items: gems.map(({ decided = true, quantity = 1, flags = {}, ...gem }) => ({
      type: "loot",
      img: "icons/ruby.webp",
      ...gem,
      system: { quantity, type: { value: "gem" }, activities: {} },
      flags: { [MODULE]: { ...(decided ? { [GemEventSchema.FIXED_FLAG]: decision() } : {}), ...flags } }
    }))
  });
  actor.isOwner = owner;
  // Real documents serialize their id as `_id` only, and their effects with them.
  for (const item of actor.items) {
    const toObject = item.toObject.bind(item);
    item.toObject = () => {
      const data = toObject();
      delete data.id;
      return { ...data, effects: [{ _id: "frost", name: "Ward of Frost" }] };
    };
    item.updates = [];
    const update = item.update.bind(item);
    item.update = async (patch) => {
      item.updates.push(patch);
      return update(patch);
    };
  }
  return actor;
}

const activityOf = (actor) => ({ actor, item: { actor } });

describe("gem reset activity", () => {
  let Service, Picker, pickers, choose, warnings, infos, configs, originalPick;

  beforeEach(async () => {
    installFoundryStubs({
      settings: { [`${MODULE}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"] }
    });
    foundry.applications.api = {
      ApplicationV2: class {},
      HandlebarsApplicationMixin: (Base) => class extends Base {}
    };
    warnings = [];
    infos = [];
    ui.notifications = { warn: (text) => warnings.push(text), info: (text) => infos.push(text) };
    ({ ScMoreActivitiesGemResetActivityService: Service } = await import(
      `${BASE}activities/gem-reset/ScMoreActivitiesGemResetActivityService.js`
    ));
    ({ ScMoreActivitiesGemPickerApp: Picker } = await import(`${BASE}ScMoreActivitiesGemPickerApp.js`));
    pickers = [];
    choose = null;
    configs = [];
    originalPick = Picker.pick;
    Picker.pick = (config, options) => {
      configs.push(config);
      return originalPick.call(Picker, config, options);
    };
    // The picker is driven instead of rendered: it confirms what `choose` toggles, or closes.
    Picker.prototype.render = function render() {
      pickers.push(this);
      choose?.(this);
      if (this.selection.length) this.confirm();
      else this._onClose();
      return this;
    };
  });

  afterEach(() => {
    delete Picker.prototype.render;
    Picker.pick = originalPick;
    clearFoundryStubs();
  });

  test("runs only for an actor's owner with a loose gem that carries a permanent choice", () => {
    assert.equal(Service.ensureResettable(activityOf(null)), false);
    assert.equal(warnings.at(-1), "This activity must be used by an actor.");

    const undecided = createActorWithGems([{ id: "gem-1", name: "Ruby", decided: false }]);
    assert.equal(Service.ensureResettable(activityOf(undecided)), false);
    assert.equal(warnings.at(-1), "Hero has no gems with a permanent choice to reset.");

    // An item that is not a gem is never a target, whatever its flags.
    const notGem = createActorWithGems([{ id: "staff", name: "Staff", type: "weapon" }]);
    assert.equal(Service.ensureResettable(activityOf(notGem)), false);

    const actor = createActorWithGems([{ id: "gem-1", name: "Ruby" }]);
    assert.equal(Service.ensureResettable(activityOf(actor)), true);

    // A socketed copy is never a target: its socket has "Ask again".
    actor.items.get("gem-1")[Constants.PROP_SOCKET_SOURCE] = { hostItem: null, slotIndex: 0 };
    assert.equal(Service.ensureResettable(activityOf(actor)), false);
    delete actor.items.get("gem-1")[Constants.PROP_SOCKET_SOURCE];

    const foreign = createActorWithGems([{ id: "gem-1", name: "Ruby" }], { owner: false });
    game.user.isGM = false;
    assert.equal(Service.ensureResettable(activityOf(foreign)), false);
    assert.equal(warnings.at(-1), "You do not have permission to use this activity.");
    assert.equal(Service.ensureResettable(activityOf(actor)), true);
    // A GM may reset any actor's gems.
    game.user.isGM = true;
    assert.equal(Service.ensureResettable(activityOf(foreign)), true);
  });

  test("lists the decided gems, a stack as one, with nothing preselected; resets the ones chosen", async () => {
    const actor = createActorWithGems([
      { id: "gem-1", name: "Ruby" }, { id: "gem-2", name: "Topaz", quantity: 3 },
      { id: "gem-3", name: "Opal", decided: false }, { id: "gem-4", name: "Jade" }
    ]);
    const uuid = (id) => actor.items.get(id).uuid;
    choose = (picker) => {
      assert.deepEqual(picker.selection, []);
      picker.toggle(uuid("gem-1"));
      picker.toggle(uuid("gem-2"));
    };

    const result = await Service.execute(activityOf(actor), { results: "used" });

    assert.deepEqual([configs[0].multiple, configs[0].limit, configs[0].selected], [true, null, []]);
    assert.deepEqual(configs[0].gems.map((entry) => [entry.name, entry.units, entry.quantityLabel]), [
      ["Ruby", 1, ""], ["Topaz", 1, "×3"], ["Jade", 1, ""]
    ]);
    assert.equal(result.ok, true);
    assert.equal(result.reason, "gem-reset");
    assert.deepEqual(result.gems.map((gem) => gem.id), ["gem-1", "gem-2"]);
    assert.deepEqual(infos, [
      "Ruby: choice undone. Its next socketing asks again.",
      "Topaz: choice undone. Its next socketing asks again."
    ]);
    for (const id of ["gem-1", "gem-2"]) {
      const gem = actor.items.get(id);
      assert.equal(GemEventSchema.readFixed(gem.toObject()), null, id);
      assert.equal(gem.updates.length, 1, id);
      // The reserve comes back with its ids; frost was never gone.
      assert.deepEqual(gem.updates[0].effects, [{ _id: "fire", name: "Ward of Fire" }]);
      assert.deepEqual(gem.updates[0]["system.activities.bolt"], { _id: "bolt", type: "attack", name: "Bolt" });
    }
    assert.equal(actor.items.get("gem-4").updates.length, 0);
    assert.notEqual(GemEventSchema.readFixed(actor.items.get("gem-4").toObject()), null);
  });

  test("closing the picker changes nothing and returns the use's results", async () => {
    const actor = createActorWithGems([{ id: "gem-1", name: "Ruby" }]);
    assert.equal(await Service.execute(activityOf(actor), { results: "used" }), "used");
    assert.equal(actor.items.get("gem-1").updates.length, 0);
    // Without a target or an owner, the picker never opens.
    assert.equal(await Service.execute(activityOf(createActorWithGems([{ id: "gem-1", name: "Ruby", decided: false }])), { results: "none" }), "none");
    game.user.isGM = false;
    assert.equal(await Service.execute(activityOf(createActorWithGems([{ id: "gem-1", name: "Ruby" }], { owner: false })), { results: "foreign" }), "foreign");
    assert.equal(pickers.length, 1);
  });

  test("a gem reset or removed while the picker was open is reported, the others still reset", async () => {
    const actor = createActorWithGems([{ id: "gem-1", name: "Ruby" }, { id: "gem-2", name: "Topaz" }, { id: "gem-3", name: "Jade" }]);
    const uuid = (id) => actor.items.get(id).uuid;
    choose = (picker) => {
      for (const id of ["gem-1", "gem-2", "gem-3"]) picker.toggle(uuid(id));
      delete actor.items.get("gem-1").flags[MODULE][GemEventSchema.FIXED_FLAG];
      actor.items.delete("gem-2");
    };

    const result = await Service.execute(activityOf(actor), {});
    assert.equal(result.ok, true);
    assert.deepEqual(result.gems.map((gem) => gem.id), ["gem-3"]);
    assert.deepEqual(warnings, ["This gem has no choice to undo."]);

    // Nothing reset: the last refusal is the result.
    const none = createActorWithGems([{ id: "gem-1", name: "Ruby" }]);
    choose = (picker) => {
      picker.toggle(none.items.get("gem-1").uuid);
      none.items.delete("gem-1");
    };
    assert.deepEqual(await Service.execute(activityOf(none), {}), { ok: false, reason: "gem-gone" });
  });

  test("a save a hook cancels is a refusal, not a reset", async () => {
    const actor = createActorWithGems([{ id: "gem-1", name: "Ruby" }]);
    actor.items.get("gem-1").update = async () => undefined;
    choose = (picker) => picker.toggle(actor.items.get("gem-1").uuid);
    assert.deepEqual(await Service.execute(activityOf(actor), {}), {
      ok: false, reason: "not-saved", message: "The gem was not saved. Nothing changed."
    });
    assert.deepEqual(infos, []);
  });
});

describe("gem reset activity: use and registration", () => {
  let Activity, Integration, Constants5, superUses, hooks, enabled, useResult;

  beforeEach(async () => {
    installFoundryStubs({
      settings: { [`${MODULE}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"] }
    });
    foundry.utils.mergeObject = (original = {}, other = {}) => ({ ...(original ?? {}), ...(other ?? {}) });
    foundry.applications.api = {
      ApplicationV2: class {},
      DialogV2: { async confirm() { return false; } },
      HandlebarsApplicationMixin: (Base) => class extends Base {}
    };
    class BaseActivityData { static defineSchema() { return {}; } }
    class ActivitySheet {
      static DEFAULT_OPTIONS = {};
      static PARTS = { effect: { templates: [] } };
    }
    superUses = 0;
    useResult = { used: true };
    globalThis.dnd5e = {
      applications: { activity: { ActivitySheet } },
      dataModels: { activity: { BaseActivityData } },
      documents: {
        activity: {
          ActivityMixin: (Base) => class extends Base {
            static LOCALIZATION_PREFIXES = [];
            static metadata = {};
            static availableForItem() { return true; }
            async use() { superUses += 1; return useResult; }
          }
        }
      }
    };
    hooks = new Map();
    Hooks.on = (name, callback) => hooks.set(name, callback);
    game.system = { id: "dnd5e" };
    enabled = true;
    game.modules.set("sc-more-activities", { active: true, api: { activities: { isTypeEnabled: () => enabled } } });
    ui.notifications = { warn() {}, info() {} };
    ({ ScMoreActivitiesGemResetActivity: Activity } = await import(`${BASE}activities/gem-reset/ScMoreActivitiesGemResetActivity.js`));
    ({ ScMoreActivitiesIntegration: Integration } = await import(`${BASE}ScMoreActivitiesIntegration.js`));
    Constants5 = await import(`${BASE}ScMoreActivitiesConstants.js`);
  });

  afterEach(() => {
    delete globalThis.dnd5e;
    clearFoundryStubs();
  });

  const activityFor = (actor) => Object.assign(new Activity(), { actor, item: { actor } });

  test("with nothing to reset, or the type disabled, the activity is not used: no uses spent", async () => {
    const empty = createActorWithGems([{ id: "gem-1", name: "Ruby", decided: false }]);
    assert.equal(await activityFor(empty).use(), undefined);
    assert.equal(superUses, 0);

    enabled = false;
    const actor = createActorWithGems([{ id: "gem-1", name: "Ruby" }]);
    assert.equal(await activityFor(actor).use(), undefined);
    assert.equal(Activity.availableForItem({}), false);
    assert.equal(superUses, 0);

    enabled = true;
    assert.equal(Activity.availableForItem({}), true);
    const { ScMoreActivitiesGemPickerApp: Picker } = await import(`${BASE}ScMoreActivitiesGemPickerApp.js`);
    let asked = 0;
    Picker.prototype.render = function render() { asked += 1; this._onClose(); return this; };
    try {
      // The usage dialog cancelled: no picker, nothing changes.
      useResult = undefined;
      assert.equal(await activityFor(actor).use(), undefined);
      assert.deepEqual([superUses, asked], [1, 0]);
      useResult = { used: true };
      superUses = 0;

      // Used: the uses are spent, then the picker asks; closing it changes nothing.
      assert.deepEqual(await activityFor(actor).use(), { used: true });
      assert.deepEqual([superUses, asked], [1, 1]);
      assert.notEqual(GemEventSchema.readFixed(actor.items.get("gem-1").toObject()), null);
    } finally {
      delete Picker.prototype.render;
    }
  });

  test("registers with SC More Activities only through its hook, as an owner's activity after Gem Repair", () => {
    Integration.register();
    const register = hooks.get(Constants5.SC_MORE_ACTIVITIES_REGISTER_HOOK);
    assert.equal(typeof register, "function");
    const definitions = [];
    register({ registerType: (definition) => { definitions.push(definition); return { ok: true }; } });
    const reset = definitions.find((definition) => definition.type === "sc-socket-gem-reset");
    assert.equal(reset.documentClass, Activity);
    assert.equal(reset.dataModel, dnd5e.dataModels.activity.BaseActivityData);
    assert.equal(reset.sheetClass, Activity.metadata.sheetClass);
    assert.equal(reset.icon, `modules/${MODULE}/assets/activity-icons/scma-socket-gem-reset.svg`);
    assert.equal(reset.label, "SCSockets.Integrations.ScMoreActivities.GemReset.Title");
    assert.deepEqual(reset.ownership, { execute: "item-owner", hostItem: "activity-item", mutation: "owner" });
    assert.deepEqual(reset.templates, [`modules/${MODULE}/templates/integrations/sc-more-activities/socket-gem-reset-effect.hbs`]);
    const order = (type) => definitions.find((definition) => definition.type === type).ui.order;
    assert.ok(order("sc-socket-gem-repair") < reset.ui.order && reset.ui.order < order("sc-socket-recharge"));
    assert.equal(Activity.metadata.type, "sc-socket-gem-reset");

    // Not dnd5e: nothing is registered.
    game.system = { id: "pf2e" };
    const none = [];
    register({ registerType: (definition) => { none.push(definition); return { ok: true }; } });
    assert.deepEqual(none, []);
  });
});

/** Every file reachable from `entry` through static `import`/`export … from`; `import()` is not followed. */
function staticImportGraph(entry) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const specifiers = [
      ...source.matchAll(/\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g),
      ...source.matchAll(/^\s*import\s*["'](\.{1,2}\/[^"']+)["']/gm)
    ].map((match) => match[1]);
    for (const specifier of specifiers) visit(resolve(dirname(file), specifier));
  };
  visit(entry);
  return seen;
}

describe("gem reset activity: load cost without SC More Activities", () => {
  test("only the activity and its sheet load with the module; the service waits for a use", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const folder = resolve(root, "scripts/core/integrations/sc-more-activities/activities/gem-reset");
    const graph = staticImportGraph(resolve(root, "scripts/main.js"));
    // SC More Activities registers types synchronously in its init, and
    // Foundry has no `game` while modules evaluate: these two must load.
    assert.ok(graph.has(resolve(folder, "ScMoreActivitiesGemResetActivity.js")));
    assert.ok(graph.has(resolve(folder, "ScMoreActivitiesGemResetActivitySheet.js")));
    assert.equal(graph.has(resolve(folder, "ScMoreActivitiesGemResetActivityService.js")), false);
    // The GM's "Undo choice" on the gem sheet shares the undo and needs no SC More Activities.
    for (const file of ["scripts/core/ui/GemPoolMarksUI.js", "scripts/core/services/GemEventDecisionService.js"]) {
      assert.ok(graph.has(resolve(root, file)), file);
    }
  });
});
