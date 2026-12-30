import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { SocketSlot } from "../scripts/core/model/SocketSlot.js";
import { ItemResolver } from "../scripts/core/ItemResolver.js";
import { GemEventSchema } from "../scripts/domain/gems/events/GemEventSchema.js";
import { GemConsequenceModel } from "../scripts/domain/gems/events/GemConsequenceModel.js";
import { GemEventCatalog } from "../scripts/domain/gems/events/GemEventCatalog.js";
import {
  findTokens,
  isInstanceHiddenFor,
  renderText,
  unknownTokens
} from "../scripts/domain/gems/events/gemEventText.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const ABILITIES = { str: {}, dex: {}, con: {}, int: {}, wis: {}, cha: {} };

const option = (id, type, refId) => ({ id, ref: { type, id: refId }, label: "" });
const grant = (options = [option("a", "effect", "aura"), option("b", "activity", "scrying")], extra = {}) => ({
  id: "grant",
  type: "grant",
  options,
  count: 1,
  mode: "player",
  permanence: "untilExtracted",
  ...extra
});

/** A casting gem with one cast activity, a passive effect and an activity rider. */
function gemSource(events) {
  return {
    name: "Perfect Sunstone",
    system: {
      activities: {
        scrying: { _id: "scrying", type: "cast", name: "Scrying", effects: [{ _id: "rider" }] },
        glow: { _id: "glow", type: "utility", name: "Glow" }
      }
    },
    effects: [
      { _id: "aura", name: "Aura", img: "aura.webp" },
      { _id: "rider", name: "Rider", img: "rider.webp" },
      { _id: "profile", name: "Profile", type: "enchantment" }
    ],
    flags: events === undefined ? {} : { [Constants.MODULE_ID]: { [GemEventSchema.FLAG]: events } }
  };
}

const codes = (problems) => problems.map((problem) => `${problem.field}:${problem.code}`);
const automation = (id, event, consequences, extra = {}) => ({ id, event, consequences, ...extra });
const config = (...automations) => ({ version: 2, automations });
const message = (id, value, visibility) => ({ id, type: "message", value, ...(visibility ? { visibility } : {}) });

