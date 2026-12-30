import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { ItemResolver } from "../scripts/core/ItemResolver.js";
import { GemEventCoordinator } from "../scripts/core/services/GemEventCoordinator.js";
import { GemEventIndex } from "../scripts/core/services/GemEventIndex.js";
import { GemEventHitPointSource } from "../scripts/core/services/GemEventHitPointSource.js";
import { GemEventLimiter } from "../scripts/core/support/GemEventLimiter.js";
import { GemEventCatalog } from "../scripts/domain/gems/events/GemEventCatalog.js";
import { GemEventSchema } from "../scripts/domain/gems/events/GemEventSchema.js";
import {
  normalizeGemEventInstanceState,
  normalizeGemEventsOn
} from "../scripts/domain/gems/events/gemEventInstanceState.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const MODULE = Constants.MODULE_ID;
const codes = (problems) => problems.map((problem) => `${problem.field}:${problem.code}:${problem.severity}`);
const ref = (type, id) => ({ type, id });
const option = (id, type, refId) => ({ id, ref: ref(type, refId), label: "" });

/** A gem with two passive wards, an activity profile and two activities. */
function gem(events, fixed) {
  return {
    name: "Ward Stone",
    system: {
      activities: {
        bolt: { _id: "bolt", type: "attack", name: "Bolt", effects: [{ _id: "profile" }] },
        mend: { _id: "mend", type: "heal", name: "Mend" }
      }
    },
    effects: [{ _id: "fire", name: "Ward of Fire" }, { _id: "frost", name: "Ward of Frost" }, { _id: "profile", name: "Profile" }],
    flags: {
      [MODULE]: {
        ...(events ? { [GemEventSchema.FLAG]: events } : {}),
        ...(fixed ? { [GemEventSchema.FIXED_FLAG]: fixed } : {})
      }
    }
  };
}

const grant = (extra = {}) => ({
  id: "grant",
  type: "grant",
  options: [option("a", "effect", "fire"), option("b", "effect", "frost"), option("c", "activity", "mend")],
  count: 1,
  mode: "player",
  permanence: "untilExtracted",
  ...extra
});
const automation = (id, event, consequences, extra = {}) => ({ id, event, consequences, ...extra });
const config = (...automations) => ({ version: 2, automations });
const inserted = (...consequences) => config(automation("in", "inserted", consequences));

