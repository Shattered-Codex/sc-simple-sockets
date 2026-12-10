import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { GemInlineEffectService } from "../scripts/core/services/GemInlineEffectService.js";
import { clearFoundryStubs, installFoundryStubs, TestCollection } from "./support/foundryStubs.js";
import { createTestItem } from "./support/testDocuments.js";

const MODULE = Constants.MODULE_ID;

function actorWithEffects() {
  const actor = { uuid: "Actor.hero", effects: new TestCollection(), deletes: [] };
  actor.deleteEmbeddedDocuments = async (_type, ids, options) => {
    actor.deletes.push({ ids, options });
    for (const id of ids) if (!actor.keep?.has(id)) actor.effects.delete(id);
  };
  return actor;
}

describe("GemInlineEffectService", () => {
  let next;
  beforeEach(() => {
    installFoundryStubs({});
    next = 0;
    CONFIG.ActiveEffect = {
      documentClass: {
        async create(data, options) {
          next += 1;
          // Like Foundry: a copy without a start starts now.
          const start = data.start ?? { time: game.time?.worldTime ?? 0 };
          const effect = { id: `ae${next}`, name: data.name, origin: data.origin, flags: data.flags, duration: { expired: false }, start, data, options };
          options.parent.effects.set(effect.id, effect);
          return effect;
        }
      }
    };
  });
  afterEach(() => clearFoundryStubs());

  const consequence = (extra = {}) => ({ id: "c1", type: "effect", effect: { name: "Aegis", _id: "x" }, target: "actor", ...extra });

  /** A host item not on an actor, its socket 1 holding instance i1, with a gem copy in that socket. */
  function hostItem() {
    const item = createTestItem({
      id: "staff",
      uuid: "Item.staff",
      flags: { [MODULE]: { sockets: [{ gem: { name: "Ruby" }, _gemInstanceId: "i0" }, { gem: { name: "Ward" }, _gemInstanceId: "i1" }] } },
      effects: [{ id: "copy", name: "Ward of Fire", flags: { [MODULE]: { sourceGem: { slot: 1, sourceId: "fire", type: "base" } } } }]
    });
    item.createCalls = [];
    const create = item.createEmbeddedDocuments.bind(item);
    item.createEmbeddedDocuments = async (type, payloads, options) => {
      item.createCalls.push({ payloads, options });
      return create(type, payloads, options);
    };
    return item;
  }
  const inlineOf = (item) => item.effects.contents.filter((effect) => effect.flags[MODULE]?.sourceGem?.inline);

  test("on the actor, a duplicated host item with the same gem instance has its own copy, and removes only its own", async () => {
    const actor = actorWithEffects();
    const a = { uuid: "Actor.hero.Item.a" };
    const b = { uuid: "Actor.hero.Item.b" };
    assert.deepEqual(await GemInlineEffectService.apply(consequence(), { actor, hostItem: a, gemInstanceId: "i1", automationId: "a1" }), { ok: true });
    assert.deepEqual(await GemInlineEffectService.apply(consequence(), { actor, hostItem: b, gemInstanceId: "i1", automationId: "a1" }), { ok: true });
    assert.deepEqual(Array.from(actor.effects.values()).map((effect) => effect.data.origin).sort(), [a.uuid, b.uuid]);

    // "Remove effect" without a reference, run by B: A's copy stays.
    await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "" }, { hostItem: b, gemInstanceId: "i1" });
    assert.deepEqual(Array.from(actor.effects.values()).map((effect) => effect.data.origin), [a.uuid]);

    // A copy applied before the mark named its host (the sandbox): its origin is the host, so A still finds and removes it.
    const [legacy] = actor.effects.values();
    delete legacy.flags[MODULE].gemEvent.hostUuid;
    assert.deepEqual(await GemInlineEffectService.apply(consequence(), { actor, hostItem: a, gemInstanceId: "i1", automationId: "a1" }), { ok: true, unchanged: true });
    await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "" }, { hostItem: a, gemInstanceId: "i1" });
    assert.equal(actor.effects.size, 0);
  });

  test("on the actor: marked, our depth and SC Resources' cause when it is active; one copy per instance and consequence", async () => {
    game.modules.set("sc-resources", { active: true, api: {} });
    const actor = actorWithEffects();
    assert.deepEqual(await GemInlineEffectService.apply(consequence(), { actor, hostItem: { uuid: "Item.h" }, gemInstanceId: "i1", automationId: "a1" }), { ok: true });
    const [effect] = actor.effects.values();
    assert.deepEqual(effect.flags[MODULE].gemEvent, { gemInstanceId: "i1", hostUuid: "Item.h", automationId: "a1", consequenceId: "c1", target: "actor" });
    assert.equal(Object.hasOwn(effect.data, "_id"), false);
    assert.deepEqual([effect.data.transfer, effect.data.origin], [false, "Item.h"]);
    assert.deepEqual(effect.options[MODULE], { gemEventDepth: 1 });
    assert.deepEqual(effect.options["sc-resources"], { cause: { depth: 1 } });
    assert.deepEqual(await GemInlineEffectService.apply(consequence(), { actor, hostItem: { uuid: "Item.h" }, gemInstanceId: "i1", automationId: "a1" }), { ok: true, unchanged: true });
    assert.equal(actor.effects.size, 1);
    // Another instance of the same gem has its own copy.
    await GemInlineEffectService.apply(consequence(), { actor, gemInstanceId: "i2", automationId: "a1" });
    assert.equal(actor.effects.size, 2);
  });

  test("two applications at once still make one copy", async () => {
    const actor = actorWithEffects();
    await Promise.all([1, 2, 3].map(() => GemInlineEffectService.apply(consequence(), { actor, gemInstanceId: "i1", automationId: "a1" })));
    assert.equal(actor.effects.size, 1);
  });

  test("on the gem: created on the host item (no actor needed) with the gem copies' mark and its own; one copy, an expired one replaced", async () => {
    const item = hostItem();
    const gemTarget = consequence({ target: "gem", effect: { name: "Aegis", transfer: false, disabled: false } });
    assert.deepEqual(await GemInlineEffectService.apply(gemTarget, { hostItem: item, gemInstanceId: "i1", automationId: "a1" }), { ok: true });
    const [copy] = inlineOf(item);
    assert.deepEqual(copy.flags[MODULE].sourceGem, { slot: 1, type: "base", inline: { gemInstanceId: "i1", automationId: "a1", consequenceId: "c1" } });
    // No sourceId: nothing that reads a gem copy's source takes it for a granted document.
    assert.equal(Object.hasOwn(copy.flags[MODULE].sourceGem, "sourceId"), false);
    assert.deepEqual([item.createCalls[0].payloads[0].transfer, item.createCalls[0].payloads[0].origin], [true, "Item.staff"]);
    assert.deepEqual(item.createCalls[0].options[MODULE], { gemEventDepth: 1 });

    assert.deepEqual(await GemInlineEffectService.apply(gemTarget, { hostItem: item, gemInstanceId: "i1", automationId: "a1" }), { ok: true, unchanged: true });
    copy.duration = { expired: true };
    await GemInlineEffectService.apply(gemTarget, { hostItem: item, gemInstanceId: "i1", automationId: "a1" });
    assert.equal(inlineOf(item).length, 1);
    assert.notEqual(inlineOf(item)[0].id, copy.id);
    // The gem's own copy is untouched.
    assert.ok(item.effects.contents.some((effect) => effect.id === "copy"));
    // The socket no longer holds the instance: nothing is created.
    assert.deepEqual(await GemInlineEffectService.apply(gemTarget, { hostItem: item, gemInstanceId: "gone", automationId: "a1" }), { ok: false, skipped: "gem-gone" });
  });

  test("removing this instance's effects takes them on the host item and on the actor, or only those of one consequence", async () => {
    const item = hostItem();
    const actor = actorWithEffects();
    const apply = (id, target, instance = "i1") => GemInlineEffectService.apply(consequence({ id, target, effect: { name: id } }), { actor, hostItem: item, gemInstanceId: instance, automationId: "a1" });
    await apply("g1", "gem");
    await apply("g2", "gem");
    await apply("a1", "actor");
    await apply("a2", "actor");
    await apply("a3", "actor", "other");
    await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "", effectOf: "g1" }, { hostItem: item, gemInstanceId: "i1" });
    assert.deepEqual(inlineOf(item).map((effect) => effect.name), ["g2"]);
    await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "" }, { hostItem: item, gemInstanceId: "i1" });
    assert.deepEqual(inlineOf(item), []);
    assert.deepEqual([...actor.effects.values()].map((effect) => effect.name), ["a3"]);
    assert.ok(item.effects.contents.some((effect) => effect.id === "copy"));
  });

  test("conditions toggle as SC Resources does; removing one the actor does not have writes nothing", async () => {
    const actor = actorWithEffects();
    const calls = [];
    actor.toggleStatusEffect = async (...args) => calls.push(args);
    await GemInlineEffectService.setStatus(actor, "blinded", true);
    assert.deepEqual(await GemInlineEffectService.setStatus(actor, "blinded", false), { ok: true, unchanged: true });
    actor.effects.set("s", { id: "s", statuses: new Set(["blinded"]) });
    await GemInlineEffectService.setStatus(actor, "blinded", false);
    assert.deepEqual(calls, [["blinded", { active: true }], ["blinded", { active: false, levels: -1 }]]);
  });

  test("an effect dropped while applied keeps its duration but not its old start; a later application starts again", async () => {
    game.time = { worldTime: 100 };
    const applied = {
      name: "Haste",
      start: { time: 5, combat: "c0", round: 2, turn: 1 },
      duration: { seconds: 60, rounds: 10, turns: 0, value: 1, units: "minutes", startTime: 5, startRound: 2, startTurn: 1, combat: "c0" }
    };
    // Stored through the editor: the sanitizer drops the start, keeps the duration.
    const { GemConsequenceModel } = await import("../scripts/domain/gems/events/GemConsequenceModel.js");
    const stored = GemConsequenceModel.inlineEffect(applied);
    assert.equal(Object.hasOwn(stored, "start"), false);
    assert.deepEqual(stored.duration, { seconds: 60, rounds: 10, turns: 0, value: 1, units: "minutes" });

    // Data stored with a start (edited outside the editor) is created without it too.
    const actor = actorWithEffects();
    await GemInlineEffectService.apply(consequence({ effect: applied }), { actor, gemInstanceId: "i1", automationId: "a1" });
    const [first] = actor.effects.values();
    assert.equal(Object.hasOwn(first.data, "start"), false);
    assert.deepEqual(first.data.duration, { seconds: 60, rounds: 10, turns: 0, value: 1, units: "minutes" });
    assert.deepEqual(first.start, { time: 100 });
    // The configuration itself is not touched.
    assert.equal(applied.start.time, 5);

    first.duration.expired = true;
    game.time.worldTime = 400;
    await GemInlineEffectService.apply(consequence({ effect: applied }), { actor, gemInstanceId: "i1", automationId: "a1" });
    assert.deepEqual(Array.from(actor.effects.values()).map((effect) => effect.start.time), [400]);
  });

  test("removing by UUID takes that effect and its SC Resources copies, never a same-name effect of another origin", async () => {
    const actor = actorWithEffects();
    const bless = (id, uniqueId) => ({ id, uuid: `Actor.hero.ActiveEffect.${id}`, name: "Bless", flags: uniqueId ? { "sc-resources": { uniqueId } } : {} });
    for (const effect of [bless("a1", "A"), bless("a2", "A"), bless("b1", "B"), bless("plain")]) actor.effects.set(effect.id, effect);
    globalThis.fromUuid = async (uuid) => actor.effects.get(uuid.split(".").at(-1)) ?? null;
    try {
      await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "Actor.hero.ActiveEffect.a1" }, { gemInstanceId: "i1" });
      assert.deepEqual([...actor.effects.keys()], ["b1", "plain"]);
      // A typed name takes every effect of that name.
      actor.effects.set("a3", bless("a3", "A"));
      await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "bless" }, { gemInstanceId: "i1" });
      assert.deepEqual([...actor.effects.keys()], []);
      // Without a uniqueId, the reference's name is how its copies are found (SC Resources' fallback).
      for (const effect of [bless("plain"), bless("p2"), { ...bless("other"), name: "Shield" }]) actor.effects.set(effect.id, effect);
      await GemInlineEffectService.remove(actor, { type: "removeEffect", value: "Actor.hero.ActiveEffect.plain" }, { gemInstanceId: "i1" });
      assert.deepEqual([...actor.effects.keys()], ["other"]);
    } finally {
      delete globalThis.fromUuid;
    }
  });

  /**
   * dnd5e 6's `ActiveEffect5e#isSuppressed` for an item's effect, as far as
   * these stubs go: an enchantment or a condition is never suppressed; any
   * other effect is when its item's effects are (unequipped, not attuned).
   */
  const dnd5eSuppressed = (effect, item) => !["enchantment", "condition"].includes(effect.type) && item.areEffectsSuppressed === true;
  /** The statuses the actor gets from the host's transferred, unsuppressed effects. */
  const statusesFrom = (item) => item.effects.contents
    .filter((effect) => effect.transfer !== false && !dnd5eSuppressed(effect, item))
    .flatMap((effect) => effect.statuses ?? []);

  test("a condition through the gem becomes a base effect with its statuses: it follows the host's equipped and attunement", async () => {
    const item = hostItem();
    // createEffect keeps only a few fields: keep the ones dnd5e reads.
    const create = item.createEmbeddedDocuments;
    item.createEmbeddedDocuments = async (type, payloads, options) => {
      const created = await create(type, payloads, options);
      created.forEach((effect, index) => Object.assign(effect, { type: payloads[index].type, statuses: payloads[index].statuses, transfer: payloads[index].transfer }));
      return created;
    };
    const blinded = { name: "Blinded", img: "blind.svg", type: "condition", statuses: ["blinded"], changes: [{ key: "x", value: "1" }] };
    await GemInlineEffectService.apply(consequence({ target: "gem", effect: blinded }), { hostItem: item, gemInstanceId: "i1", automationId: "a1" });
    const [copy] = inlineOf(item);
    const data = item.createCalls[0].payloads[0];
    assert.deepEqual([data.type, data.statuses, data.changes, data.name, data.img, data.transfer], ["base", ["blinded"], [{ key: "x", value: "1" }], "Blinded", "blind.svg", true]);
    assert.equal(copy.flags[MODULE].sourceGem.type, "base");
    item.areEffectsSuppressed = false;
    assert.deepEqual(statusesFrom(item), ["blinded"]);
    item.areEffectsSuppressed = true;
    assert.deepEqual(statusesFrom(item), []);
    // As a condition it would have stayed on the bearer, unequipped or not.
    copy.type = "condition";
    assert.deepEqual(statusesFrom(item), ["blinded"]);

    // On the actor nothing changes: the condition stays a condition.
    const actor = actorWithEffects();
    await GemInlineEffectService.apply(consequence({ id: "c2", target: "actor", effect: blinded }), { actor, gemInstanceId: "i1", automationId: "a1" });
    assert.equal([...actor.effects.values()][0].data.type, "condition");
  });

  test("an effect on the gem starts now, in the version's shape, keeping its duration; an expired one is replaced with a new start", async () => {
    game.time = { worldTime: 1000 };
    game.combat = null;
    const minute = { name: "Haste", duration: { seconds: 60, expired: true, startTime: 3 } };
    // Foundry v14: getEffectStart.
    CONFIG.ActiveEffect.documentClass.getEffectStart = () => ({ time: game.time.worldTime, combat: null, round: null, turn: null });
    const item = hostItem();
    const apply = () => GemInlineEffectService.apply(consequence({ target: "gem", effect: minute }), { hostItem: item, gemInstanceId: "i1", automationId: "a1" });
    await apply();
    assert.deepEqual(item.createCalls[0].payloads[0].start, { time: 1000, combat: null, round: null, turn: null });
    assert.deepEqual(item.createCalls[0].payloads[0].duration, { seconds: 60 });
    game.time.worldTime = 1090;
    inlineOf(item)[0].duration = { expired: true };
    await apply();
    assert.equal(inlineOf(item).length, 1);
    assert.equal(item.createCalls[1].payloads[0].start.time, 1090);

    // Foundry v13: getInitialDuration, merged under the configured duration.
    delete CONFIG.ActiveEffect.documentClass.getEffectStart;
    CONFIG.ActiveEffect.documentClass.getInitialDuration = () => ({ duration: { startTime: game.time.worldTime, startRound: 2, startTurn: 1, seconds: 6 } });
    const v13 = hostItem();
    await GemInlineEffectService.apply(consequence({ target: "gem", effect: minute }), { hostItem: v13, gemInstanceId: "i1", automationId: "a1" });
    assert.deepEqual(v13.createCalls[0].payloads[0].duration, { startTime: 1090, startRound: 2, startTurn: 1, seconds: 60 });
    assert.equal(Object.hasOwn(v13.createCalls[0].payloads[0], "start"), false);

    // Neither: from the world time and the combat.
    delete CONFIG.ActiveEffect.documentClass.getInitialDuration;
    game.release = { generation: 14 };
    game.combat = { id: "c1", started: true, round: 3, turn: 0 };
    const bare = hostItem();
    await GemInlineEffectService.apply(consequence({ target: "gem", effect: minute }), { hostItem: bare, gemInstanceId: "i1", automationId: "a1" });
    assert.deepEqual(bare.createCalls[0].payloads[0].start, { time: 1090, combat: "c1", round: 3, turn: 0 });
  });

  test("an effect in rounds starts in the combat the actor fights in, not the one this client views, on the gem and on the actor", async () => {
    game.time = { worldTime: 500 };
    game.release = { generation: 14 };
    const hero = { id: "cbtHero", actor: { uuid: "Actor.hero" } };
    const fight = (id, round, turn, combatants) => ({
      id, started: true, round, turn, combatant: combatants[0] ?? { id: `${id}-other`, initiative: 5 }, combatants,
      getCombatantsByActor: (actor) => combatants.filter((combatant) => combatant.actor.uuid === actor.uuid)
    });
    const combatA = fight("cA", 4, 2, [hero]);
    const combatB = fight("cB", 1, 0, []);
    game.combats = [combatB, combatA];
    // The GM views B; the hero fights in A.
    game.combat = combatB;
    // Like Foundry: started from the viewed combat unless one is given.
    const effectClass = CONFIG.ActiveEffect.documentClass;
    effectClass.getEffectStart = (combat = game.combat) => {
      if (!combat?.started) combat = null;
      return { time: game.time.worldTime, combat: combat?.id ?? null, combatant: combat?.combatant?.id ?? null, initiative: combat?.combatant?.initiative ?? null, round: combat?.round ?? null, turn: combat?.turn ?? null };
    };
    const inA = { time: 500, combat: "cA", combatant: "cbtHero", initiative: null, round: 4, turn: 2 };
    const rounds = { name: "Haste", duration: { value: 3, units: "rounds", expiry: "turnStart" } };
    const applyTo = (target, effect, actor, item) =>
      GemInlineEffectService.apply(consequence({ target, effect }), { actor, hostItem: item, gemInstanceId: "i1", automationId: "a1" });

    const actor = actorWithEffects();
    const item = hostItem();
    item.actor = actor;
    await applyTo("gem", rounds, actor, item);
    assert.deepEqual(item.createCalls[0].payloads[0].start, inA);
    await applyTo("actor", rounds, actor, item);
    assert.deepEqual([...actor.effects.values()][0].data.start, inA);
    // An effect in seconds keeps Foundry's own start on the actor.
    const other = actorWithEffects();
    await applyTo("actor", { name: "Bless", duration: { value: 60, units: "seconds" } }, other, item);
    assert.equal(Object.hasOwn([...other.effects.values()][0].data, "start"), false);

    // Foundry v13: getInitialDuration reads the viewed combat; the actor's round and turn replace it.
    delete effectClass.getEffectStart;
    effectClass.getInitialDuration = () => ({ duration: { startTime: game.time.worldTime, startRound: game.combat.round, startTurn: game.combat.turn } });
    const v13 = { name: "Haste", duration: { rounds: 3 } };
    const v13Actor = actorWithEffects();
    const v13Item = hostItem();
    v13Item.actor = v13Actor;
    await applyTo("gem", v13, v13Actor, v13Item);
    assert.deepEqual(v13Item.createCalls[0].payloads[0].duration, { startTime: 500, startRound: 4, startTurn: 2, combat: "cA", rounds: 3 });
    await applyTo("actor", v13, v13Actor, v13Item);
    assert.deepEqual([...v13Actor.effects.values()][0].data.duration, { startTime: 500, startRound: 4, startTurn: 2, combat: "cA", rounds: 3 });
  });

  test("Foundry v13 expiry (remaining <= 0 with a duration type) replaces a copy on the host and on the actor; no duration or time left keeps it", () => {
    const v13 = (duration) => ({ duration });
    assert.equal(GemInlineEffectService.isExpired(v13({ type: "seconds", duration: 60, remaining: 0 })), true);
    assert.equal(GemInlineEffectService.isExpired(v13({ type: "rounds", duration: 2, remaining: -1 })), true);
    assert.equal(GemInlineEffectService.isExpired(v13({ type: "seconds", duration: 60, remaining: 12 })), false);
    assert.equal(GemInlineEffectService.isExpired(v13({ type: "none", remaining: 0 })), false);
    assert.equal(GemInlineEffectService.isExpired(v13({ type: "seconds", remaining: null })), false);
    assert.equal(GemInlineEffectService.isExpired({}), false);
    assert.equal(GemInlineEffectService.isExpired({ disabled: true, duration: { type: "seconds", remaining: 30 } }), false);
    assert.equal(GemInlineEffectService.isExpired(v13({ expired: true })), true);
  });

  test("Foundry v14 decides with its expired flag: remaining 0 before the expiry event is not expired", () => {
    // v14 keeps a `type` getter for compatibility; in combat `remaining` may reach 0 before `expiry` fires.
    const v14 = (duration) => ({ duration: { type: "rounds", ...duration } });
    assert.equal(GemInlineEffectService.isExpired(v14({ expired: false, remaining: 0, units: "rounds", expiry: "turnStart" })), false);
    assert.equal(GemInlineEffectService.isExpired(v14({ expired: true, remaining: 0, units: "rounds", expiry: "turnStart" })), true);
  });

  for (const where of ["gem", "actor"]) {
    test(`a v13 copy on the ${where === "gem" ? "host" : "actor"}: expired is replaced, one copy left; without a duration or with time left it is kept`, async () => {
      const item = hostItem();
      const actor = actorWithEffects();
      const copies = () => (where === "gem" ? inlineOf(item) : [...actor.effects.values()]);
      const apply = () => GemInlineEffectService.apply(consequence({ target: where }), { actor, hostItem: item, gemInstanceId: "i1", automationId: "a1" });
      await apply();
      const first = copies()[0];
      first.duration = { type: "seconds", duration: 60, remaining: 30 };
      assert.deepEqual(await apply(), { ok: true, unchanged: true });
      first.duration = undefined;
      assert.deepEqual(await apply(), { ok: true, unchanged: true });
      first.duration = { type: "seconds", duration: 60, remaining: 0 };
      assert.deepEqual(await apply(), { ok: true });
      assert.equal(copies().length, 1);
      assert.notEqual(copies()[0].id, first.id);
    });
  }
});