describe("GemEventSchema", () => {
  beforeEach(() => {
    installFoundryStubs({});
    CONFIG.DND5E = { abilities: ABILITIES };
  });

  afterEach(() => {
    clearFoundryStubs();
  });

  test("a gem without events, or with any other shape (v1 included), reads as no automations", () => {
    assert.deepEqual(GemEventSchema.read(gemSource()), { version: 2, automations: [] });
    for (const raw of [
      { inserted: { steps: [grant()] }, socketed: { subEvents: [] } },
      { version: 1, automations: [automation("a", "inserted", [grant()])] },
      { version: 2, automations: "x" },
      null, "x", []
    ]) {
      assert.deepEqual(GemEventSchema.normalize(raw), { version: 2, automations: [] }, JSON.stringify(raw));
    }
    assert.equal(GemEventSchema.hasConsequences(GemEventSchema.read(gemSource())), false);
    assert.equal(GemEventSchema.fingerprint(gemSource({ inserted: { steps: [grant()] } })), "");
  });

  test("normalizes automations: enabled, conditions, a limit only on hit points, consequences by type", () => {
    const normalized = GemEventSchema.normalize(config(
      automation(" a ", "inserted", [grant(undefined, { count: "2", mode: "dice" }), { id: "u", type: "useActivity", activityId: "x" }], {
        enabled: false, condition: { type: "script", code: "return true" }, limit: "oncePerTurn"
      }),
      automation("b", "damageTaken", [], { limit: "oncePerRound" }),
      automation("c", "damageTaken", [], { limit: "sometimes" })
    ));
    const [first, second, third] = normalized.automations;
    assert.deepEqual([first.id, first.enabled, first.condition, first.limit], ["a", false, { type: "script" }, "every"]);
    assert.deepEqual(first.consequences, [
      { id: "grant", type: "grant", question: "", options: [option("a", "effect", "aura"), option("b", "activity", "scrying")], count: 2, mode: "player", permanence: "untilExtracted" },
      { id: "u", type: "useActivity" }
    ]);
    assert.equal(second.limit, "oncePerRound");
    assert.equal(third.limit, "every");
  });

  test("each SC Resources type keeps SC Resources' keys", () => {
    const normalize = (raw) => GemConsequenceModel.normalize({ id: "x", ...raw });
    assert.deepEqual(normalize({ type: "status", value: " blinded " }), { id: "x", type: "status", value: "blinded" });
    assert.deepEqual(normalize({ type: "removeEffect", value: "Blessed", name: "kept?" }), { id: "x", type: "removeEffect", value: "Blessed", name: "", effectOf: "" });
    assert.deepEqual(normalize({ type: "removeEffect", value: "Actor.a.ActiveEffect.b", name: "Bless", effectOf: "e1" }),
      { id: "x", type: "removeEffect", value: "Actor.a.ActiveEffect.b", name: "Bless", effectOf: "e1" });
    assert.deepEqual(normalize({ type: "activity", value: "scrying", consume: false }), { id: "x", type: "activity", value: "scrying", name: "", img: "", consume: false });
    assert.equal(normalize({ type: "activity", value: "scrying" }).consume, true);
    assert.deepEqual(normalize({ type: "event", value: "rage" }), { id: "x", type: "event", value: "rage" });
    assert.deepEqual(normalize({ type: "macro", script: " x() ", value: "" }), { id: "x", type: "macro", value: "", name: "", img: "", script: "x()" });
    assert.equal(normalize({ type: "macro", script: "x".repeat(GemConsequenceModel.MAX_SCRIPT_LENGTH + 1) }).script, "");
    assert.deepEqual(normalize({ type: "damage", value: "1d6", damageType: "fire", chat: false }), { id: "x", type: "damage", value: "1d6", damageType: "fire", chat: false });
    assert.equal(Object.hasOwn(normalize({ type: "damage", value: "1", chat: true }), "chat"), false);
    assert.deepEqual(normalize({ type: "resource", resourceId: "blood", operation: "drain", value: "2" }), { id: "x", type: "resource", resourceId: "blood", operation: "add", value: "2" });
    assert.equal(normalize({ type: "effect" }).target, "gem");
    assert.equal(normalize({ type: "effect", target: "actor" }).target, "actor");
    // The old `lasts` (never published) and unknown values read as the default, with no `lasts` left.
    for (const raw of [{ lasts: "own" }, { lasts: "extract" }, { target: "host" }]) {
      const effect = normalize({ type: "effect", ...raw });
      assert.deepEqual([effect.target, Object.hasOwn(effect, "lasts")], ["gem", false], JSON.stringify(raw));
    }
  });

  test("an inline effect is plain JSON data within SC Resources' limits, without _id, origin or transfer", () => {
    const inline = GemConsequenceModel.inlineEffect;
    assert.deepEqual(inline({ _id: "a", origin: "b", transfer: true, name: " Bless ", changes: [], flags: { x: 1 } }), { name: "Bless", img: "", changes: [], flags: { x: 1 } });
    assert.equal(inline({}).name, "Effect");
    // A function, a class instance, too big, too many changes, malformed changes or flags: refused.
    assert.equal(inline({ name: "f", apply() {} }).apply, undefined);
    assert.equal(inline(new (class Effect { constructor() { this.name = "x"; } })()), null);
    assert.equal(inline({ name: "big", description: "x".repeat(17_000) }), null);
    assert.equal(inline({ changes: Array.from({ length: 51 }, () => ({ key: "a" })) }), null);
    assert.equal(inline({ changes: "x" }), null);
    assert.equal(inline({ flags: [] }), null);
    assert.equal(inline(null), null);
    const effect = GemConsequenceModel.normalize({ id: "e", type: "effect", effect: { name: "Aura", img: "a.webp" }, name: "other" });
    assert.deepEqual([effect.name, effect.img], ["Aura", "a.webp"]);
  });

  test("a UUID is told from a name or a gem activity id", () => {
    for (const uuid of ["Actor.abc.Item.def", "Item.abc.Activity.xyz", "Compendium.dnd5e.spells.Item.abc", "Macro.abc"]) {
      assert.equal(GemConsequenceModel.isUuid(uuid), true, uuid);
    }
    for (const text of ["scrying", "Blessed", "Ward of Fire", ""]) assert.equal(GemConsequenceModel.isUuid(text), false, text);
  });

  test("an unknown condition survives normalization and makes the automation invalid", () => {
    const events = config(automation("a", "inserted", [message("chat", "{gem} wakes.")], { condition: { type: "hostEquippped" } }));
    assert.deepEqual(GemEventSchema.validate(events, gemSource(events)), [{
      severity: "error",
      automationId: "a",
      consequenceId: null,
      field: "condition",
      code: "condition-unknown",
      params: { type: "hostEquippped" }
    }]);
    for (const condition of [undefined, null]) {
      assert.equal(GemEventSchema.normalizeAutomation({ condition }).condition, null);
    }
    // Malformed data is never read as "always": the automation is reported and skipped.
    for (const condition of [{}, { type: " " }, { type: 3 }, "hostEquipped", ["hostEquipped"], true, 0, ""]) {
      const malformed = config(automation("a", "inserted", [message("chat", "Hi")], { condition }));
      assert.deepEqual(GemEventSchema.normalize(malformed).automations[0].condition, { type: "" }, JSON.stringify(condition));
      assert.deepEqual(codes(GemEventSchema.validate(malformed, gemSource())), ["condition:condition-unknown"], JSON.stringify(condition));
    }
  });

  test("automation codes: unknown events, too many consequences; a new automation without an event has none", () => {
    const many = Array.from({ length: 21 }, (_, index) => message(`m${index}`, "Hi"));
    assert.deepEqual(codes(GemEventSchema.validate(config(
      automation("a", "onFire", []),
      automation("b", "turnStart", []),
      automation("c", "inserted", many),
      automation("d", "", [])
    ), gemSource())), ["event:event-unknown", "consequences:consequence-limit"]);
  });

  test("a resource's maximum requirement is stored only when on, so gems saved before it read and stack the same", () => {
    const resource = { id: "r", type: "resource", resourceId: "mana", operation: "add", value: "1" };
    assert.deepEqual(GemConsequenceModel.normalize(resource), resource);
    assert.deepEqual(GemConsequenceModel.normalize({ ...resource, requireMax: false }), resource);
    assert.deepEqual(GemConsequenceModel.normalize({ ...resource, requireMax: "yes" }), resource);
    const strict = GemConsequenceModel.normalize({ ...resource, requireMax: true });
    assert.deepEqual(strict, { ...resource, requireMax: true });
    const print = (entry) => GemEventSchema.fingerprint(gemSource(config(automation("a", "shortRest", [entry]))));
    assert.equal(print({ ...resource, requireMax: false }), print(resource));
    assert.notEqual(print(strict), print(resource));
  });

  test("only an explicit everyone or owner makes a message reach players", () => {
    const visibility = (value) => GemConsequenceModel.normalize(message("chat", "Hi", value)).visibility;
    assert.equal(visibility("everyone"), "everyone");
    assert.equal(visibility("owner"), "owner");
    for (const value of ["gm", "GM", "Everyone", "secret", "", null, undefined]) assert.equal(visibility(value), "gm", String(value));
  });

  test("the fingerprint tells gems apart by their automations only", () => {
    const events = config(automation("a", "inserted", [grant()]));
    const same = config({ consequences: [grant()], event: "inserted", id: "a", enabled: true });
    assert.notEqual(GemEventSchema.fingerprint(gemSource(events)), "");
    assert.equal(GemEventSchema.fingerprint(gemSource(events)), GemEventSchema.fingerprint(gemSource(same)));
    assert.notEqual(GemEventSchema.fingerprint(gemSource(events)), GemEventSchema.fingerprint(gemSource(config(automation("a", "inserted", [grant(undefined, { count: 2 })])))));
    // Only automations without consequences: same as no events.
    assert.equal(GemEventSchema.fingerprint(gemSource(config(automation("a", "inserted", [], { enabled: false })))), "");
  });

  test("a valid granting gem has no problems", () => {
    const events = config(
      automation("in", "inserted", [grant(), message("chat", "{gem} grants {actor} {granted} for {duration}.")], { condition: { type: "hostEquipped" } }),
      automation("out", "extracted", [message("dark", "{gem} takes back {granted}.", "gm")])
    );
    assert.deepEqual(GemEventSchema.validate(events, gemSource(events)), []);
  });

  test("grant codes: only on Inserted, one per gem, and the pool rules; regrant and tempGrant by event", () => {
    const events = config(
      automation("in", "inserted", [grant(), grant(undefined, { id: "second" })]),
      automation("out", "extracted", [grant(undefined, { id: "late" }), { id: "t", type: "tempGrant", options: [option("x", "effect", "aura")] }, { id: "r", type: "regrant" }]),
      automation("rest", "shortRest", [{ id: "r1", type: "regrant" }, { id: "r2", type: "regrant" }, { id: "t1", type: "tempGrant", options: [option("x", "effect", "aura")] }, { id: "t2", type: "tempGrant", options: [option("y", "activity", "glow")], duration: { type: "rounds", rounds: 0 } }])
    );
    const byConsequence = (problems) => problems.map((problem) => `${problem.consequenceId}:${problem.code}`);
    assert.deepEqual(byConsequence(GemEventSchema.validate(events, gemSource())), [
      "second:grant-duplicate",
      "late:grant-only-inserted",
      "t:temp-not-extracted",
      "t:temp-overlaps-grant",
      "r:regrant-socketed-only",
      "r2:regrant-duplicate",
      "t1:temp-overlaps-grant",
      "t2:temp-duplicate",
      "t2:temp-rounds-invalid"
    ]);
    // A tempGrant on Inserted is allowed (CR-6 §11.2).
    assert.deepEqual(GemEventSchema.validate(config(automation("in", "inserted", [{ id: "t", type: "tempGrant", options: [option("y", "activity", "glow")] }])), gemSource()), []);
    // Without a grant a regrant has nothing to swap.
    assert.deepEqual(codes(GemEventSchema.validate(config(automation("rest", "longRest", [{ id: "r", type: "regrant" }])), gemSource())), ["type:regrant-needs-grant"]);
  });

  test("SC Resources type codes, with and without its capabilities", () => {
    CONFIG.statusEffects = [{ id: "blinded" }];
    CONFIG.DND5E.damageTypes = { fire: { label: "Fire" } };
    CONFIG.DND5E.healingTypes = { healing: { label: "Healing" } };
    const check = (event, consequence, caps = null, scriptState = null) => GemEventSchema.validateConsequence(consequence, {
      automation: automation("a", event, [consequence]), config: config(), gem: gemSource(), caps, scriptState
    }).map((problem) => `${problem.code}:${problem.severity}`);
    assert.deepEqual(check("inserted", { id: "e", type: "effect" }), ["effect-missing:error"]);
    assert.deepEqual(check("extracted", { id: "e", type: "effect", effect: { name: "x" }, target: "gem" }), ["effect-gem-on-extracted:error"]);
    assert.deepEqual(check("extracted", { id: "e", type: "effect", effect: { name: "x" } }), ["effect-gem-on-extracted:error"]);
    assert.deepEqual(check("extracted", { id: "e", type: "effect", effect: { name: "x" }, target: "actor" }), []);
    assert.deepEqual(check("inserted", { id: "e", type: "effect", effect: { name: "x" }, target: "gem" }), []);
    assert.deepEqual(GemEventSchema.validateConsequence({ id: "e", type: "effect", effect: { name: "x", type: "enchantment" }, target: "gem" }, {
      automation: automation("a", "inserted", []), config: config(), gem: gemSource()
    }).map(({ field, code, params }) => [field, code, params]), [["target", "effect-gem-type", { type: "enchantment" }]]);
    assert.deepEqual(check("inserted", { id: "e", type: "effect", effect: { name: "x", type: "enchantment" }, target: "actor" }), []);
    // A condition with levels loses them on the host: refused, from its level or from the world's statuses.
    const leveled = (effect) => GemEventSchema.validateConsequence({ id: "e", type: "effect", effect, target: "gem" }, {
      automation: automation("a", "inserted", []), config: config(), gem: gemSource()
    }).map(({ field, code, params }) => [field, code, params]);
    assert.deepEqual(leveled({ name: "Exhaustion", type: "condition", statuses: ["exhaustion"], system: { level: 2 } }),
      [["target", "effect-gem-type", { type: "condition", reason: "levels" }]]);
    CONFIG.statusEffects = { exhaustion: { name: "Exhaustion", levels: 6 }, blinded: { name: "Blinded" } };
    assert.deepEqual(leveled({ name: "Exhaustion", type: "condition", statuses: ["exhaustion"] }),
      [["target", "effect-gem-type", { type: "condition", reason: "levels" }]]);
    assert.deepEqual(check("inserted", { id: "e", type: "effect", effect: { name: "Exhaustion", type: "condition", statuses: ["exhaustion"], system: { level: 2 } }, target: "actor" }), []);
    // A condition goes through the gem as a base effect: no problem.
    assert.deepEqual(check("inserted", { id: "e", type: "effect", effect: { name: "x", type: "condition", statuses: ["blinded"] }, target: "gem" }), []);
    assert.deepEqual(check("inserted", { id: "s", type: "status", value: "dazed" }), ["status-unknown:warning"]);
    assert.deepEqual(check("inserted", { id: "s", type: "removeStatus", value: "blinded" }), []);
    assert.deepEqual(check("inserted", { id: "a", type: "activity", value: "" }), ["activity-missing:error"]);
    assert.deepEqual(check("inserted", { id: "a", type: "activity", value: "gone" }), ["activity-missing:error"]);
    assert.deepEqual(check("inserted", { id: "a", type: "activity", value: "scrying" }), []);
    assert.deepEqual(check("extracted", { id: "a", type: "activity", value: "scrying" }), ["activity-gone-on-extract:warning"]);
    assert.deepEqual(check("extracted", { id: "a", type: "activity", value: "Compendium.dnd5e.spells.Item.abc" }), []);
    assert.deepEqual(check("inserted", { id: "d", type: "damage", value: "", damageType: "acid" }), ["damage-formula-empty:error", "damage-type-unknown:warning"]);
    assert.deepEqual(check("inserted", { id: "d", type: "damage", value: "1d4", damageType: "healing" }), []);
    assert.deepEqual(check("inserted", { id: "m", type: "message", value: "  " }), ["message-empty:error"]);
    assert.deepEqual(check("extracted", { id: "m", type: "message", value: "{duration}" }), ["token-unknown:warning"]);
    assert.deepEqual(check("inserted", { id: "m", type: "macro" }), ["macro-missing:error"]);
    assert.deepEqual(check("healed", { id: "m", type: "macro", value: "Macro.a" }), ["macro-not-on-hp:error"]);
    assert.deepEqual(check("inserted", { id: "v", type: "event", value: "1bad" }), ["event-id-invalid:error"]);
    assert.deepEqual(check("inserted", { id: "r", type: "resource", resourceId: "", value: "1" }), ["resource-id-invalid:error"]);

    // Warnings that depend on SC Resources: never errors, so nothing it decides stops an automation.
    const off = { active: false, emit: false, resourceOps: [] };
    assert.deepEqual(check("inserted", { id: "v", type: "event", value: "rage" }, off), ["needs-sc-resources:warning"]);
    assert.deepEqual(check("inserted", { id: "r", type: "resource", resourceId: "blood", value: "1" }, off), ["needs-sc-resources:warning"]);
    // A macro of its own does not need SC Resources: only the world's script mode decides.
    assert.deepEqual(check("inserted", { id: "m", type: "macro", script: "x()" }, off), []);
    const partial = { active: true, emit: false, resourceOps: ["add"] };
    assert.deepEqual(check("inserted", { id: "v", type: "event", value: "rage" }, partial), ["sc-resources-api-missing:warning"]);
    assert.deepEqual(check("inserted", { id: "r", type: "resource", resourceId: "blood", operation: "set", value: "1" }, partial), ["sc-resources-api-missing:warning"]);
    const state = { "a()": "approved", "b()": "unapproved", "c()": "script-disabled" };
    assert.deepEqual(["a()", "b()", "c()"].map((script) => check("inserted", { id: "m", type: "macro", script }, off, (text) => state[text])),
      [[], ["script-unapproved:warning"], ["script-disabled:warning"]]);

    // A macro by UUID whose author is not a GM.
    globalThis.fromUuidSync = (uuid) => ({ documentName: "Macro", author: { isGM: uuid === "Macro.gm" } });
    try {
      assert.deepEqual(check("inserted", { id: "m", type: "macro", value: "Macro.player" }), ["macro-not-gm:warning"]);
      assert.deepEqual(check("inserted", { id: "m", type: "macro", value: "Macro.gm" }), []);
    } finally {
      delete globalThis.fromUuidSync;
    }
    assert.deepEqual(check("inserted", { id: "x", type: "useActivity" }), ["consequence-unknown:error"]);
  });

  test("conditions are read from Foundry v13's list and dnd5e 6's object alike", () => {
    const check = (value) => GemEventSchema.validateConsequence({ id: "s", type: "status", value }, {
      automation: automation("a", "inserted", []), config: config(), gem: gemSource()
    }).map((problem) => problem.code);
    CONFIG.statusEffects = { blinded: { name: "Blinded" }, prone: { id: "prone", name: "Prone" } };
    assert.deepEqual(check("blinded"), []);
    assert.deepEqual(check("prone"), []);
    assert.deepEqual(check("dazed"), ["status-unknown"]);
    CONFIG.statusEffects = [{ id: "blinded" }];
    assert.deepEqual(check("blinded"), []);
    assert.deepEqual(check("dazed"), ["status-unknown"]);
  });

  test("the menu by event: reasons from the gem, the automation and SC Resources (§2.2, §15.7, §17)", () => {
    const reasons = (target, gemConfig, caps = null) => Object.fromEntries(GemEventCatalog.consequenceTypes(target, gemConfig, caps)
      .map((entry) => [entry.type, entry.available ? "ok" : entry.reason]));
    const empty = config();
    assert.deepEqual(new Set(Object.values(reasons(automation("a", "", []), empty))), new Set(["choose-event-first"]));
    const inserted = reasons(automation("a", "inserted", []), empty);
    assert.deepEqual([inserted.grant, inserted.regrant, inserted.tempGrant, inserted.macro, inserted.event, inserted.resource],
      ["ok", "regrant-socketed-only", "ok", "ok", "needs-sc-resources", "needs-sc-resources"]);
    const withGrant = config(automation("in", "inserted", [grant()]));
    assert.equal(reasons(automation("other", "inserted", []), withGrant).grant, "grant-exists");
    assert.equal(reasons(automation("rest", "shortRest", []), withGrant).grant, "grant-only-inserted");
    assert.equal(reasons(automation("rest", "shortRest", []), withGrant).regrant, "ok");
    assert.equal(reasons(automation("rest", "shortRest", []), empty).regrant, "regrant-needs-grant");
    const extracted = reasons(automation("out", "extracted", []), withGrant);
    assert.deepEqual([extracted.regrant, extracted.tempGrant], ["regrant-socketed-only", "temp-not-extracted"]);
    assert.equal(reasons(automation("t", "healed", [{ id: "t", type: "tempGrant" }]), empty).tempGrant, "temp-exists");
    for (const event of ["damageTaken", "healed", "droppedToZero"]) assert.equal(reasons(automation("h", event, []), empty).macro, "macro-not-on-hp");
    for (const event of ["inserted", "extracted", "shortRest", "longRest"]) assert.equal(reasons(automation("h", event, []), empty).macro, "ok");
    const partial = reasons(automation("a", "inserted", []), empty, { active: true, emit: false, resourceOps: [] });
    assert.deepEqual([partial.event, partial.resource], ["sc-resources-api-missing", "sc-resources-api-missing"]);
    const full = reasons(automation("a", "inserted", []), empty, { active: true, emit: true, resourceOps: ["add"] });
    assert.deepEqual([full.event, full.resource], ["ok", "ok"]);
    assert.deepEqual(GemEventCatalog.consequenceTypes(automation("a", "inserted", []), empty).map((entry) => entry.type), [
      "grant", "regrant", "tempGrant", "status", "effect", "removeStatus", "removeEffect", "activity", "event", "message", "macro", "damage", "resource"
    ]);
  });

  test("only passive effects can be granted", () => {
    assert.deepEqual(GemEventSchema.passiveEffects(gemSource()), [{ id: "aura", name: "Aura", img: "aura.webp" }]);
    const validate = (effectId) => codes(GemEventSchema.validateConsequence(grant([option("x", "effect", effectId)]), {
      automation: automation("in", "inserted", []), gem: gemSource()
    }));
    assert.deepEqual(validate("rider"), ["options.0.ref:grant-option-not-passive"]);
    assert.deepEqual(validate("profile"), ["options.0.ref:grant-option-not-passive"]);
    assert.deepEqual(validate("gone"), ["options.0.ref:grant-option-missing"]);
  });

  test("an activity rider referenced by uuid is not passive, with or without the gem's identity", () => {
    const source = gemSource();
    source.system.activities.scrying.effects = [{ uuid: "Item.gem.ActiveEffect.rider" }];
    const passive = (gem) => GemEventSchema.passiveEffects(gem).map((effect) => effect.id);
    assert.deepEqual(passive({ uuid: "Item.gem", _source: source }), ["aura"]);
    // Plain source or snapshot: no UUID to compare, so the profile is never taken for passive.
    assert.deepEqual(passive(source), ["aura"]);
  });

  test("a reference to another item's effect with the same id does not hide this gem's effect", () => {
    const source = gemSource();
    source.system.activities.scrying.effects = [{ uuid: "Item.other.ActiveEffect.aura" }];
    assert.deepEqual(
      GemEventSchema.passiveEffects({ uuid: "Item.gem", _source: source }).map((effect) => effect.id),
      ["aura", "rider"]
    );
    assert.deepEqual(GemEventSchema.passiveEffects(source).map((effect) => effect.id), ["rider"]);
  });

  test("messages accept the event's tokens and suggest a fix for typos", () => {
    const step = message("chat", "{gem} {grnted} {mood} {amount}");
    assert.deepEqual(GemEventSchema.validateConsequence(step, { automation: automation("a", "damageTaken", [step]) }).map(({ code, params }) => [code, params]), [
      ["token-unknown", { token: "grnted", suggestion: "granted" }],
      ["token-unknown", { token: "mood", suggestion: null }]
    ]);
    assert.deepEqual(GemEventSchema.tokensFor("inserted"), ["gem", "item", "actor", "granted", "duration"]);
    assert.deepEqual(GemEventSchema.tokensFor("extracted"), ["gem", "item", "actor", "granted"]);
    assert.deepEqual(GemEventSchema.tokensFor("healed"), ["gem", "item", "actor", "granted", "duration", "amount"]);
  });

  test("lists the gem's activities, each with the image dnd5e shows", () => {
    assert.deepEqual(GemEventSchema.gemActivities(gemSource()), [
      { id: "scrying", name: "Scrying", type: "cast", img: "" },
      { id: "glow", name: "Glow", type: "utility", img: "" }
    ]);
    CONFIG.DND5E.activityTypes = { cast: { documentClass: { metadata: { img: "cast.svg" } } } };
    assert.deepEqual(GemEventSchema.gemActivities(gemSource()).map((activity) => activity.img), ["cast.svg", ""]);
  });

  test("an activity's image is its own, else its type's icon, else empty", () => {
    CONFIG.DND5E.activityTypes = { cast: { documentClass: { metadata: { img: "cast.svg" } } }, heal: {} };
    assert.equal(GemEventSchema.activityImg({ type: "cast", img: "own.webp" }), "own.webp");
    assert.equal(GemEventSchema.activityImg({ type: "cast", img: "" }), "cast.svg");
    assert.equal(GemEventSchema.activityImg({ type: "cast" }), "cast.svg");
    assert.equal(GemEventSchema.activityImg({ type: "heal" }), "");
    assert.equal(GemEventSchema.activityImg({ type: "unknown" }), "");
    assert.equal(GemEventSchema.activityImg(null), "");
    delete CONFIG.DND5E;
    assert.equal(GemEventSchema.activityImg({ type: "cast" }), "");
  });
});

