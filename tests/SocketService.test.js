import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { SocketStore } from "../scripts/core/SocketStore.js";
import { SocketService } from "../scripts/core/services/SocketService.js";
import { SocketSlot } from "../scripts/core/model/SocketSlot.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createTestActor, createTestItem } from "./support/testDocuments.js";

describe("SocketService", () => {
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
    globalThis.CONST.USER_ROLES = {
      NONE: 0,
      PLAYER: 1,
      TRUSTED: 2,
      ASSISTANT: 3,
      GAMEMASTER: 4
    };
  });

  afterEach(() => {
    clearFoundryStubs();
  });

  test("adds a gem to a socket and consumes it from actor inventory", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault()]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");
    const gemItem = createTestItem({
      id: "gem-1",
      name: "Ruby",
      type: "loot",
      actor,
      parent: actor,
      system: {
        quantity: 1,
        type: {
          value: "gem"
        },
        activities: {
          contents: []
        }
      }
    });
    actor.items.set(gemItem.id, gemItem);

    await SocketService.addGem(hostItem, 0, gemItem);

    const slot = hostItem.flags[Constants.MODULE_ID].sockets[0];
    assert.equal(slot.gem.name, "Ruby");
    assert.equal(slot._slot, 0);
    assert.equal(actor.items.has("gem-1"), false);
  });

  for (const equipped of [true, false]) {
    test(`refreshes the actor after adding and deleting a passive gem (equipped: ${equipped})`, async () => {
      const actor = createTestActor({
        items: [{
          id: "host-1",
          name: "Sword",
          type: "weapon",
          system: { equipped, activities: {} },
          flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault()] } }
        }]
      });
      const hostItem = actor.items.get("host-1");
      // No activities or socket-bound uses to trigger an incidental refresh.
      const gemItem = createTestItem({
        id: "gem-1",
        name: "Ruby",
        type: "loot",
        actor,
        parent: actor,
        system: { quantity: 1, type: { value: "gem" }, activities: { contents: [] } },
        effects: [{ _id: "passive", name: "Protection", disabled: true }]
      });
      actor.items.set(gemItem.id, gemItem);

      const effectOperations = [];
      for (const method of ["createEmbeddedDocuments", "deleteEmbeddedDocuments"]) {
        const original = hostItem[method];
        hostItem[method] = async (type, data, options) => {
          effectOperations.push({ method, data, options });
          return original.call(hostItem, type, data, options);
        };
      }

      // Foundry propagates the final Item update's render option to the actor
      // on every client. Record what an open sheet can see at that point.
      const renderedStates = [];
      const updateItems = actor.updateEmbeddedDocuments;
      actor.updateEmbeddedDocuments = async (type, updates, options = {}) => {
        const result = await updateItems.call(actor, type, updates, options);
        if (options.render !== false) {
          renderedStates.push({
            gem: hostItem.flags[Constants.MODULE_ID].sockets[0].gem?.name ?? null,
            effects: hostItem.effects.contents.map((effect) => effect.name),
            equipped: hostItem.system.equipped
          });
        }
        return result;
      };

      assert.equal((await SocketService.addGem(hostItem, 0, gemItem)).success, true);
      assert.equal(actor.items.has(gemItem.id), false);
      assert.equal(effectOperations[0].data[0].transfer, true);
      assert.equal(effectOperations[0].data[0].disabled, false);
      assert.deepEqual(renderedStates, [{ gem: "Ruby", effects: ["Protection"], equipped }]);

      // Deletion returns no inventory item that could otherwise refresh the
      // actor and hide the missing final render.
      assert.equal((await SocketService.removeGem(hostItem, 0, { mode: "delete" })).success, true);
      assert.deepEqual(renderedStates, [
        { gem: "Ruby", effects: ["Protection"], equipped },
        { gem: null, effects: [], equipped }
      ]);
      assert.ok(effectOperations.every(({ options }) => options.render === false));
    });
  }

  test("a rolled back removal leaves sheets showing the restored gem", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { equipped: true, activities: {} },
        flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault()] } }
      }]
    });
    const hostItem = actor.items.get("host-1");
    const gemItem = createTestItem({
      id: "gem-1",
      name: "Ruby",
      type: "loot",
      actor,
      parent: actor,
      system: { quantity: 1, type: { value: "gem" }, activities: { contents: [] } },
      effects: [{ _id: "passive", name: "Protection", disabled: true }]
    });
    actor.items.set(gemItem.id, gemItem);
    assert.equal((await SocketService.addGem(hostItem, 0, gemItem)).success, true);

    const renderedStates = [];
    const updateItems = actor.updateEmbeddedDocuments;
    actor.updateEmbeddedDocuments = async (type, updates, options = {}) => {
      const result = await updateItems.call(actor, type, updates, options);
      if (options.render !== false) {
        renderedStates.push({
          gem: hostItem.flags[Constants.MODULE_ID].sockets[0].gem?.name ?? null,
          effects: hostItem.effects.contents.map((effect) => effect.name)
        });
      }
      return result;
    };
    // Handing the gem back to the inventory fails after the socket was emptied.
    actor.createEmbeddedDocuments = async () => {
      throw new Error("inventory is unavailable");
    };

    await assert.rejects(SocketService.removeGem(hostItem, 0), /inventory is unavailable/);

    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets[0].gem.name, "Ruby");
    assert.deepEqual(renderedStates, [
      { gem: null, effects: [] },
      { gem: "Ruby", effects: ["Protection"] }
    ]);
  });

  test("uses gem tags in slot conditions before consuming the gem", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault({ condition: "hasGemTag('poison')" })]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");
    const gemItem = createTestItem({
      id: "gem-1",
      name: "Radiant Shard",
      type: "loot",
      actor,
      parent: actor,
      system: {
        quantity: 1,
        type: { value: "gem" },
        activities: { contents: [] }
      },
      flags: {
        [Constants.MODULE_ID]: {
          [Constants.FLAG_GEM_TAGS]: ["radiant"]
        }
      }
    });
    actor.items.set(gemItem.id, gemItem);

    const result = await SocketService.addGem(hostItem, 0, gemItem);

    assert.equal(result.success, false);
    assert.equal(result.reason, "socket-condition-failed");
    assert.equal(actor.items.has("gem-1"), true);
    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets[0].gem, null);
  });

  test("removes a gem from a socket and returns it to inventory", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [{
              ...SocketSlot.makeDefault(),
              gem: {
                name: "Ruby",
                img: "icons/ruby.webp"
              },
              img: "icons/ruby.webp",
              _gemData: {
                name: "Ruby",
                img: "icons/ruby.webp",
                data: "{\"name\":\"Ruby\",\"type\":\"loot\",\"system\":{\"quantity\":1,\"type\":{\"value\":\"gem\"}}}"
              }
            }]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    await SocketService.removeGem(hostItem, 0);

    const slot = hostItem.flags[Constants.MODULE_ID].sockets[0];
    assert.equal(slot.gem, null);
    const returnedGem = actor.items.find((item) => item.name === "Ruby");
    assert.ok(returnedGem);
    assert.equal(returnedGem.system.quantity, 1);
  });

  test("removes transferred activities and active effects when removing a socket with contents", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: {
          activities: {
            "activity-1": {
              _id: "activity-1",
              id: "activity-1",
              name: "Ruby Burst",
              type: "utility",
              flags: {
                [Constants.MODULE_ID]: {
                  [Constants.FLAG_SOURCE_GEM]: {
                    uuid: "Actor.actor-1.Item.gem-1",
                    slot: 0,
                    sourceId: "source-1"
                  }
                }
              }
            }
          }
        },
        effects: [{
          id: "effect-1",
          name: "Ruby Buff",
          flags: {
            [Constants.MODULE_ID]: {
              [Constants.FLAG_SOURCE_GEM]: {
                slot: 0,
                sourceId: "effect-source-1",
                type: "base"
              }
            }
          }
        }],
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [{
              ...SocketSlot.makeDefault(),
              gem: {
                name: "Ruby",
                img: "icons/ruby.webp"
              },
              img: "icons/ruby.webp",
              _gemData: {
                name: "Ruby",
                img: "icons/ruby.webp",
                data: "{\"name\":\"Ruby\",\"type\":\"loot\",\"system\":{\"quantity\":1,\"type\":{\"value\":\"gem\"}}}"
              }
            }],
            [Constants.FLAG_SOCKET_ACTIVITIES]: {
              0: {
                gemName: "Ruby",
                gemImg: "icons/ruby.webp",
                gemUuid: "Actor.actor-1.Item.gem-1",
                activityIds: ["activity-1"],
                activityMeta: {
                  "activity-1": {
                    sourceId: "source-1",
                    hostActivityId: "activity-1",
                    slot: 0,
                    gemName: "Ruby",
                    gemImg: "icons/ruby.webp",
                    gemUuid: "Actor.actor-1.Item.gem-1",
                    activityName: "Ruby Burst"
                  }
                }
              }
            }
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    await SocketService.removeSlotWithContents(hostItem, 0);

    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets.length, 0);
    assert.deepEqual(hostItem.system.activities, {});
    assert.deepEqual(hostItem.effects.contents, []);
    assert.equal(
      hostItem.flags[Constants.MODULE_ID][Constants.FLAG_SOCKET_ACTIVITIES]?.[0] ?? null,
      null
    );
  });

  test("removes residual transferred activities and active effects when removing an empty socket", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: {
          activities: {
            "activity-1": {
              _id: "activity-1",
              id: "activity-1",
              name: "Ruby Burst",
              type: "utility",
              flags: {
                [Constants.MODULE_ID]: {
                  [Constants.FLAG_SOURCE_GEM]: {
                    uuid: "Actor.actor-1.Item.gem-1",
                    slot: 0,
                    sourceId: "source-1"
                  }
                }
              }
            }
          }
        },
        effects: [{
          id: "effect-1",
          name: "Ruby Buff",
          flags: {
            [Constants.MODULE_ID]: {
              [Constants.FLAG_SOURCE_GEM]: {
                slot: 0,
                sourceId: "effect-source-1",
                type: "base"
              }
            }
          }
        }],
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault()],
            [Constants.FLAG_SOCKET_ACTIVITIES]: {
              0: {
                gemName: "Ruby",
                gemImg: "icons/ruby.webp",
                gemUuid: "Actor.actor-1.Item.gem-1",
                activityIds: ["activity-1"],
                activityMeta: {
                  "activity-1": {
                    sourceId: "source-1",
                    hostActivityId: "activity-1",
                    slot: 0,
                    gemName: "Ruby",
                    gemImg: "icons/ruby.webp",
                    gemUuid: "Actor.actor-1.Item.gem-1",
                    activityName: "Ruby Burst"
                  }
                }
              }
            }
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    await SocketService.removeSlotWithContents(hostItem, 0);

    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets.length, 0);
    assert.deepEqual(hostItem.system.activities, {});
    assert.deepEqual(hostItem.effects.contents, []);
    assert.equal(
      hostItem.flags[Constants.MODULE_ID][Constants.FLAG_SOCKET_ACTIVITIES]?.[0] ?? null,
      null
    );
  });

  test("rolls back slot removal when removing the slot fails after returning the gem", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [{
              ...SocketSlot.makeDefault(),
              gem: {
                name: "Ruby",
                img: "icons/ruby.webp"
              },
              img: "icons/ruby.webp",
              _gemData: {
                name: "Ruby",
                img: "icons/ruby.webp",
                data: "{\"name\":\"Ruby\",\"type\":\"loot\",\"system\":{\"quantity\":1,\"type\":{\"value\":\"gem\"}}}"
              }
            }]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    let updateCount = 0;
    const originalUpdate = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (documentName, updates, options) => {
      updateCount += 1;
      if (updateCount === 2) {
        throw new Error("remove slot failed");
      }
      return originalUpdate(documentName, updates, options);
    };

    await assert.rejects(
      SocketService.removeSlotWithContents(hostItem, 0),
      /remove slot failed/
    );

    const restoredSlot = hostItem.flags[Constants.MODULE_ID].sockets[0];
    assert.equal(restoredSlot.gem.name, "Ruby");
    assert.equal(actor.items.find((item) => item.name === "Ruby"), undefined);
  });

  test("denies gem removal without module permission unless bypass is explicit", async () => {
    clearFoundryStubs();
    installFoundryStubs({
      isGM: false,
      settings: {
        [`${Constants.MODULE_ID}.removeGemPermission`]: 4,
        [`${Constants.MODULE_ID}.deleteGemOnRemoval`]: false,
        [`${Constants.MODULE_ID}.socketableItemTypes`]: ["weapon", "equipment"],
        [`${Constants.MODULE_ID}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"]
      },
      user: {
        id: "player-1",
        isGM: false,
        hasRole() {
          return false;
        }
      }
    });
    globalThis.CONST.USER_ROLES = {
      NONE: 0,
      PLAYER: 1,
      TRUSTED: 2,
      ASSISTANT: 3,
      GAMEMASTER: 4
    };

    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [{
              ...SocketSlot.makeDefault(),
              gem: {
                name: "Ruby",
                img: "icons/ruby.webp"
              },
              img: "icons/ruby.webp",
              _gemData: {
                name: "Ruby",
                img: "icons/ruby.webp",
                data: "{\"name\":\"Ruby\",\"type\":\"loot\",\"system\":{\"quantity\":1,\"type\":{\"value\":\"gem\"}}}"
              }
            }]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    const denied = await SocketService.removeGem(hostItem, 0);
    assert.equal(denied.success, false);
    assert.equal(denied.reason, "permission-denied");
    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets[0].gem.name, "Ruby");

    const allowed = await SocketService.removeGem(hostItem, 0, {
      bypassPermission: true
    });
    assert.equal(allowed.success, true);
    assert.equal(allowed.changed, true);
  });

  test("slots and gems follow separate permissions", async () => {
    clearFoundryStubs();
    installFoundryStubs({
      settings: {
        [`${Constants.MODULE_ID}.maxSockets`]: 6,
        [`${Constants.MODULE_ID}.deleteGemOnRemoval`]: false,
        [`${Constants.MODULE_ID}.socketableItemTypes`]: ["weapon", "equipment"],
        [`${Constants.MODULE_ID}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"]
      },
      // A plain player: allowed on gems by default, not on slots.
      user: { id: "player-1", isGM: false, hasRole: (level) => level <= 1 }
    });
    globalThis.CONST.USER_ROLES = { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 };

    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault()] } }
      }, {
        id: "gem-1",
        name: "Ruby",
        type: "loot",
        img: "icons/ruby.webp",
        system: { quantity: 1, type: { value: "gem" } }
      }]
    });
    const hostItem = actor.items.get("host-1");
    const slots = () => hostItem.flags[Constants.MODULE_ID].sockets;

    assert.equal((await SocketService.addSlot(hostItem)).reason, "permission-denied");
    assert.equal(slots().length, 1);

    assert.equal((await SocketService.addGem(hostItem, 0, actor.items.get("gem-1"))).success, true);
    assert.equal(slots()[0].gem.name, "Ruby");

    // Deleting the slot is refused before its gem is touched.
    const denied = await SocketService.removeSlotWithContents(hostItem, 0);
    assert.equal(denied.reason, "permission-denied");
    assert.equal(slots().length, 1);
    assert.equal(slots()[0].gem.name, "Ruby");

    assert.equal((await SocketService.removeGem(hostItem, 0)).success, true);
    assert.equal(slots()[0].gem, null);
  });

  test("serializes generic socket mutations on the same host item", async () => {
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault()]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    let releaseFirst = null;
    let markFirstQueued = null;
    const firstQueued = new Promise((resolve) => {
      markFirstQueued = resolve;
    });

    const firstMutation = SocketService.mutateSockets(hostItem, async (currentHostItem) => {
      const slots = SocketStore.getSlots(currentHostItem);
      slots[0].name = "Primed Slot";
      markFirstQueued();
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      await SocketStore.setSlots(currentHostItem, slots);
      return "first-complete";
    }, { bypassPermission: true });

    await firstQueued;

    const secondMutation = SocketService.mutateSockets(hostItem, async (currentHostItem) => {
      const slots = SocketStore.getSlots(currentHostItem);
      assert.equal(slots[0].name, "Primed Slot");
      slots[0].img = "icons/second-pass.webp";
      await SocketStore.setSlots(currentHostItem, slots);
      return "second-complete";
    }, { bypassPermission: true });

    releaseFirst();

    assert.equal(await firstMutation, "first-complete");
    assert.equal(await secondMutation, "second-complete");
    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets[0].name, "Primed Slot");
    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets[0].img, "icons/second-pass.webp");
  });

  test("blocks addSlot at the world limit by default", async () => {
    game.settings.set(Constants.MODULE_ID, "maxSockets", 1);
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault()]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    await SocketService.addSlot(hostItem);

    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets.length, 1);
  });

  test("allows addSlot above the world limit when ignoreMaxSockets is explicit", async () => {
    game.settings.set(Constants.MODULE_ID, "maxSockets", 1);
    const actor = createTestActor({
      items: [{
        id: "host-1",
        name: "Sword",
        type: "weapon",
        system: { activities: {} },
        flags: {
          [Constants.MODULE_ID]: {
            sockets: [SocketSlot.makeDefault()]
          }
        }
      }]
    });
    const hostItem = actor.items.get("host-1");

    await SocketService.addSlot(hostItem, { ignoreMaxSockets: true });

    assert.equal(hostItem.flags[Constants.MODULE_ID].sockets.length, 2);
  });

  test("uses the most specific socket limit for the item", async () => {
    game.settings.set(Constants.MODULE_ID, "maxSockets", 6);
    game.settings.set(Constants.MODULE_ID, "itemTypeMaxSockets", { weapon: 3 });
    game.settings.set(Constants.MODULE_ID, "itemSubtypeMaxSockets", { weapon: { simpleM: 1 } });
    const actor = createTestActor({
      items: [
        {
          id: "dagger",
          name: "Dagger",
          type: "weapon",
          system: { activities: {}, type: { value: "simpleM" } },
          flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault()] } }
        },
        {
          id: "bow",
          name: "Bow",
          type: "weapon",
          system: { activities: {}, type: { value: "martialR" } },
          flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault()] } }
        },
        {
          id: "relic",
          name: "Relic",
          type: "weapon",
          system: { activities: {}, type: { value: "simpleM" } },
          flags: { [Constants.MODULE_ID]: { sockets: [SocketSlot.makeDefault()], maxSockets: 2 } }
        }
      ]
    });

    const dagger = actor.items.get("dagger");
    assert.equal((await SocketService.addSlot(dagger)).reason, "max-sockets-reached");
    assert.equal(dagger.flags[Constants.MODULE_ID].sockets.length, 1);

    const bow = actor.items.get("bow");
    await SocketService.addSlot(bow);
    assert.equal(bow.flags[Constants.MODULE_ID].sockets.length, 2);

    const relic = actor.items.get("relic");
    await SocketService.addSlot(relic);
    assert.equal(relic.flags[Constants.MODULE_ID].sockets.length, 2);

    await SocketService.addSlot(dagger, { ignoreMaxSockets: true });
    assert.equal(dagger.flags[Constants.MODULE_ID].sockets.length, 2);
  });
});
