import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

/** Minimal ApplicationV2 for loading the window outside Foundry. */
class FakeApplicationV2 {
  static DEFAULT_OPTIONS = {};
  constructor(options = {}) { this.options = options; }
  async _onRender() {}
}

const DOM_GLOBALS = ["HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement"];

const subtypeRow = (subtype, value = "") => `
  <li data-limit-source="default">
    <input type="number" data-limit-level="subtype" data-limit-type="weapon"
           data-limit-subtype="${subtype}" data-saved-value="" value="${value}">
  </li>`;

/**
 * The parts of the window the Item types table reads, in the Socket rules
 * panel: the default limit, a weapon group with subtypes, a loot group.
 */
const FORM = `
  <form>
    <nav role="tablist">
      <button type="button" role="tab" data-action="switchTab" data-tab-target="rules" tabindex="0">
        Rules <span data-tab-dot="rules" hidden></span>
      </button>
      <button type="button" role="tab" data-action="switchTab" data-tab-target="display" tabindex="-1">
        Display <span data-tab-dot="display" hidden></span>
      </button>
    </nav>
    <section data-tab-panel="rules">
      <input type="number" name="${ModuleSettings.SETTING_MAX_SOCKETS}" step="1" value="6" data-default-value="6">
      <div data-type-limits data-invalid-message="invalid">
        <div data-type-group>
          <div data-limit-source="default">
            <input type="checkbox" data-type-value="weapon" checked>
            <span data-own-count hidden></span>
            <input type="number" data-limit-level="type" data-limit-type="weapon" data-saved-value="" value="">
          </div>
          <ul data-subtype-limits>${subtypeRow("simpleM")}${subtypeRow("martialM")}</ul>
        </div>
        <div data-type-group>
          <div data-limit-source="default">
            <input type="checkbox" data-type-value="loot">
            <input type="number" data-limit-level="type" data-limit-type="loot" data-saved-value="" value="" disabled>
          </div>
        </div>
      </div>
    </section>
    <section data-tab-panel="display" hidden>
      <select name="${ModuleSettings.SETTING_UI_THEME}" data-default-value="verdant" data-theme-picker>
        <optgroup label="Foundry"><option value="foundry">Foundry default</option></optgroup>
        <optgroup label="Dark"><option value="verdant">SC Verdant</option><option value="ruby" selected>Ruby</option></optgroup>
      </select>
    </section>
  </form>`;

