import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import { Constants } from "../scripts/core/Constants.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

import { markShown, saveQueue, saveSelectSetting, selectSettingChange, shownValue } from "../scripts/core/settings/selectSettingSave.js";

/** A window's select, rendered with `rendered` selected, and the world's stored value. */
function windowWith(rendered, stored) {
  const dom = new JSDOM(`<select name="gemEventScriptMode">
    ${["approved", "all", "off"].map((value) => `<option value="${value}" ${value === rendered ? "selected" : ""}>${value}</option>`).join("")}
  </select>`);
  const select = dom.window.document.querySelector("select");
  const world = { value: stored };
  /** What the window's save does with the select as it is now: the same steps as SocketsConfigApp#saveGemEventScriptMode. */
  const save = () => {
    const value = select.value;
    const change = selectSettingChange({ shown: shownValue(select), value, stored: world.value });
    if (change === "unchanged") return change;
    if (change === "write") world.value = value;
    markShown(select, value);
    return change;
  };
  return { select, world, save };
}

describe("saving a select setting from a window that stays open", () => {
  test("two saves in the same window: None → Always approve → None writes both", () => {
    const { select, world, save } = windowWith("off", "off");
    select.value = "all";
    assert.equal(save(), "write");
    assert.equal(world.value, "all");
    select.value = "off";
    assert.equal(save(), "write", "back to the value first rendered is a change again");
    assert.equal(world.value, "off");
  });

  test("a select left as shown writes nothing, so a mode another GM stored meanwhile stays", () => {
    const { world, save } = windowWith("approved", "approved");
    world.value = "off";
    assert.equal(save(), "unchanged");
    assert.equal(world.value, "off");
  });

  test("a value the world already has is not written again, and becomes the one shown", () => {
    const { select, world, save } = windowWith("approved", "all");
    select.value = "all";
    assert.equal(save(), "stored");
    assert.equal(world.value, "all");
    assert.equal(shownValue(select), "all");
  });

  test("two overlapping saves run in order: the world ends with the last value and the window shows it", async () => {
    const { select, world } = windowWith("off", "off");
    const queue = saveQueue();
    /** A save that reads the select now and writes slowly, as game.settings.set does. */
    const slowSave = (value) => queue(async () => {
      const change = selectSettingChange({ shown: shownValue(select), value, stored: world.value });
      if (change === "unchanged") return change;
      if (change === "write") {
        await new Promise((resolve) => setTimeout(resolve, 20));
        world.value = value;
      }
      markShown(select, value);
      return change;
    });
    const first = slowSave("all");
    const second = slowSave("off");
    assert.deepEqual(await Promise.all([first, second]), ["write", "write"]);
    assert.equal(world.value, "off");
    assert.equal(shownValue(select), "off");
  });

  test("a failed save does not stop the next one", async () => {
    const queue = saveQueue();
    await assert.rejects(queue(async () => { throw new Error("not saved"); }));
    assert.equal(await queue(async () => "next"), "next");
  });

  /**
   * The world as the logic reads it: the raw value and who wrote it last; the trusted
   * mode is the raw one only when a GM wrote it, otherwise "off".
   */
  function trustedWorld(raw, writerIsGM) {
    const world = { raw, writerIsGM };
    return {
      world,
      trusted: () => (world.writerIsGM ? world.raw : "off"),
      // Writing as this GM: the GM becomes the last writer, even with the same raw value.
      write: async (value) => { world.raw = value; world.writerIsGM = true; },
      notSaved: () => new Error("not saved")
    };
  }

  test("a GM restores a mode a non-GM wrote: the select shows the trusted Off, choosing Always approve writes it as the GM", async () => {
    const { world, trusted, write, notSaved } = trustedWorld("all", false);
    const { select } = windowWith(trusted(), "all");
    assert.equal(shownValue(select), "off");
    select.value = "all";
    assert.equal(await saveSelectSetting({ select, value: "all", trusted, write, notSaved }), "write");
    assert.deepEqual(world, { raw: "all", writerIsGM: true });
    assert.equal(trusted(), "all");
    assert.equal(shownValue(select), "all");
  });

  test("a write the trusted value does not follow is not reported as saved", async () => {
    const { select } = windowWith("approved", "approved");
    select.value = "off";
    await assert.rejects(saveSelectSetting({ select, value: "off", trusted: () => "approved", write: async () => {}, notSaved: () => new Error("not saved") }),
      /not saved/);
    assert.equal(shownValue(select), "approved", "the window keeps showing the value the logic uses");
  });
});

describe("the script mode select against the real trusted getter and setter", () => {
  afterEach(() => clearFoundryStubs());

  test("a non-GM stored Always approve: the select shows the trusted Off; the GM's Always approve is written and confirmed", async () => {
    const MODULE = Constants.MODULE_ID;
    const MODE = `${MODULE}.gemEventScriptMode`;
    installFoundryStubs({ isGM: true, settings: { [MODE]: "approved", [`${MODULE}.gemEventApprovedScripts`]: [] } });
    game.release = { generation: 14 };
    const gm = game.user;
    const player = { id: "player", isGM: false };
    game.users = { activeGM: gm, get: (id) => ({ [gm.id]: gm, player })[id] };
    game.user = player;
    await game.settings.set(MODULE, "gemEventScriptMode", "all");
    game.user = gm;
    assert.equal(ModuleSettings.getGemEventScriptMode(), "off");

    // The window renders the trusted value, then the GM picks Always approve and saves, as SocketsConfigApp does.
    const dom = new JSDOM(`<select name="gemEventScriptMode">${["approved", "all", "off"]
      .map((value) => `<option value="${value}" ${value === ModuleSettings.getGemEventScriptMode() ? "selected" : ""}>${value}</option>`).join("")}</select>`);
    const select = dom.window.document.querySelector("select");
    select.value = "all";
    const change = await saveSelectSetting({
      select, value: "all",
      trusted: () => ModuleSettings.getGemEventScriptMode(),
      write: (mode) => ModuleSettings.setGemEventScriptMode(mode),
      notSaved: () => new Error("not saved")
    });
    assert.equal(change, "write");
    assert.equal(ModuleSettings.getGemEventScriptMode(), "all");
    assert.equal(shownValue(select), "all");
  });
});