describe("gem event model: grants, automations and validation", () => {
  beforeEach(() => installFoundryStubs({}));
  afterEach(() => clearFoundryStubs());

  test("a grant normalizes with defaults and a valid one has no problems", () => {
    const normalized = GemEventSchema.normalize(inserted({ id: "g", type: "grant", options: [option("a", "effect", "fire")] }));
    assert.deepEqual(normalized.automations[0], {
      id: "in", event: "inserted", enabled: true, condition: null, limit: "every",
      consequences: [{ id: "g", type: "grant", question: "", options: [option("a", "effect", "fire")], count: 1, mode: "player", permanence: "untilExtracted" }]
    });
    const events = inserted(grant());
    assert.deepEqual(GemEventSchema.validate(events, gem(events)), []);
    assert.equal(GemEventSchema.grantConsequence(events).id, "grant");
    assert.equal(GemEventSchema.grantAutomation(events).id, "in");
    // A grant outside Inserted is not the gem's grant.
    assert.equal(GemEventSchema.grantConsequence(config(automation("r", "longRest", [grant()]))), null);
  });

  test("grant problems: empty pool, bad N, missing, not passive and duplicate options, second grant", () => {
    const validate = (...consequences) => codes(GemEventSchema.validate(inserted(...consequences), gem()));
    assert.deepEqual(validate(grant({ options: [] })), ["options:grant-pool-empty:error"]);
    assert.deepEqual(validate(grant({ count: 4 })), ["count:grant-count-invalid:error"]);
    assert.deepEqual(validate(grant({ count: 0 })), ["count:grant-count-invalid:error"]);
    assert.deepEqual(validate(grant({ options: [option("a", "effect", "gone"), option("b", "effect", "profile"), option("c", "effect", "fire"), option("d", "effect", "fire")] })), [
      "options.0.ref:grant-option-missing:error",
      "options.1.ref:grant-option-not-passive:error",
      "options.3.ref:grant-option-duplicate:error"
    ]);
    assert.deepEqual(validate(grant(), grant({ id: "second" })), ["type:grant-duplicate:error"]);
    // A second grant in another Inserted automation is a duplicate too.
    assert.deepEqual(codes(GemEventSchema.validate(config(automation("a", "inserted", [grant()]), automation("b", "inserted", [grant({ id: "g2" })])), gem())),
      ["type:grant-duplicate:error"]);
  });

  test("automations: limits only on hit points, several of one event, and the regrant rules", () => {
    const withGrant = (...rest) => config(automation("in", "inserted", [grant()]), ...rest);
    const validate = (events) => codes(GemEventSchema.validate(events, gem(events)));

    assert.deepEqual(validate(withGrant(automation("t", "turnStart", [{ id: "r", type: "regrant" }]))), []);
    assert.deepEqual(validate(withGrant(automation("t", "extracted", [{ id: "r", type: "regrant" }]))), ["type:regrant-socketed-only:error"]);
    // Two automations of one event are fine (CR-6 decision 2).
    assert.deepEqual(validate(withGrant(automation("a", "longRest", [{ id: "r", type: "regrant" }]), automation("b", "longRest", [{ id: "r", type: "regrant" }]))), []);
    assert.deepEqual(validate(withGrant(automation("s", "shortRest", [{ id: "r", type: "regrant" }, { id: "r2", type: "regrant" }]))), ["type:regrant-duplicate:error"]);
    assert.deepEqual(validate(config(automation("l", "longRest", [{ id: "r", type: "regrant" }]))), ["type:regrant-needs-grant:error"]);
    assert.deepEqual(
      validate(config(automation("in", "inserted", [grant({ permanence: "permanent" })]), automation("l", "longRest", [{ id: "r", type: "regrant" }]))),
      ["type:regrant-permanent:warning"]
    );
    assert.deepEqual(validate(withGrant(automation("s", "shortRest", [{ id: "x", type: "grant", options: [option("a", "effect", "fire")] }]))), ["type:grant-only-inserted:error"]);

    const normalized = GemEventSchema.normalize(config(automation("s", "shortRest", [], { limit: "oncePerTurn" }), automation("h", "healed", [], { limit: "oncePerRound" })));
    assert.deepEqual(normalized.automations.map((entry) => entry.limit), ["every", "oncePerRound"]);
  });

  test("temporary grants: pool rules, rounds, overlap with the grant as a warning, and Inserted allowed", () => {
    const temp = (extra = {}) => ({
      id: "t", type: "tempGrant", options: [option("x", "effect", "fire"), option("y", "activity", "mend")], count: 1,
      duration: { type: "rounds", rounds: 3 }, ...extra
    });
    const events = (tempGrant, event = "damageTaken") => config(
      automation("in", "inserted", [grant({ options: [option("a", "effect", "frost")] })]),
      automation("s", event, [tempGrant])
    );
    const validate = (tempGrant, event) => codes(GemEventSchema.validate(events(tempGrant, event), gem()));

    assert.deepEqual(validate(temp()), []);
    assert.deepEqual(validate(temp(), "inserted"), []);
    assert.deepEqual(validate(temp(), "extracted"), ["type:temp-not-extracted:error"]);
    for (const rounds of [0, 1.5, Infinity, -2, Number.NaN]) {
      assert.deepEqual(validate(temp({ duration: { type: "rounds", rounds } })), ["duration.rounds:temp-rounds-invalid:error"], String(rounds));
    }
    assert.deepEqual(validate(temp({ options: [] })), ["options:temp-pool-empty:error"]);
    const overlap = GemEventSchema.validate(events(temp({ options: [option("x", "effect", "frost")] })), gem());
    assert.deepEqual(codes(overlap), ["options.0.ref:temp-overlaps-grant:warning"]);
    assert.deepEqual(GemEventSchema.errors(overlap), []);
    assert.deepEqual(GemEventSchema.normalize(events(temp({ duration: { type: "soon" } }))).automations[1].consequences[0].duration, { type: "untilShortRest" });
  });

  test("message tokens depend on the event: {amount} only on hit points, {duration} wherever a temporary grant may be", () => {
    const message = (value) => ({ id: "c", type: "message", value });
    const tokens = (event, value) => codes(GemEventSchema.validate(config(automation("a", event, [message(value)])), gem()));
    assert.deepEqual(tokens("inserted", "{gem} grants {granted} for {duration}"), []);
    assert.deepEqual(tokens("inserted", "{amount}"), ["value:token-unknown:warning"]);
    assert.deepEqual(tokens("damageTaken", "{amount} {duration}"), []);
    assert.deepEqual(tokens("longRest", "{amount}"), ["value:token-unknown:warning"]);
    assert.deepEqual(tokens("extracted", "{duration}"), ["value:token-unknown:warning"]);
  });

  test("the slot marker lists the enabled, available automations with consequences of events while socketed, in list order", () => {
    const chat = [{ id: "c", type: "message", value: "!" }];
    const events = config(
      automation("in", "inserted", chat),
      automation("a", "damageTaken", chat, { limit: "oncePerTurn" }),
      automation("b", "healed", chat, { enabled: false }),
      automation("c", "longRest", []),
      automation("d", "turnStart", chat),
      automation("e", "damageTaken", [{ id: "t", type: "tempGrant", options: [option("x", "effect", "fire")], duration: { type: "rounds", rounds: 2 } }]),
      automation("f", "extracted", chat)
    );
    assert.deepEqual(GemEventSchema.automationMarker(events), [
      { event: "damageTaken", automationId: "a", limit: "oncePerTurn" },
      { event: "turnStart", automationId: "d", limit: "every" },
      { event: "damageTaken", automationId: "e", limit: "every", rounds: true }
    ]);
  });

  test("the permanent decision is read with typed refs, and counts in the stacking fingerprint", () => {
    const fixed = { stepId: "grant", pool: [ref("effect", "fire"), ref("effect", "frost"), ref("bogus", "x")], granted: [ref("effect", "fire")], names: ["Ward of Fire"], mode: "random", at: 5 };
    const decided = gem(inserted(grant()), fixed);
    assert.deepEqual(GemEventSchema.readFixed(decided).pool, [ref("effect", "fire"), ref("effect", "frost")]);
    assert.equal(GemEventSchema.readFixed(decided).mode, "random");
    assert.equal(GemEventSchema.readFixed(gem()), null);
    const virgin = gem(inserted(grant()));
    assert.notEqual(GemEventSchema.fingerprint(decided), GemEventSchema.fingerprint(virgin));
    // A decided gem whose automations were all removed still stacks only with its own kind.
    assert.notEqual(GemEventSchema.fingerprint(gem(undefined, fixed)), "");
  });

  test("the stacking fingerprint of an item without gem events reads nothing else", () => {
    const original = GemEventSchema.read;
    GemEventSchema.read = () => { throw new Error("normalized"); };
    try {
      assert.equal(GemEventSchema.fingerprint({ flags: {} }), "");
      assert.equal(GemEventSchema.fingerprint({ flags: { [MODULE]: { gemTags: ["x"] } } }), "");
      assert.equal(GemEventSchema.fingerprint({}), "");
    } finally {
      GemEventSchema.read = original;
    }
  });

  test("a projected permanent gem validates: rejected options live in the reserve, a vanished one is still reported", () => {
    const events = inserted(grant({ options: [option("a", "effect", "fire"), option("b", "effect", "frost"), option("c", "effect", "lost")] }));
    const projected = gem(events, {
      stepId: "grant",
      pool: [ref("effect", "fire"), ref("effect", "frost"), ref("effect", "lost")],
      granted: [ref("effect", "fire")],
      reserve: { effects: [{ _id: "frost", name: "Ward of Frost" }], activities: {} }
    });
    projected.effects = projected.effects.filter((effect) => effect._id !== "frost");
    assert.deepEqual(codes(GemEventSchema.validate(events, projected)), ["options.2.ref:grant-option-missing:error"]);
    // A temporary grant only sees the gem's effective documents.
    const temp = config(automation("s", "healed", [{ id: "t", type: "tempGrant", options: [option("x", "effect", "frost")], count: 1 }]));
    assert.deepEqual(codes(GemEventSchema.validate(temp, projected)), ["options.0.ref:temp-option-missing:error"]);
  });

  test("option ids are the prompt keys: present and unique, apart from duplicate refs", () => {
    const events = inserted(grant({ count: 2, options: [option("a", "effect", "fire"), option("a", "effect", "frost"), option("", "activity", "mend")] }));
    assert.deepEqual(codes(GemEventSchema.validate(events, gem())), [
      "options.1.id:grant-option-id-duplicate:error",
      "options.2.id:grant-option-id-empty:error"
    ]);
  });

  test("controlled refs: the grant's pool, the decided pool and every temporary pool, whatever its automation", async () => {
    const { controlledRefs } = await import("../scripts/domain/gems/events/gemEventGrants.js");
    const events = GemEventSchema.normalize(config(
      automation("in", "inserted", [grant({ options: [option("a", "effect", "fire")] }), { id: "t1", type: "tempGrant", options: [option("x", "activity", "mend")] }], { enabled: false }),
      automation("off", "healed", [{ id: "t2", type: "tempGrant", options: [option("y", "effect", "frost")] }], { enabled: false, condition: { type: "hostEquipped" } })
    ));
    const controlled = controlledRefs(events, { pool: [ref("activity", "bolt")] });
    assert.deepEqual([[...controlled.effects].sort(), [...controlled.activities].sort()], [["fire", "frost"], ["bolt", "mend"]]);
  });

  describe("pool marks for the gem's sheet", () => {
    const marks = (map) => Object.fromEntries([...map].map(([id, entry]) => [id, [entry.state, entry.sources.map((source) => `${source.kind}:${source.event}:${source.automationId}${source.whole ? "!" : ""}`)]]));
    const decided = (raw) => GemEventSchema.readFixed(gem(null, { stepId: "grant", mode: "player", ...raw }));

    test("the refs controlledRefs holds back, each with its grants in automation order; a decided pick is chosen", async () => {
      const { controlledRefs, poolMarks } = await import("../scripts/domain/gems/events/gemEventGrants.js");
      const events = GemEventSchema.normalize(config(
        automation("in", "inserted", [grant(), { id: "t1", type: "tempGrant", options: [option("x", "activity", "mend")] }], { enabled: false }),
        automation("off", "healed", [{ id: "t2", type: "tempGrant", options: [option("y", "effect", "frost"), option("z", "activity", "mend")] }], { enabled: false, condition: { type: "hostEquipped" } }),
        automation("rest", "longRest", [{ id: "t3", type: "tempGrant", options: [option("w", "effect", "fire")] }]),
        // Two automations on one event are two sources; a grant outside Inserted is not the gem's grant.
        automation("rest2", "longRest", [{ id: "t4", type: "tempGrant", options: [option("v", "effect", "fire")] }, grant({ id: "g2", options: [option("u", "effect", "glow")] })])
      ));
      // Decided before the grant was edited: bolt left the options but stays in the decided pool.
      const fixed = decided({ pool: [ref("effect", "fire"), ref("effect", "frost"), ref("activity", "bolt")], granted: [ref("effect", "frost"), ref("activity", "bolt")] });
      const result = poolMarks(events, fixed);

      assert.deepEqual(marks(result.effects), {
        fire: ["pool", ["grant:inserted:in", "tempGrant:longRest:rest!", "tempGrant:longRest:rest2!"]],
        frost: ["chosen", ["grant:inserted:in", "tempGrant:healed:off"]]
      });
      assert.deepEqual(marks(result.activities), {
        mend: ["pool", ["grant:inserted:in", "tempGrant:inserted:in!", "tempGrant:healed:off"]],
        bolt: ["chosen", ["grant:inserted:in"]]
      });
      const controlled = controlledRefs(events, fixed);
      assert.deepEqual([[...result.effects.keys()].sort(), [...result.activities.keys()].sort()], [[...controlled.effects].sort(), [...controlled.activities].sort()]);
      assert.deepEqual(result.reserve, []);

      // Without a decision: the same pools, nothing chosen, no reserve.
      const open = poolMarks(events, null);
      assert.deepEqual(marks(open.effects).frost, ["pool", ["grant:inserted:in", "tempGrant:healed:off"]]);
      assert.equal(open.activities.has("bolt"), false);
    });

    test("a decided pool whose grant was removed is still the Inserted grant's, after the other grants", async () => {
      const { poolMarks } = await import("../scripts/domain/gems/events/gemEventGrants.js");
      const events = GemEventSchema.normalize(config(automation("h", "healed", [{ id: "t", type: "tempGrant", options: [option("x", "activity", "mend")] }])));
      const result = poolMarks(events, decided({ pool: [ref("effect", "fire"), ref("activity", "mend")], granted: [ref("activity", "mend")] }));
      assert.deepEqual(marks(result.effects), { fire: ["pool", ["grant:inserted:null"]] });
      assert.deepEqual(marks(result.activities), { mend: ["chosen", ["tempGrant:healed:h!", "grant:inserted:null"]] });

      // A new Inserted grant (another step id) did not decide the old pool: that pool names no automation.
      const replaced = GemEventSchema.normalize(config(automation("in2", "inserted", [grant({ id: "g-new", options: [option("a", "effect", "fire")] })])));
      const swapped = poolMarks(replaced, decided({ pool: [ref("effect", "fire"), ref("activity", "mend")], granted: [ref("activity", "mend")] }));
      // The decision comes first, whole as it was decided (1 of 2), whatever the new grant (1 of 1) says.
      assert.deepEqual(marks(swapped.effects), { fire: ["pool", ["grant:inserted:null", "grant:inserted:in2!"]] });
      assert.deepEqual(marks(swapped.activities), { mend: ["chosen", ["grant:inserted:null"]] });
      // A granted ref outside the decided pool is not one the module holds back: no mark.
      const stray = poolMarks(events, { pool: [], granted: [ref("effect", "glow")] });
      assert.equal(stray.effects.has("glow"), false);
      assert.deepEqual(poolMarks(null, null), { effects: new Map(), activities: new Map(), reserve: [] });
    });

    test("a source is whole when its pool is granted entire (N of N), as the planner decides", async () => {
      const { poolMarks } = await import("../scripts/domain/gems/events/gemEventGrants.js");
      const pool = [option("a", "effect", "fire"), option("b", "effect", "frost")];
      const events = GemEventSchema.normalize(config(
        automation("in", "inserted", [grant({ options: pool, count: 2 })]),
        automation("h", "healed", [{ id: "t", type: "tempGrant", options: pool, count: 1 }]),
        automation("d", "damageTaken", [{ id: "u", type: "tempGrant", options: [option("c", "activity", "mend")], count: 1 }])
      ));
      // Decided by this whole grant: the same source, whole.
      const result = poolMarks(events, decided({ pool: [ref("effect", "fire"), ref("effect", "frost")], granted: [ref("effect", "fire"), ref("effect", "frost")] }));
      assert.deepEqual(marks(result.effects), {
        fire: ["chosen", ["grant:inserted:in!", "tempGrant:healed:h"]],
        frost: ["chosen", ["grant:inserted:in!", "tempGrant:healed:h"]]
      });
      assert.deepEqual(marks(result.activities), { mend: ["pool", ["tempGrant:damageTaken:d!"]] });
      const every = [...result.effects.values(), ...result.activities.values()].flatMap((entry) => entry.sources);
      assert.equal(every.every((source) => typeof source.whole === "boolean"), true);

      // The decision's whole is its own: decided 1 of 2, then the grant edited to 2 of 3, the decided refs are not whole
      // and a new option is the grant's; decided whole (2 of 2) by a grant since replaced, still whole.
      const edited = GemEventSchema.normalize(config(automation("in", "inserted", [grant({ options: [...pool, option("c", "activity", "mend")], count: 3 })])));
      const partly = poolMarks(edited, decided({ pool: [ref("effect", "fire"), ref("effect", "frost")], granted: [ref("effect", "fire")] }));
      assert.deepEqual(marks(partly.effects), { fire: ["chosen", ["grant:inserted:in"]], frost: ["pool", ["grant:inserted:in"]] });
      assert.deepEqual(marks(partly.activities), { mend: ["pool", ["grant:inserted:in!"]] });
      const replaced = GemEventSchema.normalize(config(automation("in2", "inserted", [grant({ id: "g-new", options: pool, count: 1 })])));
      const all = poolMarks(replaced, decided({ pool: [ref("effect", "fire"), ref("effect", "frost")], granted: [ref("effect", "fire"), ref("effect", "frost")] }));
      assert.deepEqual(marks(all.effects).fire, ["chosen", ["grant:inserted:null!", "grant:inserted:in2"]]);

      // N below the pool, or an invalid N above it (which grants nothing), is not whole.
      for (const count of [1, 3]) {
        const partial = poolMarks(GemEventSchema.normalize(config(automation("in", "inserted", [grant({ options: pool, count })]))), null);
        assert.equal(partial.effects.get("fire").sources[0].whole, false, String(count));
      }
    });

    test("undoing a choice restores the reserve's documents missing from the gem, with their ids, as copies", async () => {
      const { reserveToRestore } = await import("../scripts/domain/gems/events/gemEventGrants.js");
      const reserve = {
        effects: [{ _id: "fire", name: "Ward of Fire" }, { _id: "frost", name: "Ward of Frost" }, { name: "No id" }, null],
        activities: { bolt: { _id: "bolt", type: "attack", name: "Bolt" }, mend: { _id: "mend", type: "heal", name: "Mend" }, bad: "junk" }
      };
      // frost and mend are back on the gem already (a decision edited by hand): never twice.
      const source = gem(null, { stepId: "grant", pool: [ref("effect", "fire")], granted: [ref("effect", "frost")], mode: "player", reserve });
      source.effects = [{ _id: "frost", name: "Ward of Frost" }];
      source.system.activities = { mend: { _id: "mend", type: "heal", name: "Mend" } };
      const restored = reserveToRestore(source);
      assert.deepEqual(restored, { effects: [{ _id: "fire", name: "Ward of Fire" }], activities: { bolt: { _id: "bolt", type: "attack", name: "Bolt" } } });
      restored.effects[0].name = "changed";
      restored.activities.bolt.name = "changed";
      assert.equal(source.flags[MODULE][GemEventSchema.FIXED_FLAG].reserve.effects[0].name, "Ward of Fire");
      assert.equal(source.flags[MODULE][GemEventSchema.FIXED_FLAG].reserve.activities.bolt.name, "Bolt");
      assert.deepEqual(reserveToRestore(gem()), { effects: [], activities: {} });
    });

    test("the reserve lists the decision's rejected documents: effects, then activities, an activity by its type's icon", async () => {
      const { poolMarks } = await import("../scripts/domain/gems/events/gemEventGrants.js");
      CONFIG.DND5E = { activityTypes: { heal: { documentClass: { metadata: { img: "heal.svg" } } } } };
      const fixed = decided({
        pool: [ref("effect", "fire")],
        granted: [ref("effect", "frost")],
        reserve: {
          effects: [{ _id: "fire", name: "Ward of Fire", img: "fire.webp" }, { _id: "glow", name: "Glow" }, null, "junk"],
          activities: { mend: { _id: "mend", type: "heal", name: "Mend" }, bolt: { type: "attack", name: "Bolt", img: "bolt.webp" }, bad: null }
        }
      });
      assert.deepEqual(poolMarks(GemEventSchema.normalize(config()), fixed).reserve, [
        { type: "effect", id: "fire", name: "Ward of Fire", img: "fire.webp" },
        { type: "effect", id: "glow", name: "Glow", img: "" },
        { type: "activity", id: "mend", name: "Mend", img: "heal.svg" },
        { type: "activity", id: "bolt", name: "Bolt", img: "bolt.webp" }
      ]);
    });
  });

  test("the catalog lists groups, every event available", () => {
    const list = GemEventCatalog.list();
    assert.deepEqual(list.map((entry) => `${entry.group}:${entry.id}:${entry.available}`), [
      "socket:inserted:true", "socket:extracted:true",
      "rest:shortRest:true", "rest:longRest:true", "hp:damageTaken:true", "hp:healed:true", "hp:droppedToZero:true",
      "turn:turnStart:true", "turn:turnEnd:true"
    ]);
    assert.equal(list[2].label, "Short rest");
    assert.deepEqual(list.filter((entry) => GemEventCatalog.isWhileSocketed(entry.id)).map((entry) => entry.group), ["rest", "rest", "hp", "hp", "hp", "turn", "turn"]);
    assert.equal(GemEventCatalog.isHitPoints("turnStart"), false);
    assert.equal(GemEventCatalog.isHitPoints("healed"), true);
    assert.equal(GemEventCatalog.isHitPoints("longRest"), false);
    assert.deepEqual(GemEventCatalog.LIMITS, { automations: 20, consequences: 20 });
  });

  test("instance state keeps grants, temporaries, the last rest and each automation's last; the marker survives slot normalization", () => {
    const state = normalizeGemEventInstanceState({
      inserted: { outcome: "ran", grant: { stepId: "grant", keys: ["a"], refs: [ref("effect", "fire")], names: ["Ward of Fire"], mode: "random", rolled: true, unavailable: [{ name: "Bolt", reason: "incompatible" }] } },
      temporary: [
        { tempId: "t1", stepId: "t", automationId: "s", refs: [ref("effect", "frost")], names: ["Ward of Frost"], expires: { type: "rounds", combatId: "c1", round: 4 } },
        { tempId: "bad", refs: [ref("effect", "frost")], expires: { type: "rounds" } }
      ],
      rest: { event: "longRest", automationId: "l", keys: ["a"], kept: true },
      last: { s: { result: "granted", names: ["Ward of Frost"], at: 3 }, empty: { names: [] } }
    });
    assert.deepEqual(state.inserted.grant, {
      stepId: "grant", keys: ["a"], refs: [ref("effect", "fire")], names: ["Ward of Fire"], mode: "random", userId: null,
      rolled: true, permanent: false, unavailable: [{ name: "Bolt", reason: "incompatible" }]
    });
    assert.deepEqual(state.temporary.map((entry) => [entry.tempId, entry.automationId]), [["t1", "s"]]);
    assert.deepEqual([state.rest.kept, state.rest.automationId], [true, "l"]);
    assert.deepEqual(state.last, { s: { result: "granted", names: ["Ward of Frost"], at: 3 } });
    assert.deepEqual(normalizeGemEventInstanceState({ inserted: { outcome: "skipped-unavailable" } }), { inserted: { outcome: "skipped-unavailable" } });

    const marker = [{ event: "healed", automationId: "s", limit: "nope" }, { event: "", automationId: "x" }, { event: "healed", subEventId: "old" }];
    assert.deepEqual(normalizeGemEventsOn(marker), [{ event: "healed", automationId: "s", limit: "every" }]);
    const filled = ItemResolver.sanitizeSocketSlot({ gem: { name: "Ruby" }, _gemData: { name: "Ruby" }, _gemEventsOn: marker }, { slotIndex: 0 });
    assert.deepEqual(filled._gemEventsOn, [{ event: "healed", automationId: "s", limit: "every" }]);
    const empty = ItemResolver.sanitizeSocketSlot({ gem: null, _gemEventsOn: marker }, { slotIndex: 0 });
    assert.equal(Object.hasOwn(empty, "_gemEventsOn"), false);
    const plain = ItemResolver.sanitizeSocketSlot({ gem: { name: "Ruby" }, _gemData: { name: "Ruby" } }, { slotIndex: 0 });
    assert.equal(Object.hasOwn(plain, "_gemEventsOn"), false);
  });
});

