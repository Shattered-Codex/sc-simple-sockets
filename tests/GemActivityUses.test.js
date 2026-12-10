import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { ItemResolver } from "../scripts/core/ItemResolver.js";
import { SocketSlot } from "../scripts/core/model/SocketSlot.js";
import { ActivityTransferService } from "../scripts/core/services/ActivityTransferService.js";
import { SocketService } from "../scripts/core/services/SocketService.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { applyPatch, createTestActor, createTestItem } from "./support/testDocuments.js";

// A gem whose native activity has limited uses, as Perfect Bloodstone
// (long rest) and Keystone Tourmaline (short rest) do.
const SOURCE_ID = "Compendium.world.gems.Item.bloodstone";
const GEM_ACTIVITY_ID = "winterPassage";

function gemSource({ spent = 0, period = "lr" } = {}) {
  return {
    name: "Perfect Bloodstone",
    img: "icons/bloodstone.webp",
    type: "loot",
    system: {
      quantity: 1,
      type: { value: "gem" },
      uses: { spent: 0, max: "", recovery: [] },
      activities: {
        [GEM_ACTIVITY_ID]: {
          _id: GEM_ACTIVITY_ID,
          type: "utility",
          name: "Winter Passage",
          uses: { spent, max: "1", recovery: [{ period, type: "recoverAll" }] }
        }
      }
    },
    flags: { core: { sourceId: SOURCE_ID } }
  };
}

function socketedSlot(snapshotSpent = 0) {
  const source = gemSource({ spent: snapshotSpent });
  return SocketSlot.fillFromGem(
    SocketSlot.makeDefault(),
    { ...source, id: "gem-original" },
    ItemResolver.compactSnapshot(source),
    0
  );
}

/** The host copy of the gem's activity, as ActivityTransferService writes it. */
function hostActivity(hostActivityId, slotIndex, spent, period = "lr") {
  return {
    _id: hostActivityId,
    id: hostActivityId,
    type: "utility",
    name: "Winter Passage",
    uses: { spent, max: "1", recovery: [{ period, type: "recoverAll" }] },
    flags: {
      [Constants.MODULE_ID]: {
        [Constants.FLAG_SOURCE_GEM]: {
          uuid: "Actor.actor-1.Item.gem-original",
          slot: slotIndex,
          sourceId: GEM_ACTIVITY_ID
        }
      }
    }
  };
}

function createBearer({ slots, activities, items = [] }) {
  return createTestActor({
    items: [{
      id: "host-1",
      name: "Sword",
      type: "weapon",
      system: { activities },
      flags: { [Constants.MODULE_ID]: { sockets: slots } }
    }, ...items]
  });
}

function returnedGems(actor) {
  return Array.from(actor.items.values()).filter((item) => item.name === "Perfect Bloodstone");
}

function spentOf(item) {
  return item.system.activities[GEM_ACTIVITY_ID].uses.spent;
}

