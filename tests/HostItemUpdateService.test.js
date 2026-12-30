import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { HostItemUpdateService } from "../scripts/core/support/HostItemUpdateService.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createTestActor, createTestItem } from "./support/testDocuments.js";

describe("HostItemUpdateService", () => {
  beforeEach(() => {
    installFoundryStubs();
  });

  afterEach(() => {
    clearFoundryStubs();
  });

  test("resolves actor-owned items from the actor collection", () => {
    const actor = createTestActor({
      items: [{ id: "host-1", name: "Sword", type: "weapon", includeActivitiesField: true }]
    });
    const detached = {
      id: "host-1",
      actor,
      parent: actor
    };

    assert.equal(HostItemUpdateService.resolve(detached), actor.items.get("host-1"));
  });

  test("resolves embedded items from actor collections", () => {
    const actor = createTestActor({
      items: [{ id: "host-1", name: "Sword", type: "weapon", includeActivitiesField: true }]
    });

    const detached = {
      id: "host-1",
      uuid: "Item.host-1",
      actor,
      parent: actor,
      documentName: "Item"
    };

    assert.equal(HostItemUpdateService.resolve(detached), actor.items.get("host-1"));
  });

  test("rejects queued synthetic items when their token changes actor or is deleted", () => {
    const actor = createTestActor({ id: "original", items: [{ id: "host-1", type: "weapon" }] });
    const replacement = createTestActor({ id: "replacement", items: [{ id: "host-1", type: "weapon" }] });
    const token = { id: "token-1", actor, parent: { tokens: new Map() } };
    token.parent.tokens.set(token.id, token);
    actor.token = token;
    const item = actor.items.get("host-1");
    const resolve = () => HostItemUpdateService.resolveExisting(item);
    assert.equal(resolve(), item);

    token.actor = replacement;
    assert.equal(resolve(), null);

    token.actor = actor;
    token.parent.tokens.delete(token.id);
    assert.equal(resolve(), null);
  });

  test("rejects queued embedded items when their world actor was deleted", () => {
    const actor = createTestActor({ id: "a1", items: [{ id: "host-1", type: "weapon" }] });
    actor.collection = new Map([[actor.id, actor]]);
    const item = actor.items.get("host-1");
    assert.equal(HostItemUpdateService.resolveExisting(item), item);
    actor.collection.delete(actor.id);
    assert.equal(HostItemUpdateService.resolveExisting(item), null);
  });

  test("updates actor-owned items through updateEmbeddedDocuments", async () => {
    const actor = createTestActor({
      items: [{ id: "host-1", name: "Sword", type: "weapon", includeActivitiesField: true }]
    });
    const item = actor.items.get("host-1");

    await HostItemUpdateService.update(item, {
      "system.quantity": 2,
      "flags.sc-simple-sockets.test": true
    });

    assert.equal(item.system.quantity, 2);
    assert.equal(item.flags["sc-simple-sockets"].test, true);
  });

  test("updates world items through constructor.updateDocuments", async () => {
    const item = createTestItem({
      id: "world-1",
      name: "World Sword",
      type: "weapon",
      includeActivitiesField: true
    });
    const calls = [];
    item.constructor = {
      async updateDocuments(updates, options) {
        calls.push({ updates, options });
        updates.forEach((update) => {
          if (update["system.quantity"] !== undefined) {
            item.system.quantity = update["system.quantity"];
          }
        });
        return [item];
      }
    };
    globalThis.game.items.set(item.id, item);

    await HostItemUpdateService.update(item, {
      "system.quantity": 4
    }, {
      parent: { id: "should-be-cleared" },
      parentUuid: "Actor.bad"
    });

    assert.equal(item.system.quantity, 4);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.parent, null);
    assert.equal(calls[0].options.parentUuid, null);
  });
});