describe("gem event index and coordinator", () => {
  let snapshotReads;
  let originalExpand;
  beforeEach(() => {
    installFoundryStubs({});
    GemEventIndex.reset();
    GemEventCoordinator.reset();
    originalExpand = ItemResolver.expandSnapshot;
    snapshotReads = 0;
    ItemResolver.expandSnapshot = (...args) => { snapshotReads++; return originalExpand.apply(ItemResolver, args); };
  });
  afterEach(() => {
    ItemResolver.expandSnapshot = originalExpand;
    GemEventIndex.reset();
    GemEventCoordinator.reset();
    clearFoundryStubs();
  });

  /** An actor whose items count every read of their flags. */
  function actor(uuid, slotsByItem, owners = []) {
    const reads = { flags: 0 };
    const doc = { uuid, documentName: "Actor", testUserPermission: (user, level) => level === "OWNER" && owners.includes(user?.id) };
    doc.items = Object.entries(slotsByItem).map(([id, slots]) => ({
      id,
      parent: doc,
      getFlag(module, key) {
        reads.flags++;
        return module === MODULE && key === Constants.FLAGS.sockets ? slots : undefined;
      }
    }));
    return { doc, reads };
  }
  const slot = (instance, marker, temporary) => ({
    gem: { name: "Ward Stone" },
    _gemData: { data: "{}" },
    _gemInstanceId: instance,
    ...(marker ? { _gemEventsOn: marker } : {}),
    ...(temporary ? { _gemEvents: { inserted: { outcome: "ran" }, temporary } } : {})
  });
  const marker = (event, automationId = `s-${event}`, limit = "every") => [{ event, automationId, limit }];

  /** Any read of this actor fails the test. */
  const untouchable = new Proxy({}, { get: (_target, key) => { throw new Error(`read ${String(key)}`); } });

  test("a cold index or an empty world answers without touching the actor", () => {
    assert.equal(GemEventIndex.has(untouchable, "damageTaken"), false);
    GemEventIndex.bootstrap([]);
    assert.equal(GemEventIndex.state, "ready");
    assert.equal(GemEventIndex.has(untouchable, "damageTaken"), false);
  });

  test("bootstrap reads only the sockets flag and the markers, never a gem snapshot", () => {
    const ana = actor("Actor.ana", { sword: [slot("i1", marker("damageTaken")), slot("i2", null)], cloak: [] });
    const bob = actor("Actor.bob", { staff: [slot("i3", null)] });
    const batches = [];
    GemEventIndex.onBatchIndexed((actors) => batches.push(actors.map((entry) => entry.uuid)));

    GemEventIndex.bootstrap([ana.doc, bob.doc]);

    assert.equal(snapshotReads, 0);
    assert.equal(GemEventIndex.count, 1);
    assert.equal(GemEventIndex.has(ana.doc, "damageTaken"), true);
    assert.equal(GemEventIndex.has(ana.doc, "healed"), false);
    assert.deepEqual(GemEventIndex.entries(ana.doc, "damageTaken"), [{ actorUuid: "Actor.ana", itemId: "sword", slotIndex: 0, gemInstanceId: "i1", event: "damageTaken", automationId: "s-damageTaken", limit: "every" }]);
    assert.deepEqual(batches, [["Actor.ana"]]);

    // In a mixed world, an actor without sub-events is never read again by a hot check.
    const readsBefore = bob.reads.flags;
    assert.equal(GemEventIndex.has(bob.doc, "damageTaken"), false);
    assert.equal(bob.reads.flags, readsBefore);
  });

  test("socket changes keep the index current; other changes are ignored in O(1)", () => {
    const slots = [slot("i1", marker("healed"))];
    const ana = actor("Actor.ana", { sword: slots });
    GemEventIndex.bootstrap([ana.doc]);
    const sword = ana.doc.items[0];

    assert.equal(GemEventIndex.touchesSockets({ name: "x" }), false);
    assert.equal(GemEventIndex.touchesSockets({ [`flags.${MODULE}.sockets`]: [] }), true);
    assert.equal(GemEventIndex.touchesSockets({ flags: { [MODULE]: { sockets: [] } } }), true);

    // A socket in front was removed: the same instance now sits at index 0 of a renumbered list.
    slots.unshift(slot("i0", null));
    GemEventIndex.refreshItem(sword);
    assert.deepEqual(GemEventIndex.entries(ana.doc, "healed").map((entry) => [entry.slotIndex, entry.gemInstanceId]), [[1, "i1"]]);

    slots.length = 0;
    GemEventIndex.refreshItem(sword);
    assert.equal(GemEventIndex.count, 0);
    assert.equal(GemEventIndex.has(ana.doc, "healed"), false);
  });

  test("temporary grants are indexed by combat and expiry round", () => {
    const temporary = [
      { tempId: "t1", refs: [ref("effect", "frost")], expires: { type: "rounds", combatId: "c1", round: 3 } },
      { tempId: "t2", refs: [ref("effect", "fire")], expires: { type: "rounds", combatId: "c1", round: 5 } },
      { tempId: "t3", refs: [ref("effect", "fire")], expires: { type: "untilLongRest" } }
    ];
    const ana = actor("Actor.ana", { sword: [slot("i1", null, temporary)] });
    GemEventIndex.bootstrap([ana.doc]);
    assert.equal(GemEventIndex.hasCombat("c1"), true);
    assert.deepEqual(GemEventIndex.expiringIn("c1", 4).map((entry) => entry.tempId), ["t1"]);
    assert.deepEqual(GemEventIndex.expiringIn("c1").map((entry) => entry.tempId), ["t1", "t2"]);
    assert.deepEqual(GemEventIndex.expiringIn("other"), []);
    GemEventIndex.removeActor("Actor.ana");
    assert.equal(GemEventIndex.hasCombat("c1"), false);
  });

  test("a round with nothing due stops at the first future expiry", () => {
    // Many future buckets, out of order, and one due now.
    const temporary = [50, 7, 30, 2, 90, 12].map((round, index) => ({
      tempId: `t${index}`, refs: [ref("effect", "fire")], expires: { type: "rounds", combatId: "c1", round }
    }));
    const ana = actor("Actor.ana", { sword: [slot("i1", null, temporary)] });
    GemEventIndex.bootstrap([ana.doc]);
    assert.deepEqual(GemEventIndex.expiringIn("c1", 1), []);
    assert.deepEqual(GemEventIndex.expiringIn("c1", 7).map((entry) => entry.tempId), ["t3", "t1"]);

    // Every future bucket stays unread: the walk stops at the first expiry above the round.
    const reads = [];
    const original = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function* () {
      for (const value of original.call(this)) {
        reads.push(value);
        yield value;
      }
    };
    try {
      GemEventIndex.expiringIn("c1", 2);
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
    assert.ok(!reads.includes(90) && !reads.includes(50) && !reads.includes(30), JSON.stringify(reads));
  });

  test("temporary grants that end with a rest are indexed even without rest sub-events", () => {
    const temporary = [
      { tempId: "night", refs: [ref("effect", "frost")], expires: { type: "untilLongRest" } },
      { tempId: "nap", refs: [ref("effect", "fire")], expires: { type: "untilShortRest" } }
    ];
    const ana = actor("Actor.ana", { sword: [slot("i1", marker("damageTaken"), temporary)] });
    GemEventIndex.bootstrap([ana.doc]);
    assert.equal(GemEventIndex.has(ana.doc, "longRest"), false);
    assert.deepEqual(GemEventIndex.restExpiring(ana.doc, "short").map((entry) => entry.tempId), ["nap"]);
    assert.deepEqual(GemEventIndex.restExpiring(ana.doc, "long").map((entry) => entry.tempId).sort(), ["nap", "night"]);
    GemEventIndex.refreshItem(Object.assign(ana.doc.items[0], {}));
    ana.doc.items[0].getFlag = () => [];
    GemEventIndex.refreshItem(ana.doc.items[0]);
    assert.deepEqual(GemEventIndex.restExpiring(ana.doc, "long"), []);
  });

  test("the registered hooks: a hot actor update reads nothing in an empty or mixed world, and tokens reindex", () => {
    const hooks = {};
    globalThis.Hooks = {
      on: (name, fn) => { (hooks[name] ??= []).push(fn); },
      once: (name, fn) => { (hooks[name] ??= []).push(fn); },
      off() {},
      callAll() {}
    };
    game.users = Object.assign([{ id: "ana", isGM: false, active: true }], { activeGM: null });
    GemEventIndex.register();
    GemEventCoordinator.register();
    const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
    // Any read of these changes would throw.
    const changes = new Proxy({}, {
      get: (_target, key) => { throw new Error(`read ${String(key)}`); },
      ownKeys: () => { throw new Error("enumerated"); }
    });

    call("ready");
    call("updateActor", { uuid: "Actor.cold" }, changes);

    // A token-backed synthetic actor with a sub-event, in an otherwise empty world.
    const sword = { id: "sword", getFlag: () => [slot("i1", marker("healed"))] };
    const synthetic = { uuid: "Scene.s.Token.t.Actor.a", documentName: "Actor", items: [sword], testUserPermission: () => true };
    sword.parent = synthetic;
    const token = { uuid: "Scene.s.Token.t", actorLink: false, actor: synthetic };
    call("createToken", token);
    assert.equal(GemEventIndex.has(synthetic, "healed"), true);
    assert.equal(GemEventCoordinator.executorId(synthetic), "ana");
    // Another actor of a mixed world: still nothing read.
    call("updateActor", { uuid: "Actor.other" }, changes);

    // Linked now: the synthetic actor goes away with its entries.
    token.actorLink = true;
    call("updateToken", token, { actorLink: true });
    assert.equal(GemEventIndex.has(synthetic, "healed"), false);

    // Unlinked again with another base: the new synthetic actor is indexed.
    const staff = { id: "staff", getFlag: () => [slot("i2", marker("damageTaken"))] };
    const replacement = { uuid: "Scene.s.Token.t.Actor.b", documentName: "Actor", items: [staff], testUserPermission: () => true };
    staff.parent = replacement;
    Object.assign(token, { actorLink: false, actor: replacement });
    call("updateToken", token, { actorLink: false, actorId: "b" });
    assert.equal(GemEventIndex.has(replacement, "damageTaken"), true);
    assert.equal(GemEventIndex.has(synthetic, "healed"), false);
  });

  test("canvasReady reads in full an actor an item hook indexed with part of its items", () => {
    const hooks = {};
    globalThis.Hooks = {
      on: (name, fn) => { (hooks[name] ??= []).push(fn); },
      once: (name, fn) => { (hooks[name] ??= []).push(fn); },
      off() {},
      callAll() {}
    };
    GemEventIndex.register();
    const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
    call("ready");
    const sword = { id: "sword", getFlag: () => [slot("i1", marker("damageTaken"))] };
    const wand = { id: "wand", getFlag: () => [slot("i2", marker("healed"))] };
    const synthetic = { uuid: "Scene.s.Token.t.Actor.a", documentName: "Actor", items: [sword, wand], testUserPermission: () => true };
    sword.parent = synthetic;
    wand.parent = synthetic;
    // A scene this client had not loaded: an item hook read only the wand.
    GemEventIndex.refreshItem(wand);
    assert.equal(GemEventIndex.has(synthetic, "damageTaken"), false);

    call("canvasReady", { scene: { tokens: [{ uuid: "Scene.s.Token.t", actorLink: false, actor: synthetic }] } });
    assert.equal(GemEventIndex.has(synthetic, "damageTaken"), true);
    assert.equal(GemEventIndex.has(synthetic, "healed"), true);
    assert.equal(GemEventIndex.entries(synthetic, "healed").length, 1);
  });

  test("a token read without entries is read again on the next scene load: its base actor may have given it a gem", () => {
    const hooks = {};
    globalThis.Hooks = {
      on: (name, fn) => { (hooks[name] ??= []).push(fn); },
      once: (name, fn) => { (hooks[name] ??= []).push(fn); },
      off() {},
      callAll() {}
    };
    GemEventIndex.register();
    const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
    call("ready");
    let slots = [slot("i1", null)];
    const sword = { id: "sword", getFlag: () => slots };
    const synthetic = { uuid: "Scene.s.Token.t.Actor.a", documentName: "Actor", items: [sword], testUserPermission: () => true };
    sword.parent = synthetic;
    const scene = { tokens: [{ uuid: "Scene.s.Token.t", actorLink: false, actor: synthetic }] };
    call("canvasReady", { scene });
    assert.equal(GemEventIndex.isIndexed(synthetic), false);

    // The base actor's item gets a gem with an automation: Foundry updates the
    // synthetic actor without an item hook of its own.
    slots = [slot("i1", marker("damageTaken"))];
    call("canvasReady", { scene });
    assert.equal(GemEventIndex.has(synthetic, "damageTaken"), true);
  });

  test("a scene load reads its tokens again in full: a gem the base actor gave meanwhile is indexed, nothing leaves", () => {
    const hooks = {};
    globalThis.Hooks = {
      on: (name, fn) => { (hooks[name] ??= []).push(fn); },
      once: (name, fn) => { (hooks[name] ??= []).push(fn); },
      off() {},
      callAll() {}
    };
    GemEventIndex.register();
    const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
    call("ready");
    const left = [];
    GemEventIndex.onInstancesLeft((ids) => left.push(...ids));
    let wandSlots = [slot("i2", null)];
    const sword = { id: "sword", getFlag: () => [slot("i1", marker("healed"))] };
    const wand = { id: "wand", getFlag: () => wandSlots };
    const synthetic = { uuid: "Scene.s.Token.t.Actor.a", documentName: "Actor", items: [sword, wand], testUserPermission: () => true };
    sword.parent = synthetic;
    wand.parent = synthetic;
    const scene = { tokens: [{ uuid: "Scene.s.Token.t", actorLink: false, actor: synthetic }] };
    call("canvasReady", { scene });
    assert.equal(GemEventIndex.has(synthetic, "healed"), true);

    // Scene closed: the base actor's wand gets a gem with Damage taken; the token gets no item hook.
    wandSlots = [slot("i2", marker("damageTaken"))];
    call("canvasReady", { scene });

    assert.equal(GemEventIndex.has(synthetic, "damageTaken"), true);
    assert.equal(GemEventIndex.entries(synthetic, "healed").length, 1);
    assert.deepEqual(left, []);
  });

  describe("a base actor's item changes reach its unlinked tokens", () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    /**
     * The base actor (a world actor) and one unlinked token of it, read at
     * canvasReady. Foundry gives the token the base actor's items with no
     * item hook of its own: here the synthetic actor reads `baseItems`.
     */
    function scene({ baseItems, otherTokens = [] }) {
      const hooks = {};
      globalThis.Hooks = {
        on: (name, fn) => { (hooks[name] ??= []).push(fn); },
        once: (name, fn) => { (hooks[name] ??= []).push(fn); },
        off() {},
        callAll() {}
      };
      GemEventIndex.register();
      const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
      const base = { uuid: "Actor.base", documentName: "Actor", items: baseItems };
      for (const item of baseItems) item.parent = base;
      call("ready");
      const synthetic = { uuid: "Scene.s.Token.t.Actor.base", documentName: "Actor", testUserPermission: () => true };
      // The token's items are the base actor's, seen from the token.
      Object.defineProperty(synthetic, "items", { configurable: true, get: () => base.items.map((item) => ({ ...item, parent: synthetic })) });
      const token = { uuid: "Scene.s.Token.t", actorLink: false, actorId: "base", actor: synthetic };
      synthetic.token = token;
      call("canvasReady", { scene: { tokens: [token, ...otherTokens] } });
      return { call, base, synthetic };
    }
    const baseItem = (id, slots) => ({
      id,
      flags: { [MODULE]: { [GemEventIndex.ITEM_FLAG]: slots.some((entry) => entry._gemEventsOn) } },
      getFlag: (module, key) => (module === MODULE && key === Constants.FLAGS.sockets ? slots : undefined)
    });

    test("the token read without events gets the base actor's first gem with events (an update made with its scene loaded)", async () => {
      const slots = [slot("i1", null)];
      const sword = baseItem("sword", slots);
      const { call, synthetic } = scene({ baseItems: [sword] });
      assert.equal(GemEventIndex.isRead(synthetic), true);
      assert.equal(GemEventIndex.count, 0);

      slots[0] = slot("i1", marker("damageTaken"));
      sword.flags[MODULE][GemEventIndex.ITEM_FLAG] = true;
      call("updateItem", sword, { flags: { [MODULE]: { [Constants.FLAGS.sockets]: slots } } });
      await tick();

      assert.equal(GemEventIndex.has(synthetic, "damageTaken"), true);
      // The client that changes the token's hit points now stamps the update.
      synthetic.system = { attributes: { hp: { value: 20, temp: 0 } } };
      const options = {};
      GemEventHitPointSource.onPreUpdate(synthetic, { system: { attributes: { hp: { value: 12 } } } }, options);
      assert.deepEqual(options[MODULE][GemEventHitPointSource.STAMPS][synthetic.uuid].events, ["damageTaken"]);
    });

    test("a second automation of the same event, on another item of the base actor, is indexed on the token", async () => {
      const sword = baseItem("sword", [slot("i1", marker("damageTaken", "s1"))]);
      const { call, base, synthetic } = scene({ baseItems: [sword] });
      assert.equal(GemEventIndex.entries(synthetic, "damageTaken").length, 1);

      const wand = baseItem("wand", [slot("i2", marker("damageTaken", "s2"))]);
      wand.parent = base;
      base.items = [...base.items, wand];
      call("createItem", wand);
      await tick();

      assert.deepEqual(GemEventIndex.entries(synthetic, "damageTaken").map((entry) => entry.automationId).sort(), ["s1", "s2"]);
    });

    test("another event on another item of the base actor, and its removal, reach the token", async () => {
      const wandSlots = [slot("i2", null)];
      const sword = baseItem("sword", [slot("i1", marker("healed"))]);
      const wand = baseItem("wand", wandSlots);
      const { call, base, synthetic } = scene({ baseItems: [sword, wand] });
      assert.equal(GemEventIndex.has(synthetic, "damageTaken"), false);

      wandSlots[0] = slot("i2", marker("damageTaken"));
      wand.flags[MODULE][GemEventIndex.ITEM_FLAG] = true;
      call("updateItem", wand, { flags: { [MODULE]: { [Constants.FLAGS.sockets]: wandSlots } } });
      await tick();
      assert.equal(GemEventIndex.has(synthetic, "damageTaken"), true);

      base.items = [sword];
      call("deleteItem", wand);
      await tick();
      assert.equal(GemEventIndex.has(synthetic, "damageTaken"), false);
      assert.equal(GemEventIndex.has(synthetic, "healed"), true);
    });

    test("hit points changed right after the base actor's edit (before the idle re-read) are stamped", async () => {
      const slots = [slot("i1", null)];
      const sword = baseItem("sword", slots);
      const { call, synthetic } = scene({ baseItems: [sword] });
      synthetic.system = { attributes: { hp: { value: 20, temp: 0 } } };

      slots[0] = slot("i1", marker("damageTaken"));
      sword.flags[MODULE][GemEventIndex.ITEM_FLAG] = true;
      call("updateItem", sword, { flags: { [MODULE]: { [Constants.FLAGS.sockets]: slots } } });
      // A macro's `await item.update()` continues here, before any timer.
      assert.equal(GemEventIndex.isRead(synthetic), false);
      const options = {};
      GemEventHitPointSource.onPreUpdate(synthetic, { system: { attributes: { hp: { value: 12 } } } }, options);

      assert.deepEqual(options[MODULE][GemEventHitPointSource.STAMPS][synthetic.uuid].events, ["damageTaken"]);
      assert.equal(GemEventIndex.isRead(synthetic), true);
      await tick();
      assert.equal(GemEventIndex.entries(synthetic, "damageTaken").length, 1);
    });

    test("a second automation of the same event added right before the hit points change is found by that change", async () => {
      const sword = baseItem("sword", [slot("i1", marker("damageTaken", "s1"))]);
      const { call, base, synthetic } = scene({ baseItems: [sword] });
      const wand = baseItem("wand", [slot("i2", marker("damageTaken", "s2"))]);
      wand.parent = base;
      base.items = [...base.items, wand];
      call("createItem", wand);

      GemEventIndex.ensureActor(synthetic);
      assert.deepEqual(GemEventIndex.entries(synthetic, "damageTaken").map((entry) => entry.automationId).sort(), ["s1", "s2"]);
      await tick();
      assert.equal(GemEventIndex.entries(synthetic, "damageTaken").length, 2);
    });

    test("a deleted scene's tokens leave the index: a later base actor edit brings back no ghost", async () => {
      const slots = [slot("i1", marker("damageTaken"))];
      const sword = baseItem("sword", slots);
      const { call, synthetic } = scene({ baseItems: [sword] });
      assert.equal(GemEventIndex.has(synthetic, "damageTaken"), true);

      // v14 deletes the scene without a deleteToken for its tokens.
      call("deleteScene", { uuid: "Scene.s" });
      assert.equal(GemEventIndex.isIndexed(synthetic), false);
      assert.equal(GemEventIndex.isRead(synthetic), false);

      slots[0] = slot("i1", marker("healed"));
      call("updateItem", sword, { flags: { [MODULE]: { [Constants.FLAGS.sockets]: slots } } });
      await tick();
      assert.equal(GemEventIndex.isIndexed(synthetic), false);
    });

    test("a deleted scene also takes a token an item hook indexed there without the scene loaded", () => {
      const hooks = {};
      globalThis.Hooks = {
        on: (name, fn) => { (hooks[name] ??= []).push(fn); },
        once: (name, fn) => { (hooks[name] ??= []).push(fn); },
        off() {},
        callAll() {}
      };
      GemEventIndex.register();
      const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
      call("ready");
      const left = [];
      GemEventIndex.onInstancesLeft((ids) => left.push(...ids));
      const wand = { id: "wand", flags: { [MODULE]: { [GemEventIndex.ITEM_FLAG]: true } }, getFlag: () => [slot("i9", marker("healed"))] };
      const synthetic = { uuid: "Scene.far.Token.t.Actor.a", documentName: "Actor", items: [wand] };
      wand.parent = synthetic;
      // The scene was never loaded here: only the token's item hook reached the index.
      call("updateItem", wand, { flags: { [MODULE]: { [Constants.FLAGS.sockets]: [] } } });
      assert.equal(GemEventIndex.has(synthetic, "healed"), true);

      call("deleteScene", { uuid: "Scene.far" });

      assert.equal(GemEventIndex.isIndexed(synthetic), false);
      assert.equal(left.length, 1);
    });

    test("a base actor item change without gem events schedules nothing", async () => {
      const sword = baseItem("sword", [slot("i1", null)]);
      const { call, synthetic } = scene({ baseItems: [sword] });
      Object.defineProperty(synthetic, "items", { get: () => { throw new Error("token items read"); } });
      call("updateItem", sword, { name: "Renamed" });
      call("updateItem", sword, { flags: { [MODULE]: { [Constants.FLAGS.sockets]: [] } } });
      await tick();
    });
  });

  test("unlinked tokens fighting in a combat are read at ready and when they join one, scene loaded or not", () => {
    const hooks = {};
    globalThis.Hooks = {
      on: (name, fn) => { (hooks[name] ??= []).push(fn); },
      once: (name, fn) => { (hooks[name] ??= []).push(fn); },
      off() {},
      callAll() {}
    };
    GemEventIndex.register();
    const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
    // A token with a grant that ends after round 2 of combat c1, on a scene this client never loaded.
    const fighter = (id, combatId) => {
      const temporary = [{ tempId: `t-${id}`, refs: [ref("effect", "fire")], expires: { type: "rounds", combatId, round: 2 } }];
      const sword = { id: "sword", getFlag: () => [slot(`i-${id}`, null, temporary)] };
      const actor = { uuid: `Scene.far.Token.${id}.Actor.base`, documentName: "Actor", items: [sword] };
      sword.parent = actor;
      return { token: { uuid: `Scene.far.Token.${id}`, actorLink: false, actor } };
    };
    game.combats = [{ id: "c1", combatants: [fighter("a", "c1")] }];

    call("ready");
    assert.equal(GemEventIndex.hasCombat("c1"), true);
    assert.deepEqual(GemEventIndex.expiringIn("c1", 2).map((entry) => entry.tempId), ["t-a"]);

    call("createCombatant", fighter("b", "c2"));
    assert.deepEqual(GemEventIndex.expiringIn("c2", 2).map((entry) => entry.tempId), ["t-b"]);
    delete game.combats;
  });

  test("item hooks re-read only items marked or indexed: a plain socket change reads no slot", () => {
    const hooks = {};
    globalThis.Hooks = {
      on: (name, fn) => { (hooks[name] ??= []).push(fn); },
      once: (name, fn) => { (hooks[name] ??= []).push(fn); },
      off() {},
      callAll() {}
    };
    GemEventIndex.register();
    const call = (name, ...args) => hooks[name].forEach((fn) => fn(...args));
    call("ready");
    const doc = { uuid: "Actor.ana", documentName: "Actor", items: [] };
    let reads = 0;
    let slots = [slot("i1", null)];
    const flags = { [MODULE]: {} };
    const sword = { id: "sword", parent: doc, flags, getFlag: () => { reads++; return slots; } };
    const socketsChanged = { flags: { [MODULE]: { sockets: [] } } };

    // A plain item created, then a plain gem socketed and taken out: no slot read.
    call("createItem", sword);
    call("updateItem", sword, socketsChanged);
    call("updateItem", sword, socketsChanged);
    assert.equal(reads, 0);

    // The first sub-event arrives with the item flag written alongside: re-read, indexed.
    slots = [slot("i1", marker("healed"))];
    flags[MODULE][GemEventIndex.ITEM_FLAG] = true;
    call("updateItem", sword, socketsChanged);
    assert.equal(GemEventIndex.has(doc, "healed"), true);

    // The last one leaves (flag false): the item was indexed, so it is re-read once and dropped.
    slots = [slot("i1", null)];
    flags[MODULE][GemEventIndex.ITEM_FLAG] = false;
    call("updateItem", sword, socketsChanged);
    assert.equal(GemEventIndex.has(doc, "healed"), false);
    const after = reads;
    call("updateItem", sword, socketsChanged);
    assert.equal(reads, after);
  });

  test("the item flag follows the sockets, and only changes are written", () => {
    const item = { flags: { [MODULE]: {} } };
    assert.deepEqual(GemEventIndex.itemFlagUpdate(item, [slot("i1", null)]), {});
    assert.deepEqual(GemEventIndex.itemFlagUpdate(item, [slot("i1", marker("healed"))]), { [`flags.${MODULE}.${GemEventIndex.ITEM_FLAG}`]: true });
    item.flags[MODULE][GemEventIndex.ITEM_FLAG] = true;
    assert.deepEqual(GemEventIndex.itemFlagUpdate(item, [slot("i1", null, [{ tempId: "t", refs: [ref("effect", "a")], expires: { type: "untilShortRest" } }])]), {});
    assert.deepEqual(GemEventIndex.itemFlagUpdate(item, []), { [`flags.${MODULE}.${GemEventIndex.ITEM_FLAG}`]: false });
  });

  test("limits are kept per combat and per instance: another combat ends in O(its own), a renumbered socket keeps its limit", () => {
    const entry = (instance, limit = "oncePerRound", automationId = "s", itemId = "sword") => ({ actorUuid: "Actor.ana", itemId, gemInstanceId: instance, automationId, limit });
    // A run: the check, then the record once the automation is accepted.
    const run = (target, combat) => {
      const allowed = GemEventLimiter.allows(target, combat);
      if (allowed) GemEventLimiter.record(target, combat);
      return allowed;
    };
    GemEventLimiter.reset();
    const c1 = { combatId: "c1", round: 1, turn: 0 };
    // Checking alone uses nothing.
    assert.equal(GemEventLimiter.allows(entry("i1"), c1), true);
    assert.equal(GemEventLimiter.size, 0);
    assert.equal(run(entry("i1"), c1), true);
    assert.equal(run(entry("i2"), { combatId: "c2", round: 1, turn: 0 }), true);
    GemEventLimiter.forgetCombat("elsewhere");
    assert.equal(GemEventLimiter.size, 2);
    GemEventLimiter.forgetCombat("c2");
    assert.equal(GemEventLimiter.size, 1);
    assert.equal(run(entry("i1"), c1), false);
    // The same instance on another host (a duplicated item) has its own limit.
    assert.equal(GemEventLimiter.allows(entry("i1", "oncePerRound", "s", "copy"), c1), true);

    // Through the index: renumbered (same instance) keeps it, extracted (instance gone) drops it.
    GemEventIndex.onInstancesLeft((ids) => GemEventLimiter.forgetInstances(ids));
    const slots = [slot("i1", marker("healed", "s", "oncePerRound"))];
    const ana = actor("Actor.ana", { sword: slots });
    GemEventIndex.bootstrap([ana.doc]);
    slots.unshift(slot("i0", null));
    GemEventIndex.refreshItem(ana.doc.items[0]);
    assert.equal(GemEventLimiter.size, 1);
    slots.splice(0, slots.length);
    GemEventIndex.refreshItem(ana.doc.items[0]);
    assert.equal(GemEventLimiter.size, 0);
    GemEventLimiter.reset();
  });

  test("without a GM each indexed actor runs on its own owner; ownership changes move it", () => {
    const users = [
      { id: "ana", isGM: false, active: true },
      { id: "bob", isGM: false, active: true },
      { id: "gm", isGM: true, active: false }
    ];
    game.users = Object.assign(users, { activeGM: null });
    const first = actor("Actor.a", { sword: [slot("i1", marker("healed"))] }, ["ana"]);
    const second = actor("Actor.b", { staff: [slot("i2", marker("healed"))] }, ["bob"]);
    GemEventIndex.bootstrap([first.doc, second.doc]);
    GemEventCoordinator.refreshAll();

    assert.equal(GemEventCoordinator.executorId(first.doc), "ana");
    assert.equal(GemEventCoordinator.executorId(second.doc), "bob");

    // Bob also becomes owner of A, and has the lower id after Ana leaves.
    first.doc.testUserPermission = (user, level) => level === "OWNER" && ["ana", "bob"].includes(user?.id);
    users[0].active = false;
    GemEventCoordinator.refreshActor(first.doc);
    assert.equal(GemEventCoordinator.executorId(first.doc), "bob");

    // A GM comes online: the GM runs everything.
    users[2].active = true;
    game.users.activeGM = users[2];
    GemEventCoordinator.refreshGm();
    assert.equal(GemEventCoordinator.executorId(second.doc), "gm");
    assert.equal(GemEventCoordinator.touchesOwnership({ ownership: { ana: 3 } }), true);
    assert.equal(GemEventCoordinator.touchesOwnership({ delta: { ownership: { ana: 3 } } }), true);
    assert.equal(GemEventCoordinator.touchesOwnership({ name: "x" }), false);
  });
});
