import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { UiThemeService } from "../scripts/core/ui/UiThemeService.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const settingKey = `${Constants.MODULE_ID}.${ModuleSettings.SETTING_UI_THEME}`;
const fakeBody = () => ({ dataset: {} });

describe("UI themes", () => {
  afterEach(() => clearFoundryStubs());

  test("a theme id is one of the 17 themes or Foundry's own look; anything else is the default theme", () => {
    installFoundryStubs({});
    assert.equal(ModuleSettings.UI_THEMES.length, 17);
    assert.equal(ModuleSettings.normalizeUiTheme("Ruby"), "ruby");
    assert.equal(ModuleSettings.normalizeUiTheme(" hc-dark "), "hc-dark");
    assert.equal(ModuleSettings.normalizeUiTheme("foundry"), "foundry");
    for (const value of ["", null, undefined, "neon", 3]) {
      assert.equal(ModuleSettings.normalizeUiTheme(value), "verdant", JSON.stringify(value));
    }
  });

  test("a world without the setting (and one with an unknown value) reads the default theme, the look before themes", () => {
    installFoundryStubs({});
    assert.equal(ModuleSettings.getUiTheme(), "verdant");
    clearFoundryStubs();
    installFoundryStubs({ settings: { [settingKey]: "removed-theme" } });
    assert.equal(ModuleSettings.getUiTheme(), "verdant");
    clearFoundryStubs();
    installFoundryStubs({ settings: { [settingKey]: "parchment" } });
    assert.equal(ModuleSettings.getUiTheme(), "parchment");
  });

  test("the picker's groups hold every theme once, Foundry first, in the approved order", () => {
    installFoundryStubs({});
    const groups = ModuleSettings.UI_THEME_GROUPS;
    assert.deepEqual(groups.map((group) => group.id), ["foundry", "dark", "light", "contrast"]);
    const ids = groups.flatMap((group) => group.themes);
    assert.deepEqual(ids, ["foundry", ...ModuleSettings.UI_THEMES]);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ModuleSettings.getUiThemeChoices().map((choice) => choice.value), [...ModuleSettings.UI_THEMES, "foundry"]);
    assert.equal(ModuleSettings.getUiThemeChoices().find((choice) => choice.value === "fey").label, "Fey Twilight");
  });

  test("the body carries the theme's attribute; Foundry's own look removes it; an unknown id applies the default", () => {
    installFoundryStubs({});
    const body = fakeBody();
    assert.equal(UiThemeService.apply("sapphire", body), "sapphire");
    assert.equal(body.dataset.scSocketsTheme, "sapphire");
    UiThemeService.apply("foundry", body);
    assert.equal(Object.hasOwn(body.dataset, "scSocketsTheme"), false);
    UiThemeService.apply("neon", body);
    assert.equal(body.dataset.scSocketsTheme, "verdant");
    // No page (a test, a server context): nothing to do.
    assert.equal(UiThemeService.apply("ruby", null), "ruby");
  });

  test("the setting is world-wide, outside Foundry's list, defaults to the current look, and a change is applied to the page", async () => {
    installFoundryStubs({});
    const registered = new Map();
    game.settings.register = (moduleId, key, config) => registered.set(key, config);
    // The registrar's imports define application classes at load time.
    foundry.applications = {
      ...foundry.applications,
      api: { ApplicationV2: class {}, HandlebarsApplicationMixin: (Base) => class extends Base {} }
    };
    foundry.utils.mergeObject = (target, source) => ({ ...target, ...source });
    const { ModuleSettingsRegistrar } = await import("../scripts/core/settings/ModuleSettingsRegistrar.js");
    new ModuleSettingsRegistrar().registerSettings();

    const config = registered.get(ModuleSettings.SETTING_UI_THEME);
    assert.equal(config.scope, "world");
    assert.equal(config.config, false);
    assert.equal(config.default, "verdant");
    assert.deepEqual(Object.keys(config.choices), [...ModuleSettings.UI_THEMES, "foundry"]);

    const previous = globalThis.document;
    globalThis.document = { body: fakeBody() };
    try {
      config.onChange("amber");
      assert.equal(document.body.dataset.scSocketsTheme, "amber");
      config.onChange("foundry");
      assert.equal(Object.hasOwn(document.body.dataset, "scSocketsTheme"), false);
    } finally {
      globalThis.document = previous;
    }
  });
});
