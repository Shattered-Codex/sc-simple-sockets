import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { SocketLimitService } from "../scripts/core/services/SocketLimitService.js";
import { normalizeSocketLimit, formatSocketLimit, socketLimitFieldSource } from "../scripts/core/helpers/socketLimitValue.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const settingKey = (key) => `${Constants.MODULE_ID}.${key}`;

function install({ global = 6, types, subtypes, isGM = false } = {}) {
  const settings = { [settingKey(ModuleSettings.SETTING_MAX_SOCKETS)]: global };
  if (types !== undefined) settings[settingKey(ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS)] = types;
  if (subtypes !== undefined) settings[settingKey(ModuleSettings.SETTING_ITEM_SUBTYPE_MAX_SOCKETS)] = subtypes;
  installFoundryStubs({ settings, isGM });
}

function makeItem({ type = "equipment", subtype = "shield", override } = {}) {
  const flags = override === undefined ? {} : { [Constants.FLAGS.maxSockets]: override };
  return {
    type,
    system: { type: { value: subtype } },
    calls: [],
    getFlag(scope, key) {
      return scope === Constants.MODULE_ID ? flags[key] : undefined;
    },
    async setFlag(scope, key, value) {
      this.calls.push(["set", key, value]);
      flags[key] = value;
    },
    async unsetFlag(scope, key) {
      this.calls.push(["unset", key]);
      delete flags[key];
    }
  };
}

describe("socket limit values", () => {
  test("normalizes limits and treats anything else as inherit", () => {
    assert.equal(normalizeSocketLimit(3), 3);
    assert.equal(normalizeSocketLimit(" 0 "), 0);
    assert.equal(normalizeSocketLimit("-1"), -1);
    for (const value of ["", null, undefined, "1.5", 1.5, -2, "abc", true, {}]) {
      assert.equal(normalizeSocketLimit(value), null, `value ${JSON.stringify(value)}`);
    }
  });

  test("names where a limit field's value comes from", () => {
    assert.equal(socketLimitFieldSource("3"), "own");
    assert.equal(socketLimitFieldSource(0), "own");
    assert.equal(socketLimitFieldSource("-1"), "unlimited");
    for (const value of ["", null, "1.5", "-2"]) {
      assert.equal(socketLimitFieldSource(value), "default", `value ${JSON.stringify(value)}`);
      assert.equal(socketLimitFieldSource(value, "type"), "type", `value ${JSON.stringify(value)}`);
    }
  });

  test("formats unlimited as infinity", () => {
    assert.equal(formatSocketLimit(Infinity), "∞");
    assert.equal(formatSocketLimit(-1), "∞");
    assert.equal(formatSocketLimit(4), "4");
    assert.equal(formatSocketLimit(null), "");
  });
});

describe("SocketLimitService", () => {
  afterEach(() => {
    clearFoundryStubs();
  });

  test("keeps the global limit when nothing more specific is set", () => {
    install({ global: 6 });
    assert.deepEqual(SocketLimitService.resolve(makeItem()), { max: 6, source: "global" });

    install({ global: -1 });
    assert.deepEqual(SocketLimitService.resolve(makeItem()), { max: Infinity, source: "global" });
  });

  test("the most specific level that is set wins", () => {
    install({
      global: 6,
      types: { equipment: 3, weapon: -1 },
      subtypes: { equipment: { shield: 1 } }
    });

    assert.deepEqual(SocketLimitService.resolve(makeItem({ override: 5 })), { max: 5, source: "item" });
    assert.deepEqual(SocketLimitService.resolve(makeItem()), { max: 1, source: "subtype" });
    assert.deepEqual(SocketLimitService.resolve(makeItem({ subtype: "ring" })), { max: 3, source: "type" });
    assert.deepEqual(SocketLimitService.resolve(makeItem({ type: "weapon", subtype: "simpleM" })), {
      max: Infinity,
      source: "type"
    });
    assert.deepEqual(SocketLimitService.resolve(makeItem({ type: "tool", subtype: "art" })), {
      max: 6,
      source: "global"
    });
  });

  test("an item override of -1 removes the limit and 0 allows none", () => {
    install({ global: 6, types: { equipment: 3 } });
    assert.equal(SocketLimitService.getMaxSockets(makeItem({ override: -1 })), Infinity);
    assert.equal(SocketLimitService.getMaxSockets(makeItem({ override: 0 })), 0);
  });

  test("invalid stored values inherit instead of blocking", () => {
    install({ global: 6, types: { equipment: "x" }, subtypes: { equipment: { shield: null } } });
    assert.deepEqual(SocketLimitService.resolve(makeItem({ override: "" })), { max: 6, source: "global" });
  });

  test("only a GM can set or clear the item override", async () => {
    install({ isGM: false });
    const item = makeItem();
    assert.equal(await SocketLimitService.setItemOverride(item, "2"), false);
    assert.deepEqual(item.calls, []);

    install({ isGM: true });
    assert.equal(await SocketLimitService.setItemOverride(item, "2"), true);
    assert.equal(SocketLimitService.getItemOverride(item), 2);
    assert.equal(await SocketLimitService.setItemOverride(item, "2"), false);
    assert.equal(await SocketLimitService.setItemOverride(item, ""), true);
    assert.equal(SocketLimitService.getItemOverride(item), null);
    assert.deepEqual(item.calls, [["set", "maxSockets", 2], ["unset", "maxSockets"]]);
  });
});

