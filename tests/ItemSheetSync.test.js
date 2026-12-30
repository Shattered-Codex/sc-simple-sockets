import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { ItemSheetSync } from "../scripts/core/support/ItemSheetSync.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";
import { createTestActor } from "./support/testDocuments.js";

describe("ItemSheetSync", () => {
  beforeEach(() => {
    installFoundryStubs();
  });

  afterEach(() => {
    clearFoundryStubs();
  });

  test("detects socket updates on nested and flattened paths", () => {
    assert.equal(ItemSheetSync.hasSocketUpdate({
      flags: {
        "sc-simple-sockets": {
          sockets: []
        }
      }
    }), true);

    assert.equal(ItemSheetSync.hasSocketUpdate({
      "flags.sc-simple-sockets.sockets.0.name": "Ruby"
    }), true);

    assert.equal(ItemSheetSync.hasSocketUpdate({ name: "Sword" }), false);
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

    assert.equal(ItemSheetSync.resolve(detached), actor.items.get("host-1"));
  });

  test("rejects queued synthetic items when their token changes actor or is deleted", () => {
    const actor = createTestActor({ id: "original", items: [{ id: "host-1", type: "weapon" }] });
    const replacement = createTestActor({ id: "replacement", items: [{ id: "host-1", type: "weapon" }] });
    const token = { id: "token-1", actor, parent: { tokens: new Map() } };
    token.parent.tokens.set(token.id, token);
    actor.token = token;
    const item = actor.items.get("host-1");
    const resolve = () => ItemSheetSync.resolve(item, { requireExistingEmbedded: true });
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
    assert.equal(ItemSheetSync.resolve(item, { requireExistingEmbedded: true }), item);
    actor.collection.delete(actor.id);
    assert.equal(ItemSheetSync.resolve(item, { requireExistingEmbedded: true }), null);
  });

  test("refreshes matching open sheets with force render", () => {
    const actor = createTestActor({
      items: [{ id: "host-1", name: "Sword", type: "weapon", includeActivitiesField: true }]
    });
    const item = actor.items.get("host-1");

    const renders = [];
    const app = {
      rendered: true,
      document: item,
      render(force) {
        renders.push(force);
      }
    };

    ui.windows.sheet = app;
    ItemSheetSync.refreshOpenSheets(item, { force: true });

    assert.deepEqual(renders, [true]);
  });

  test("skips automatic sheet refresh when the update opts out", () => {
    const actor = createTestActor({
      items: [{ id: "host-1", name: "Sword", type: "weapon", includeActivitiesField: true }]
    });
    const item = actor.items.get("host-1");

    const calls = [];
    const originalRefresh = ItemSheetSync.refreshOpenSheets;
    const originalHooksOn = Hooks.on;
    let updateHandler = null;
    ItemSheetSync.refreshOpenSheets = (updatedItem) => {
      calls.push(updatedItem?.id ?? null);
    };
    Hooks.on = (hook, handler) => {
      if (hook === "updateItem") {
        updateHandler = handler;
      }
    };

    try {
      ItemSheetSync.activate();
      updateHandler(
        item,
        { "flags.sc-simple-sockets.sockets": [] },
        { "sc-simple-sockets": { skipItemSheetSync: true } }
      );
      assert.deepEqual(calls, []);
    } finally {
      ItemSheetSync.refreshOpenSheets = originalRefresh;
      Hooks.on = originalHooksOn;
    }
  });
});