describe("gem event text", () => {
  beforeEach(() => {
    installFoundryStubs({});
  });

  afterEach(() => {
    clearFoundryStubs();
  });

  test("finds tokens and renders them escaped", () => {
    assert.deepEqual(findTokens("{gem} and {choice}{x}"), ["gem", "choice", "x"]);
    assert.deepEqual(unknownTokens("{gem} {Gem} {Gem}"), [{ token: "Gem", suggestion: "gem" }]);
    assert.equal(
      renderText("<b>{gem}</b> uses {choiceLabel} {other}", { gem: "Ruby & <Co>", choiceLabel: "Wisdom" }),
      "&lt;b&gt;Ruby &amp; &lt;Co&gt;&lt;/b&gt; uses Wisdom {other}"
    );
  });

  test("a socketed gem is hidden when its slot is hidden or the sheet masks it", () => {
    const player = { id: "player", isGM: false };
    const gm = { id: "gm", isGM: true };
    const gemSnapshot = (identified) => ItemResolver.compactSnapshot({
      name: "Ruby", type: "loot", system: { identified }
    });
    const slot = ({ hidden = false, identified = true } = {}) => SocketSlot.fillFromGem(
      SocketSlot.makeDefault({ hidden }),
      { id: "gem", name: "Ruby" },
      gemSnapshot(identified),
      0
    );
    const host = (identified = true) => ({ system: { identified } });

    assert.equal(isInstanceHiddenFor(host(), slot(), player), false);
    assert.equal(isInstanceHiddenFor(host(), slot({ hidden: true }), player), true);
    assert.equal(isInstanceHiddenFor(host(), slot({ hidden: true }), gm), false);
    assert.equal(isInstanceHiddenFor(host(false), slot(), player), true);
    assert.equal(isInstanceHiddenFor(host(), slot({ identified: false }), player), true);
    assert.equal(isInstanceHiddenFor(host(false), slot(), gm), false);
  });
});
