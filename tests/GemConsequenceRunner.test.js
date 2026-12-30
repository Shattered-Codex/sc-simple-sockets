import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { GemActivityConsequence } from "../scripts/core/services/GemActivityConsequence.js";
import { GemConsequenceRunner } from "../scripts/core/services/GemConsequenceRunner.js";
import { clearFoundryStubs, installFoundryStubs, TestCollection } from "./support/foundryStubs.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An item with dnd5e-like activities that record their use. */
function item({ id, uuid, name, type = "spell", actor = null, activities = ["a1"], extra = {}, used }) {
  const document = { id, uuid, name, type, documentName: "Item", parent: actor, actor, ...extra };
  document.system = {
    activities: new TestCollection(activities.map((activityId) => [activityId, {
      id: activityId,
      uuid: `${uuid}.Activity.${activityId}`,
      documentName: "Activity",
      item: document,
      use: async (...args) => used.push([uuid, activityId, ...args])
    }]))
  };
  return document;
}

describe("gem consequences: activities", () => {
  let used;
  let documents;
  let actor;
  beforeEach(() => {
    installFoundryStubs({ isGM: true, user: { id: "gm", isGM: true, active: true } });
    GemActivityConsequence.reset();
    used = [];
    documents = new Map();
    globalThis.fromUuid = async (uuid) => documents.get(uuid) ?? null;
    actor = { uuid: "Actor.hero", id: "hero", documentName: "Actor", items: new TestCollection(), testUserPermission: (user) => user?.id === "ana" };
    game.users = [game.user];
  });
  afterEach(() => {
    delete globalThis.fromUuid;
    clearFoundryStubs();
  });

  const add = (document) => {
    documents.set(document.uuid, document);
    if (document.actor === actor) actor.items.set(document.id, document);
    return document;
  };

  test("a compendium spell uses the actor's copy; without a copy it is skipped", async () => {
    add(item({ id: "c", uuid: "Compendium.dnd5e.spells.Item.shield", name: "Shield", used }));
    assert.deepEqual(await GemActivityConsequence.use(actor, { value: "Compendium.dnd5e.spells.Item.shield" }), { ok: false, skipped: "activity-not-found" });
    add(item({ id: "mine", uuid: "Actor.hero.Item.mine", name: "Shield", actor, used, extra: { _stats: { compendiumSource: "Compendium.dnd5e.spells.Item.shield" } } }));
    assert.deepEqual(await GemActivityConsequence.use(actor, { value: "Compendium.dnd5e.spells.Item.shield" }), { ok: true, routed: "here" });
    await tick();
    // No player connected: the GM uses it without a dialog.
    assert.deepEqual(used, [["Actor.hero.Item.mine", "a1", {}, { configure: false }, {}]]);
  });

  test("another actor's item resolves to this actor's copy, never the other's", async () => {
    const other = { uuid: "Actor.villain", documentName: "Actor" };
    add(item({ id: "theirs", uuid: "Actor.villain.Item.theirs", name: "Hex", actor: other, used }));
    assert.equal(await GemActivityConsequence.resolve(actor, { value: "Actor.villain.Item.theirs" }), null);
    add(item({ id: "mine", uuid: "Actor.hero.Item.mine", name: "Hex", actor, used }));
    assert.equal((await GemActivityConsequence.resolve(actor, { value: "Actor.villain.Item.theirs" })).item.uuid, "Actor.hero.Item.mine");
    assert.equal((await GemActivityConsequence.resolve(actor, { value: "Actor.villain.Item.theirs.Activity.a1" })).item.uuid, "Actor.hero.Item.mine");
  });

  test("the connected player gets a query (Foundry v14); on v13, or when the player is this client, it is used here; a quick repeat is held back", async () => {
    add(item({ id: "mine", uuid: "Actor.hero.Item.mine", name: "Hex", actor, used }));
    const queries = [];
    const ana = { id: "ana", isGM: false, active: true, query: async (...args) => queries.push(args) };
    game.users = [game.user, ana];
    game.release = { generation: 14 };
    assert.deepEqual(await GemActivityConsequence.use(actor, { value: "Actor.hero.Item.mine", consume: false }, { depth: 1 }), { ok: true, routed: "ana" });
    assert.deepEqual(queries[0].slice(0, 2), [GemActivityConsequence.QUERY, { actorUuid: "Actor.hero", activityRef: { value: "Actor.hero.Item.mine", hostItemUuid: null, gemInstanceId: null }, consume: false, depth: 1 }]);
    assert.deepEqual(await GemActivityConsequence.use(actor, { value: "Actor.hero.Item.mine" }), { ok: false, skipped: "cooldown" });

    GemActivityConsequence.reset();
    game.release = { generation: 13 };
    assert.deepEqual(await GemActivityConsequence.use(actor, { value: "Actor.hero.Item.mine" }), { ok: true, routed: "here" });
    assert.equal(queries.length, 1);
  });

  test("the receiver only takes a GM or an owner of the actor", async () => {
    add(item({ id: "mine", uuid: "Actor.hero.Item.mine", name: "Hex", actor, used }));
    documents.set(actor.uuid, actor);
    const payload = { actorUuid: actor.uuid, activityRef: { value: "Actor.hero.Item.mine" }, consume: true };
    assert.equal((await GemActivityConsequence.handleQuery(payload, { user: { id: "x", isGM: false } })).reason, "permission");
    assert.equal((await GemActivityConsequence.handleQuery(payload, {})).reason, "permission");
    assert.deepEqual(await GemActivityConsequence.handleQuery(payload, { user: { id: "ana", isGM: false } }), { ok: true });
    await tick();
    assert.equal(used.length, 1);
  });

  test("the runner skips what needs an actor without one, and never uses activities deeper in a chain", async () => {
    const context = { actor: null, automation: { id: "a" }, event: "inserted", gemInstanceId: "i" };
    const warned = [];
    ui.notifications.warn = (text) => warned.push(text);
    assert.deepEqual(await GemConsequenceRunner.run({ id: "s", type: "status", value: "blinded" }, context), { ok: false, skipped: "no-actor" });
    assert.match(warned[0], /the host item is not on an actor/);
    assert.deepEqual(await GemConsequenceRunner.run({ id: "u", type: "activity", value: "x" }, { ...context, actor, depth: 2 }), { ok: false, skipped: "activity-depth" });
  });

  test("an effect on the gem never starts from an extraction, even from data the editor did not check", async () => {
    const context = { actor, hostItem: null, automation: { id: "a" }, event: "extracted", gemInstanceId: "i", extracted: true };
    assert.deepEqual(await GemConsequenceRunner.run({ id: "e", type: "effect", effect: { name: "x" }, target: "gem" }, context),
      { ok: false, skipped: "effect-gem-on-extracted" });
  });

  test("an enchantment never goes through the gem, even from data the editor did not check; on the actor it does", async () => {
    const context = { actor, hostItem: null, automation: { id: "a" }, event: "inserted", gemInstanceId: "i", extracted: false };
    const enchantment = { name: "Flame Tongue", type: "enchantment" };
    assert.deepEqual(await GemConsequenceRunner.run({ id: "e", type: "effect", effect: enchantment, target: "gem" }, context),
      { ok: false, skipped: "effect-gem-type" });
    const created = [];
    actor.effects = new TestCollection();
    CONFIG.ActiveEffect = { documentClass: { create: async (data) => { created.push(data); return { id: "x" }; } } };
    assert.deepEqual(await GemConsequenceRunner.run({ id: "e", type: "effect", effect: enchantment, target: "actor" }, context), { ok: true });
    assert.equal(created[0].type, "enchantment");
  });

  test("a condition with levels never goes through the gem; on the actor it does", async () => {
    const context = { actor, hostItem: null, automation: { id: "a" }, event: "inserted", gemInstanceId: "i", extracted: false };
    const exhaustion = { name: "Exhaustion", type: "condition", statuses: ["exhaustion"], system: { level: 2 } };
    assert.deepEqual(await GemConsequenceRunner.run({ id: "e", type: "effect", effect: exhaustion, target: "gem" }, context),
      { ok: false, skipped: "effect-gem-levels" });
    const created = [];
    actor.effects = new TestCollection();
    CONFIG.ActiveEffect = { documentClass: { create: async (data) => { created.push(data); return { id: "x" }; } } };
    assert.deepEqual(await GemConsequenceRunner.run({ id: "e", type: "effect", effect: exhaustion, target: "actor" }, context), { ok: true });
    assert.deepEqual([created[0].type, created[0].system], ["condition", { level: 2 }]);
  });

  test("a resource whose maximum went away before the write is a quiet skip: no change, no event, no toast", async () => {
    const pool = { value: 2, max: 5 };
    const calls = [];
    game.modules.set("sc-resources", { active: true, api: {
      getMax: () => pool.max,
      add: async (_actor, _id, amount, options) => {
        calls.push(options.requireMax);
        // The GM's change was ahead of this one in SC Resources' queue.
        pool.max = null;
        if (options.requireMax) return { ok: false, reason: "no-maximum" };
        pool.value += amount;
        return { ok: true };
      },
      events: { emit: async () => { calls.push("event"); return { ok: true }; } }
    } });
    const toasts = [];
    ui.notifications = { warn: (text) => toasts.push(text), error: (text) => toasts.push(text) };
    const consequence = { id: "r", type: "resource", resourceId: "mana", operation: "add", value: "1", requireMax: true };
    const context = { actor, event: "shortRest", amount: null, depth: 1, occurrence: "r1", gemInstanceId: "g", automation: { id: "auto" }, hostItem: { uuid: "Actor.hero.Item.staff" } };
    assert.deepEqual(await GemConsequenceRunner.run(consequence, context), { ok: false, skipped: "resource-no-max" });
    assert.deepEqual([pool.value, calls, toasts], [2, [true], []]);
  });

  test("formulas read @event.amount and SC Resources' @scEvent.amount", async () => {
    const data = GemConsequenceRunner.rollData({ getRollData: () => ({ prof: 2 }) }, 7);
    assert.deepEqual([data.prof, data.event.amount, data.scEvent.amount], [2, 7, 7]);
    assert.equal(await GemConsequenceRunner.amount("3.9", data), 3);
    assert.equal(await GemConsequenceRunner.amount("", data), null);
  });
});
