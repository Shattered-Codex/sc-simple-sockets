import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createTestActor } from "./support/testDocuments.js";

const BASE = "../scripts/core/integrations/sc-more-activities/";
const read = (lang) => JSON.parse(fs.readFileSync(new URL(`../lang/${lang}.json`, import.meta.url), "utf8"));
const at = (tree, key) => key.split(".").reduce((node, part) => node?.[part], tree);

/** `has` and `format` as Foundry v14's Localization does them, over a lang file and the English fallback. */
function localization(translations, fallback = translations) {
  return {
    has(key, useFallback = true) {
      if (typeof at(translations, key) === "string") return true;
      return useFallback && typeof at(fallback, key) === "string";
    },
    format(key, data) {
      const text = at(translations, key) ?? at(fallback, key) ?? key;
      return text.replace(/{[^}]+}/g, (name) => data[name.slice(1, -1)]);
    }
  };
}

describe("Constants.formatCount", () => {
  afterEach(() => clearFoundryStubs());

  test("a count of 1 reads the singular sibling; other counts, and a language without it, the plural", () => {
    installFoundryStubs();
    const key = "SCSockets.Integrations.ScMoreActivities.GemReset.App.Selected";
    game.i18n = localization(read("pt-BR"), read("en"));
    assert.equal(Constants.formatCount(key, { count: 1 }), "1 selecionada");
    assert.equal(Constants.formatCount(key, { count: 0 }), "0 selecionadas");
    assert.equal(Constants.formatCount(key, { count: 2 }), "2 selecionadas");

    // A translation that lacks the singular keeps its own plural, not the English singular.
    const partial = read("pt-BR");
    delete at(partial, "SCSockets.Integrations.ScMoreActivities.GemReset.App").SelectedOne;
    game.i18n = localization(partial, read("en"));
    assert.equal(Constants.formatCount(key, { count: 1 }), "1 selecionadas");

    // A language the module does not translate reads both texts from the
    // English fallback, singular included (Foundry keeps the two apart).
    game.i18n = localization({}, read("en"));
    assert.equal(Constants.formatCount(key, { count: 1 }), "1 selected");
    const subtitle = "SCSockets.Integrations.ScMoreActivities.GemReset.App.Subtitle";
    assert.equal(
      Constants.formatCount(subtitle, { actor: "Hero", count: 1 }),
      "Hero has 1 gem with a permanent choice. Select it to reset."
    );
    assert.equal(
      Constants.formatCount(subtitle, { actor: "Hero", count: 2 }),
      "Hero has 2 gems with a permanent choice. Choose which ones to reset."
    );

    // Without i18n the caller's fallback applies.
    game.i18n = undefined;
    assert.equal(Constants.formatCount(key, { count: 1 }), undefined);
  });
});

describe("MA gem pickers read a single gem in the singular", () => {
  let configs, Picker, originalPick;

  function actorWith(flags, quantity = 1) {
    return createTestActor({
      id: "actor-1",
      name: "Hero",
      items: [{ id: "gem-1", name: "Ruby", type: "loot", img: "", system: { quantity, type: { value: "gem" }, activities: {} }, flags: { [Constants.MODULE_ID]: flags } }]
    });
  }

  beforeEach(async () => {
    installFoundryStubs({ settings: { [`${Constants.MODULE_ID}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"] } });
    foundry.applications.api = { ApplicationV2: class {}, HandlebarsApplicationMixin: (Base) => class extends Base {} };
    game.i18n = localization(read("pt-BR"), read("en"));
    ui.notifications = { warn() {}, info() {} };
    ({ ScMoreActivitiesGemPickerApp: Picker } = await import(`${BASE}ScMoreActivitiesGemPickerApp.js`));
    configs = [];
    originalPick = Picker.pick;
    // Only the texts matter: record them and close the picker.
    Picker.pick = async (config) => { configs.push(config); return []; };
  });

  afterEach(() => {
    Picker.pick = originalPick;
    clearFoundryStubs();
  });

  test("Gem Repair and its break mode, with and without a limit", async () => {
    const { ScMoreActivitiesGemRepairActivityService: Service } = await import(
      `${BASE}activities/gem-repair/ScMoreActivitiesGemRepairActivityService.js`
    );
    const actor = actorWith({ [Constants.FLAG_GEM_BROKEN]: true });
    const activity = (amount, action) => ({ actor, item: { actor }, repair: { action, amount, check: { type: "none" } }, getRollData: () => ({}) });

    await Service.execute(activity({ mode: "count", count: 2 }));
    await Service.execute(activity({ mode: "all" }));
    assert.deepEqual(configs.map(({ subtitle }) => subtitle), [
      "Hero tem 1 gema quebrada. Escolha até 2 para reparar.",
      "Hero tem 1 gema quebrada. Selecione-a para reparar."
    ]);
    assert.deepEqual([configs[0].selectionLabel(1, 2), configs[0].selectionLabel(2, 2)], ["1 de 2 selecionada", "2 de 2 selecionadas"]);
    assert.deepEqual([configs[1].selectionLabel(1, null), configs[1].selectionLabel(0, null)], ["1 selecionada", "0 selecionadas"]);

    // Units count: a stack of two reads in the plural.
    configs.length = 0;
    await Service.execute(activity({ mode: "all" }));
    const stacked = actorWith({ [Constants.FLAG_GEM_BROKEN]: true }, 2);
    await Service.execute({ ...activity({ mode: "all" }), actor: stacked, item: { actor: stacked } });
    assert.equal(configs[1].subtitle, "Hero tem 2 gemas quebradas. Escolha quais reparar.");

    configs.length = 0;
    const intact = actorWith({});
    const breaking = (amount) => ({ actor: intact, item: { actor: intact }, repair: { action: "break", amount, check: { type: "none" } }, getRollData: () => ({}) });
    await Service.execute(breaking({ mode: "count", count: 3 }));
    await Service.execute(breaking({ mode: "all" }));
    assert.deepEqual(configs.map(({ subtitle }) => subtitle), [
      "Hero tem 1 gema intacta. Escolha até 3 para quebrar.",
      "Hero tem 1 gema intacta. Selecione-a para quebrar."
    ]);
  });

  test("Gem Reset", async () => {
    const { GemEventSchema } = await import("../scripts/domain/gems/events/GemEventSchema.js");
    const { ScMoreActivitiesGemResetActivityService: Service } = await import(
      `${BASE}activities/gem-reset/ScMoreActivitiesGemResetActivityService.js`
    );
    const ref = (type, id) => ({ type, id });
    const actor = actorWith({ [GemEventSchema.FIXED_FLAG]: {
      stepId: "grant", pool: [ref("effect", "fire"), ref("effect", "frost")], granted: [ref("effect", "frost")],
      names: ["Frost"], mode: "player", reserve: { effects: [{ _id: "fire", name: "Fire" }], activities: {} }
    } });
    actor.isOwner = true;
    await Service.execute({ actor, item: { actor } }, {});
    assert.equal(configs[0].subtitle, "Hero tem 1 gema com escolha permanente. Selecione-a para redefinir.");
    assert.deepEqual([configs[0].selectionLabel(1), configs[0].selectionLabel(2)], ["1 selecionada", "2 selecionadas"]);

    // English keeps its plural wording for 2 and its singular for 1.
    game.i18n = localization(read("en"));
    configs.length = 0;
    await Service.execute({ actor, item: { actor } }, {});
    assert.equal(configs[0].subtitle, "Hero has 1 gem with a permanent choice. Select it to reset.");
  });
});
