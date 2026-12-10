import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { GemEventScriptTrust } from "../scripts/core/services/GemEventScriptTrust.js";
import { GemInlineMacro } from "../scripts/core/services/GemInlineMacro.js";
import { GemConsequenceModel } from "../scripts/domain/gems/events/GemConsequenceModel.js";
import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const MODULE = Constants.MODULE_ID;
const MODE = `${MODULE}.gemEventScriptMode`;
const LIST = `${MODULE}.gemEventApprovedScripts`;

describe("GemEventScriptTrust", () => {
  let store;
  beforeEach(() => {
    ({ settingsStore: store } = installFoundryStubs({ isGM: true, settings: { [MODE]: "approved", [LIST]: [] } }));
    game.release = { generation: 14 };
    game.users = { activeGM: game.user };
  });
  afterEach(() => clearFoundryStubs());

  test("a world that never set it: approvals on, none given; nothing runs until a GM approves", () => {
    clearFoundryStubs();
    installFoundryStubs({ isGM: true });
    assert.equal(GemEventScriptTrust.mode(), "approved");
    // Registered, never written: no setting document yet, so the defaults.
    game.settings.settings.set(MODE, { key: MODE });
    game.settings.settings.set(LIST, { key: LIST });
    assert.equal(GemEventScriptTrust.mode(), "approved");
    assert.equal(GemEventScriptTrust.blocked("x()"), "script-unapproved");
    assert.equal(GemEventScriptTrust.state("x()"), "unapproved");
    // An empty text runs nothing, so it needs no approval.
    assert.equal(GemEventScriptTrust.blocked("  "), null);
  });

  test("the mode decides: exact approved text, all, or none; an unknown mode reads as approved", () => {
    store.set(LIST, ["a()", 7]);
    assert.deepEqual(["a()", " a() ", "a();", "b()"].map((text) => GemEventScriptTrust.blocked(text)),
      [null, null, "script-unapproved", "script-unapproved"]);
    store.set(MODE, "all");
    assert.equal(GemEventScriptTrust.blocked("b()"), null);
    assert.equal(GemEventScriptTrust.state("b()"), "approved");
    store.set(MODE, "off");
    assert.equal(GemEventScriptTrust.blocked("a()"), "script-disabled");
    assert.equal(GemEventScriptTrust.state("a()"), "script-disabled");
    store.set(MODE, "sometimes");
    assert.equal(GemEventScriptTrust.mode(), "approved");
    assert.equal(GemEventScriptTrust.blocked("b()"), "script-unapproved");
  });

  test("only a GM approves; the active GM stores the trimmed text once, keeping the rest", async () => {
    assert.equal(GemEventScriptTrust.canApprove({ isGM: false, can: () => true }), false);
    assert.equal(GemEventScriptTrust.canApprove(null), false);
    store.set(LIST, ["old()"]);
    assert.equal(await GemEventScriptTrust.approve("  new()  "), true);
    assert.equal(await GemEventScriptTrust.approve("new()"), true);
    assert.deepEqual(store.get(LIST), ["old()", "new()"]);
    assert.equal(await GemEventScriptTrust.approve("x".repeat(GemConsequenceModel.MAX_SCRIPT_LENGTH + 1)), false);
    game.user.isGM = false;
    assert.equal(await GemEventScriptTrust.approve("player()"), false);
    assert.deepEqual(store.get(LIST), ["old()", "new()"]);
  });

  test("approvals asked at once are all kept, and the list keeps the newest within its limit", async () => {
    // A settings write that resolves later, as the server's does: one write at a time keeps every text.
    const set = game.settings.set;
    game.settings.set = async (...args) => {
      const stored = [...(store.get(LIST) ?? [])];
      await new Promise((resolve) => setTimeout(resolve, 1));
      store.set(LIST, stored);
      return set(...args);
    };
    const results = await Promise.all(["a()", "b()", "c()"].map((text) => GemEventScriptTrust.approve(text)));
    assert.deepEqual(results, [true, true, true]);
    assert.deepEqual(store.get(LIST), ["a()", "b()", "c()"]);
    store.set(LIST, Array.from({ length: GemEventScriptTrust.LIMIT }, (_, index) => `s${index}()`));
    assert.equal(await GemEventScriptTrust.approve("last()"), true);
    const list = store.get(LIST);
    assert.equal(list.length, GemEventScriptTrust.LIMIT);
    assert.deepEqual([list[0], list.at(-1)], ["s1()", "last()"]);
  });

  test("another GM asks the active GM through the module's query; on v13 it writes the list itself", async () => {
    const queries = [];
    const writer = { id: "gm-1", isGM: true, query: async (name, payload) => { queries.push([name, payload]); return { ok: true, approved: true }; } };
    game.users = { activeGM: writer };
    assert.equal(await GemEventScriptTrust.approve(" q() "), true);
    assert.deepEqual(queries, [[GemEventScriptTrust.QUERY, { scripts: ["q()"] }]]);
    assert.deepEqual(store.get(LIST), [], "the asking client does not write");
    writer.query = async () => ({ ok: false, reason: "permission" });
    assert.equal(await GemEventScriptTrust.approve("r()"), false);
    writer.query = async () => ({ ok: true, approved: false });
    assert.equal(await GemEventScriptTrust.approve("r()"), false);
    writer.query = async () => { throw new Error("timeout"); };
    assert.equal(await GemEventScriptTrust.approve("r()"), false);

    game.release = { generation: 13 };
    assert.equal(await GemEventScriptTrust.approve("v13()"), true);
    assert.deepEqual(store.get(LIST), ["v13()"]);
  });

  test("the query's sender authorizes, never the payload; only valid texts are stored", async () => {
    const gm = { isGM: true };
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: ["a()"] }, { user: { isGM: false } }), { ok: false, reason: "permission" });
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: ["a()"], isGM: true }, {}), { ok: false, reason: "permission" });
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: ["a()", 3] }, { user: gm }), { ok: false, reason: "invalid-request" });
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: [] }, { user: gm }), { ok: false, reason: "invalid-request" });
    const tooLong = "x".repeat(GemConsequenceModel.MAX_SCRIPT_LENGTH + 1);
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: ["a()", tooLong] }, { user: gm }), { ok: false, reason: "invalid-request" });
    assert.deepEqual(store.get(LIST), []);
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: [" a() ", "b()"] }, { user: gm }), { ok: true, approved: true });
    assert.deepEqual(store.get(LIST), ["a()", "b()"]);
    // A text already stored is not written again, nor moved.
    assert.deepEqual(await GemEventScriptTrust.handleQuery({ scripts: ["a()"] }, { user: gm }), { ok: true, approved: true });
    assert.deepEqual(store.get(LIST), ["a()", "b()"]);
  });

  test("only a GM's write counts: a role given 'Modify configuration settings' cannot approve or turn scripts on", async () => {
    const gm = game.user;
    const player = { id: "player", isGM: false };
    game.users = { activeGM: gm, get: (id) => ({ [gm.id]: gm, player })[id] };
    const asPlayer = async (key, value) => {
      game.user = player;
      try { await game.settings.set(MODULE, key, value); } finally { game.user = gm; }
    };
    await GemEventScriptTrust.approve("gm()");
    assert.equal(GemEventScriptTrust.blocked("gm()"), null);
    // The player writes the list straight to the world setting, as Foundry allows that role.
    await asPlayer("gemEventApprovedScripts", ["gm()", "evil()"]);
    assert.equal(GemEventScriptTrust.blocked("evil()"), "script-unapproved");
    assert.equal(GemEventScriptTrust.blocked("gm()"), "script-unapproved", "the whole list a player wrote is ignored");
    // The player turns every script on: read as off, so not even an approved text runs.
    await asPlayer("gemEventScriptMode", "all");
    assert.equal(GemEventScriptTrust.mode(), "off");
    assert.equal(GemEventScriptTrust.blocked("evil()"), "script-disabled");
    // A GM's next write is trusted again; the GM's approval keeps nothing the player added.
    await game.settings.set(MODULE, "gemEventScriptMode", "approved");
    assert.equal(await GemEventScriptTrust.approve("gm()"), true);
    assert.deepEqual(store.get(LIST), ["gm()"]);
    assert.equal(GemEventScriptTrust.blocked("gm()"), null);
    // A writer that no longer exists is not a GM.
    game.users.get = () => undefined;
    game.user = { id: "someone-else", isGM: true };
    assert.equal(GemEventScriptTrust.mode(), "off");
    assert.equal(GemEventScriptTrust.isApproved("gm()"), false);
  });

  test("a GM takes back a value a player stored, even the same one: Foundry keeps the last writer of an unchanged write", async () => {
    const gm = game.user;
    const player = { id: "player", isGM: false };
    game.users = { activeGM: gm, get: (id) => ({ [gm.id]: gm, player })[id] };
    const asPlayer = async (key, value) => {
      game.user = player;
      try { await game.settings.set(MODULE, key, value); } finally { game.user = gm; }
    };
    const writes = [];
    const set = game.settings.set;
    game.settings.set = async (...args) => { writes.push(args.slice(1, 3)); return set(...args); };

    await asPlayer("gemEventScriptMode", "all");
    writes.length = 0;
    // Writing the same value again changes nothing in Foundry: still the player's.
    await game.settings.set(MODULE, "gemEventScriptMode", "all");
    assert.equal(GemEventScriptTrust.mode(), "off");
    writes.length = 0;
    assert.equal(await ModuleSettings.setGemEventScriptMode("all"), true);
    assert.equal(GemEventScriptTrust.mode(), "all");
    // Through the strictest value first: never looser than either.
    assert.deepEqual(writes, [["gemEventScriptMode", "off"], ["gemEventScriptMode", "all"]]);
    // Already the GM's: nothing to write.
    writes.length = 0;
    assert.equal(await ModuleSettings.setGemEventScriptMode("all"), true);
    assert.deepEqual(writes, []);
    // A different value is one plain write.
    assert.equal(await ModuleSettings.setGemEventScriptMode("approved"), true);
    assert.deepEqual(writes, [["gemEventScriptMode", "approved"]]);
    assert.equal(await ModuleSettings.setGemEventScriptMode("sometimes"), false);
    assert.deepEqual(writes, [["gemEventScriptMode", "approved"]], "an unknown mode is not written");
    // A player's call writes nothing.
    writes.length = 0;
    game.user = player;
    assert.equal(await ModuleSettings.setGemEventScriptMode("all"), false);
    game.user = gm;
    assert.deepEqual(writes, []);

    // The list: the GM approves exactly the text a player stored.
    await asPlayer("gemEventApprovedScripts", ["x()"]);
    assert.equal(GemEventScriptTrust.blocked("x()"), "script-unapproved");
    writes.length = 0;
    assert.equal(await GemEventScriptTrust.approve("x()"), true);
    assert.equal(GemEventScriptTrust.blocked("x()"), null);
    assert.deepEqual(writes, [["gemEventApprovedScripts", []], ["gemEventApprovedScripts", ["x()"]]]);
  });

  test("deleting the mode, which that role may also do, does not turn approved scripts back on", async () => {
    clearFoundryStubs();
    ({ settingsStore: store } = installFoundryStubs({ isGM: true }));
    game.release = { generation: 14 };
    game.users = { activeGM: game.user };
    game.settings.settings.set(MODE, { key: MODE });
    game.settings.settings.set(LIST, { key: LIST });
    const world = game.settings.storage.get("world");
    // A GM's first approval stores the mode with the list.
    assert.equal(await GemEventScriptTrust.approve("a()"), true);
    assert.ok(world.getSetting(MODE));
    assert.equal(GemEventScriptTrust.blocked("a()"), null);
    await game.settings.set(MODULE, "gemEventScriptMode", "off");
    await world.getSetting(MODE).delete();
    assert.equal(GemEventScriptTrust.mode(), "off");
    assert.equal(GemEventScriptTrust.blocked("a()"), "script-disabled");
    // Deleting both leaves a world with no approval: nothing runs either.
    await world.getSetting(LIST).delete();
    assert.equal(GemEventScriptTrust.mode(), "approved");
    assert.equal(GemEventScriptTrust.blocked("a()"), "script-unapproved");
    // The GM sets the mode back: one write, its own.
    assert.equal(await ModuleSettings.setGemEventScriptMode("all"), true);

    // A GM who turns scripts off before approving any: the mode is stored with an empty list,
    // so deleting the mode alone still reads as off, and a routine save approves nothing.
    await world.getSetting(MODE).delete();
    await world.getSetting(LIST).delete();
    assert.equal(await ModuleSettings.setGemEventScriptMode("off"), true);
    assert.deepEqual(store.get(LIST), []);
    await world.getSetting(MODE).delete();
    assert.equal(GemEventScriptTrust.mode(), "off");
  });

  test("the editor's variables: what a gem macro reads, by name", () => {
    assert.deepEqual(GemInlineMacro.variables.map((entry) => entry.name), ["actor", "token", "speaker", "character", "gemEvent", "scope"]);
    assert.ok(GemInlineMacro.variables.every((entry) => entry.kind && entry.description && Object.isFrozen(entry)));
  });
});
