import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { AddSocketWorkflow } from "../scripts/core/api/AddSocketWorkflow.js";
import { SelectionController } from "../scripts/core/api/SelectionController.js";
import { Constants } from "../scripts/core/Constants.js";
import { SocketService } from "../scripts/core/services/SocketService.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const HTML_CLASSES = ["HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLTextAreaElement"];

describe("add socket workflow: the slot form", () => {
  let restore, added, pressed, addSlotResult;

  beforeEach(() => {
    installFoundryStubs({ isGM: true });
    for (const name of HTML_CLASSES) globalThis[name] ??= class {};
    added = [];
    pressed = null;
    addSlotResult = { success: true, changed: true, reason: "slot-added" };
    const item = { id: "sword", name: "Sword", isOwner: true };
    const originals = {
      selectItem: SelectionController.selectItem,
      addSlot: SocketService.addSlot,
      getSlots: SocketService.getSlots,
      canAddSlot: ModuleSettings.canAddSlot,
      isItemSocketableByType: ModuleSettings.isItemSocketableByType
    };
    SelectionController.selectItem = async () => item;
    SocketService.addSlot = async (target, options) => {
      added.push([target, options]);
      return addSlotResult;
    };
    SocketService.getSlots = () => [];
    ModuleSettings.canAddSlot = () => true;
    ModuleSettings.isItemSocketableByType = () => true;
    foundry.applications.api = {
      DialogV2: {
        confirm: async () => true,
        // As Foundry v14's DialogV2#_onSubmit resolves a button:
        // `(await button.callback?.(event, target, dialog)) ?? button.action`.
        // `pressed` null is the window closed without a button.
        wait: async ({ buttons }) => {
          if (pressed === null) return null;
          const button = buttons.find((entry) => entry.action === pressed);
          return (await button.callback?.(new Event("submit"), {}, {})) ?? button.action;
        }
      }
    };
    restore = () => {
      SelectionController.selectItem = originals.selectItem;
      SocketService.addSlot = originals.addSlot;
      SocketService.getSlots = originals.getSlots;
      ModuleSettings.canAddSlot = originals.canAddSlot;
      ModuleSettings.isItemSocketableByType = originals.isItemSocketableByType;
    };
  });

  afterEach(() => {
    restore();
    for (const name of HTML_CLASSES) delete globalThis[name];
    clearFoundryStubs();
  });

  const run = () => new AddSocketWorkflow({ promptSlotConfig: true, bypassWorldSocketLimit: true, notifications: false }).run();

  test("Cancel adds no socket", async () => {
    pressed = "cancel";
    assert.deepEqual(await run(), { success: false, reason: "cancelled" });
    assert.deepEqual(added, []);
  });

  test("closing the form adds no socket", async () => {
    pressed = null;
    assert.deepEqual(await run(), { success: false, reason: "cancelled" });
    assert.deepEqual(added, []);
  });

  test("Save adds the socket", async () => {
    pressed = "save";
    const result = await run();
    assert.equal(result.success, true);
    assert.equal(result.reason, "added");
    assert.equal(added.length, 1);
  });

  test("a refusal from the service is not reported as added", async () => {
    pressed = "save";
    // The workflow's own check sees room (0 of 1); the queued add finds the limit reached.
    game.settings.set(Constants.MODULE_ID, "maxSockets", 1);
    addSlotResult = { success: false, changed: false, reason: "max-sockets-reached" };
    const infos = [];
    ui.notifications.info = (message) => { infos.push(message); };

    const result = await new AddSocketWorkflow({ promptSlotConfig: true }).run();

    assert.deepEqual(result, { success: false, reason: "max-sockets-reached" });
    assert.equal(added.length, 1);
    assert.deepEqual(infos, []);
  });
});