describe("socketed gem activity uses", () => {
  beforeEach(() => {
    installFoundryStubs({
      isGM: true,
      settings: {
        [`${Constants.MODULE_ID}.maxSockets`]: 6,
        [`${Constants.MODULE_ID}.deleteGemOnRemoval`]: false,
        [`${Constants.MODULE_ID}.socketableItemTypes`]: ["weapon", "equipment"],
        [`${Constants.MODULE_ID}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"]
      }
    });
  });

  afterEach(() => {
    clearFoundryStubs();
  });

  for (const period of ["lr", "sr"]) {
    test(`extracting a gem keeps the use spent while socketed (${period} recovery)`, async () => {
      const actor = createBearer({
        slots: [socketedSlot(0)],
        activities: { "host-act": hostActivity("host-act", 0, 1, period) }
      });

      const result = await SocketService.removeGem(actor.items.get("host-1"), 0, {
        mode: SocketService.REMOVE_GEM_MODE_KEEP
      });

      assert.equal(result.success, true);
      const [gem] = returnedGems(actor);
      assert.equal(spentOf(gem), 1);
      assert.equal(result.data.returnedGemItem, gem);
    });
  }

  test("reinserting an extracted gem grants its activity still spent", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 1) }
    });
    const hostItem = actor.items.get("host-1");
    await SocketService.removeGem(hostItem, 0);
    const [returned] = returnedGems(actor);

    // dnd5e builds the host copy from the gem activity's source data.
    class Activity {
      constructor(data) { this.data = { ...data, _id: "host-act-2" }; }
      _preCreate() {}
      toObject() { return structuredClone(this.data); }
    }
    CONFIG.DND5E = { activityTypes: { utility: { documentClass: Activity } } };
    const gem = {
      ...returned,
      system: {
        activities: {
          contents: Object.values(returned.system.activities).map((activity) => ({
            id: activity._id,
            toObject: () => structuredClone(activity)
          }))
        }
      }
    };
    await ActivityTransferService.applyFromGem(hostItem, 0, gem);

    assert.equal(hostItem.system.activities["host-act-2"].uses.spent, 1);
  });

  test("a use recovered by a rest while socketed stays recovered after extraction", async () => {
    // Socketed already spent; the rest reset the host activity afterwards.
    const actor = createBearer({
      slots: [socketedSlot(1)],
      activities: { "host-act": hostActivity("host-act", 0, 0) }
    });

    await SocketService.removeGem(actor.items.get("host-1"), 0);

    assert.equal(spentOf(returnedGems(actor)[0]), 0);
  });

  test("removing an occupied socket returns the gem with its spent use", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 1) }
    });

    await SocketService.removeSlotWithContents(actor.items.get("host-1"), 0);

    assert.equal(spentOf(returnedGems(actor)[0]), 1);
  });

  test("replacing a gem returns the replaced gem with its spent use", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 1) }
    });
    const incoming = createTestItem({
      id: "gem-incoming",
      name: "Ruby",
      type: "loot",
      actor,
      parent: actor,
      system: { quantity: 1, type: { value: "gem" }, activities: { contents: [] } }
    });
    actor.items.set(incoming.id, incoming);

    const result = await SocketService.addGem(actor.items.get("host-1"), 0, incoming);

    assert.equal(result.success, true);
    assert.equal(spentOf(returnedGems(actor)[0]), 1);
  });

  test("each socket returns its own counter when identical gems are socketed", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0), { ...socketedSlot(0), _slot: 1 }],
      activities: {
        "host-act-0": hostActivity("host-act-0", 0, 1),
        "host-act-1": hostActivity("host-act-1", 1, 0)
      }
    });
    const hostItem = actor.items.get("host-1");

    await SocketService.removeGem(hostItem, 1);
    assert.equal(spentOf(returnedGems(actor)[0]), 0);

    await SocketService.removeGem(hostItem, 0);
    const gems = returnedGems(actor);
    assert.equal(gems.length, 2);
    assert.deepEqual(gems.map(spentOf).sort(), [0, 1]);
  });

  test("a spent gem does not merge into a stack of unspent copies", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 1) },
      items: [{ id: "stack", ...gemSource(), system: { ...gemSource().system, quantity: 3 } }]
    });

    await SocketService.removeGem(actor.items.get("host-1"), 0);

    const stack = actor.items.get("stack");
    assert.equal(stack.system.quantity, 3);
    assert.equal(spentOf(stack), 0);
    const [spent] = returnedGems(actor).filter((item) => item.id !== "stack");
    assert.equal(spent.system.quantity, 1);
    assert.equal(spentOf(spent), 1);
  });

  test("an unspent gem still joins its stack", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 0) },
      items: [{ id: "stack", ...gemSource(), system: { ...gemSource().system, quantity: 3 } }]
    });

    await SocketService.removeGem(actor.items.get("host-1"), 0);

    assert.equal(returnedGems(actor).length, 1);
    assert.equal(actor.items.get("stack").system.quantity, 4);
  });

  test("a socketed item moved to another bearer returns the gem with its spent use", async () => {
    const first = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 1) }
    });
    // Moving an item between actors recreates it from its source data.
    const { _id, id, ...moved } = first.items.get("host-1").toObject();
    const second = createTestActor({ id: "actor-2", items: [{ ...moved, id: "host-2" }] });

    await SocketService.removeGem(second.items.get("host-2"), 0);

    assert.equal(spentOf(returnedGems(second)[0]), 1);
  });

  test("a gem in a later socket keeps its own counter after an earlier socket is removed", async () => {
    const grant = (hostActivityId, slot) => ({
      gemName: "Perfect Bloodstone",
      gemImg: "icons/bloodstone.webp",
      activityIds: [hostActivityId],
      activityMeta: { [hostActivityId]: { sourceId: GEM_ACTIVITY_ID, hostActivityId, slot } }
    });
    const gemEffect = (id, slot) => ({
      id,
      name: id,
      flags: { [Constants.MODULE_ID]: { [Constants.FLAG_SOURCE_GEM]: { slot, sourceId: "aura", type: "base" } } }
    });
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: {
          activities: {
            "host-fresh": hostActivity("host-fresh", 1, 0),
            "host-spent": hostActivity("host-spent", 2, 1)
          }
        },
        effects: [gemEffect("fresh-effect", 1), gemEffect("spent-effect", 2)],
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault(), { ...socketedSlot(0), _slot: 1 }, { ...socketedSlot(0), _slot: 2 }],
            [Constants.FLAG_SOCKET_ACTIVITIES]: { 1: grant("host-fresh", 1), 2: grant("host-spent", 2) }
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");
    hostItem.updateEmbeddedDocuments = async (_type, updates) => {
      for (const { _id, ...patch } of updates) {
        applyPatch(hostItem.effects.contents.find((effect) => effect.id === _id), patch);
      }
    };

    await SocketService.removeSlot(hostItem, 0);

    const slotOf = (document) => document.flags[Constants.MODULE_ID][Constants.FLAG_SOURCE_GEM].slot;
    assert.equal(slotOf(hostItem.system.activities["host-fresh"]), 0);
    assert.equal(slotOf(hostItem.system.activities["host-spent"]), 1);
    assert.deepEqual(hostItem.effects.contents.map(slotOf), [0, 1]);
    const grants = hostItem.flags[Constants.MODULE_ID][Constants.FLAG_SOCKET_ACTIVITIES];
    assert.deepEqual(Object.keys(grants).sort(), ["0", "1"]);
    assert.deepEqual(grants[0].activityIds, ["host-fresh"]);
    assert.deepEqual(Object.keys(grants[1].activityMeta), ["host-spent"]);
    assert.equal(grants[1].activityMeta["host-spent"].slot, 1);

    await SocketService.removeGem(hostItem, 1);

    assert.equal(spentOf(returnedGems(actor)[0]), 1);
    assert.deepEqual(Object.keys(hostItem.system.activities), ["host-fresh"]);
    assert.deepEqual(hostItem.effects.contents.map((effect) => effect.id), ["fresh-effect"]);
  });

  // A write either throws or is cancelled by a hook, which Foundry reports by
  // resolving without applying it.
  for (const [failing, outcome] of [
    ["effects", "throws"], ["effects", "is cancelled"], ["sockets", "throws"], ["sockets", "is cancelled"]
  ]) {
    test(`a socket removal whose ${failing} write ${outcome} leaves every socket where it was`, async () => {
      const actor = createTestActor({
        items: [{
          id: "host-1",
          name: "Sword",
          type: "weapon",
          system: { activities: { "host-act": hostActivity("host-act", 1, 1) } },
          effects: [{
            id: "gem-effect",
            name: "gem-effect",
            flags: { [Constants.MODULE_ID]: { [Constants.FLAG_SOURCE_GEM]: { slot: 1, sourceId: "aura", type: "base" } } }
          }],
          flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault(), { ...socketedSlot(0), _slot: 1 }] } }
        }]
      });
      const hostItem = actor.items.get("host-1");
      const fail = async () => {
        if (outcome === "throws") throw new Error("write failed");
        return [];
      };
      hostItem.updateEmbeddedDocuments = async (_type, updates) => {
        if (failing === "effects") return fail();
        for (const { _id, ...patch } of updates) {
          applyPatch(hostItem.effects.contents.find((effect) => effect.id === _id), patch);
        }
        return updates;
      };
      if (failing === "sockets") {
        actor.updateEmbeddedDocuments = fail;
      }

      if (outcome === "throws") {
        await assert.rejects(SocketService.removeSlot(hostItem, 0), /write failed/);
      } else {
        const result = await SocketService.removeSlot(hostItem, 0);
        assert.equal(result.success, false);
        assert.equal(result.reason, "slot-not-removed");
      }

      const sockets = hostItem.flags[Constants.MODULE_ID].sockets;
      assert.equal(sockets.length, 2);
      assert.equal(sockets[1].gem.name, "Perfect Bloodstone");
      const slotOf = (document) => document.flags[Constants.MODULE_ID][Constants.FLAG_SOURCE_GEM].slot;
      assert.equal(slotOf(hostItem.system.activities["host-act"]), 1);
      assert.deepEqual(hostItem.effects.contents.map((effect) => [effect.id, slotOf(effect)]), [["gem-effect", 1]]);
    });
  }

  test("a failed socket removal restores effects under their own ids", async () => {
    const effect = (id, slot) => ({
      id,
      name: id,
      flags: { [Constants.MODULE_ID]: { [Constants.FLAG_SOURCE_GEM]: { slot, sourceId: "aura", type: "base" } } }
    });
    const survivorActivity = { ...hostActivity("host-act", 1, 1), effects: [{ _id: "survivor" }] };
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: { "host-act": survivorActivity } },
        effects: [effect("doomed", 0), effect("survivor", 1)],
        flags: { [Constants.MODULE_ID]: { sockets: [socketedSlot(0), { ...socketedSlot(0), _slot: 1 }] } }
      }]
    });
    const hostItem = actor.items.get("host-1");
    hostItem.updateEmbeddedDocuments = async () => {
      throw new Error("effect update failed");
    };
    const originalCreate = hostItem.createEmbeddedDocuments;
    const createOptions = [];
    hostItem.createEmbeddedDocuments = async (type, payloads, options) => {
      createOptions.push(options);
      return originalCreate.call(hostItem, type, payloads, options);
    };

    await assert.rejects(SocketService.removeSlotWithContents(hostItem, 0), /effect update failed/);

    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets.length, 2);
    assert.deepEqual(hostItem.effects.contents.map((entry) => entry.id).sort(), ["doomed", "survivor"]);
    assert.deepEqual(hostItem.system.activities["host-act"].effects, [{ _id: "survivor" }]);
    assert.equal(hostItem.system.activities["host-act"].uses.spent, 1);
    assert.ok(createOptions.every((options) => options?.keepId === true));
    assert.equal(returnedGems(actor).length, 0);
  });

  test("an activity from an older transfer, linked only by the socket flag, returns its spent use", async () => {
    const legacy = hostActivity("host-act", 0, 1);
    delete legacy.flags;
    const actor = createBearer({ slots: [socketedSlot(0)], activities: { "host-act": legacy } });
    const hostItem = actor.items.get("host-1");
    hostItem.flags[Constants.MODULE_ID][Constants.FLAG_SOCKET_ACTIVITIES] = {
      0: {
        activityIds: ["host-act"],
        activityMeta: { "host-act": { sourceId: GEM_ACTIVITY_ID, hostActivityId: "host-act", slot: 0 } }
      }
    };

    await SocketService.removeGem(hostItem, 0);

    assert.equal(spentOf(returnedGems(actor)[0]), 1);
    assert.deepEqual(hostItem.system.activities, {});
  });

  test("the stored snapshot is used unchanged when the host lost the activity", async () => {
    const actor = createBearer({ slots: [socketedSlot(1)], activities: {} });

    await SocketService.removeGem(actor.items.get("host-1"), 0);

    assert.equal(spentOf(returnedGems(actor)[0]), 1);
  });

  test("a failed extraction leaves the host activity counter untouched", async () => {
    const actor = createBearer({
      slots: [socketedSlot(0)],
      activities: { "host-act": hostActivity("host-act", 0, 1) }
    });
    const hostItem = actor.items.get("host-1");
    actor.createEmbeddedDocuments = async () => {
      throw new Error("inventory write failed");
    };

    await assert.rejects(SocketService.removeGem(hostItem, 0), /inventory write failed/);

    const slot = hostItem.flags[Constants.MODULE_ID].sockets[0];
    assert.equal(slot.gem.name, "Perfect Bloodstone");
    assert.equal(hostItem.system.activities["host-act"].uses.spent, 1);
  });
});