describe("ModuleSettings socket limits by type", () => {
  afterEach(() => {
    clearFoundryStubs();
  });

  test("stores only valid limits, keeping subtype key case", async () => {
    install({});
    const types = await ModuleSettings.setItemTypeMaxSockets({ Weapon: "2", equipment: "", tool: "-1", loot: "1.5" });
    assert.deepEqual(types, { weapon: 2, tool: -1 });
    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), { weapon: 2, tool: -1 });

    const subtypes = await ModuleSettings.setItemSubtypeMaxSockets({
      weapon: { simpleM: "1", martialR: "" },
      equipment: { shield: "" }
    });
    assert.deepEqual(subtypes, { weapon: { simpleM: 1 } });
  });

  test("reads an unregistered or missing setting as empty", () => {
    installFoundryStubs({});
    assert.deepEqual(ModuleSettings.getItemTypeMaxSockets(), {});
    assert.deepEqual(ModuleSettings.getItemSubtypeMaxSockets(), {});
  });

  test("lists the subtypes the system defines for a type", () => {
    install({});
    globalThis.CONFIG.Item = {
      dataModels: {
        equipment: { itemCategories: { shield: "Shield", ring: { label: "Ring" } } },
        spell: {}
      }
    };
    assert.deepEqual(ModuleSettings.getAvailableItemSubtypes("Equipment"), [
      { value: "ring", label: "Ring" },
      { value: "shield", label: "Shield" }
    ]);
    assert.deepEqual(ModuleSettings.getAvailableItemSubtypes("spell"), []);
    assert.deepEqual(ModuleSettings.getAvailableItemSubtypes("unknown"), []);
  });
});

describe("socket limit refresh and override input", () => {
  afterEach(() => {
    clearFoundryStubs();
  });

  test("changing any socket limit setting re-renders open item sheets", async () => {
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

    const renders = [];
    ui.windows = { 1: { rendered: true, document: { documentName: "Item" }, render: () => renders.push("item") } };
    for (const key of [
      ModuleSettings.SETTING_MAX_SOCKETS,
      ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS,
      ModuleSettings.SETTING_ITEM_SUBTYPE_MAX_SOCKETS
    ]) {
      renders.length = 0;
      registered.get(key).onChange?.();
      assert.deepEqual(renders, ["item"], key);
    }
  });

  test("changing the override saves the flag without submitting the sheet form", async (t) => {
    let JSDOM;
    try {
      ({ JSDOM } = await import("jsdom"));
    } catch {
      t.skip("jsdom is not installed");
      return;
    }
    const { window } = new JSDOM(
      '<form><input name="name"><input type="number" data-sc-max-sockets-override></form>'
    );
    const previous = { HTMLElement: globalThis.HTMLElement, HTMLInputElement: globalThis.HTMLInputElement };
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.HTMLInputElement = window.HTMLInputElement;
    t.after(() => Object.assign(globalThis, previous));
    install({ isGM: true });

    const form = window.document.querySelector("form");
    const submits = [];
    // ApplicationV2 submitOnChange: a bubbling change listener on the form.
    form.addEventListener("change", () => submits.push("form"));
    const item = makeItem();
    let saved;
    const done = new Promise((resolve) => { saved = resolve; });
    const { SocketLimitOverrideUI } = await import("../scripts/core/ui/SocketLimitOverrideUI.js");
    SocketLimitOverrideUI.bind(form, { getItem: () => item, onSaved: saved });

    const input = form.querySelector("[data-sc-max-sockets-override]");
    input.value = "2";
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await done;
    assert.deepEqual(submits, []);
    assert.equal(SocketLimitService.getItemOverride(item), 2);

    form.querySelector('[name="name"]').dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.deepEqual(submits, ["form"]);
  });
});
