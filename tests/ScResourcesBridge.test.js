import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { ScResourcesBridge } from "../scripts/core/integrations/sc-resources/ScResourcesBridge.js";
import { consequenceKey, hash36 } from "../scripts/domain/gems/events/gemEventKeys.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

describe("ScResourcesBridge", () => {
  beforeEach(() => installFoundryStubs({}));
  afterEach(() => clearFoundryStubs());

  const withApi = (api, active = true) => game.modules.set("sc-resources", { active, api });

  test("without the module, or with it inactive, nothing is offered and everything is skipped", async () => {
    assert.deepEqual(ScResourcesBridge.capabilities(), { active: false, emit: false, resourceOps: [] });
    withApi({ events: { emit: () => ({}) } }, false);
    assert.equal(ScResourcesBridge.isActive(), false);
    assert.deepEqual(await ScResourcesBridge.emit("rage", {}, {}, { eventKey: "k", depth: 1 }), { ok: false, skipped: "needs-sc-resources" });
    assert.deepEqual(await ScResourcesBridge.changeResource({}, { resourceId: "a", operation: "add", amount: 1 }), { ok: false, skipped: "needs-sc-resources" });
    assert.deepEqual(ScResourcesBridge.causeOptions(1), {});
    assert.deepEqual(ScResourcesBridge.events(), []);
  });

  test("detection is by function: a partial API offers only what it has", async () => {
    withApi({ add() {}, subtract: "no", events: { list: () => [{ id: "rage", label: "Rage" }, { label: "no id" }] }, bases: { list: () => [{ id: "blood", name: "Blood" }] } });
    const caps = ScResourcesBridge.capabilities();
    assert.deepEqual(caps, { active: true, emit: false, resourceOps: ["add"] });
    assert.deepEqual(ScResourcesBridge.events(), [{ id: "rage", label: "Rage" }]);
    assert.deepEqual(ScResourcesBridge.resources(), [{ id: "blood", label: "Blood" }]);
    assert.deepEqual(await ScResourcesBridge.emit("rage", {}, {}, { eventKey: "k", depth: 1 }), { ok: false, skipped: "sc-resources-api-missing" });
    assert.deepEqual(await ScResourcesBridge.changeResource({}, { resourceId: "a", operation: "set", amount: 1 }), { ok: false, skipped: "sc-resources-api-missing" });
  });

  test("emit, resource changes and the cause carry the depth", async () => {
    const calls = [];
    withApi({
      events: { emit: async (...args) => { calls.push(["emit", ...args]); return { ok: true }; } },
      subtract: async (...args) => { calls.push(["subtract", ...args]); return { ok: false, reason: "missing" }; }
    });
    const actor = { uuid: "Actor.a" };
    assert.deepEqual(await ScResourcesBridge.emit("rage", actor, { amount: 3 }, { eventKey: "gs-x", depth: 1 }), { ok: true, result: { ok: true } });
    assert.equal((await ScResourcesBridge.changeResource(actor, { resourceId: "blood", operation: "subtract", amount: 2, operationId: "gs-y", depth: 1 })).ok, false);
    assert.deepEqual(calls, [
      ["emit", "rage", actor, { amount: 3 }, { eventKey: "gs-x", depth: 1 }],
      ["subtract", actor, "blood", 2, { cause: { depth: 1 }, reason: "sc-simple-sockets:gem-event", operationId: "gs-y" }]
    ]);
    assert.deepEqual(ScResourcesBridge.causeOptions(1), { "sc-resources": { cause: { depth: 1 } } });
    assert.equal(ScResourcesBridge.depthOf({ "sc-resources": { cause: { depth: 2 } } }), 2);
    assert.equal(ScResourcesBridge.depthOf({}), 0);
  });

  test("keys fit SC Resources' event key and operation id, stable per occurrence and distinct between occurrences", () => {
    const parts = { occurrence: "stampd", hostUuid: "Actor.hero.Item.staff", gemInstanceId: "instance-1", automationId: "auto1", consequenceId: "c1" };
    const key = consequenceKey(parts);
    assert.equal(key.length, 49);
    assert.match(key, /^[A-Za-z0-9_-]{1,64}$/);
    assert.match(key, /^[A-Za-z0-9_:-]{1,96}$/);
    assert.equal(consequenceKey({ ...parts }), key);
    // A duplicated host item (the same gem instance) is another run.
    for (const change of [{ occurrence: "stamph" }, { hostUuid: "Actor.hero.Item.copy" }, { gemInstanceId: "instance-2" }, { automationId: "auto2" }, { consequenceId: "c2" }]) {
      assert.notEqual(consequenceKey({ ...parts, ...change }), key, JSON.stringify(change));
    }
    assert.equal(hash36("", 10).length, 10);
  });
});