describe("SocketsConfigApp Item types table", () => {
  let window;
  let app;
  let form;
  const previous = {};

  beforeEach(async (t) => {
    let JSDOM;
    try {
      ({ JSDOM } = await import("jsdom"));
    } catch {
      t.skip("jsdom is not installed");
      return;
    }
    ({ window } = new JSDOM(`<body>${FORM}</body>`));
    for (const name of DOM_GLOBALS) {
      previous[name] = globalThis[name];
      globalThis[name] = window[name];
    }
    installFoundryStubs({
      isGM: true,
      settings: {
        [`${Constants.MODULE_ID}.${ModuleSettings.SETTING_MAX_SOCKETS}`]: 6,
        [`${Constants.MODULE_ID}.${ModuleSettings.SETTING_UI_THEME}`]: "ruby"
      },
      translations: {
        "SCSockets.Settings.SocketableItemTypes.OwnCount": "{count} own",
        "SCSockets.Settings.SocketableItemTypes.OwnCountOne": "{count} own (one)"
      }
    });
    const translations = game.i18n;
    game.i18n.format = (key, data) => translations.localize(key).replace("{count}", String(data.count));
    foundry.applications.api = { ApplicationV2: FakeApplicationV2, HandlebarsApplicationMixin: (Base) => Base };
    // The window's options hold functions (actions, the form handler), which the stub's deep clone cannot copy.
    foundry.utils.mergeObject = (target, source) => ({ ...target, ...source });

    const { SocketsConfigApp } = await import("../scripts/core/settings/SocketsConfigApp.js");
    app = new SocketsConfigApp();
    form = window.document.querySelector("form");
    app.form = form;
    await app._onRender({}, {});
  });

  afterEach(() => {
    if (!window) return;
    for (const name of DOM_GLOBALS) globalThis[name] = previous[name];
    clearFoundryStubs();
    window.close();
    window = null;
  });

  const field = (selector) => form.querySelector(selector);
  const typeInput = () => field('input[data-limit-type="weapon"][data-limit-level="type"]');
  const subtypeInput = (subtype) => field(`input[data-limit-subtype="${subtype}"]`);
  const sourceOf = (input) => input.closest("[data-limit-source]").dataset.limitSource;
  const type = (input, value) => {
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  };

  test("each row names where its limit comes from while the GM types", () => {
    assert.equal(sourceOf(typeInput()), "default");
    assert.equal(sourceOf(subtypeInput("simpleM")), "default");

    type(typeInput(), "3");
    assert.equal(sourceOf(typeInput()), "own");
    assert.equal(sourceOf(subtypeInput("simpleM")), "type");

    type(subtypeInput("simpleM"), "-1");
    type(subtypeInput("martialM"), "0");
    assert.equal(sourceOf(subtypeInput("simpleM")), "unlimited");
    assert.equal(sourceOf(subtypeInput("martialM")), "own");

    // -1 on the type is a value the subtypes inherit.
    type(typeInput(), "-1");
    type(subtypeInput("martialM"), "");
    assert.equal(sourceOf(typeInput()), "unlimited");
    assert.equal(sourceOf(subtypeInput("martialM")), "type");

    // An invalid entry inherits, like an empty one.
    type(typeInput(), "1.5");
    type(subtypeInput("simpleM"), "1.5");
    assert.equal(sourceOf(typeInput()), "default");
    assert.equal(sourceOf(subtypeInput("simpleM")), "default");
  });

  test("the own count follows the subtype fields and hides at zero", () => {
    const count = field("[data-own-count]");
    assert.equal(count.hidden, true);

    type(subtypeInput("simpleM"), "2");
    assert.equal(count.hidden, false);
    assert.equal(count.textContent, "1 own (one)");

    type(subtypeInput("martialM"), "-1");
    assert.equal(count.textContent, "2 own");

    type(subtypeInput("simpleM"), "");
    type(subtypeInput("martialM"), "");
    assert.equal(count.hidden, true);
  });

  test("the item types table marks Socket rules as unsaved, and back to the saved values clears it", () => {
    const dot = field('[data-tab-dot="rules"]');
    assert.equal(dot.hidden, true);

    type(typeInput(), "3");
    assert.equal(dot.hidden, false);
    type(typeInput(), "");
    assert.equal(dot.hidden, true);

    const loot = field('input[data-type-value="loot"]');
    loot.checked = true;
    loot.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal(dot.hidden, false);
    assert.equal(field('[data-tab-dot="display"]').hidden, true);
  });

  test("an invalid limit met on Save from another tab opens Socket rules", () => {
    app.selectTab("display");
    assert.equal(field('[data-tab-panel="rules"]').hidden, true);

    subtypeInput("simpleM").dispatchEvent(new window.Event("invalid"));

    assert.equal(field('[data-tab-panel="rules"]').hidden, false);
    assert.equal(field('[role="tab"][data-tab-target="rules"]').getAttribute("aria-selected"), "true");
  });

  test("a value typed while Save awaits stays unsaved, and the next Save writes it", async () => {
    const maxField = field(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`);
    const dot = field('[data-tab-dot="rules"]');
    type(typeInput(), "2");
    type(maxField, "9");
    const set = game.settings.set;
    // The GM keeps typing while each of these writes is on its way.
    const typedDuring = {
      [ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS]: () => type(typeInput(), "4"),
      [ModuleSettings.SETTING_MAX_SOCKETS]: () => type(maxField, "7")
    };
    game.settings.set = async (moduleId, key, value) => {
      const stored = await set(moduleId, key, value);
      typedDuring[key]?.();
      return stored;
    };

    await app._processSubmitData(null, form, null);
    game.settings.set = set;

    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 2 });
    assert.equal(ModuleSettings.getMaxSockets(), 9);
    assert.equal(typeInput().dataset.savedValue, "2");
    assert.equal(dot.hidden, false);

    await app._processSubmitData(null, form, null);
    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 4 });
    assert.equal(ModuleSettings.getMaxSockets(), 7);
    assert.equal(dot.hidden, true);
  });

  test("the default limit is filled in after Save only if Save read it blank and it is still blank as read", async () => {
    const maxField = field(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`);
    const set = game.settings.set;
    // Saved as 9, then cleared while the write is on its way: the newer, blank edit stays.
    type(maxField, "9");
    game.settings.set = async (moduleId, key, value) => {
      const stored = await set(moduleId, key, value);
      if (key === ModuleSettings.SETTING_MAX_SOCKETS) type(maxField, "");
      return stored;
    };
    await app._processSubmitData(null, form, null);
    game.settings.set = set;
    assert.equal(ModuleSettings.getMaxSockets(), 9);
    assert.equal(maxField.value, "");
    assert.equal(field('[data-tab-dot="rules"]').hidden, false);

    // Saved blank: the setting's default is stored and shown.
    await app._processSubmitData(null, form, null);
    assert.equal(ModuleSettings.getMaxSockets(), 6);
    assert.equal(maxField.value, "6");
    assert.equal(field('[data-tab-dot="rules"]').hidden, true);
  });

  test("a second Save sent while the first is writing runs after it and writes the newer values last", async () => {
    const maxField = field(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`);
    type(typeInput(), "2");
    type(maxField, "9");
    const set = game.settings.set;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let holding = true;
    // The first Save's write of the type limits takes a while.
    game.settings.set = async (moduleId, key, value) => {
      const stored = await set(moduleId, key, value);
      if (holding && key === ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS) {
        holding = false;
        await held;
      }
      return stored;
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const first = app._processSubmitData(null, form, null);
    await tick();
    type(typeInput(), "4");
    type(maxField, "7");
    const second = app._processSubmitData(null, form, null);
    await tick();
    release();
    await Promise.all([first, second]);
    game.settings.set = set;

    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 4 });
    assert.equal(ModuleSettings.getMaxSockets(), 7);
    assert.equal(field('[data-tab-dot="rules"]').hidden, true);
  });

  test("closing the window while a second Save waits: nothing becomes a default, and the world ends with the second Save's values", async () => {
    const maxField = field(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`);
    type(typeInput(), "2");
    type(maxField, "9");
    const set = game.settings.set;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let holding = true;
    game.settings.set = async (moduleId, key, value) => {
      const stored = await set(moduleId, key, value);
      if (holding && key === ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS) {
        holding = false;
        await held;
      }
      return stored;
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const first = app._processSubmitData(null, form, null);
    await tick();
    type(typeInput(), "4");
    type(maxField, "7");
    const second = app._processSubmitData(null, form, null);
    // The GM closes the window before the second Save's turn.
    app._onClose({});
    form.remove();
    release();
    await Promise.all([first, second]);
    game.settings.set = set;

    assert.equal(ModuleSettings.getMaxSockets(), 7);
    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 4 });
    assert.deepEqual(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKETABLE_ITEM_TYPES), ["weapon"]);
  });

  test("a limit cleared and saved again while the first Save is still writing is cleared in the world", async () => {
    type(typeInput(), "2");
    const set = game.settings.set;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let holding = true;
    // The first Save has written the type limits and waits on its next write.
    game.settings.set = async (moduleId, key, value) => {
      const stored = await set(moduleId, key, value);
      if (holding && key === ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS) {
        holding = false;
        await held;
      }
      return stored;
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const first = app._processSubmitData(null, form, null);
    await tick();
    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 2 });
    type(typeInput(), "");
    const second = app._processSubmitData(null, form, null);
    release();
    await Promise.all([first, second]);
    game.settings.set = set;

    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), {});
    assert.equal(field('[data-tab-dot="rules"]').hidden, true);
  });

  test("saving a type limit keeps a subtype limit another GM saved while this Save was writing", async () => {
    type(typeInput(), "3");
    const set = game.settings.set;
    let otherGm = true;
    game.settings.set = async (moduleId, key, value) => {
      const stored = await set(moduleId, key, value);
      // Right after this Save wrote the type limits, another GM saves a subtype limit.
      if (otherGm && key === ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS) {
        otherGm = false;
        await set(moduleId, ModuleSettings.SETTING_ITEM_SUBTYPE_MAX_SOCKETS, { weapon: { simpleM: 1 } });
      }
      return stored;
    };

    await app._processSubmitData(null, form, null);
    game.settings.set = set;

    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 3 });
    assert.deepEqual(ModuleSettings.getItemSubtypeMaxSockets(), { weapon: { simpleM: 1 } });
  });

  test("a Save queued behind one that fails before writing the limits writes that limit itself", async () => {
    type(typeInput(), "3");
    const set = game.settings.set;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let failing = true;
    // The first Save waits, then fails on its type limits write.
    game.settings.set = async (moduleId, key, value) => {
      if (failing && key === ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS) {
        failing = false;
        await held;
        throw new Error("write refused");
      }
      return set(moduleId, key, value);
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    const first = app._processSubmitData(null, form, null).then(() => "saved", () => "failed");
    await tick();
    const second = app._processSubmitData(null, form, null);
    release();
    assert.equal(await first, "failed");
    await second;
    game.settings.set = set;

    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 3 });
    assert.equal(field('[data-tab-dot="rules"]').hidden, true);
  });

  test("the theme picker: a choice marks Display unsaved without touching the page, Save writes it, Reset checks the default", async () => {
    const themeSelect = () => field(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`);
    const dot = field('[data-tab-dot="display"]');
    assert.equal(dot.hidden, true);

    themeSelect().value = "foundry";
    themeSelect().dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal(dot.hidden, false);
    assert.equal(field('[data-tab-dot="rules"]').hidden, true);
    // The preview is the window's own CSS: the page keeps the saved theme until Save.
    assert.equal(Object.hasOwn(window.document.body.dataset, "scSocketsTheme"), false);

    await app._processSubmitData(null, form, null);
    assert.equal(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME), "foundry");
    assert.equal(dot.hidden, true);

    app.selectTab("display");
    app.resetActiveTab();
    assert.equal(themeSelect().value, "verdant");
    assert.equal(dot.hidden, false);
  });

  test("saving other settings keeps a theme another GM chose while this window was open", async () => {
    // Another GM saves a theme; this window still shows the old one, untouched.
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME, "sapphire");
    type(typeInput(), "3");
    await app._processSubmitData(null, form, null);
    assert.equal(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME), "sapphire");
    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 3 });
  });

  test("a theme switched back and saved again while the first Save is writing ends as the latest choice", async () => {
    const themeSelect = () => field(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`);
    const set = game.settings.set;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let holding = true;
    game.settings.set = async (moduleId, key, value) => {
      if (holding && key === ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS) {
        holding = false;
        await held;
      }
      return set(moduleId, key, value);
    };
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

    themeSelect().value = "foundry";
    const first = app._processSubmitData(null, form, null);
    await tick();
    // Back to the theme the window opened with, and Save again.
    themeSelect().value = "ruby";
    const second = app._processSubmitData(null, form, null);
    release();
    await Promise.all([first, second]);
    game.settings.set = set;

    assert.equal(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME), "ruby");
  });

  test("only a GM gets the theme picker and writes the world's theme", async () => {
    const pickerIn = async () => {
      const context = await app._preparePartContext("form", {}, {});
      return context.display.fields.some((entry) => entry.isThemePicker);
    };
    assert.equal(await pickerIn(), true);

    // A player with the delegated "Modify Configuration Settings" permission.
    game.user.isGM = false;
    assert.equal(await pickerIn(), false);
    // Even with a picker left in the form (a window rendered for a GM), the theme is not written.
    field(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`).value = "foundry";
    await app._processSubmitData(null, form, null);
    assert.equal(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME), "ruby");
  });

  test("a theme write a hook cancelled without an error keeps Display unsaved, with a warning", async () => {
    const warnings = [];
    const infos = [];
    ui.notifications.warn = (message) => warnings.push(message);
    ui.notifications.info = (message) => infos.push(message);
    const set = game.settings.set;
    // A preUpdateSetting returns false: the setting keeps its value, nothing is thrown.
    game.settings.set = async (moduleId, key, value) => (key === ModuleSettings.SETTING_UI_THEME ? undefined : set(moduleId, key, value));
    const select = field(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`);
    select.value = "foundry";

    await app._processSubmitData(null, form, null);
    game.settings.set = set;

    assert.equal(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME), "ruby");
    assert.equal(field('[data-tab-dot="display"]').hidden, false);
    assert.equal(warnings.length, 1);
    // No "settings saved": the window does not report a success it did not have.
    assert.deepEqual(infos, []);
    // The option shown as saved is still the stored one: the next Save writes the choice again.
    assert.equal(Array.from(select.options).find((option) => option.defaultSelected).value, "ruby");
  });

  test("a Save from a window without the theme picker keeps the world's theme", async () => {
    field("[data-theme-picker]").remove();
    await app._processSubmitData(null, form, null);
    assert.equal(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME), "ruby");
  });

  test("Reset on Socket rules restores the default limit and the item types table", () => {
    type(field(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`), "9");
    type(typeInput(), "3");
    type(subtypeInput("simpleM"), "-1");
    const weapon = field('input[data-type-value="weapon"]');
    const loot = field('input[data-type-value="loot"]');
    weapon.checked = false;
    loot.checked = true;

    app.resetActiveTab();

    assert.equal(field(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`).value, "6");
    assert.equal(typeInput().value, "");
    assert.equal(subtypeInput("simpleM").value, "");
    // The default types: weapon and equipment.
    assert.equal(weapon.checked, true);
    assert.equal(loot.checked, false);
    assert.equal(sourceOf(typeInput()), "default");
    assert.equal(field('[data-tab-dot="rules"]').hidden, true);
  });
});
