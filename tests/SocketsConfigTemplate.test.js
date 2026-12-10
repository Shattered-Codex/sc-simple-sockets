import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, test } from "node:test";

import { JSDOM } from "jsdom";

import { Constants } from "../scripts/core/Constants.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createHandlebars } from "./support/handlebars.js";

// Renders the real templates/settings/sockets-config.hbs with the real context of SocketsConfigApp,
// through Handlebars (a devDependency, the version Foundry ships), as Foundry does. The unit tests of
// the window read a hand-written form; this one catches a field the template does not draw (the
// theme select once sat in the wrong loop). A missing handlebars or jsdom fails the import: no skip.

class FakeApplicationV2 {
  static DEFAULT_OPTIONS = {};
  constructor(options = {}) { this.options = options; }
  async _onRender() {}
}

const TEMPLATE = readFileSync(new URL("../templates/settings/sockets-config.hbs", import.meta.url), "utf8");

describe("sockets-config.hbs, rendered with the window's own context", () => {
  let app;

  beforeEach(async () => {
    installFoundryStubs({
      isGM: true,
      settings: { [`${Constants.MODULE_ID}.${ModuleSettings.SETTING_UI_THEME}`]: "ruby" }
    });
    foundry.applications.api = { ApplicationV2: FakeApplicationV2, HandlebarsApplicationMixin: (Base) => Base };
    foundry.utils.mergeObject = (target, source) => ({ ...target, ...source });
    const { SocketsConfigApp } = await import("../scripts/core/settings/SocketsConfigApp.js");
    app = new SocketsConfigApp();
  });

  afterEach(() => clearFoundryStubs());

  /** The window's form part, rendered and parsed. */
  async function render() {
    const hbs = createHandlebars();
    const context = await app._preparePartContext("form", await app._prepareContext?.({}) ?? {}, {});
    const html = hbs.compile(TEMPLATE)(context);
    return new JSDOM(`<form>${html}</form>`).window.document;
  }

  test("a GM sees the theme select in the Display tab, with every theme and the saved one selected", async () => {
    const doc = await render();
    const display = doc.querySelector('[data-tab-panel="display"]');
    assert.ok(display, "the Display panel");
    const select = display.querySelector(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`);
    assert.ok(select, "the theme select is drawn in the Display panel");
    assert.equal(doc.querySelectorAll(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`).length, 1, "only once");
    assert.equal(select.dataset.defaultValue, ModuleSettings.UI_THEME_DEFAULT);
    assert.deepEqual([...select.options].map((option) => option.value),
      [ModuleSettings.UI_THEME_FOUNDRY, ...ModuleSettings.UI_THEMES]);
    assert.equal(select.querySelectorAll("optgroup").length, 4);
    // The saved theme is the HTML's selected option (its defaultSelected): the preview starts from it.
    assert.deepEqual([...select.options].filter((option) => option.defaultSelected).map((option) => option.value), ["ruby"]);
    // Named by its label and described by its hint.
    const label = doc.querySelector(`label[for="${select.id}"]`);
    assert.ok(select.id && label, "a label for the select");
    assert.ok(doc.getElementById(select.getAttribute("aria-describedby")), "the hint it points at");
  });

  test("a player who can open the window does not get the theme select", async () => {
    game.user.isGM = false;
    const doc = await render();
    assert.ok(doc.querySelector('[data-tab-panel="display"]'), "the Display panel is still there");
    assert.equal(doc.querySelector(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`), null);
    assert.equal(doc.querySelector(".sc-config-row--theme"), null);
  });
});
