import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { ItemResolver } from "../scripts/core/ItemResolver.js";
import { SocketSlot } from "../scripts/core/model/SocketSlot.js";
import { SocketStore } from "../scripts/core/SocketStore.js";
import { SocketService } from "../scripts/core/services/SocketService.js";
import { InventoryService } from "../scripts/core/services/InventoryService.js";
import { EffectService } from "../scripts/core/services/EffectService.js";
import { GemEventDecisionService } from "../scripts/core/services/GemEventDecisionService.js";
import { GemEventEditorService } from "../scripts/core/services/GemEventEditorService.js";
import { GemEventInstanceService } from "../scripts/core/services/GemEventInstanceService.js";
import { GemEventPlanner } from "../scripts/core/services/GemEventPlanner.js";
import { GemEventPromptService } from "../scripts/core/services/GemEventPromptService.js";
import { GemEventRestService } from "../scripts/core/services/GemEventRestService.js";
import { GemEventIndex } from "../scripts/core/services/GemEventIndex.js";
import { GemEventCoordinator } from "../scripts/core/services/GemEventCoordinator.js";
import { GemEventHitPointSource } from "../scripts/core/services/GemEventHitPointSource.js";
import { GemEventTemporaryService } from "../scripts/core/services/GemEventTemporaryService.js";
import { GemEventTurnSource } from "../scripts/core/services/GemEventTurnSource.js";
import { GemRecoveryService } from "../scripts/core/services/GemRecoveryService.js";
import { GemEventSequencer } from "../scripts/core/support/GemEventSequencer.js";
import { GemEventLimiter } from "../scripts/core/support/GemEventLimiter.js";
import { HostOperationQueue } from "../scripts/core/support/HostOperationQueue.js";
import { resetNotedRests, restCounts, restGeneration } from "../scripts/domain/gems/events/gemEventRests.js";
import { GemChoicePrompt } from "../scripts/core/ui/GemChoicePrompt.js";
import { GemAutomationRunner } from "../scripts/core/services/GemAutomationRunner.js";
import { GemEventChain } from "../scripts/core/support/GemEventChain.js";
import { GemActivityConsequence } from "../scripts/core/services/GemActivityConsequence.js";
import { GemConsequenceModel } from "../scripts/domain/gems/events/GemConsequenceModel.js";
import { GemEventSchema } from "../scripts/domain/gems/events/GemEventSchema.js";
import { GemEventViewModelBuilder } from "../scripts/domain/gems/events/GemEventViewModelBuilder.js";
import { createCombatClass } from "./support/dnd5eCombat.js";
import { clearFoundryStubs, deepClone, installFoundryStubs, TestCollection } from "./support/foundryStubs.js";
import { applyPatch, createTestActor, createTestItem } from "./support/testDocuments.js";
import { Compatibility } from "../scripts/core/support/Compatibility.js";
import { projectPermanent } from "../scripts/domain/gems/events/gemEventGrants.js";

const MODULE = Constants.MODULE_ID;

/** The world's gem script mode and approvals (GemEventScriptTrust). */
const scriptSettings = async (mode = "approved", approved = []) => {
  await game.settings.set(MODULE, "gemEventScriptMode", mode);
  await game.settings.set(MODULE, "gemEventApprovedScripts", approved);
};

const option = (id, type, refId, label = "") => ({ id, ref: { type, id: refId }, label });
/** Ward of Fire (a), Ward of Frost (b) or the Bolt attack (c): pick one. */
const grantStep = (extra = {}) => ({
  id: "grant",
  kind: "grant",
  question: "Choose a ward",
  options: [option("a", "effect", "fire"), option("b", "effect", "frost"), option("c", "activity", "bolt")],
  count: 1,
  mode: "player",
  permanence: "untilExtracted",
  ...extra
});
const insertedChat = { id: "chat-in", kind: "chatMessage", text: "{gem} grants {granted}.", visibility: "everyone" };
const extractedChat = { id: "chat-out", kind: "chatMessage", text: "{gem} takes back {granted}.", visibility: "everyone" };

const wardEvents = (insertedExtra = {}, grantExtra = {}) => ({
  inserted: { steps: [grantStep(grantExtra), insertedChat], ...insertedExtra },
  extracted: { steps: [extractedChat] }
});

/**
 * Test fixtures are written compactly, by event: `{ inserted, extracted,
 * socketed: { subEvents } }` with `{ kind, text }` steps. This builds the
 * stored CR-6 format from them (`{ version: 2, automations }`), in the order
 * Inserted, the socketed automations, Extracted. The product reads only the
 * CR-6 format (no converter); this is a fixture helper.
 */
function automations(events) {
  if (!events || events.version === 2) return events;
  const consequence = ({ kind, text, ...rest }) => (kind === "chatMessage"
    ? { ...rest, type: "message", value: text ?? "" }
    : { ...rest, type: kind });
  const list = [];
  const add = (id, event, data) => {
    if (!data) return;
    const { steps = [], subEvents: _subEvents, ...fields } = data;
    list.push(Object.fromEntries(Object.entries({ ...fields, id, event, consequences: steps.map(consequence) })
      .filter(([, value]) => value !== undefined)));
  };
  add("inserted", "inserted", events.inserted);
  for (const subEvent of events.socketed?.subEvents ?? []) add(subEvent.id, subEvent.event, subEvent);
  add("extracted", "extracted", events.extracted);
  return { version: 2, automations: list };
}

let chat;
let documents;
let prompts;
let promptAnswer;
let toasts;
let registeredCopies = 0;

/** A gem whose source, activities and effects line up the way Foundry's do. Glow and Mend are outside the pool. */
function createGem(actor, { id = "gem-1", name = "Ward Stone", events, quantity = 1, flags = {}, activities = null } = {}) {
  const source = {
    name,
    img: "ward.webp",
    type: "loot",
    system: {
      quantity,
      type: { value: "gem" },
      activities: activities ?? {
        bolt: { _id: "bolt", type: "attack", name: "Bolt", img: "bolt.webp" },
        mend: { _id: "mend", type: "heal", name: "Mend" }
      }
    },
    effects: [{ _id: "fire", name: "Ward of Fire" }, { _id: "frost", name: "Ward of Frost" }, { _id: "glow", name: "Glow" }],
    flags: { ...flags, ...(events ? { [MODULE]: { ...(flags[MODULE] ?? {}), [Constants.FLAG_GEM_EVENTS]: automations(events) } } : {}) }
  };
  const gem = createTestItem({
    id, name, img: source.img, type: "loot", actor, parent: actor,
    uuid: `Actor.${actor.id}.Item.${id}`,
    system: deepClone(source.system),
    flags: deepClone(source.flags),
    effects: source.effects.map((effect) => ({ id: effect._id, name: effect.name }))
  });
  gem.system.activities = {
    contents: Object.values(source.system.activities).map((activity) => ({ id: activity._id, toObject: () => deepClone(activity) }))
  };
  Object.defineProperty(gem, "_source", {
    configurable: true,
    get: () => ({ ...deepClone(source), flags: deepClone(gem.flags), system: { ...deepClone(source.system), quantity: gem.system.quantity } })
  });
  gem.toObject = () => ({ _id: gem.id, ...gem._source });
  actor.items.set(gem.id, gem);
  documents.set(gem.uuid, gem);
  return gem;
}

function createHost({ equipped = true, slots = [SocketSlot.makeDefault()], owner = true, id = "actor-1" } = {}) {
  const actor = createTestActor({
    id,
    name: "Ana's hero",
    items: [{ id: "host-1", name: "Staff", type: "weapon", system: { activities: {}, equipped }, flags: { [MODULE]: { sockets: slots } } }]
  });
  actor.testUserPermission = (user) => owner && user?.id === "player";
  const hostItem = actor.items.get("host-1");
  hostItem.uuid = `Actor.${id}.Item.host-1`;
  documents.set(hostItem.uuid, hostItem);
  hostItem.updateEmbeddedDocuments = async (_type, updates) => {
    for (const { _id, ...patch } of updates) applyPatch(hostItem.effects.contents.find((effect) => effect.id === _id), patch);
    return updates;
  };
  return { actor, hostItem };
}

const slotOf = (hostItem, index = 0) => hostItem.flags[MODULE].sockets[index];
const grantKeysOf = (hostItem) => slotOf(hostItem)._gemEvents.inserted.grant.keys;
const activityBySource = (hostItem, sourceId) => Object.values(hostItem.system.activities)
  .find((activity) => activity.flags[MODULE].sourceGem.sourceId === sourceId);
const sourceIds = (list) => list.map((document) => document.flags[MODULE].sourceGem.sourceId).sort();
const hostEffects = (hostItem) => sourceIds(hostItem.effects.contents);
const hostActivities = (hostItem) => sourceIds(Object.values(hostItem.system.activities));
const named = (actor, name) => Array.from(actor.items.values()).filter((item) => item.name === name);

/** Foundry v14's deletion operator (`_del`), as tests install it. */
const FOUNDRY_DELETE = Object.freeze({ deletion: true });

/**
 * Item updates applied the way Foundry applies them, unlike the shared stub
 * (which replaces each written path): an object merges into the stored one,
 * keeping keys it does not name; `-=key` (v13) and `_del` (v14) delete.
 */
function mergeItemUpdatesLikeFoundry(actor) {
  const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const assign = (parent, key, value) => {
    if (key.startsWith("-=")) return void delete parent[key.slice(2)];
    if (value === FOUNDRY_DELETE) return void delete parent[key];
    if (!plain(value)) return void (parent[key] = deepClone(value));
    if (!plain(parent[key])) parent[key] = {};
    for (const [child, childValue] of Object.entries(value)) assign(parent[key], child, childValue);
  };
  actor.updateEmbeddedDocuments = async (documentName, updates) => {
    if (documentName !== "Item") return [];
    return updates.map(({ _id, ...patch }) => {
      const item = actor.items.get(_id);
      for (const [path, value] of Object.entries(patch)) {
        const parts = path.split(".");
        const last = parts.pop();
        const parent = parts.reduce((node, part) => (plain(node[part]) ? node[part] : (node[part] = {})), item);
        assign(parent, last, value);
      }
      return item;
    });
  };
}

class Activity {
  static availableForItem() { return true; }
  constructor(data) { this.data = { ...data, _id: data._id ?? `copy-${Math.random().toString(36).slice(2, 8)}` }; }
  _preCreate() {}
  toObject() { return deepClone(this.data); }
}

function install({ isGM = true, userId = isGM ? "gm" : "player", settings = {} } = {}) {
  installFoundryStubs({
    isGM,
    user: { id: userId, name: isGM ? "GM" : "Ana", isGM, active: true, hasRole: (role) => isGM || Number(role) <= 1 },
    settings: {
      [`${MODULE}.maxSockets`]: 6,
      [`${MODULE}.deleteGemOnRemoval`]: false,
      [`${MODULE}.socketableItemTypes`]: ["weapon", "equipment"],
      [`${MODULE}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"],
      [`${MODULE}.concealUnidentifiedGems`]: true,
      ...settings
    }
  });
  globalThis.CONST.USER_ROLES = { NONE: 0, PLAYER: 1, TRUSTED: 2, ASSISTANT: 3, GAMEMASTER: 4 };
  CONFIG.DND5E = { activityTypes: { attack: { documentClass: Activity }, heal: { documentClass: class extends Activity { static metadata = { img: "heal.svg" } } } } };
  CONFIG.Dice = { randomUniform: () => 0.99 };

  const users = [game.user];
  if (game.user.id !== "player") users.push({ id: "player", name: "Ana", isGM: false, active: true });
  if (game.user.id !== "gm") users.push({ id: "gm", name: "GM", isGM: true, active: true });
  game.users = Object.assign(users, {
    get: (id) => users.find((user) => user.id === id) ?? null,
    activeGM: users.find((user) => user.isGM && user.active) ?? null
  });

  chat = [];
  documents = new Map();
  globalThis.fromUuid = async (uuid) => documents.get(uuid) ?? null;
  prompts = [];
  toasts = [];
  promptAnswer = ["b"];
  globalThis.ChatMessage = {
    create: async (data) => { chat.push(data); return data; },
    getSpeaker: () => ({}),
    getWhisperRecipients: () => users.filter((user) => user.isGM)
  };
  ui.notifications = { info: (text) => toasts.push(["info", text]), warn: (text) => toasts.push(["warn", text]) };
  GemChoicePrompt.ask = async (request) => {
    prompts.push(request);
    return promptAnswer ? { keys: promptAnswer } : null;
  };
}

function cleanup(originalAsk) {
  GemChoicePrompt.ask = originalAsk;
  delete globalThis.ChatMessage;
  delete globalThis.fromUuid;
  delete globalThis.fromUuidSync;
  clearFoundryStubs();
}

describe("gem event grants in the socket workflow", () => {
  let originalAsk;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
  });
  afterEach(() => cleanup(originalAsk));

  test("a gem without events is socketed as before: everything transferred, no state, no prompt, no message", async () => {
    const { actor, hostItem } = createHost();
    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor))).success, true);

    assert.equal(Object.hasOwn(slotOf(hostItem), "_gemEvents"), false);
    assert.equal(Object.hasOwn(slotOf(hostItem), "_gemEventsOn"), false);
    assert.deepEqual(prompts, []);
    assert.deepEqual(chat, []);
    assert.deepEqual(hostEffects(hostItem), ["fire", "frost", "glow"]);
    assert.deepEqual(hostActivities(hostItem), ["bolt", "mend"]);
  });

  test("a gem without events stops at its flags: no documents read, no plan, no prompt", async () => {
    const touched = [];
    const bare = new Proxy({ _source: { flags: { core: {} } } }, {
      get(target, key) {
        if (key in target) return target[key];
        touched.push(String(key));
        throw new Error(`read ${String(key)}`);
      }
    });
    assert.equal(GemEventPlanner.concernsInsertion(bare, SocketSlot.makeDefault()), false);
    assert.deepEqual(touched, []);

    const plan = GemEventPlanner.planInsertion;
    let planned = 0;
    GemEventPlanner.planInsertion = async (...args) => { planned += 1; return plan.apply(GemEventPlanner, args); };
    try {
      const { actor, hostItem } = createHost();
      assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor))).success, true);
      assert.equal((await SocketService.removeGem(hostItem, 0)).success, true);
    } finally {
      GemEventPlanner.planInsertion = plan;
    }
    assert.equal(planned, 0);
    assert.deepEqual(prompts, []);
  });

  test("only the picked option is granted; the rest of the pool stays out, outside the pool is as today", async () => {
    const { actor, hostItem } = createHost();
    const result = await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }), { gemEventChoices: { inserted: ["b"] } });

    assert.equal(result.success, true);
    assert.deepEqual(prompts, []);
    assert.deepEqual(hostEffects(hostItem), ["frost", "glow"]);
    assert.deepEqual(hostActivities(hostItem), ["mend"]);
    assert.deepEqual(slotOf(hostItem)._gemEvents.inserted.grant, {
      stepId: "grant", keys: ["b"], refs: [{ type: "effect", id: "frost" }], names: ["Ward of Frost"], mode: "player",
      userId: "gm", rolled: false, permanent: false, unavailable: []
    });
    assert.deepEqual(chat.map((message) => [message.content, message.whisper]), [["Ward Stone grants Ward of Frost.", []]]);
  });

  test("the owner picks in the prompt; the prompt gets N and the options; cancelling inserts nothing", async () => {
    install({ isGM: false });
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents() });

    promptAnswer = null;
    assert.equal((await SocketService.addGem(hostItem, 0, gem)).reason, "gem-event-cancelled");
    assert.equal(prompts[0].count, 1);
    assert.equal(prompts[0].mode, "insert");
    assert.deepEqual(prompts[0].options.map((entry) => [entry.key, entry.label, entry.kind, entry.unavailable]), [
      ["a", "Ward of Fire", "effect", null], ["b", "Ward of Frost", "effect", null], ["c", "Bolt", "activity", null]
    ]);
    assert.equal(actor.items.has(gem.id), true);
    assert.equal(slotOf(hostItem).gem, null);

    promptAnswer = ["c"];
    assert.equal((await SocketService.addGem(hostItem, 0, gem)).success, true);
    assert.deepEqual(hostActivities(hostItem), ["bolt", "mend"]);
    assert.deepEqual(hostEffects(hostItem), ["glow"]);
    assert.equal(slotOf(hostItem)._gemEvents.inserted.grant.userId, "player");
  });

  test("the prompt is told whether the grant is permanent, so it does not say the pick ends at extraction", async () => {
    install({ isGM: false });
    promptAnswer = null;
    for (const [permanence, permanent] of [["permanent", true], ["untilExtracted", false]]) {
      prompts.length = 0;
      const { actor, hostItem } = createHost();
      await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents({}, { permanence }) }));
      assert.equal(prompts[0].mode, "insert");
      assert.equal(prompts[0].permanent, permanent, permanence);
    }
  });

  test("N options out of N are granted without asking; a random grant draws without a prompt", async () => {
    const all = createHost();
    await SocketService.addGem(all.hostItem, 0, createGem(all.actor, { events: wardEvents({}, { count: 3 }) }));
    assert.deepEqual(prompts, []);
    assert.deepEqual(hostEffects(all.hostItem), ["fire", "frost", "glow"]);
    assert.deepEqual(hostActivities(all.hostItem), ["bolt", "mend"]);

    const drawn = createHost({ id: "actor-2" });
    await SocketService.addGem(drawn.hostItem, 0, createGem(drawn.actor, { id: "g2", events: wardEvents({}, { mode: "random", count: 2 }) }));
    assert.deepEqual(prompts, []);
    const grant = slotOf(drawn.hostItem)._gemEvents.inserted.grant;
    assert.equal(grant.rolled, true);
    assert.equal(grant.keys.length, 2);
    assert.equal(new Set(grant.keys).size, 2);
  });

  test("an answer given in advance never replaces a random draw", async () => {
    let draws = 0;
    CONFIG.Dice.randomUniform = () => { draws += 1; return 0.99; };
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents({}, { mode: "random" }) });

    assert.equal((await SocketService.addGem(hostItem, 0, gem, { gemEventChoices: { inserted: ["b"] } })).success, true);

    assert.ok(draws > 0);
    const grant = slotOf(hostItem)._gemEvents.inserted.grant;
    assert.equal(grant.rolled, true);
    assert.equal(grant.mode, "random");
    assert.equal(grant.userId, null);
    assert.deepEqual(grant.keys, ["a"]);
  });

  test("with fewer than N options able to take effect here, nothing from the pool is granted", async () => {
    install({ isGM: false });
    // Bolt is an attack this host does not accept.
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { static availableForItem() { return false; } };
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents({}, { count: 2, options: [option("a", "effect", "fire"), option("c", "activity", "bolt")] }) });

    assert.equal((await SocketService.addGem(hostItem, 0, gem)).success, true);
    assert.deepEqual(prompts, []);
    assert.equal(slotOf(hostItem)._gemEvents.inserted.outcome, "skipped-unavailable");
    assert.deepEqual(hostEffects(hostItem), ["frost", "glow"]);
    assert.deepEqual(hostActivities(hostItem), ["mend"]);
    assert.match(toasts.at(-1)[1], /nothing was granted/);
    assert.equal(chat.at(-1).whisper.length, 1);
  });

  test("an incompatible option is shown unavailable in the prompt and cannot be answered", async () => {
    install({ isGM: false });
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { static availableForItem() { return false; } };
    const { actor, hostItem } = createHost();
    promptAnswer = ["c"];
    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }))).reason, "gem-event-cancelled");
    assert.deepEqual(prompts[0].options.find((entry) => entry.key === "c").unavailable, { reason: "Not available on this item" });
  });

  test("a permanent pick is recorded in the gem: rejected documents move to the reserve and the next host does not ask", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents({}, { permanence: "permanent" }) });
    await SocketService.addGem(hostItem, 0, gem, { gemEventChoices: { inserted: ["b"] } });

    const snapshot = ItemResolver.expandSnapshot(slotOf(hostItem)._gemData);
    assert.deepEqual(snapshot.effects.map((effect) => effect._id).sort(), ["frost", "glow"]);
    assert.deepEqual(Object.keys(snapshot.system.activities), ["mend"]);
    const fixed = snapshot.flags[MODULE].gemEventsFixed;
    assert.deepEqual(fixed.granted, [{ type: "effect", id: "frost" }]);
    assert.deepEqual(fixed.pool.map((ref) => ref.id), ["fire", "frost", "bolt"]);
    assert.deepEqual(fixed.reserve.effects.map((effect) => effect._id), ["fire"]);
    assert.deepEqual(Object.keys(fixed.reserve.activities), ["bolt"]);

    await SocketService.removeGem(hostItem, 0);
    const [returned] = named(actor, "Ward Stone");
    assert.equal(GemEventSchema.readFixed(returned.toObject()).granted[0].id, "frost");

    // Another host and a gem carrying that decision: no prompt, the same grant.
    const other = createHost({ id: "actor-2" });
    prompts.length = 0;
    const regem = createGem(other.actor, {
      id: "regem",
      events: wardEvents({}, { permanence: "permanent" }),
      flags: { [MODULE]: { gemEventsFixed: fixed } }
    });
    await SocketService.addGem(other.hostItem, 0, regem);
    assert.deepEqual(prompts, []);
    assert.deepEqual(hostEffects(other.hostItem), ["frost", "glow"]);
    assert.deepEqual(hostActivities(other.hostItem), ["mend"]);
  });

  for (const [form, glowReference] of [
    ["by embedded id", { _id: "glow" }],
    // dnd5e 6: a profile id and the absolute UUID of the gem's own effect; the gem gets another UUID when it goes back.
    ["by the gem's absolute UUID", { _id: "profile", uuid: "Actor.actor-1.Item.gem-1.ActiveEffect.glow" }]
  ]) test(`an effect a rejected activity applies (${form}) stays an activity effect when the decided gem is socketed again`, async () => {
    // Bolt applies Glow: Glow is copied unapplied, never as a passive bonus.
    // Bolt also names an effect of another item, which keeps its UUID.
    const external = { _id: "other", uuid: "Item.elsewhere.ActiveEffect.glow" };
    const linked = {
      bolt: { _id: "bolt", type: "attack", name: "Bolt", img: "bolt.webp", effects: [glowReference, external] },
      mend: { _id: "mend", type: "heal", name: "Mend" }
    };
    const transferOf = (host, sourceId) => {
      const created = [];
      const create = host.hostItem.createEmbeddedDocuments.bind(host.hostItem);
      host.hostItem.createEmbeddedDocuments = async (type, payloads, ...rest) => {
        created.push(...payloads);
        return create(type, payloads, ...rest);
      };
      return () => created.find((effect) => effect.flags[MODULE].sourceGem.sourceId === sourceId)?.transfer;
    };
    const first = createHost();
    const firstGlow = transferOf(first, "glow");
    const gem = createGem(first.actor, { events: wardEvents({}, { permanence: "permanent" }), activities: linked });
    assert.equal((await SocketService.addGem(first.hostItem, 0, gem, { gemEventChoices: { inserted: ["a"] } })).success, true);
    assert.equal(firstGlow(), false);
    assert.equal((await SocketService.removeGem(first.hostItem, 0)).success, true);

    // The gem as it came back: Bolt (rejected) in the reserve, out of its activities.
    const [returned] = named(first.actor, "Ward Stone");
    const source = returned.toObject();
    assert.deepEqual(Object.keys(source.system.activities), ["mend"]);
    const reserved = GemEventSchema.readFixed(source).reserve.activities;
    assert.deepEqual(Object.keys(reserved), ["bolt"]);
    assert.deepEqual(reserved.bolt.effects, [{ _id: "glow" }, external]);

    const second = createHost({ id: "actor-2" });
    const secondGlow = transferOf(second, "glow");
    const regem = createGem(second.actor, { id: "regem", activities: source.system.activities, flags: source.flags });
    assert.equal((await SocketService.addGem(second.hostItem, 0, regem)).success, true);
    assert.equal(secondGlow(), false);
    // Nor is Glow a passive effect of the decided gem (grant options and the editor read this).
    assert.deepEqual(GemEventSchema.passiveEffects(regem).map((effect) => effect.id), ["fire", "frost"]);
  });

  test("an effect the chosen activity applies by the gem's absolute UUID stays an activity effect when the decided gem is socketed again", async () => {
    // dnd5e 6: Bolt (the pick, kept on the gem) names Glow by the original gem's UUID, and an external effect.
    const external = { _id: "other", uuid: "Item.elsewhere.ActiveEffect.glow" };
    const linked = {
      bolt: { _id: "bolt", type: "attack", name: "Bolt", img: "bolt.webp", effects: [{ _id: "profile", uuid: "Actor.actor-1.Item.gem-1.ActiveEffect.glow" }, external] },
      mend: { _id: "mend", type: "heal", name: "Mend" }
    };
    const glowTransfer = (host) => {
      const created = [];
      const create = host.hostItem.createEmbeddedDocuments.bind(host.hostItem);
      host.hostItem.createEmbeddedDocuments = async (type, payloads, ...rest) => {
        created.push(...payloads);
        return create(type, payloads, ...rest);
      };
      return () => created.find((effect) => effect.flags[MODULE].sourceGem.sourceId === "glow")?.transfer;
    };
    const first = createHost();
    const firstGlow = glowTransfer(first);
    const gem = createGem(first.actor, { events: wardEvents({}, { permanence: "permanent" }), activities: linked });
    assert.equal((await SocketService.addGem(first.hostItem, 0, gem, { gemEventChoices: { inserted: ["c"] } })).success, true);
    assert.equal(firstGlow(), false);
    assert.equal((await SocketService.removeGem(first.hostItem, 0)).success, true);

    const [returned] = named(first.actor, "Ward Stone");
    const source = returned.toObject();
    assert.deepEqual(source.system.activities.bolt.effects, [{ _id: "glow" }, external]);

    const second = createHost({ id: "actor-2" });
    const secondGlow = glowTransfer(second);
    const regem = createGem(second.actor, { id: "regem", activities: source.system.activities, flags: source.flags });
    assert.equal((await SocketService.addGem(second.hostItem, 0, regem)).success, true);
    assert.equal(secondGlow(), false);
  });

  test("a decided gem whose granted activity this host does not take grants the rest, without asking or a rollback", async () => {
    const fixed = {
      stepId: "grant", pool: [{ type: "effect", id: "fire" }, { type: "activity", id: "bolt" }],
      granted: [{ type: "effect", id: "fire" }, { type: "activity", id: "bolt" }], names: ["Ward of Fire", "Bolt"], mode: "player"
    };
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { static availableForItem() { return false; } };
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents({}, { permanence: "permanent" }), flags: { [MODULE]: { gemEventsFixed: fixed } } });

    assert.equal((await SocketService.addGem(hostItem, 0, gem)).success, true);
    assert.deepEqual(prompts, []);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
    assert.deepEqual(hostActivities(hostItem), ["mend"]);
    assert.deepEqual(slotOf(hostItem)._gemEvents.inserted.grant.unavailable, [{ name: "Bolt", reason: "incompatible" }]);
  });

  test("a decided gem grants its record even with Inserted turned off or its condition false; only messages stop", async () => {
    const fixed = {
      stepId: "grant", pool: [{ type: "effect", id: "fire" }, { type: "effect", id: "frost" }, { type: "activity", id: "bolt" }],
      granted: [{ type: "effect", id: "fire" }], names: ["Ward of Fire"], mode: "player"
    };
    const off = createHost();
    const disabled = wardEvents({ enabled: false }, { permanence: "permanent" });
    await SocketService.addGem(off.hostItem, 0, createGem(off.actor, { events: disabled, flags: { [MODULE]: { gemEventsFixed: fixed } } }));
    assert.deepEqual(hostEffects(off.hostItem), ["fire", "glow"]);
    assert.deepEqual(hostActivities(off.hostItem), ["mend"]);
    assert.equal(slotOf(off.hostItem)._gemEvents.inserted.outcome, "skipped-disabled");
    assert.deepEqual(slotOf(off.hostItem)._gemEvents.inserted.grant.names, ["Ward of Fire"]);

    const unequipped = createHost({ id: "actor-2", equipped: false });
    const conditional = wardEvents({ condition: { type: "hostEquipped" } }, { permanence: "permanent" });
    await SocketService.addGem(unequipped.hostItem, 0, createGem(unequipped.actor, { id: "g2", events: conditional, flags: { [MODULE]: { gemEventsFixed: fixed } } }));
    assert.deepEqual(hostEffects(unequipped.hostItem), ["fire", "glow"]);
    assert.equal(slotOf(unequipped.hostItem)._gemEvents.inserted.outcome, "skipped-condition");

    assert.deepEqual(prompts, []);
    assert.deepEqual(chat, []);
  });

  test("a granted copy the host refuses to create rolls the insertion back as grant-not-applied", async () => {
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { _preCreate() { return false; } };
    const other = createTestActor({ id: "actor-2", name: "Bag" });
    const { hostItem, actor } = createHost();
    const gem = createGem(other, { events: wardEvents() });

    const result = await SocketService.addGem(hostItem, 0, gem, { gemEventChoices: { inserted: ["c"] } });

    assert.equal(result.reason, "grant-not-applied");
    assert.equal(slotOf(hostItem).gem, null);
    assert.deepEqual(chat, []);
    assert.equal(named(other, "Ward Stone").length, 1);
    assert.equal(named(actor, "Ward Stone").length, 0);
  });

  test("extraction posts {granted} from what the socket had and removes it from the host", async () => {
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }), { gemEventChoices: { inserted: ["a"] } });
    chat.length = 0;

    const result = await SocketService.removeGem(hostItem, 0);

    assert.equal(result.success, true);
    assert.equal(Object.hasOwn(result.data, "gemEventMessages"), false);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone takes back Ward of Fire."]);
    assert.equal(Object.hasOwn(slotOf(hostItem), "_gemEvents"), false);
    assert.deepEqual(hostItem.effects.contents, []);
    assert.deepEqual(hostActivities(hostItem), []);
    // An untilExtracted gem comes back whole.
    assert.deepEqual(named(actor, "Ward Stone")[0].effects.contents.map((effect) => effect.id).sort(), ["fire", "frost", "glow"]);
  });

  test("replacing posts the old gem's Extracted message, then the new gem's Inserted one; cancelling keeps the old gem", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "gem-1", events: wardEvents() }), { gemEventChoices: { inserted: ["a"] } });
    const second = createGem(actor, { id: "gem-2", name: "Keystone", events: wardEvents() });
    chat.length = 0;

    promptAnswer = null;
    assert.equal((await SocketService.addGem(hostItem, 0, second)).reason, "gem-event-cancelled");
    assert.equal(slotOf(hostItem).gem.name, "Ward Stone");
    assert.match(toasts.at(-1)[1], /Ward Stone stays in the socket/);
    assert.equal(prompts.at(-1).replacing.name, "Ward Stone");

    promptAnswer = ["b"];
    assert.equal((await SocketService.addGem(hostItem, 0, second)).success, true);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone takes back Ward of Fire.", "Keystone grants Ward of Frost."]);
  });

  test("replacing: an earlier socket removed during the old gem's Extracted, the new gem still runs its Inserted automation", async () => {
    const { actor, hostItem } = createHost({ slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] });
    const old = createGem(actor, { id: "old", events: { extracted: { steps: [{ ...extractedChat, text: "Old gem extracted." }] } } });
    const next = createGem(actor, { id: "new", events: { inserted: { steps: [{ ...insertedChat, text: "New gem inserted." }] } } });
    assert.equal((await SocketService.addGem(hostItem, 1, old)).success, true);
    const create = ChatMessage.create;
    ChatMessage.create = async (data) => {
      // The empty socket before it is removed meanwhile: the new gem moves down to socket 0.
      if (data.content === "Old gem extracted.") await SocketService.removeSlot(hostItem, 0);
      return create(data);
    };

    assert.equal((await SocketService.addGem(hostItem, 1, next)).success, true);

    assert.equal(SocketStore.peekSlots(hostItem).length, 1);
    assert.deepEqual(chat.map((message) => message.content), ["Old gem extracted.", "New gem inserted."]);
  });

  test("a failed insertion rolls back and posts nothing", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents() });
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      if (updates[0]?.[`flags.${MODULE}.sockets`]) throw new Error("write failed");
      return update(type, updates, options);
    };

    await assert.rejects(SocketService.addGem(hostItem, 0, gem, { gemEventChoices: { inserted: ["b"] } }), /write failed/);
    assert.deepEqual(chat, []);
    assert.equal(slotOf(hostItem).gem, null);
  });

  test("removing a filled socket posts only once the whole removal is through", async () => {
    const { actor, hostItem } = createHost({ slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] });
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }), { gemEventChoices: { inserted: ["a"] } });
    chat.length = 0;

    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      if (updates[0]?.[`flags.${MODULE}.sockets`]?.length === 1) throw new Error("slot write failed");
      return update(type, updates, options);
    };
    await assert.rejects(SocketService.removeSlotWithContents(hostItem, 0), /slot write failed/);
    assert.deepEqual(chat, []);

    actor.updateEmbeddedDocuments = update;
    await SocketService.removeSlotWithContents(hostItem, 0);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone takes back Ward of Fire."]);
  });

  test("a public message from a hidden slot goes to the GMs; an unidentified host masks the gem and what it granted", async () => {
    const hidden = createHost({ slots: [SocketSlot.makeDefault({ hidden: true })] });
    await SocketService.addGem(hidden.hostItem, 0, createGem(hidden.actor, { events: wardEvents() }), { gemEventChoices: { inserted: ["b"] } });
    assert.deepEqual(chat.at(-1).whisper, ["gm"]);
    assert.match(chat.at(-1).content, /Ward Stone grants Ward of Frost/);

    const masked = createHost({ id: "actor-2" });
    masked.hostItem.system.identified = false;
    await SocketService.addGem(masked.hostItem, 0, createGem(masked.actor, { id: "g2", events: wardEvents() }), { gemEventChoices: { inserted: ["b"] } });
    assert.deepEqual(chat.at(-1).whisper, []);
    assert.equal(chat.at(-1).content, "Unidentified Gem grants Hidden grant.");
  });

  test("a replacement gem never inherits the previous gem's state or marker", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    const subEvented = { ...wardEvents(), socketed: { subEvents: [{ id: "s", event: "damageTaken", steps: [{ id: "c", kind: "chatMessage", text: "!" }] }] } };
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "a", events: subEvented }), { gemEventChoices: { inserted: ["a"] } });
    assert.deepEqual(slotOf(hostItem)._gemEventsOn, [{ event: "damageTaken", automationId: "s", limit: "every" }]);

    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "d", name: "Ruby" }));
    assert.equal(Object.hasOwn(slotOf(hostItem), "_gemEvents"), false);
    assert.equal(Object.hasOwn(slotOf(hostItem), "_gemEventsOn"), false);
  });

  test("an edit to the gem's events while the pick is open discards the plan: nothing is consumed or granted", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    const gem = createGem(actor, { events: wardEvents({}, { permanence: "permanent" }) });
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      gem.flags[MODULE][Constants.FLAG_GEM_EVENTS].automations[0].enabled = false;
      return { keys: ["a"] };
    };

    const result = await SocketService.addGem(hostItem, 0, gem);

    assert.equal(result.reason, "gem-event-changed");
    assert.equal(prompts.length, 1);
    assert.equal(slotOf(hostItem).gem, null);
    assert.deepEqual(hostItem.effects.contents, []);
    assert.equal(actor.items.has(gem.id), true);
    assert.equal(GemEventSchema.readFixed(gem), null);
    assert.deepEqual(chat, []);
    assert.match(toasts.at(-1)[1], /events changed while the choice was open/);
  });

  test("a plan or a mediator identity handed in through public options is ignored", async () => {
    install({ isGM: false });
    const { actor, hostItem } = createHost({ owner: false });
    const gem = createGem(actor, { events: wardEvents() });
    const forgedPlan = { gemUuid: gem.uuid, slotIndex: 0, replacedInstanceId: null, state: null, effects: null, activities: null, expected: [], messages: [], notices: [] };

    const result = await SocketService.addGem(hostItem, 0, gem, {
      gemEventPlan: forgedPlan,
      gemEventChoices: { inserted: ["b"] },
      gemEventChoicesUser: game.users.get("gm")
    });
    assert.equal(result.reason, "gem-event-choice-not-allowed");
    assert.equal(actor.items.has(gem.id), true);
  });

  test("an answer given in advance must name N distinct options able to take effect", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents() });
    for (const keys of [["a", "b"], ["z"], []]) {
      assert.equal((await SocketService.addGem(hostItem, 0, gem, { gemEventChoices: { inserted: keys } })).reason, "gem-event-invalid-choice", JSON.stringify(keys));
    }
  });

  test("a socket write a hook cancels is not an insertion: the gem goes back and nothing is posted", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    const gem = createGem(actor, { events: wardEvents() });
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      if (updates[0]?.[`flags.${MODULE}.sockets`]?.[0]?.gem) return [];
      return update(type, updates, options);
    };

    const result = await SocketService.addGem(hostItem, 0, gem, { gemEventChoices: { inserted: ["b"] } });

    assert.equal(result.reason, "socket-write-cancelled");
    assert.equal(slotOf(hostItem).gem, null);
    assert.deepEqual(chat, []);
    assert.equal(named(actor, "Ward Stone").length, 1);
  });

  test("a socket clear a hook cancels is not an extraction: the gem stays and nothing is posted", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }), { gemEventChoices: { inserted: ["b"] } });
    chat.length = 0;
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      if (updates[0]?.[`flags.${MODULE}.sockets`] && !updates[0][`flags.${MODULE}.sockets`][0]?.gem) return [];
      return update(type, updates, options);
    };

    assert.equal((await SocketService.removeGem(hostItem, 0)).reason, "socket-write-cancelled");
    assert.equal(slotOf(hostItem).gem.name, "Ward Stone");
    assert.deepEqual(chat, []);
    assert.equal(named(actor, "Ward Stone").length, 0);
  });

  test("a gem only resolved in the queue still gets its events; one without events takes the usual path", async () => {
    globalThis.fromUuidSync = () => null;
    const { actor, hostItem } = createHost({ owner: false, slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] });
    const plain = createGem(actor, { id: "plain", name: "Ruby" });
    assert.equal((await SocketService.addGem(hostItem, 1, plain.uuid)).success, true);
    assert.deepEqual(prompts, []);

    const evented = createGem(actor, { id: "evented", events: wardEvents() });
    assert.equal((await SocketService.addGem(hostItem, 0, evented.uuid)).success, true);
    assert.equal(prompts.length, 1);
    assert.deepEqual(slotOf(hostItem)._gemEvents.inserted.grant.keys, ["b"]);
  });

  test("with a cold UUID and an insertion check, the pick comes first: cancelling rolls nothing", async () => {
    install({
      isGM: false,
      settings: {
        [`${MODULE}.gemInsertionCheckEnabled`]: true,
        [`${MODULE}.gemInsertionCheckType`]: "tool:jeweler",
        [`${MODULE}.gemInsertionCheckDcMode`]: "fixed",
        [`${MODULE}.gemInsertionCheckDc`]: 10,
        [`${MODULE}.gemInsertionCheckFailure`]: "lose"
      }
    });
    globalThis.fromUuidSync = () => null;
    const { actor, hostItem } = createHost();
    const order = [];
    actor.rollToolCheck = async () => { order.push("roll"); return [{ total: 20 }]; };
    const gem = createGem(actor, { events: wardEvents() });
    GemChoicePrompt.ask = async () => { order.push("choice"); return promptAnswer ? { keys: promptAnswer } : null; };

    promptAnswer = null;
    assert.equal((await SocketService.addGem(hostItem, 0, gem.uuid, { insertionCheck: true })).reason, "gem-event-cancelled");
    assert.deepEqual(order, ["choice"]);
    assert.equal(actor.items.has(gem.id), true);

    promptAnswer = ["b"];
    order.length = 0;
    assert.equal((await SocketService.addGem(hostItem, 0, gem.uuid, { insertionCheck: true })).success, true);
    assert.deepEqual(order, ["choice", "roll"]);
  });

  test("an effect that fails to go, or that a hook keeps, rolls the extraction back", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }), { gemEventChoices: { inserted: ["b"] } });
    chat.length = 0;
    const effectIds = () => hostItem.effects.contents.map((effect) => effect.id).sort();
    const before = effectIds();
    const deleteEffects = hostItem.deleteEmbeddedDocuments.bind(hostItem);

    let failures = 1;
    hostItem.deleteEmbeddedDocuments = async (type, ids, options) => {
      if (type === "ActiveEffect" && failures-- > 0) throw new Error("delete failed");
      return deleteEffects(type, ids, options);
    };
    await assert.rejects(SocketService.removeGem(hostItem, 0), /delete failed/);
    assert.equal(slotOf(hostItem).gem.name, "Ward Stone");
    assert.deepEqual(effectIds(), before);
    assert.deepEqual(chat, []);
    assert.equal(named(actor, "Ward Stone").length, 0);

    hostItem.deleteEmbeddedDocuments = async (type, ids, options) => (type === "ActiveEffect" ? [] : deleteEffects(type, ids, options));
    assert.equal((await SocketService.removeGem(hostItem, 0)).reason, "socket-write-cancelled");
    assert.deepEqual(chat, []);
  });

  test("a gem without events keeps today's lenient effect cleanup", async () => {
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor));
    hostItem.deleteEmbeddedDocuments = async (type) => {
      if (type === "ActiveEffect") throw new Error("delete failed");
      return [];
    };
    assert.equal((await SocketService.removeGem(hostItem, 0)).success, true);
  });

  test("a failed replacement returns the new gem to the inventory it came from", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "old", events: wardEvents() }), { gemEventChoices: { inserted: ["a"] } });
    chat.length = 0;
    const other = createTestActor({ id: "actor-2", name: "Bag" });
    const incoming = createGem(other, { id: "new", name: "Keystone", events: wardEvents() });
    const deleteEffects = hostItem.deleteEmbeddedDocuments.bind(hostItem);
    let failures = 1;
    hostItem.deleteEmbeddedDocuments = async (type, ids, options) => {
      if (type === "ActiveEffect" && failures-- > 0) throw new Error("delete failed");
      return deleteEffects(type, ids, options);
    };

    await assert.rejects(SocketService.addGem(hostItem, 0, incoming, { gemEventChoices: { inserted: ["b"] } }), /delete failed/);

    assert.equal(slotOf(hostItem).gem.name, "Ward Stone");
    assert.deepEqual(chat, []);
    assert.equal(named(other, "Keystone").length, 1);
    assert.equal(named(actor, "Keystone").length, 0);
  });

  test("a decided gem does not join a stack of its undecided source", async () => {
    const { actor, hostItem } = createHost();
    const sourceId = { core: { sourceId: "Compendium.gems.Item.ward" } };
    const events = wardEvents({}, { permanence: "permanent" });
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "gem-1", events, flags: sourceId }), { gemEventChoices: { inserted: ["b"] } });
    const virgin = createGem(actor, { id: "stack", quantity: 2, events, flags: sourceId });

    await SocketService.removeGem(hostItem, 0);

    assert.equal(virgin.system.quantity, 2);
    assert.equal(named(actor, "Ward Stone").length, 2);
  });

  test("slot normalization keeps the state of a filled slot only", () => {
    const state = { inserted: { outcome: "ran", grant: { stepId: "grant", keys: ["b"], refs: [{ type: "effect", id: "frost" }], names: ["Ward of Frost"] } } };
    const filled = ItemResolver.sanitizeSocketSlot({ gem: { name: "Ruby" }, _gemData: { name: "Ruby" }, _gemEvents: state }, { slotIndex: 0 });
    assert.deepEqual(filled._gemEvents.inserted.grant.refs, [{ type: "effect", id: "frost" }]);
    const empty = ItemResolver.sanitizeSocketSlot({ gem: null, _gemEvents: state }, { slotIndex: 0 });
    assert.equal(Object.hasOwn(empty, "_gemEvents"), false);
    const junk = ItemResolver.sanitizeSocketSlot({ gem: { name: "Ruby" }, _gemData: { name: "Ruby" }, _gemEvents: { inserted: { outcome: "?" } } }, { slotIndex: 0 });
    assert.equal(Object.hasOwn(junk, "_gemEvents"), false);
  });
});

describe("gem event choice authority", () => {
  let originalAsk;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install({ isGM: false });
  });
  afterEach(() => cleanup(originalAsk));

  function queryRequest(hostItem, gem, overrides = {}) {
    const step = GemEventSchema.grantConsequence(automations(wardEvents()));
    return {
      requestId: "r1",
      hostUuid: hostItem.uuid,
      slotIndex: 0,
      gemRef: { uuid: gem.uuid },
      replacing: false,
      event: "inserted",
      stepId: "grant",
      count: 1,
      unavailable: {},
      mode: "insert",
      optionsHash: GemEventPromptService.optionsHash(step, 1),
      ...overrides
    };
  }

  test("the owner answers a query from a GM, reading the options from the gem", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents() });
    const gm = game.users.get("gm");

    assert.deepEqual(
      await GemEventPromptService.handleQuery(queryRequest(hostItem, gem, { timeoutMs: 5000 }), { user: gm }),
      { requestId: "r1", keys: ["b"], kept: false, answeredBy: "player" }
    );
    assert.equal(prompts[0].timeoutMs, 5000);
    assert.equal(prompts[0].question, "Choose a ward");
    await GemEventPromptService.handleQuery(queryRequest(hostItem, gem, { timeoutMs: 10 ** 9 }), { user: gm });
    assert.equal(prompts[1].timeoutMs, GemEventPromptService.TIMEOUT_MS - GemEventPromptService.PROMPT_MARGIN_MS);
    prompts.length = 1;
    // A sender who is neither GM nor owner, options or N that differ from the gem's: nothing.
    assert.equal(await GemEventPromptService.handleQuery(queryRequest(hostItem, gem), { user: { id: "x", isGM: false } }), null);
    assert.equal(await GemEventPromptService.handleQuery(queryRequest(hostItem, gem, { optionsHash: "[]" }), { user: gm }), null);
    assert.equal(await GemEventPromptService.handleQuery(queryRequest(hostItem, gem, { count: 2 }), { user: gm }), null);
    // An N other than the step's is refused even with a hash made for it.
    const step = GemEventSchema.grantConsequence(automations(wardEvents()));
    promptAnswer = ["a", "b"];
    assert.equal(await GemEventPromptService.handleQuery(
      queryRequest(hostItem, gem, { count: 2, optionsHash: GemEventPromptService.optionsHash(step, 2) }),
      { user: gm }
    ), null);
    assert.equal(prompts.length, 1);
  });

  test("the answer must be N distinct options, none unavailable", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents() });
    const gm = game.users.get("gm");
    for (const keys of [["a", "b"], ["z"], ["c"]]) {
      promptAnswer = keys;
      assert.equal(await GemEventPromptService.handleQuery(queryRequest(hostItem, gem, { unavailable: { c: "incompatible" } }), { user: gm }), null, JSON.stringify(keys));
    }
  });

  test("a gem hidden from the person asked shows placeholder options", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { events: wardEvents() });
    gem.system.identified = false;
    await GemEventPromptService.handleQuery(queryRequest(hostItem, gem), { user: game.users.get("gm") });
    assert.equal(prompts[0].gem.name, "Unidentified Gem");
    assert.deepEqual(prompts[0].options.map((entry) => [entry.label, entry.img, entry.description]), [
      ["Option 1", "", ""], ["Option 2", "", ""], ["Option 3", "", ""]
    ]);
  });

  test("an activity option shows its own image, else its type's icon", async () => {
    const { actor, hostItem } = createHost();
    const events = wardEvents({}, { options: [option("a", "effect", "fire"), option("c", "activity", "bolt"), option("m", "activity", "mend")] });
    const gem = createGem(actor, { events });
    const optionsHash = GemEventPromptService.optionsHash(GemEventSchema.grantConsequence(automations(events)), 1);
    await GemEventPromptService.handleQuery(queryRequest(hostItem, gem, { optionsHash }), { user: game.users.get("gm") });
    assert.deepEqual(prompts[0].options.map((entry) => [entry.key, entry.img]), [["a", ""], ["c", "bolt.webp"], ["m", "heal.svg"]]);
  });

  test("a client that may not answer refuses a query", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    const gem = createGem(actor, { events: wardEvents() });
    assert.equal(await GemEventPromptService.handleQuery(queryRequest(hostItem, gem), { user: game.users.get("gm") }), null);
    assert.deepEqual(prompts, []);
  });

  test("a GM asks the online owner through a query and accepts only that owner's answer", async () => {
    install({ isGM: true });
    const { actor, hostItem } = createHost();
    const player = game.users.get("player");
    const queries = [];
    let answeredBy = "player";
    player.query = async (name, payload) => {
      queries.push([name, payload]);
      return { requestId: payload.requestId, keys: ["a"], answeredBy };
    };

    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }))).success, true);
    assert.equal(queries[0][0], Constants.QUERY_GEM_EVENT_CHOICE);
    assert.deepEqual(Object.keys(queries[0][1]).sort(), [
      "count", "event", "gemRef", "hostUuid", "mode", "optionsHash", "replacing", "requestId", "slotIndex", "stepId", "timeoutMs", "unavailable"
    ]);
    assert.equal(queries[0][1].timeoutMs, GemEventPromptService.TIMEOUT_MS - GemEventPromptService.PROMPT_MARGIN_MS);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
    assert.match(toasts.find(([, text]) => text.startsWith("Waiting"))[1], /Waiting for Ana to choose for Ward Stone/);

    await SocketService.removeGem(hostItem, 0);
    answeredBy = "someone-else";
    const again = createGem(actor, { id: "gem-again", events: wardEvents() });
    assert.equal((await SocketService.addGem(hostItem, 0, again)).reason, "gem-event-cancelled");
  });

  test("a gem the online owner cannot open (a GM's private compendium): the GM chooses, nothing is cancelled", async () => {
    install({ isGM: true });
    const { actor, hostItem } = createHost();
    const gm = game.user;
    const player = game.users.get("player");
    const gem = createGem(actor, { events: wardEvents() });
    // The player's client does not resolve the gem's UUID.
    const resolve = globalThis.fromUuid;
    globalThis.fromUuid = async (uuid) => (game.user === player && uuid === gem.uuid ? null : resolve(uuid));
    const askedBy = [];
    GemChoicePrompt.ask = async (request) => {
      askedBy.push(game.user.id);
      prompts.push(request);
      return { keys: ["a"] };
    };
    player.query = async (_name, payload) => {
      game.user = player;
      try {
        return await GemEventPromptService.handleQuery(payload, { user: gm });
      } finally {
        game.user = gm;
      }
    };

    const result = await SocketService.addGem(hostItem, 0, gem);

    assert.equal(result.success, true);
    assert.deepEqual(askedBy, ["gm"]);
    assert.match(toasts.map(([, text]) => text).join("\n"), /Ana cannot open Ward Stone/);
    assert.deepEqual(grantKeysOf(hostItem), ["a"]);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
  });

  test("an owner's dialog that runs out of time is a timeout for the asker, not a cancellation", async () => {
    install({ isGM: true });
    const { actor, hostItem } = createHost();
    const player = game.users.get("player");
    GemChoicePrompt.ask = async (request) => {
      request.onTimeout?.();
      return null;
    };
    player.query = async (_name, payload) => {
      const current = game.user;
      game.user = player;
      try {
        return await GemEventPromptService.handleQuery(payload, { user: current });
      } finally {
        game.user = current;
      }
    };

    const result = await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents() }));

    assert.equal(result.reason, "gem-event-timeout");
    assert.match(toasts.at(-1)[1], /Ana did not answer in time/);
    assert.equal(slotOf(hostItem).gem, null);
  });

  test("the answerer is the owner, then the active GM", () => {
    const { hostItem } = createHost();
    assert.equal(GemEventPromptService.selectAnswerer(hostItem, game.users.get("gm")).id, "player");
    game.users.get("player").active = false;
    assert.equal(GemEventPromptService.selectAnswerer(hostItem, game.users.get("gm")).id, "gm");
  });
});

describe("gem event editing and view model", () => {
  let originalAsk;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
  });
  afterEach(() => cleanup(originalAsk));

  function editableGem(events) {
    const { actor } = createHost();
    const gem = createGem(actor, { events });
    gem.writes = [];
    gem.update = async (patch, options = {}) => {
      gem.writes.push({ ...options });
      // Like Foundry's Document#update, which assigns these on the options it receives.
      options.parent = gem.parent ?? null;
      options.pack = gem.pack ?? null;
      applyPatch(gem, patch);
      return gem;
    };
    return gem;
  }

  function socketedView(hostItem, user = game.user) {
    const slot = slotOf(hostItem);
    const copy = { ...ItemResolver.expandSnapshot(slot._gemData) };
    copy._source = deepClone(copy);
    copy[Constants.PROP_SOCKET_SOURCE] = { hostItem, slotIndex: 0, gemInstanceId: slot._gemInstanceId };
    return GemEventViewModelBuilder.build({ item: copy, user });
  }

  const storedOf = (gem) => gem.flags[MODULE][Constants.FLAG_GEM_EVENTS];

  test("only a GM edits, never on a socketed copy; each call writes a new options object and skips the full render", async () => {
    const gem = editableGem(undefined);
    const added = await GemEventEditorService.addAutomation(gem);
    assert.equal(added.success, true);
    assert.match(added.automationId, /^[A-Za-z0-9_]{1,32}$/);
    assert.deepEqual(gem.writes[0], { render: false, [MODULE]: { gemEventsEdit: true } });
    // No event yet: every consequence waits for one.
    assert.equal((await GemEventEditorService.addConsequence(gem, added.automationId, "message")).reason, "choose-event-first");
    assert.equal((await GemEventEditorService.setAutomation(gem, added.automationId, { event: "inserted" })).success, true);
    const grant = await GemEventEditorService.addConsequence(gem, added.automationId, "grant");
    assert.equal(grant.success, true);
    assert.ok(grant.consequenceId);
    const message = await GemEventEditorService.addConsequence(gem, added.automationId, "message");
    assert.equal((await GemEventEditorService.updateConsequence(gem, added.automationId, message.consequenceId, { value: "{gem} wakes", id: "x", type: "macro" })).success, true);
    assert.equal((await GemEventEditorService.addConsequence(gem, added.automationId, "grant")).reason, "grant-exists");
    assert.equal((await GemEventEditorService.addConsequence(gem, added.automationId, "regrant")).reason, "regrant-socketed-only");
    assert.equal((await GemEventEditorService.moveConsequence(gem, added.automationId, message.consequenceId, 0)).changed, true);
    const stored = storedOf(gem);
    assert.equal(stored.version, 2);
    assert.deepEqual(stored.automations[0].consequences.map((entry) => [entry.id, entry.type]), [
      [message.consequenceId, "message"], [grant.consequenceId, "grant"]
    ]);
    assert.equal(stored.automations[0].consequences[0].value, "{gem} wakes");
    // Every write got its own options object (Foundry assigns parent/pack on it).
    assert.equal(new Set(gem.writes).size, gem.writes.length);

    gem[Constants.PROP_SOCKET_SOURCE] = { hostItem: null, slotIndex: 0 };
    assert.equal((await GemEventEditorService.setAutomation(gem, added.automationId, { enabled: false })).reason, "socketed-copy");
    delete gem[Constants.PROP_SOCKET_SOURCE];
    game.user.isGM = false;
    assert.equal((await GemEventEditorService.removeAutomation(gem, added.automationId)).reason, "permission-denied");
  });

  /** A loose gem as a permanent socketing leaves it: frost granted, fire and bolt moved to the reserve. */
  function decidedLooseGem() {
    const original = createGem(createHost().actor, { events: wardEvents({}, { permanence: "permanent" }) })._source;
    const pool = [{ type: "effect", id: "fire" }, { type: "effect", id: "frost" }, { type: "activity", id: "bolt" }];
    const granted = [{ type: "effect", id: "frost" }];
    const { source, reserve } = projectPermanent(original, pool, granted);
    source.flags[MODULE][GemEventSchema.FIXED_FLAG] = { stepId: "grant", pool, granted, names: ["Ward of Frost"], mode: "player", userId: "gm", at: 1, reserve };
    const gem = {
      id: "loose", name: "Ward Stone", _source: source, updates: [],
      async update(patch, options) { gem.updates.push({ patch, options }); return gem; }
    };
    return { gem, original };
  }

  test("a GM undoes a loose gem's permanent choice: one update puts the reserve back, same ids, and clears the decision", async () => {
    const { gem, original } = decidedLooseGem();
    assert.deepEqual(await GemEventEditorService.undoDecision(gem), { success: true, changed: true, reason: "decision-undone" });
    assert.equal(gem.updates.length, 1);
    const [{ patch, options }] = gem.updates;
    const expected = { effects: [{ _id: "fire", name: "Ward of Fire" }], "system.activities.bolt": { _id: "bolt", type: "attack", name: "Bolt", img: "bolt.webp" } };
    Compatibility.addDeletion(expected, `flags.${MODULE}.${GemEventSchema.FIXED_FLAG}`);
    assert.deepEqual(patch, expected);
    // Its documents change: the sheet renders in full.
    assert.notEqual(options?.render, false);

    // What Foundry makes of it: the gem as it was before the choice, without a decision, so the next socketing asks.
    const restored = deepClone(gem._source);
    restored.effects.push(...patch.effects);
    restored.system.activities.bolt = patch["system.activities.bolt"];
    delete restored.flags[MODULE][GemEventSchema.FIXED_FLAG];
    assert.deepEqual(restored.effects.map((effect) => effect._id).sort(), original.effects.map((effect) => effect._id).sort());
    assert.deepEqual(restored.system.activities, original.system.activities);
    assert.equal(GemEventSchema.readFixed(restored), null);
    assert.equal(GemEventSchema.grantConsequence(GemEventSchema.read(restored)).id, "grant");
  });

  test("undoing a choice: only a GM, never on a socketed copy, and only a gem that has one", async () => {
    const { gem } = decidedLooseGem();
    gem[Constants.PROP_SOCKET_SOURCE] = { hostItem: null, slotIndex: 0 };
    assert.equal((await GemEventEditorService.undoDecision(gem)).reason, "socketed-copy");
    // The shared undo refuses it too, whoever calls it (the Gem Reset activity checks no GM).
    assert.equal((await GemEventDecisionService.undo(gem)).reason, "socketed-copy");
    assert.equal(GemEventDecisionService.isUndoable(gem), false);
    delete gem[Constants.PROP_SOCKET_SOURCE];
    game.user.isGM = false;
    assert.equal((await GemEventEditorService.undoDecision(gem)).reason, "permission-denied");
    game.user.isGM = true;
    const open = editableGem(wardEvents({}, { permanence: "permanent" }));
    const refused = await GemEventEditorService.undoDecision(open);
    assert.deepEqual([refused.success, refused.changed, refused.reason, refused.message], [false, false, "not-decided", "This gem has no choice to undo."]);
    assert.deepEqual([gem.updates.length, open.writes.length], [0, 0]);

    // A hook that cancels the save: Foundry resolves without a document, and the GM is not told it worked.
    gem.update = async () => undefined;
    const cancelled = await GemEventEditorService.undoDecision(gem);
    assert.deepEqual([cancelled.success, cancelled.changed, cancelled.reason, cancelled.message], [false, false, "not-saved", "The gem was not saved. Nothing changed."]);
  });

  test("automations: event, limit only on hit points, condition, order, limits and missing targets", async () => {
    const gem = editableGem(wardEvents());
    const hurt = await GemEventEditorService.addAutomation(gem);
    assert.equal((await GemEventEditorService.setAutomation(gem, hurt.automationId, { event: "onFire" })).success, false);
    assert.equal((await GemEventEditorService.setAutomation(gem, hurt.automationId, { event: "turnStart" })).success, true);
    assert.equal((await GemEventEditorService.setAutomation(gem, hurt.automationId, { limit: "oncePerTurn" })).success, false);
    assert.equal((await GemEventEditorService.setAutomation(gem, hurt.automationId, { event: "damageTaken", limit: "oncePerTurn" })).success, true);
    const rest = await GemEventEditorService.addAutomation(gem);
    await GemEventEditorService.setAutomation(gem, rest.automationId, { event: "longRest" });
    assert.equal((await GemEventEditorService.setAutomation(gem, rest.automationId, { limit: "oncePerTurn" })).success, false);
    assert.equal((await GemEventEditorService.setAutomation(gem, rest.automationId, { condition: { type: "hostEquipped" } })).success, true);
    assert.equal((await GemEventEditorService.addConsequence(gem, hurt.automationId, "regrant")).success, true);
    // Macros are not offered on hit point events (§17).
    assert.equal((await GemEventEditorService.addConsequence(gem, hurt.automationId, "macro")).reason, "macro-not-on-hp");
    // SC Resources is not active here.
    assert.equal((await GemEventEditorService.addConsequence(gem, hurt.automationId, "event")).reason, "needs-sc-resources");
    assert.equal((await GemEventEditorService.moveAutomation(gem, rest.automationId, 0)).changed, true);
    assert.deepEqual(storedOf(gem).automations.map((automation) => [automation.event, automation.limit, automation.condition?.type ?? null]), [
      ["longRest", "every", "hostEquipped"], ["inserted", "every", null], ["extracted", "every", null], ["damageTaken", "oncePerTurn", null]
    ]);
    // Changing the event keeps consequences that no longer fit, with their problem.
    assert.equal((await GemEventEditorService.setAutomation(gem, hurt.automationId, { event: "extracted" })).success, true);
    const moved = storedOf(gem).automations.find((automation) => automation.id === hurt.automationId);
    assert.deepEqual([moved.limit, moved.consequences.map((entry) => entry.type)], ["every", ["regrant"]]);
    assert.deepEqual(GemEventSchema.validate(storedOf(gem), gem).filter((problem) => problem.automationId === hurt.automationId).map((problem) => problem.code), ["regrant-socketed-only"]);

    assert.equal((await GemEventEditorService.removeAutomation(gem, "nope")).reason, "automation-missing");
    assert.equal((await GemEventEditorService.updateConsequence(gem, hurt.automationId, "nope", {})).reason, "consequence-missing");
    assert.equal((await GemEventEditorService.removeAutomation(gem, rest.automationId)).success, true);
    for (let index = storedOf(gem).automations.length; index < 20; index += 1) await GemEventEditorService.addAutomation(gem);
    assert.equal((await GemEventEditorService.addAutomation(gem)).reason, "limit");
  });

  test("an effect added on Extracted goes on the actor, elsewhere on the gem; an invalid inline effect is refused, null clears it", async () => {
    const gem = editableGem(wardEvents());
    const added = await GemEventEditorService.addConsequence(gem, "extracted", "effect");
    const effectOf = () => storedOf(gem).automations.find((automation) => automation.id === "extracted").consequences.at(-1);
    assert.equal(effectOf().target, "actor");
    const inserted = await GemEventEditorService.addConsequence(gem, "inserted", "effect");
    assert.equal(storedOf(gem).automations[0].consequences.find((entry) => entry.id === inserted.consequenceId).target, "gem");

    const data = { name: "Blessed", img: "b.webp", _id: "x", origin: "y", transfer: true, changes: [{ key: "system.bonus", value: "1" }] };
    assert.equal((await GemEventEditorService.updateConsequence(gem, "extracted", added.consequenceId, { effect: data, name: "ignored" })).success, true);
    assert.deepEqual(effectOf().effect, { name: "Blessed", img: "b.webp", changes: [{ key: "system.bonus", value: "1" }] });
    assert.equal(effectOf().name, "Blessed");
    assert.equal((await GemEventEditorService.updateConsequence(gem, "extracted", added.consequenceId, { effect: { name: "Big", changes: "x" } })).reason, "effect-invalid");
    assert.equal((await GemEventEditorService.updateConsequence(gem, "extracted", added.consequenceId, { effect: null, name: "", img: "" })).success, true);
    assert.equal(effectOf().effect, null);
  });

  test("a GM saving a macro script approves it in the world's list, without SC Resources; Off approves nothing", async () => {
    await scriptSettings("approved", ["kept()"]);
    const stored = () => game.settings.get(MODULE, "gemEventApprovedScripts");
    const gem = editableGem(wardEvents());
    const macro = await GemEventEditorService.addConsequence(gem, "extracted", "macro");
    assert.equal(macro.success, true);
    const saved = await GemEventEditorService.updateConsequence(gem, "extracted", macro.consequenceId, { script: " return 1; " });
    assert.deepEqual([saved.success, saved.changed, saved.scriptApproved], [true, true, true]);
    assert.deepEqual(stored(), ["kept()", "return 1;"]);
    // Saving the same text again changes nothing and stores it once.
    const again = await GemEventEditorService.updateConsequence(gem, "extracted", macro.consequenceId, { script: "return 1;" });
    assert.deepEqual([again.changed, again.scriptApproved], [false, true]);
    assert.deepEqual(stored(), ["kept()", "return 1;"]);
    assert.deepEqual(await GemEventEditorService.approveScript(gem, "extracted", macro.consequenceId), { success: true, changed: false, reason: "script-approved" });
    // A text a GM saved before the world turned approvals on is approved from the row.
    await scriptSettings("approved", []);
    assert.equal((await GemEventEditorService.approveScript(gem, "extracted", macro.consequenceId)).success, true);
    assert.deepEqual(stored(), ["return 1;"]);

    await scriptSettings("off", []);
    const off = await GemEventEditorService.updateConsequence(gem, "extracted", macro.consequenceId, { script: "return 2;" });
    assert.deepEqual([off.success, off.scriptApproved], [true, false]);
    assert.equal((await GemEventEditorService.approveScript(gem, "extracted", macro.consequenceId)).reason, "script-disabled");
    await scriptSettings("all", []);
    assert.equal((await GemEventEditorService.updateConsequence(gem, "extracted", macro.consequenceId, { script: "return 3;" })).scriptApproved, true);
    assert.deepEqual(stored(), [], "all lets every script run without storing it");

    // A player edits nothing and approves nothing.
    await scriptSettings("approved", []);
    game.user.isGM = false;
    assert.equal((await GemEventEditorService.updateConsequence(gem, "extracted", macro.consequenceId, { script: "return 4;" })).reason, "permission-denied");
    assert.equal((await GemEventEditorService.approveScript(gem, "extracted", macro.consequenceId)).reason, "permission-denied");
    assert.deepEqual(stored(), []);
  });

  test("players see nothing by default, a read-only pane when allowed, and nothing of an unidentified gem", () => {
    const gem = editableGem({
      ...wardEvents(),
      extracted: { steps: [extractedChat, { id: "secret", kind: "chatMessage", text: "psst", visibility: "gm" }, { id: "spell", kind: "macro", script: "return 1;" }] }
    });
    const player = { id: "player", isGM: false };
    assert.deepEqual(GemEventViewModelBuilder.build({ item: gem, user: player }), { mode: "hidden" });

    game.settings.settings.set(`${MODULE}.gemEventsPlayerVisibility`, {});
    game.settings.set(MODULE, "gemEventsPlayerVisibility", "readonly");
    const vm = GemEventViewModelBuilder.build({ item: gem, user: player });
    assert.equal(vm.mode, "readonly");
    assert.equal(vm.canEdit, false);
    assert.equal(vm.automations[0].consequences[0].sentence, "You pick 1 of 3");
    // GM-only messages and problems never reach a player.
    assert.deepEqual(vm.automations[1].consequences.map((entry) => entry.id), ["chat-out", "spell"]);
    // A player reads a macro's script (read-only); only a GM edits it.
    assert.equal(vm.automations[1].consequences[1].script, "return 1;");
    assert.equal(vm.problemCount, 0);

    gem.system.identified = false;
    assert.deepEqual(GemEventViewModelBuilder.build({ item: gem, user: player }), { mode: "hidden" });
  });

  test("the GM view model: automations, menus, sentences, resolved options, problems and the catalog", () => {
    const events = {
      ...wardEvents(),
      socketed: { subEvents: [{ id: "s", event: "damageTaken", limit: "oncePerRound", steps: [
        { id: "t", kind: "tempGrant", options: [option("x", "activity", "mend")], count: 1, duration: { type: "rounds", rounds: 3 } },
        { id: "m", kind: "macro", value: "Macro.abc" }
      ] }] }
    };
    CONFIG.statusEffects = [{ id: "blinded", name: "Blinded" }];
    CONFIG.DND5E.damageTypes = { fire: { label: "Fire" } };
    CONFIG.DND5E.healingTypes = { healing: { label: "Healing" }, temphp: { label: "Temp HP" } };
    const gem = editableGem(events);
    const vm = GemEventViewModelBuilder.build({ item: gem, user: game.user });
    assert.equal(vm.mode, "edit");
    assert.equal(vm.canEdit, true);
    assert.deepEqual(vm.automations.map((automation) => [automation.id, automation.event, automation.limit, automation.last]), [
      ["inserted", "inserted", "every", null], ["s", "damageTaken", "oncePerRound", null], ["extracted", "extracted", "every", null]
    ]);
    const grant = vm.automations[0].consequences[0];
    assert.equal(grant.sentence, "The player picks 1 of 3");
    assert.deepEqual(grant.options.map((entry) => [entry.id, entry.name, entry.missing]), [
      ["a", "Ward of Fire", false], ["b", "Ward of Frost", false], ["c", "Bolt", false]
    ]);
    assert.deepEqual(grant.options.map((entry) => entry.img), ["", "", "bolt.webp"]);
    // An activity without its own image shows its type's icon, as dnd5e does.
    assert.deepEqual(vm.automations[1].consequences[0].options.map((entry) => [entry.name, entry.img]), [["Mend", "heal.svg"]]);
    assert.equal(vm.automations[0].consequences[1].sentence, "Chat: “{gem} grants {granted}.”");
    const menu = Object.fromEntries(vm.automations[1].menu.map((entry) => [entry.type, entry.reason ?? "ok"]));
    assert.deepEqual(menu, {
      grant: "grant-only-inserted", regrant: "ok", tempGrant: "temp-exists", status: "ok", effect: "ok", removeStatus: "ok",
      removeEffect: "ok", activity: "ok", event: "needs-sc-resources", message: "ok", macro: "macro-not-on-hp", damage: "ok", resource: "needs-sc-resources"
    });
    const temp = vm.automations[1].consequences[0];
    assert.equal(temp.sentence, "Grants all 1 for 3 rounds");
    const macro = vm.automations[1].consequences[1];
    assert.deepEqual([macro.available, macro.reason], [false, "macro-not-on-hp"]);
    assert.deepEqual(macro.problems.map((problem) => [problem.code, problem.severity]), [["macro-not-on-hp", "error"]]);
    assert.equal(vm.problemCount, 1);
    assert.deepEqual(vm.catalog.limits, { automations: 20, consequences: 20 });
    assert.deepEqual(vm.catalog.statuses, [{ id: "blinded", label: "Blinded" }]);
    assert.deepEqual(vm.catalog.damageTypes.map((entry) => [entry.id, entry.healing]), [["fire", false], ["healing", true], ["temphp", true]]);
    assert.deepEqual(vm.catalog.gemActivities.map((activity) => [activity.id, activity.img]), [["bolt", "bolt.webp"], ["mend", "heal.svg"]]);
    assert.deepEqual(vm.catalog.sc, { active: false, emit: false, eventsList: [], resourceOps: [], resourcesList: [] });
    assert.deepEqual(vm.catalog.scripts, { mode: "approved", canApprove: true });
    assert.deepEqual(vm.catalog.events.map((entry) => entry.group), ["socket", "socket", "rest", "rest", "hp", "hp", "hp", "turn", "turn"]);

    const sources = GemEventViewModelBuilder.sources(gem);
    assert.deepEqual(sources.effects.map((effect) => effect.id), ["fire", "frost", "glow"]);
    assert.deepEqual(sources.activities.map((activity) => [activity.id, activity.img]), [["bolt", "bolt.webp"], ["mend", "heal.svg"]]);
  });

  test("with SC Resources the catalog lists its events, resources and present operations; a script shows its state", async () => {
    game.modules.set("sc-resources", { active: true, api: {
      events: { emit() {}, list: () => [{ id: "rage", label: "Rage" }] },
      bases: { list: () => [{ id: "blood", label: "Blood" }] },
      add() {}, set() {}
    } });
    await scriptSettings("approved", ["ok()"]);
    const gem = editableGem({ ...wardEvents(), extracted: { steps: [
      { id: "m1", kind: "macro", script: "ok()" }, { id: "m2", kind: "macro", script: "nope()" },
      { id: "r", kind: "resource", resourceId: "blood", operation: "subtract", value: "2" },
      { id: "e", kind: "event", value: "rage" },
      { id: "s", kind: "resource", resourceId: "blood", operation: "add", value: "1", requireMax: true }
    ] } });
    const vm = GemEventViewModelBuilder.build({ item: gem, user: game.user });
    assert.deepEqual(vm.catalog.sc, {
      active: true, emit: true, eventsList: [{ id: "rage", label: "Rage" }], resourceOps: ["add", "set"],
      resourcesList: [{ id: "blood", label: "Blood" }]
    });
    const [m1, m2, resource, event, strict] = vm.automations[1].consequences;
    assert.deepEqual([strict.requireMax, strict.sentence], [true, "Adds 1 to Blood, only if it has a maximum"]);
    assert.deepEqual([m1.scriptState, m2.scriptState], ["approved", "unapproved"]);
    assert.deepEqual(m2.problems.map((problem) => problem.code), ["script-unapproved"]);
    // Off: every script shows it does not run, approved or not.
    await scriptSettings("off", ["ok()"]);
    const off = GemEventViewModelBuilder.build({ item: gem, user: game.user });
    assert.deepEqual(off.automations[1].consequences.slice(0, 2).map((entry) => [entry.scriptState, entry.problems.map((problem) => problem.code)]),
      [["script-disabled", ["script-disabled"]], ["script-disabled", ["script-disabled"]]]);
    assert.deepEqual(off.catalog.scripts, { mode: "off", canApprove: true });
    // A stored operation SC Resources no longer offers.
    assert.deepEqual([resource.available, resource.reason, resource.sentence], [false, "sc-resources-api-missing", "Subtracts 2 from Blood"]);
    assert.deepEqual([event.available, event.sentence], [true, "Fires the SC Resources event Rage"]);
    game.modules.delete("sc-resources");
  });

  test("an enchantment cannot go on the gem: the row says so, the gem option is blocked, the automation does not run", async () => {
    const gem = editableGem({ ...wardEvents(), extracted: undefined, socketed: { subEvents: [{ id: "r", event: "shortRest", steps: [
      { id: "e1", kind: "effect", effect: { name: "Flame", type: "enchantment" }, target: "gem" },
      { id: "e2", kind: "effect", effect: { name: "Flame", type: "enchantment" }, target: "actor" },
      { id: "e3", kind: "effect", effect: { name: "Blind", type: "condition", statuses: ["blinded"] }, target: "gem" },
      { id: "e4", kind: "effect", effect: { name: "Exhaustion", type: "condition", statuses: ["exhaustion"], system: { level: 2 } }, target: "gem" }
    ] }] } });
    const vm = GemEventViewModelBuilder.build({ item: gem, user: game.user });
    const [e1, e2, e3, e4] = vm.automations.find((automation) => automation.id === "r").consequences;
    assert.deepEqual([e4.targetBlocked, e4.problems.map((problem) => [problem.code, problem.params])],
      [{ gem: "effect-gem-type" }, [["effect-gem-type", { type: "condition", reason: "levels" }]]]);
    assert.deepEqual([e1.targetBlocked, e1.problems.map((problem) => problem.code)], [{ gem: "effect-gem-type" }, ["effect-gem-type"]]);
    assert.deepEqual([e2.targetBlocked, e2.problems], [{ gem: "effect-gem-type" }, []]);
    assert.deepEqual([e3.targetBlocked, e3.problems], [undefined, []]);
  });

  test("on Foundry v14 + dnd5e 6 the conditions come from the status object", () => {
    CONFIG.statusEffects = { blinded: { name: "Blinded" }, prone: { id: "prone", name: "Prone" } };
    const gem = editableGem({ ...wardEvents(), extracted: { steps: [{ id: "s", kind: "status", value: "blinded" }] } });
    const vm = GemEventViewModelBuilder.build({ item: gem, user: game.user });
    assert.deepEqual(vm.catalog.statuses, [{ id: "blinded", label: "Blinded" }, { id: "prone", label: "Prone" }]);
    assert.equal(vm.automations[1].consequences[0].sentence, "Applies the Blinded condition");
    assert.deepEqual(vm.automations[1].consequences[0].problems, []);
  });

  test("a build reads each inline effect once and each SC Resources list once, however many rows name them", () => {
    let eventReads = 0;
    let resourceReads = 0;
    game.modules.set("sc-resources", { active: true, api: {
      events: { emit() {}, list: () => { eventReads += 1; return [{ id: "rage", label: "Rage" }]; } },
      bases: { list: () => { resourceReads += 1; return [{ id: "blood", label: "Blood" }]; } },
      add() {}
    } });
    const rows = (prefix) => [
      { id: `${prefix}e`, kind: "effect", effect: { name: `${prefix} aura` }, target: "actor" },
      { id: `${prefix}v`, kind: "event", value: "rage" },
      { id: `${prefix}r`, kind: "resource", resourceId: "blood", value: "1" },
      { id: `${prefix}x`, kind: "removeEffect", effectOf: `${prefix}e` }
    ];
    const gem = editableGem({
      inserted: { steps: rows("a") },
      extracted: { steps: rows("b") },
      socketed: { subEvents: [{ id: "s1", event: "shortRest", steps: rows("c") }, { id: "s2", event: "longRest", steps: rows("d") }] }
    });
    const sanitize = GemConsequenceModel.inlineEffect;
    let sanitized = 0;
    GemConsequenceModel.inlineEffect = (value) => { sanitized += 1; return sanitize.call(GemConsequenceModel, value); };
    try {
      const vm = GemEventViewModelBuilder.build({ item: gem, user: game.user });
      assert.equal(vm.automations.length, 4);
      assert.equal(vm.automations[0].consequences[1].sentence, "Fires the SC Resources event Rage");
    } finally {
      GemConsequenceModel.inlineEffect = sanitize;
      game.modules.delete("sc-resources");
    }
    assert.ok(sanitized <= 4, `sanitized ${sanitized} times`);
    assert.deepEqual([eventReads, resourceReads], [1, 1]);
  });

  test("a socketed copy shows what this socketing granted, with ask again for the GM, and a permanent decision locks", async () => {
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: wardEvents({}, { permanence: "permanent" }) }), { gemEventChoices: { inserted: ["b"] } });
    const vm = socketedView(hostItem);
    assert.equal(vm.isSocketedCopy, true);
    assert.equal(vm.canEdit, false);
    assert.deepEqual(vm.instance.grant, {
      granted: [{ name: "Ward of Frost", img: "" }], mode: "player", rolled: false, result: "Kept for good: Ward of Frost", unavailable: []
    });
    assert.equal(vm.askAgain, true);
    // The grant's automation shows what the insertion granted.
    assert.deepEqual(vm.automations[0].last.text, "granted Ward of Frost");
    assert.deepEqual(vm.locked.granted, [{ name: "Ward of Frost", img: "", missing: false }]);
    assert.deepEqual(vm.locked.decidedBy, { mode: "player", name: "GM" });
    // The decided pool reads its rejected options from the reserve: no false "missing".
    assert.deepEqual(vm.automations[0].consequences[0].options.map((entry) => entry.missing), [false, false, false]);
  });

  test("a socketed decided gem with its automation off still grants its record and offers ask again; nothing else ran", async () => {
    const fixed = {
      stepId: "grant", pool: [{ type: "effect", id: "fire" }, { type: "effect", id: "frost" }, { type: "activity", id: "bolt" }],
      granted: [{ type: "effect", id: "fire" }, { type: "effect", id: "frost" }, { type: "activity", id: "bolt" }],
      names: ["Ward of Fire", "Ward of Frost", "Bolt"], mode: "player"
    };
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, {
      events: wardEvents({ enabled: false }, { permanence: "permanent", count: 3 }),
      flags: { [MODULE]: { gemEventsFixed: fixed } }
    }));
    const vm = socketedView(hostItem);

    assert.equal(vm.instance.outcome, "skipped-disabled");
    assert.equal(vm.askAgain, true);
    assert.equal(vm.instance.grant.result, "Kept for good: Ward of Fire, Ward of Frost, Bolt");
    assert.deepEqual(hostEffects(hostItem), ["fire", "frost", "glow"]);
    assert.deepEqual(chat, []);
  });

  test("a socketed decided gem names only what it granted here; what this host refused is the instance's", async () => {
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { static availableForItem() { return false; } };
    const fixed = {
      stepId: "grant", pool: [{ type: "effect", id: "fire" }, { type: "activity", id: "bolt" }, { type: "effect", id: "frost" }],
      granted: [{ type: "effect", id: "fire" }, { type: "activity", id: "bolt" }], names: ["Ward of Fire", "Bolt"], mode: "player"
    };
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, {
      events: wardEvents({}, { permanence: "permanent" }),
      flags: { [MODULE]: { gemEventsFixed: fixed } }
    }));
    const vm = socketedView(hostItem);

    assert.deepEqual(vm.instance.grant.granted.map((entry) => entry.name), ["Ward of Fire"]);
    assert.deepEqual(vm.instance.grant.unavailable, [{ name: "Bolt", reason: "Not available on this item" }]);
  });

  test("a socketed decided gem whose grant was removed keeps ask again", async () => {
    const fixed = {
      stepId: "old", pool: [{ type: "effect", id: "fire" }, { type: "effect", id: "frost" }],
      granted: [{ type: "effect", id: "frost" }], names: ["Ward of Frost"], mode: "player"
    };
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, {
      events: { inserted: { steps: [insertedChat] } },
      flags: { [MODULE]: { gemEventsFixed: fixed } }
    }));
    const vm = socketedView(hostItem);

    assert.equal(vm.askAgain, true);
    assert.deepEqual(vm.instance.grant.granted.map((entry) => entry.name), ["Ward of Frost"]);
  });

  test("a permanent decision says how it was made: by a player, by a draw, or the whole pool", () => {
    const decided = (fixed) => {
      const gem = editableGem(wardEvents({}, { permanence: "permanent" }));
      gem.flags[MODULE].gemEventsFixed = { stepId: "grant", names: [], ...fixed };
      return GemEventViewModelBuilder.build({ item: gem, user: game.user }).locked.decidedBy;
    };
    const fire = { type: "effect", id: "fire" };
    const frost = { type: "effect", id: "frost" };
    assert.deepEqual(decided({ pool: [fire, frost], granted: [frost], mode: "player", userId: "player" }), { mode: "player", name: "Ana" });
    assert.deepEqual(decided({ pool: [fire, frost], granted: [frost], mode: "player", userId: "gone" }), { mode: "player", name: "" });
    assert.deepEqual(decided({ pool: [fire, frost], granted: [fire], mode: "random" }), { mode: "random", name: "" });
    assert.deepEqual(decided({ pool: [fire, frost], granted: [fire, frost], mode: "player" }), { mode: "all", name: "" });
    // N of N in random mode is not a draw.
    assert.deepEqual(decided({ pool: [fire, frost], granted: [fire, frost], mode: "random" }), { mode: "all", name: "" });
  });
});

describe("gem event ask again and rests", () => {
  let originalAsk;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
    // A ready, empty sub-event index; socketing re-reads the item, as updateItem does.
    GemEventIndex.reset();
    GemEventIndex.bootstrap([]);
    resetNotedRests();
  });
  afterEach(() => {
    GemEventIndex.reset();
    cleanup(originalAsk);
  });

  const restChat = { id: "rest-chat", kind: "chatMessage", text: "{gem} now grants {granted}.", visibility: "everyone" };
  const restEvents = (grantExtra = {}, restSteps = [{ id: "rg", kind: "regrant" }, restChat], event = "shortRest") => ({
    ...wardEvents({}, grantExtra),
    socketed: { subEvents: [{ id: "sr", event, steps: restSteps }] }
  });

  /** A gem socketed by the GM (no owner online to ask), with `keys` picked. */
  async function socketed(events, keys = ["a"], hostOptions = {}) {
    const host = createHost({ owner: false, ...hostOptions });
    host.actor.isOwner = true;
    host.actor.update = async (patch) => applyPatch(host.actor, patch);
    const result = await SocketService.addGem(host.hostItem, 0, createGem(host.actor, { events }), { gemEventChoices: { inserted: keys } });
    assert.equal(result.success, true);
    GemEventIndex.refreshItem(host.hostItem);
    chat.length = 0;
    prompts.length = 0;
    return host;
  }
  const socketRef = (hostItem) => ({ hostUuid: hostItem.uuid, slotIndex: 0, gemInstanceId: slotOf(hostItem)._gemInstanceId });
  const effectBySource = (hostItem, sourceId) => hostItem.effects.contents.find((effect) => effect.flags[MODULE].sourceGem.sourceId === sourceId);
  const grantKeys = grantKeysOf;
  const rest = (actor, type = "short") => GemEventRestService.onRestCompleted(actor, {}, { type });

  test("ask again swaps only what changes: the rest keeps its documents, ids, state and uses", async () => {
    const { hostItem } = await socketed(wardEvents(), ["a"]);
    const glow = effectBySource(hostItem, "glow");
    glow.disabled = true;
    const mend = activityBySource(hostItem, "mend");
    mend.uses = { spent: 1 };
    const instanceId = slotOf(hostItem)._gemInstanceId;
    promptAnswer = ["b"];

    const result = await GemEventInstanceService.askAgain(socketRef(hostItem));

    assert.equal(result.success, true);
    assert.equal(prompts[0].mode, "askAgain");
    assert.equal(prompts[0].eventLabel, undefined);
    assert.deepEqual(prompts[0].current, ["a"]);
    assert.deepEqual(hostEffects(hostItem), ["frost", "glow"]);
    assert.equal(effectBySource(hostItem, "glow"), glow);
    assert.equal(effectBySource(hostItem, "glow").disabled, true);
    assert.equal(activityBySource(hostItem, "mend")._id, mend._id);
    assert.deepEqual(activityBySource(hostItem, "mend").uses, { spent: 1 });
    assert.equal(slotOf(hostItem)._gemInstanceId, instanceId);
    assert.deepEqual(grantKeys(hostItem), ["b"]);
    assert.deepEqual(slotOf(hostItem)._gemEvents.inserted.grant.names, ["Ward of Frost"]);
    assert.deepEqual(chat, []);
  });

  test("an activity that leaves takes its spent uses to the socket's copy; one that enters joins the slot's entry", async () => {
    const { hostItem } = await socketed(wardEvents(), ["c"]);
    activityBySource(hostItem, "bolt").uses = { spent: 2 };
    const mendId = activityBySource(hostItem, "mend")._id;

    promptAnswer = ["a"];
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).success, true);
    assert.deepEqual(hostActivities(hostItem), ["mend"]);
    assert.equal(ItemResolver.expandSnapshot(slotOf(hostItem)._gemData).system.activities.bolt.uses.spent, 2);
    let entry = hostItem.flags[MODULE].socketActivities[0];
    assert.deepEqual(entry.activityIds, [mendId]);

    promptAnswer = ["c"];
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).success, true);
    assert.deepEqual(hostActivities(hostItem), ["bolt", "mend"]);
    assert.deepEqual(activityBySource(hostItem, "bolt").uses, { spent: 2 });
    entry = hostItem.flags[MODULE].socketActivities[0];
    assert.deepEqual(entry.activityIds.sort(), [mendId, activityBySource(hostItem, "bolt")._id].sort());
    assert.equal(entry.activityMeta[activityBySource(hostItem, "bolt")._id].sourceId, "bolt");
  });

  test("ask again: keeping, cancelling or running out of time changes nothing", async () => {
    const { hostItem } = await socketed(wardEvents(), ["a"]);
    const before = deepClone(hostItem.flags[MODULE].sockets);

    promptAnswer = ["a"];
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).reason, "unchanged");
    promptAnswer = null;
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).reason, "gem-event-cancelled");
    assert.match(toasts.at(-1)[1], /not changed/);
    GemChoicePrompt.ask = async (request) => { request.onTimeout?.(); return null; };
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).reason, "gem-event-timeout");
    assert.deepEqual(hostItem.flags[MODULE].sockets, before);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
  });

  test("ask again draws again in random mode, without a prompt", async () => {
    // Drawn with 0.99 at insertion (a), with 0 now (b).
    const { hostItem } = await socketed(wardEvents({}, { mode: "random" }));
    assert.deepEqual(grantKeys(hostItem), ["a"]);
    CONFIG.Dice.randomUniform = () => 0;
    const result = await GemEventInstanceService.askAgain(socketRef(hostItem));
    assert.deepEqual(prompts, []);
    assert.equal(result.success, true);
    assert.equal(slotOf(hostItem)._gemEvents.inserted.grant.rolled, true);
    assert.deepEqual(grantKeys(hostItem), ["b"]);
  });

  test("ask again on a decided gem changes its decision: the new rejects go to the reserve, the new pick comes out of it", async () => {
    const { hostItem } = await socketed(wardEvents({}, { permanence: "permanent" }), ["b"]);
    promptAnswer = ["a"];
    assert.deepEqual(prompts, []);

    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).success, true);

    assert.equal(prompts[0].options.find((entry) => entry.key === "a").label, "Ward of Fire");
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
    const snapshot = ItemResolver.expandSnapshot(slotOf(hostItem)._gemData);
    assert.deepEqual(snapshot.effects.map((effect) => effect._id).sort(), ["fire", "glow"]);
    const fixed = snapshot.flags[MODULE].gemEventsFixed;
    assert.deepEqual(fixed.granted, [{ type: "effect", id: "fire" }]);
    assert.deepEqual(fixed.reserve.effects.map((effect) => effect._id), ["frost"]);
    assert.deepEqual(Object.keys(fixed.reserve.activities), ["bolt"]);
    assert.equal(slotOf(hostItem)._gemEvents.inserted.grant.permanent, true);
  });

  test("ask again refuses without N options able to take effect, on a changed socket, and for a player", async () => {
    // Both options granted (N of N); then the host stops taking Bolt.
    const events = wardEvents({}, { count: 2, options: [option("a", "effect", "fire"), option("c", "activity", "bolt")] });
    const { hostItem } = await socketed(events, ["a", "c"]);
    const before = deepClone(hostItem.flags[MODULE].sockets);
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { static availableForItem() { return false; } };

    const unavailable = await GemEventInstanceService.askAgain(socketRef(hostItem));
    assert.equal(unavailable.reason, "grant-unavailable");
    assert.match(toasts.at(-1)[1], /Not enough of this gem's options can take effect on Staff/);
    assert.equal((await GemEventInstanceService.askAgain({ ...socketRef(hostItem), gemInstanceId: "other" })).reason, "slot-changed");
    game.user.isGM = false;
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).reason, "permission-denied");
    assert.deepEqual(prompts, []);
    assert.deepEqual(hostItem.flags[MODULE].sockets, before);
  });

  test("a swap the host does not take is rolled back: the old grant stays, with its documents", async () => {
    const { hostItem } = await socketed(wardEvents(), ["a"]);
    const fire = effectBySource(hostItem, "fire").id;
    // A hook vetoes the new copy; the rollback's own writes go through.
    const create = hostItem.createEmbeddedDocuments.bind(hostItem);
    let vetoes = 1;
    hostItem.createEmbeddedDocuments = async (...args) => (vetoes-- > 0 ? [] : create(...args));
    promptAnswer = ["b"];

    const result = await GemEventInstanceService.askAgain(socketRef(hostItem));

    assert.equal(result.reason, "socket-write-cancelled");
    assert.deepEqual(grantKeys(hostItem), ["a"]);
    assert.equal(effectBySource(hostItem, "fire").id, fire);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
  });

  for (const generation of [13, 14]) {
    test(`a refused swap deletes the activity and metadata it added, as Foundry ${generation} merges updates`, async (t) => {
      const pool = [option("a", "effect", "fire"), option("b", "effect", "frost"), option("c", "activity", "bolt"), option("d", "activity", "mend")];
      const { actor, hostItem } = await socketed(wardEvents({}, { count: 2, options: pool }), ["a", "c"]);
      if (generation === 14) {
        game.release = { generation: 14 };
        globalThis._del = FOUNDRY_DELETE;
        t.after(() => delete globalThis._del);
      }
      mergeItemUpdatesLikeFoundry(actor);
      const metaFlag = Constants.FLAG_SOCKET_ACTIVITIES;
      const before = { activities: deepClone(hostItem.system.activities), meta: deepClone(hostItem.flags[MODULE][metaFlag]) };
      // A hook vetoes the new effect; the activity is written, then the swap is rolled back.
      const create = hostItem.createEmbeddedDocuments.bind(hostItem);
      let vetoes = 1;
      hostItem.createEmbeddedDocuments = async (...args) => (vetoes-- > 0 ? [] : create(...args));
      promptAnswer = ["b", "d"];

      const result = await GemEventInstanceService.askAgain(socketRef(hostItem));

      assert.equal(result.reason, "socket-write-cancelled");
      assert.deepEqual(grantKeys(hostItem), ["a", "c"]);
      assert.deepEqual(hostActivities(hostItem), ["bolt"]);
      assert.deepEqual(hostItem.system.activities, before.activities);
      assert.deepEqual(hostItem.flags[MODULE][metaFlag], before.meta);
      assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
    });
  }

  test("a rest swap the host refuses posts what is really granted, not the refused pick", async () => {
    const { actor, hostItem } = await socketed(restEvents(), ["a"]);
    const create = hostItem.createEmbeddedDocuments.bind(hostItem);
    let vetoes = 1;
    hostItem.createEmbeddedDocuments = async (...args) => (vetoes-- > 0 ? [] : create(...args));
    promptAnswer = ["b"];

    await rest(actor);

    assert.deepEqual(grantKeys(hostItem), ["a"]);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone now grants Ward of Fire."]);
  });

  test("a short rest: Keep writes nothing and posts {granted} as it is", async () => {
    const { actor, hostItem } = await socketed(restEvents(), ["a"]);
    const writes = [];
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (...args) => { writes.push(args); return update(...args); };
    GemChoicePrompt.ask = async (request) => { prompts.push(request); return { keys: request.current, kept: true }; };

    await rest(actor);

    assert.equal(prompts[0].mode, "rest");
    assert.equal(prompts[0].eventLabel, "Short rest");
    assert.deepEqual(prompts[0].current, ["a"]);
    assert.deepEqual(writes, []);
    assert.deepEqual(chat.map((message) => [message.content, message.flavor]), [["Ward Stone now grants Ward of Fire.", "Gem event · Short rest"]]);
  });

  test("a short rest swap writes the diff and the rest's result, and the copy shows it", async () => {
    const { actor, hostItem } = await socketed(restEvents(), ["a"]);
    promptAnswer = ["b"];

    await rest(actor);

    assert.deepEqual(hostEffects(hostItem), ["frost", "glow"]);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone now grants Ward of Frost."]);
    const state = slotOf(hostItem)._gemEvents;
    assert.deepEqual([state.rest.event, state.rest.automationId, state.rest.keys, state.rest.kept], ["shortRest", "sr", ["b"], false]);

    const slot = slotOf(hostItem);
    const copy = { ...ItemResolver.expandSnapshot(slot._gemData) };
    copy._source = deepClone(copy);
    copy[Constants.PROP_SOCKET_SOURCE] = { hostItem, slotIndex: 0, gemInstanceId: slot._gemInstanceId };
    const vm = GemEventViewModelBuilder.build({ item: copy, user: game.user });
    assert.equal(vm.automations.find((automation) => automation.id === "sr").last.text, "swapped to Ward of Frost");
    assert.deepEqual(vm.instance.rest.granted, [{ name: "Ward of Frost", img: "" }]);
  });

  test("a socketed copy shows an activity without its own image by its type's icon: grant, lock and rest swap", async () => {
    const pool = { options: [option("a", "effect", "fire"), option("b", "effect", "frost"), option("m", "activity", "mend")] };
    const copyView = (hostItem) => {
      const slot = slotOf(hostItem);
      const copy = { ...ItemResolver.expandSnapshot(slot._gemData) };
      copy._source = deepClone(copy);
      copy[Constants.PROP_SOCKET_SOURCE] = { hostItem, slotIndex: 0, gemInstanceId: slot._gemInstanceId };
      return GemEventViewModelBuilder.build({ item: copy, user: game.user });
    };

    const kept = await socketed(wardEvents({}, { ...pool, permanence: "permanent" }), ["m"]);
    const locked = copyView(kept.hostItem);
    assert.deepEqual(locked.instance.grant.granted, [{ name: "Mend", img: "heal.svg" }]);
    assert.deepEqual(locked.locked.granted, [{ name: "Mend", img: "heal.svg", missing: false }]);

    const { actor, hostItem } = await socketed(restEvents(pool), ["a"]);
    promptAnswer = ["m"];
    await rest(actor);
    assert.deepEqual(copyView(hostItem).instance.rest.granted, [{ name: "Mend", img: "heal.svg" }]);
  });

  test("a rest: cancelling or running out of time keeps the grant and still posts", async () => {
    const { actor, hostItem } = await socketed(restEvents(), ["a"]);
    promptAnswer = null;
    await rest(actor);
    GemChoicePrompt.ask = async (request) => { request.onTimeout?.(); return null; };
    await rest(actor);
    assert.deepEqual(grantKeys(hostItem), ["a"]);
    assert.equal(chat.length, 2);
  });

  test("a rest draws again in random mode; a permanent grant is not swapped but its message runs", async () => {
    const drawn = await socketed(restEvents({ mode: "random" }));
    assert.deepEqual(grantKeys(drawn.hostItem), ["a"]);
    CONFIG.Dice.randomUniform = () => 0;
    await rest(drawn.actor);
    assert.deepEqual(prompts, []);
    assert.deepEqual(grantKeys(drawn.hostItem), ["b"]);

    chat.length = 0;
    const kept = await socketed(restEvents({ permanence: "permanent" }), ["b"], { id: "actor-2" });
    await rest(kept.actor);
    assert.deepEqual(prompts, []);
    assert.deepEqual(grantKeys(kept.hostItem), ["b"]);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone now grants Ward of Frost."]);
  });

  test("only the matching rest of an owner runs; another kind of rest or a non-owner does nothing", async () => {
    const { actor } = await socketed(restEvents({}, undefined, "longRest"), ["a"]);
    // A short rest only counts the rest: no sub-event runs.
    await rest(actor, "short");
    assert.deepEqual(chat, []);
    assert.equal(rest(actor, "other"), null);
    actor.isOwner = false;
    assert.equal(rest(actor, "long"), null);
    actor.isOwner = true;
    promptAnswer = ["a"];
    await rest(actor, "long");
    assert.deepEqual(chat.map((message) => message.flavor), ["Gem event · Long rest"]);
  });

  test("a gem taken out while the rest's prompt is open gets no write and no message", async () => {
    const { actor, hostItem } = await socketed(restEvents(), ["a"]);
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      await SocketService.removeGem(hostItem, 0);
      chat.length = 0;
      return { keys: ["b"] };
    };
    await rest(actor);
    assert.equal(slotOf(hostItem).gem, null);
    assert.deepEqual(chat, []);
  });

  test("the actor's gems run one at a time, in order; a failing consequence stops neither the next one nor the next gem", async () => {
    const slots = [SocketSlot.makeDefault(), SocketSlot.makeDefault()];
    const host = createHost({ owner: false, slots });
    host.actor.isOwner = true;
    host.actor.update = async (patch) => applyPatch(host.actor, patch);
    await SocketService.addGem(host.hostItem, 0, createGem(host.actor, { id: "g1", events: restEvents() }), { gemEventChoices: { inserted: ["a"] } });
    await SocketService.addGem(host.hostItem, 1, createGem(host.actor, { id: "g2", name: "Keystone", events: restEvents() }), { gemEventChoices: { inserted: ["a"] } });
    GemEventIndex.refreshItem(host.hostItem);
    chat.length = 0;
    const order = [];
    let open = 0;
    GemChoicePrompt.ask = async (request) => {
      open += 1;
      assert.equal(open, 1);
      order.push(request.gem.name);
      await Promise.resolve();
      open -= 1;
      if (order.length === 1) throw new Error("prompt broke");
      return { keys: request.current, kept: true };
    };

    await rest(host.actor);

    assert.deepEqual(order, ["Ward Stone", "Keystone"]);
    // As in SC Resources, the regrant that failed does not stop its automation's message (CR-6 §4.2).
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone now grants Ward of Fire.", "Keystone now grants Ward of Fire."]);
  });

  test("in a world with rest events elsewhere, an actor without any leaves in O(1): its items are never read", async () => {
    await socketed(restEvents(), ["a"]);
    const { actor } = createHost({ id: "actor-2" });
    actor.isOwner = true;
    // Read at ready, like every world actor: its rests read nothing again.
    GemEventIndex.indexActors([actor]);
    Object.defineProperty(actor, "items", { get() { throw new Error("items read"); } });
    assert.equal(GemEventIndex.count > 0, true);
    assert.equal(rest(actor), null);
    assert.equal(rest(actor, "long"), null);
    // Before the index is ready nothing runs either.
    GemEventIndex.reset();
    const indexed = await socketed(restEvents(), ["a"], { id: "actor-3" });
    GemEventIndex.reset();
    assert.equal(rest(indexed.actor), null);
  });

  test("the query handler accepts a pre-selection only when it is the socket's grant", async () => {
    const { hostItem } = await socketed(wardEvents(), ["a"]);
    install({ isGM: false });
    documents.set(hostItem.uuid, hostItem);
    hostItem.actor.testUserPermission = (user) => user?.id === "player";
    const step = GemEventSchema.grantConsequence(automations(wardEvents()));
    const request = (current) => ({
      requestId: "r", hostUuid: hostItem.uuid, slotIndex: 0, gemRef: { instanceId: slotOf(hostItem)._gemInstanceId },
      replacing: false, event: "inserted", stepId: "grant", count: 1, unavailable: {}, mode: "rest", current,
      optionsHash: GemEventPromptService.optionsHash(step, 1)
    });
    promptAnswer = ["b"];
    assert.equal(await GemEventPromptService.handleQuery(request(["b"]), { user: game.users.get("gm") }), null);
    assert.deepEqual((await GemEventPromptService.handleQuery(request(["a"]), { user: game.users.get("gm") })).keys, ["b"]);
  });

  test("a decided grant is changed only by the GM's ask again: not by its owner, nor by a rest", async () => {
    const { hostItem } = await socketed(wardEvents({}, { permanence: "permanent" }), ["b"]);
    const before = deepClone(hostItem.flags[MODULE].sockets);
    const change = (extra = {}) => ({ gemInstanceId: slotOf(hostItem)._gemInstanceId, expectedKeys: ["b"], keys: ["a"], ...extra });

    assert.equal((await SocketService.commitGemGrants(hostItem, 0, change({ rest: { event: "shortRest", automationId: "sr" } }))).reason, "grant-permanent");
    game.user = game.users.get("player");
    hostItem.actor.testUserPermission = (user) => user?.id === "player";
    assert.equal((await SocketService.commitGemGrants(hostItem, 0, change())).reason, "grant-permanent");
    assert.deepEqual(hostItem.flags[MODULE].sockets, before);
  });

  test("Keep on a decided grant partly unavailable here keeps it as it is, short of N, and writes nothing", async () => {
    const fixed = {
      stepId: "grant", pool: [{ type: "effect", id: "fire" }, { type: "activity", id: "bolt" }, { type: "effect", id: "frost" }],
      granted: [{ type: "effect", id: "fire" }, { type: "activity", id: "bolt" }], names: ["Ward of Fire", "Bolt"], mode: "player"
    };
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { static availableForItem() { return false; } };
    const { actor, hostItem } = createHost({ owner: false });
    await SocketService.addGem(hostItem, 0, createGem(actor, {
      events: wardEvents({}, { permanence: "permanent" }), flags: { [MODULE]: { gemEventsFixed: fixed } }
    }));
    assert.deepEqual(grantKeys(hostItem), ["a"]);
    const before = deepClone(hostItem.flags[MODULE].sockets);
    const writes = [];
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (...args) => { writes.push(args); return update(...args); };
    GemChoicePrompt.ask = async (request) => { prompts.push(request); return { keys: request.current, kept: true }; };

    const result = await GemEventInstanceService.askAgain(socketRef(hostItem));

    assert.deepEqual([result.success, result.reason], [true, "unchanged"]);
    assert.equal(prompts.at(-1).count, 2);
    assert.deepEqual(prompts.at(-1).current, ["a"]);
    assert.deepEqual(writes, []);
    assert.deepEqual(hostItem.flags[MODULE].sockets, before);
  });

  test("a swap whose stored socket keeps the old copy of a decided gem is not a success: it is rolled back", async () => {
    const { actor, hostItem } = await socketed(wardEvents({}, { permanence: "permanent" }), ["b"]);
    const oldSnapshot = deepClone(slotOf(hostItem)._gemData);
    const update = actor.updateEmbeddedDocuments.bind(actor);
    let stale = 1;
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      const sockets = updates[0]?.[`flags.${MODULE}.sockets`];
      // Takes the keys and the activities, but keeps the socket's previous copy of the gem.
      if (sockets && stale-- > 0) sockets[0] = { ...sockets[0], _gemData: oldSnapshot };
      return update(type, updates, options);
    };
    promptAnswer = ["a"];

    const result = await GemEventInstanceService.askAgain(socketRef(hostItem));

    assert.equal(result.reason, "socket-write-cancelled");
    assert.deepEqual(grantKeys(hostItem), ["b"]);
    assert.deepEqual(hostEffects(hostItem), ["frost", "glow"]);
    assert.equal(GemEventSchema.readFixed(ItemResolver.expandSnapshot(slotOf(hostItem)._gemData)).granted[0].id, "frost");
  });

  test("with Foundry's merging updates, a swap drops the removed activities from the slot's entry", async () => {
    const { actor, hostItem } = await socketed(wardEvents(), ["c"]);
    // Foundry merges an object written at a path into the stored one.
    const merge = (target, patch) => {
      for (const [path, value] of Object.entries(patch)) {
        const current = path.split(".").reduce((node, key) => node?.[key], target);
        if (value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object") {
          applyPatch(target, { [path]: deepMerge(deepClone(current), value) });
        } else {
          applyPatch(target, { [path]: value });
        }
      }
    };
    const deepMerge = (base, extra) => {
      for (const [key, value] of Object.entries(extra)) {
        base[key] = value && typeof value === "object" && !Array.isArray(value) && base[key] && typeof base[key] === "object"
          ? deepMerge(base[key], value) : value;
      }
      return base;
    };
    actor.updateEmbeddedDocuments = async (_type, updates) => updates.map(({ _id, ...patch }) => {
      const item = actor.items.get(_id);
      merge(item, patch);
      return item;
    });
    const boltId = activityBySource(hostItem, "bolt")._id;
    const mendId = activityBySource(hostItem, "mend")._id;

    promptAnswer = ["a"];
    assert.equal((await GemEventInstanceService.askAgain(socketRef(hostItem))).success, true);

    const entry = hostItem.flags[MODULE].socketActivities[0];
    assert.deepEqual(entry.activityIds, [mendId]);
    assert.deepEqual(Object.keys(entry.activityMeta), [mendId]);
    assert.equal(Object.hasOwn(hostItem.system.activities, boltId), false);
  });
});

describe("gem event hit points and temporary grants", () => {
  let originalAsk;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
    GemEventIndex.reset();
    GemEventIndex.bootstrap([]);
    GemEventCoordinator.reset();
    GemEventCoordinator.refreshGm();
    GemEventLimiter.reset();
    resetNotedRests();
    game.combats = new TestCollection();
    game.combat = null;
  });
  afterEach(() => {
    GemEventIndex.reset();
    GemEventCoordinator.reset();
    GemEventLimiter.reset();
    delete game.combats;
    delete game.combat;
    cleanup(originalAsk);
  });

  const chatStep = (text) => ({ id: `chat-${text.length}`, kind: "chatMessage", text, visibility: "everyone" });
  const tempStep = (extra = {}) => ({
    id: "tmp", kind: "tempGrant", question: "Pick a boon",
    options: [option("b", "effect", "frost"), option("m", "activity", "mend")],
    count: 1, mode: "player", duration: { type: "untilShortRest" }, ...extra
  });
  const withSubEvents = (subEvents, grantExtra = {}) => ({ ...wardEvents({}, grantExtra), socketed: { subEvents } });

  /** A gem socketed by the GM (the executor), with `keys` picked, its actor at 20 hit points and indexed. */
  async function socketed(events, keys = ["a"], hostOptions = {}) {
    const host = createHost({ owner: false, ...hostOptions });
    host.actor.isOwner = true;
    host.actor.update = async (patch) => applyPatch(host.actor, patch);
    host.actor.system = { attributes: { hp: { value: 20, temp: 0 } } };
    const result = await SocketService.addGem(host.hostItem, 0, createGem(host.actor, { events }), { gemEventChoices: { inserted: keys } });
    assert.equal(result.success, true);
    GemEventIndex.refreshItem(host.hostItem);
    globalThis.fromUuidSync = (uuid) => (uuid === host.actor.uuid ? host.actor : null);
    chat.length = 0;
    prompts.length = 0;
    return host;
  }

  /** An actor update from `from` to `to` hit points, through both hooks. */
  function hit(actor, from, to, options = {}) {
    const hp = (value) => (typeof value === "number" ? { value, temp: 0 } : value);
    const changes = { system: { attributes: { hp: { value: hp(to).value } } } };
    actor.system.attributes.hp = hp(from);
    GemEventHitPointSource.onPreUpdate(actor, changes, options);
    actor.system.attributes.hp = hp(to);
    return GemEventHitPointSource.onUpdate(actor, changes, options);
  }

  function fight(actor, { id = "c1", round = 1, turn = 0 } = {}) {
    const combat = { id, round, turn, started: true, combatants: [{ actor }] };
    game.combats.set(id, combat);
    game.combat = combat;
    return combat;
  }

  const temporary = (hostItem) => slotOf(hostItem)._gemEvents.temporary ?? [];
  const tempCopies = (hostItem) => [
    ...hostItem.effects.contents.filter((effect) => effect.flags[MODULE].sourceGem.temp),
    ...Object.values(hostItem.system.activities).filter((activity) => activity.flags[MODULE].sourceGem.temp)
  ].map((document) => document.flags[MODULE].sourceGem.sourceId).sort();

  test("a client that never loaded the token's scene indexes the actor when a stamped update arrives, and runs it", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]));
    // The player's client, on the scene, stamps the update.
    const options = {};
    const changes = { system: { attributes: { hp: { value: 12 } } } };
    GemEventHitPointSource.onPreUpdate(actor, changes, options);
    assert.ok(options[MODULE][GemEventHitPointSource.STAMPS][actor.uuid]);

    // The GM (executor) never opened that scene: its index has no entry for this unlinked token's actor.
    GemEventIndex.removeActor(actor.uuid);
    assert.equal(GemEventIndex.isIndexed(actor), false);
    actor.system.attributes.hp = { value: 12, temp: 0 };
    await GemEventHitPointSource.onUpdate(actor, changes, options);

    assert.equal(GemEventIndex.has(actor, "damageTaken"), true);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 8."]);
  });

  test("a record an item hook started with one item is read in full when a stamped update arrives", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]));
    const other = createTestItem({ id: "host-2", name: "Shield", type: "equipment", actor, parent: actor,
      system: { activities: {}, equipped: true }, flags: { [MODULE]: { sockets: [SocketSlot.makeDefault()] } } });
    other.uuid = `Actor.${actor.id}.Item.host-2`;
    actor.items.set(other.id, other);
    documents.set(other.uuid, other);
    const healing = withSubEvents([{ id: "h", event: "healed", steps: [chatStep("{gem} glows.")] }]);
    assert.equal((await SocketService.addGem(other, 0, createGem(actor, { id: "g2", name: "Keystone", events: healing }), { gemEventChoices: { inserted: ["a"] } })).success, true);
    chat.length = 0;
    const options = {};
    const changes = { system: { attributes: { hp: { value: 12 } } } };
    GemEventIndex.refreshItem(other);
    GemEventHitPointSource.onPreUpdate(actor, changes, options);

    // The GM never opened the scene: only the Shield's item hook (updateItem) reached its index.
    GemEventIndex.removeActor(actor.uuid);
    GemEventIndex.refreshItem(other);
    assert.equal(GemEventIndex.has(actor, "healed"), true);
    assert.equal(GemEventIndex.has(actor, "damageTaken"), false);
    actor.system.attributes.hp = { value: 12, temp: 0 };
    await GemEventHitPointSource.onUpdate(actor, changes, options);

    assert.equal(GemEventIndex.has(actor, "healed"), true);
    assert.equal(GemEventIndex.has(actor, "damageTaken"), true);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 8."]);
    // Read in full once: the next stamped update reads no item.
    const items = actor.items;
    actor.items = new Proxy(items, { get: () => { throw new Error("items read"); } });
    try {
      GemEventIndex.ensureActor(actor);
    } finally {
      actor.items = items;
    }
  });

  test("the client that changes the hit points of a token it never read reads it once, and stamps the update", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]));
    // Another indexed actor: the world has gem events, so the hooks do not leave at once.
    await socketed(withSubEvents([{ id: "h", event: "healed", steps: [chatStep("{gem} glows.")] }]), ["a"], { id: "actor-2" });
    // A macro on a token of a scene this client never loaded.
    GemEventIndex.removeActor(actor.uuid);

    await hit(actor, 20, 12);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 8."]);
    // Read in full once: the next update's check reads no item.
    const items = actor.items;
    Object.defineProperty(actor, "items", { configurable: true, get() { throw new Error("items read"); } });
    try {
      GemEventIndex.ensureActor(actor);
    } finally {
      Object.defineProperty(actor, "items", { configurable: true, writable: true, value: items });
    }
  });

  test("a macro on the world's only token with gem events, in a scene this client never loaded, is stamped and runs", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]));
    GemEventIndex.removeActor(actor.uuid);
    assert.equal(GemEventIndex.count, 0);

    await hit(actor, 20, 12);

    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 8."]);
  });

  test("a stamped event this client does not hold makes it read the actor again, even with other events held", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "h", event: "healed", steps: [chatStep("{gem} glows.")] },
      { id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }
    ]));
    // The stamping client holds both events.
    const options = {};
    const changes = { system: { attributes: { hp: { value: 12 } } } };
    GemEventHitPointSource.onPreUpdate(actor, changes, options);
    assert.deepEqual(options[MODULE][GemEventHitPointSource.STAMPS][actor.uuid].events.sort(), ["damageTaken", "healed"]);

    // This client read the token when its base actor's gem had only Healed.
    const slots = hostItem.flags[MODULE].sockets;
    const marker = slots[0]._gemEventsOn;
    slots[0]._gemEventsOn = marker.filter((entry) => entry.event === "healed");
    GemEventIndex.rereadActor(actor);
    assert.equal(GemEventIndex.has(actor, "damageTaken"), false);
    slots[0]._gemEventsOn = marker;

    actor.system.attributes.hp = { value: 12, temp: 0 };
    await GemEventHitPointSource.onUpdate(actor, changes, options);

    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 8."]);
  });

  test("a stamped update for an actor this client read without entries reads it again and runs", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]));
    // This client read the token before its base actor gave it the gem (no item hook of its own).
    GemEventIndex.removeActor(actor.uuid);
    const items = actor.items;
    actor.items = [];
    GemEventIndex.indexActors([actor]);
    actor.items = items;
    assert.equal(GemEventIndex.isIndexed(actor), false);

    // Another client, which holds the gem, stamped the update.
    const options = { [MODULE]: { [GemEventHitPointSource.STAMPS]: { [actor.uuid]: { key: "k1", hp: { value: 20, temp: 0 } } } } };
    actor.system.attributes.hp = { value: 12, temp: 0 };
    await GemEventHitPointSource.onUpdate(actor, { system: { attributes: { hp: { value: 12 } } } }, options);

    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 8."]);
  });

  test("a queued hit point run finds its gem by instance when an earlier socket was removed meanwhile", async () => {
    const { actor, hostItem } = await socketed(
      withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]),
      ["a"],
      { slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] }
    );
    // Move the gem to the second socket: socketed() fills the first.
    const moved = await SocketService.addGem(hostItem, 1, createGem(actor, { id: "g2", events: withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] }]) }), { gemEventChoices: { inserted: ["a"] } });
    assert.equal(moved.success, true);
    GemEventIndex.refreshItem(hostItem);
    const [queued] = GemAutomationRunner.targets(actor, "damageTaken").filter((target) => target.slotIndex === 1);
    assert.ok(queued);

    // The first socket goes before the queued run starts: the gem is now in socket 0.
    await SocketService.removeSlotWithContents(hostItem, 0, { bypassPermission: true });
    assert.equal(slotOf(hostItem, 0)._gemInstanceId, queued.gemInstanceId);
    chat.length = 0;

    assert.equal(await GemAutomationRunner.run({ ...queued, event: "damageTaken", amount: 5 }), true);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 5."]);
  });

  test("an update nobody stamped reads nothing of an actor the index does not know", () => {
    const unknown = new Proxy({ uuid: "Scene.s.Token.t.Actor.x" }, {
      get(target, key) {
        if (key in target) return target[key];
        throw new Error(`read ${String(key)}`);
      }
    });
    assert.equal(GemEventHitPointSource.onUpdate(unknown, { system: { attributes: { hp: { value: 1 } } } }, {}), null);
    assert.equal(GemEventIndex.isIndexed(unknown), false);
  });

  test("damage, healing and dropping to 0 run their sub-events once each, with {amount}", async () => {
    const { actor } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] },
      { id: "h", event: "healed", steps: [chatStep("{gem} glows for {amount}.")] },
      { id: "z", event: "droppedToZero", steps: [chatStep("{gem} cracks at {amount}.")] }
    ]));

    const options = {};
    await hit(actor, 20, 12, options);
    // The same update seen again (same stamp) runs nothing.
    assert.equal(GemEventHitPointSource.onUpdate(actor, {}, options), null);
    await hit(actor, 12, { value: 15, temp: 2 });
    await hit(actor, { value: 15, temp: 2 }, 0);

    assert.deepEqual(chat.map((message) => [message.content, message.flavor]), [
      ["Ward Stone absorbs 8.", "Gem event · Takes damage"],
      // 12 → 15 current and 2 temporary: healing counts the 3 current hit points only.
      ["Ward Stone glows for 3.", "Gem event · Is healed"],
      ["Ward Stone absorbs 17.", "Gem event · Takes damage"],
      ["Ward Stone cracks at 15.", "Gem event · Drops to 0 hit points"]
    ]);
  });

  test("a batch update shares one options object: each actor fires with its own hit points (all preUpdates first)", async () => {
    const subEvents = withSubEvents([
      { id: "d", event: "damageTaken", steps: [chatStep("{actor} takes {amount}.")] },
      { id: "h", event: "healed", steps: [chatStep("{actor} heals {amount}.")] }
    ]);
    const first = (await socketed(subEvents, ["a"], { id: "actor-1" })).actor;
    const second = (await socketed(subEvents, ["a"], { id: "actor-2" })).actor;
    first.name = "First";
    second.name = "Second";
    first.system.attributes.hp = { value: 20, temp: 0 };
    second.system.attributes.hp = { value: 5, temp: 0 };
    const changes = (value) => ({ system: { attributes: { hp: { value } } } });
    // Like Foundry v14's batch: every preUpdateActor, then every updateActor, one options object.
    const options = {};
    GemEventHitPointSource.onPreUpdate(first, changes(14), options);
    GemEventHitPointSource.onPreUpdate(second, changes(9), options);
    options.dnd5e = { hp: { value: 5, temp: 0 } }; // dnd5e keeps only the last actor's copy
    first.system.attributes.hp = { value: 14, temp: 0 };
    second.system.attributes.hp = { value: 9, temp: 0 };
    await GemEventHitPointSource.onUpdate(first, changes(14), options);
    await GemEventHitPointSource.onUpdate(second, changes(9), options);

    assert.deepEqual(chat.map((message) => message.content).sort(), ["First takes 6.", "Second heals 4."]);
  });

  test("the hooks leave in O(1): no index, no hit points, another actor, a chained or rest update, another client", async () => {
    const throwing = new Proxy({}, { get() { throw new Error("changes read"); } });
    const options = {};
    // A world actor: ready read it.
    const none = { uuid: "Actor.none", items: [] };
    GemEventIndex.indexActors([none]);
    GemEventHitPointSource.onPreUpdate(none, throwing, options);
    assert.deepEqual(options, {});
    // A combat without temporary grants: its updates are not read.
    assert.equal(GemEventTemporaryService.onUpdateCombat({ id: "elsewhere" }, throwing), null);
    assert.equal(GemEventTemporaryService.onDeleteCombat({ id: "elsewhere" }), null);

    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("hit")] }]));
    const bystander = createHost({ id: "actor-2" }).actor;
    // Read at ready, like every world actor (a scene's tokens are read at canvasReady): nothing is read again.
    GemEventIndex.indexActors([bystander]);
    Object.defineProperty(bystander, "items", { get() { throw new Error("items read"); } });
    const stamped = {};
    GemEventHitPointSource.onPreUpdate(bystander, { system: { attributes: { hp: { value: 1 } } } }, stamped);
    assert.deepEqual(stamped, {});
    const noHp = {};
    GemEventHitPointSource.onPreUpdate(actor, { name: "Renamed" }, noHp);
    assert.deepEqual(noHp, {});
    const chained = { [MODULE]: { gemEventDepth: 1 } };
    GemEventHitPointSource.onPreUpdate(actor, { system: { attributes: { hp: { value: 1 } } } }, chained);
    assert.equal(chained[MODULE].hpEvents, undefined);

    assert.equal(hit(actor, 20, 10, { isRest: true }), null);
    game.users.activeGM = null;
    game.user = game.users.get("player");
    GemEventCoordinator.refreshGm();
    assert.equal(hit(actor, 10, 5), null);
    assert.deepEqual(chat, []);
  });

  test("a limited automation whose condition failed does not use the round: equipped later in the round, it runs", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", limit: "oncePerRound", condition: { type: "hostEquipped" }, steps: [chatStep("{gem} absorbs {amount}.")] }
    ]));
    fight(actor);
    hostItem.system.equipped = false;
    await hit(actor, 20, 18);
    assert.deepEqual(chat, []);

    hostItem.system.equipped = true;
    await hit(actor, 18, 15);
    await hit(actor, 15, 14);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 3."]);
  });

  test("the same gem instance on two hosts (a duplicated item) has a limit on each", async () => {
    const events = withSubEvents([{ id: "d", event: "damageTaken", limit: "oncePerRound", steps: [chatStep("{gem} absorbs {amount}.")] }]);
    const first = await socketed(events);
    // A copy of the item on another actor carries the same sockets, gem instance included.
    const second = createHost({ id: "actor-2", slots: deepClone(first.hostItem.flags[MODULE].sockets) });
    second.actor.system = { attributes: { hp: { value: 20, temp: 0 } } };
    second.hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG] = true;
    GemEventIndex.refreshItem(second.hostItem);
    assert.equal(slotOf(second.hostItem)._gemInstanceId, slotOf(first.hostItem)._gemInstanceId);
    const combat = { id: "c1", round: 1, turn: 0, started: true, combatants: [{ actor: first.actor }, { actor: second.actor }] };
    game.combats.set(combat.id, combat);
    game.combat = combat;

    await hit(first.actor, 20, 18);
    await hit(second.actor, 20, 17);

    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 2.", "Ward Stone absorbs 3."]);

    // The gem leaves the first copy: only that host's limit goes; the second keeps its round.
    GemEventIndex.onInstancesLeft((left) => GemEventLimiter.forgetInstances(left));
    assert.equal((await SocketService.removeGem(first.hostItem, 0)).success, true);
    GemEventIndex.refreshItem(first.hostItem);
    chat.length = 0;
    await hit(second.actor, 17, 16);
    assert.deepEqual(chat, []);
  });

  test("temporary hit points are not healing; damage still counts what they absorb; 0 HP follows current hit points", async () => {
    const { actor } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] },
      { id: "h", event: "healed", steps: [chatStep("{gem} glows for {amount}.")] },
      { id: "z", event: "droppedToZero", steps: [chatStep("{gem} cracks at {amount}.")] }
    ]));
    const said = async (from, to) => {
      chat.length = 0;
      await hit(actor, from, to);
      return chat.map((message) => message.content);
    };

    // Full hit points, 5 temporary gained: nothing.
    assert.deepEqual(await said({ value: 20, temp: 0 }, { value: 20, temp: 5 }), []);
    // 3 regained and 2 temporary gained in the same update: healed 3.
    assert.deepEqual(await said({ value: 10, temp: 0 }, { value: 13, temp: 2 }), ["Ward Stone glows for 3."]);
    // Damage that takes the 5 temporary and 3 current: 8.
    assert.deepEqual(await said({ value: 20, temp: 5 }, { value: 17, temp: 0 }), ["Ward Stone absorbs 8."]);
    // Damage taken only by temporary hit points: damage, current unchanged.
    assert.deepEqual(await said({ value: 20, temp: 5 }, { value: 20, temp: 1 }), ["Ward Stone absorbs 4."]);
    // 3 regained while 2 temporary go: healed 3, and the total rose, so no damage.
    assert.deepEqual(await said({ value: 10, temp: 2 }, { value: 13, temp: 0 }), ["Ward Stone glows for 3."]);
    // Dropping to 0 through temporary and current hit points: 8 damage, cracks at the 5 current.
    assert.deepEqual(await said({ value: 5, temp: 3 }, { value: 0, temp: 0 }), ["Ward Stone absorbs 8.", "Ward Stone cracks at 5."]);
  });

  test("changing only the hit point capacity (max, tempmax) is neither damage nor healing", async () => {
    const { actor } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] },
      { id: "h", event: "healed", steps: [chatStep("{gem} glows for {amount}.")] }
    ]));
    // dnd5e derives the current value from the capacity: 20 stored, -5 temporary max shows 15.
    const capacity = (tempmax, shown) => {
      const options = {};
      const changes = { system: { attributes: { hp: { tempmax } } } };
      actor.system.attributes.hp = { value: 20, temp: 0 };
      GemEventHitPointSource.onPreUpdate(actor, changes, options);
      actor.system.attributes.hp = { value: shown, temp: 0 };
      return GemEventHitPointSource.onUpdate(actor, changes, options);
    };
    await capacity(-5, 15);
    await capacity(0, 20);
    assert.deepEqual(chat, []);
    // The flattened form of a capacity change is not one either; a value change still is.
    const flat = {};
    GemEventHitPointSource.onPreUpdate(actor, { "system.attributes.hp.max": 30 }, flat);
    assert.equal(flat[MODULE]?.[GemEventHitPointSource.STAMPS], undefined);
    await hit(actor, 20, 18);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone absorbs 2."]);
  });

  test("an NPC sheet that sends its whole form while only the temporary max changed fires nothing", async () => {
    const { actor } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [chatStep("{gem} absorbs {amount}.")] },
      { id: "h", event: "healed", steps: [chatStep("{gem} glows for {amount}.")] }
    ]));
    // The sheet submits value and temp unchanged with the new tempmax; Foundry's diff keeps only tempmax.
    const edit = (tempmax, shown) => {
      const options = {};
      actor.system.attributes.hp = { value: 20, temp: 0 };
      GemEventHitPointSource.onPreUpdate(actor, { system: { attributes: { hp: { value: 20, temp: 0, tempmax } } } }, options);
      actor.system.attributes.hp = { value: shown, temp: 0 };
      return GemEventHitPointSource.onUpdate(actor, { system: { attributes: { hp: { tempmax } } } }, options);
    };
    await edit(-5, 15);
    await edit(0, 20);
    assert.deepEqual(chat, []);
  });

  test("once per turn and once per round hold within a combat only", async () => {
    const { actor } = await socketed(withSubEvents([
      { id: "t", event: "damageTaken", limit: "oncePerTurn", steps: [chatStep("turn")] },
      { id: "r", event: "healed", limit: "oncePerRound", steps: [chatStep("round")] }
    ]));
    await hit(actor, 20, 19);
    await hit(actor, 19, 18);
    assert.equal(chat.length, 2);

    const combat = fight(actor);
    await hit(actor, 18, 17);
    await hit(actor, 17, 16);
    await hit(actor, 16, 17);
    combat.turn = 1;
    await hit(actor, 17, 16);
    await hit(actor, 16, 17);
    combat.round = 2;
    await hit(actor, 17, 18);
    assert.deepEqual(chat.slice(2).map((message) => message.content), ["turn", "round", "turn", "round"]);
  });

  test("a temporary grant: the owner picks, the copy is marked, the state and the copy show it", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep(), chatStep("{gem} grants {granted} for {duration}.")] }
    ]));
    promptAnswer = ["m"];

    await hit(actor, 20, 13);

    assert.deepEqual([prompts[0].mode, prompts[0].duration, prompts[0].event, prompts[0].amount, prompts[0].eventLabel, prompts[0].permanent],
      ["temp", "until the next short rest", "damageTaken", 7, "Takes damage", false]);
    assert.deepEqual(tempCopies(hostItem), ["mend"]);
    assert.deepEqual(temporary(hostItem).map((entry) => [entry.automationId, entry.names, entry.expires]), [["d", ["Mend"], { type: "untilShortRest" }]]);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone grants Mend for until the next short rest."]);

    const slot = slotOf(hostItem);
    const copy = { ...ItemResolver.expandSnapshot(slot._gemData) };
    copy._source = deepClone(copy);
    copy[Constants.PROP_SOCKET_SOURCE] = { hostItem, slotIndex: 0, gemInstanceId: slot._gemInstanceId };
    const vm = GemEventViewModelBuilder.build({ item: copy, user: game.user });
    assert.deepEqual(vm.instance.temporary, [{ name: "Mend", img: "heal.svg", kind: "activity", from: "Takes damage", expires: { type: "untilShortRest" } }]);
  });

  test("the first rest of a token this client never read runs its rest automations", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "s", event: "shortRest", steps: [chatStep("{gem} rests.")] }]));
    // A token of a scene this client never loaded: the index has not read its actor.
    GemEventIndex.removeActor(actor.uuid);
    assert.equal(GemEventIndex.isIndexed(actor), false);

    await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });

    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone rests."]);
  });

  test("a rest while the insertion's temporary grant is being picked: the pick grants nothing the rest ended", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    // The gem's only automation: Inserted, a temporary grant until the next short rest. Nothing is indexed for the actor.
    const events = { inserted: { steps: [tempStep()] } };
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      assert.equal(GemEventIndex.isIndexed(actor), false);
      // The actor finishes a short rest while the dialog is open.
      await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      return { keys: ["m"] };
    };

    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events }))).success, true);

    assert.equal(prompts.length, 1);
    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("two clients: the player answers the insertion's temporary grant while the GM rests the character; nothing the rest ended is granted", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    const events = { inserted: { steps: [tempStep()] } };
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      // The socket records the pending pick, written with the insertion.
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilShortRest" }]);
      assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], true);
      // The GM's client: its index is built from the documents only (nothing in memory from the player's client).
      GemEventIndex.reset();
      GemEventIndex.bootstrap([actor]);
      assert.equal(GemEventIndex.isIndexed(actor), true);
      await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      return { keys: ["m"] };
    };

    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events }))).success, true);

    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(tempCopies(hostItem), []);
    // The pick is over: the mark is gone, and so is the item's index flag.
    assert.equal(slotOf(hostItem)._gemEvents.pendingTemporary, undefined);
    assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], false);
  });

  test("two Inserted automations with temporary grants: a rest while the first is answered ends the second's grant too", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    const events = { socketed: { subEvents: [
      { id: "first", event: "inserted", steps: [tempStep({ question: "First boon" })] },
      { id: "second", event: "inserted", steps: [tempStep({ question: "Second boon" })] }
    ] } };
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      if (prompts.length === 1) {
        assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary.map((entry) => entry.automationId), ["first", "second"]);
        // The GM's client rests the character while the owner answers the first pick.
        GemEventIndex.reset();
        GemEventIndex.bootstrap([actor]);
        await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
        assert.equal(slotOf(hostItem)._gemEvents.pendingTemporary, undefined);
      }
      return { keys: ["m"] };
    };

    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events }))).success, true);

    assert.deepEqual(tempCopies(hostItem), []);
    assert.deepEqual(temporary(hostItem), []);
  });

  test("replacing: a rest during the old gem's Extracted message ends the new gem's Inserted temporary grant", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    const old = createGem(actor, { id: "old", events: { extracted: { steps: [{ id: "out", kind: "chatMessage", text: "Old gem extracted.", visibility: "everyone" }] } } });
    const next = createGem(actor, { id: "new", events: { inserted: { steps: [tempStep()] } } });
    assert.equal((await SocketService.addGem(hostItem, 0, old)).success, true);
    const create = ChatMessage.create;
    ChatMessage.create = async (data) => {
      if (data.content === "Old gem extracted.") {
        // The GM's client rests the character while the old gem's message goes out.
        GemEventIndex.reset();
        GemEventIndex.bootstrap([actor]);
        await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      }
      return create(data);
    };
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      return { keys: ["m"] };
    };

    assert.equal((await SocketService.addGem(hostItem, 0, next)).success, true);

    assert.deepEqual(tempCopies(hostItem), []);
    assert.deepEqual(temporary(hostItem), []);
  });

  test("replacing: a rest while the old gem goes back to the inventory ends the new gem's Inserted temporary grant", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { id: "old", name: "Ruby" }))).success, true);
    const next = createGem(actor, { id: "new", events: { inserted: { steps: [tempStep()] } } });
    const returnOne = InventoryService.returnOne;
    let rest = null;
    InventoryService.returnOne = async (...args) => {
      // The pick's mark is stored; the GM's client rests the character while the old gem goes back.
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilShortRest" }]);
      GemEventIndex.reset();
      GemEventIndex.bootstrap([actor]);
      // Not awaited here: the rest clears the mark on the host's queue, after this insertion.
      rest = GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      return returnOne.apply(InventoryService, args);
    };
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      return { keys: ["m"] };
    };

    try {
      assert.equal((await SocketService.addGem(hostItem, 0, next)).success, true);
    } finally {
      InventoryService.returnOne = returnOne;
    }
    assert.ok(rest);
    await rest;

    assert.deepEqual(tempCopies(hostItem), []);
    assert.deepEqual(temporary(hostItem), []);
  });

  test("a rest that ends before the socket write keeps the new gem's Inserted temporary grant", async () => {
    const { actor, hostItem } = createHost({ owner: false, slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    // Another gem with events keeps the actor indexed: its rests are counted.
    const watcher = { socketed: { subEvents: [{ id: "w", event: "damageTaken", steps: [{ id: "c", kind: "chatMessage", text: "!" }] }] } };
    assert.equal((await SocketService.addGem(hostItem, 1, createGem(actor, { id: "watcher", events: watcher }))).success, true);
    const next = createGem(actor, { id: "new", events: { inserted: { steps: [tempStep()] } } });
    const applyGemEffects = EffectService.applyGemEffects;
    let rest = null;
    EffectService.applyGemEffects = async (...args) => {
      if (!rest) {
        // The GM's client rests the character before the socket is written (no pending mark yet).
        assert.equal(slotOf(hostItem).gem, null);
        GemEventIndex.reset();
        GemEventIndex.bootstrap([actor]);
        assert.equal(GemEventIndex.isIndexed(actor), true);
        rest = GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
        await rest;
      }
      return applyGemEffects.apply(EffectService, args);
    };
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      return { keys: ["m"] };
    };

    try {
      assert.equal((await SocketService.addGem(hostItem, 0, next)).success, true);
    } finally {
      EffectService.applyGemEffects = applyGemEffects;
    }

    assert.ok(rest);
    assert.equal(prompts.length, 1);
    assert.equal(temporary(hostItem).length, 1);
  });

  test("a pending mark left by a client that went away is cleared by the first rest that ends it; a late answer is refused", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    const events = { inserted: { steps: [tempStep()] } };
    let answer;
    let opened;
    const prompted = new Promise((resolve) => { opened = resolve; });
    // The prompt stays open: the player's client reloads with it on screen.
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      opened();
      return new Promise((resolve) => { answer = resolve; });
    };
    const insertion = SocketService.addGem(hostItem, 0, createGem(actor, { events }));
    await prompted;
    assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilShortRest" }]);

    // Another client: its index comes from the documents; the actor rests. The mark and the item flag go.
    GemEventIndex.reset();
    GemEventIndex.bootstrap([actor]);
    await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
    assert.equal(slotOf(hostItem)._gemEvents.pendingTemporary, undefined);
    assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], false);
    GemEventIndex.refreshItem(hostItem);
    assert.equal(GemEventIndex.isIndexed(actor), false);

    // The old pick still answers: the rest's generation refuses it.
    answer({ keys: ["m"] });
    assert.equal((await insertion).success, true);
    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("a rest automation that waits in the actor's queue past a later short rest grants nothing that rest ended", async () => {
    const events = withSubEvents([{ id: "l", event: "longRest", steps: [tempStep()] }]);
    const { actor, hostItem } = await socketed(events);
    const other = createTestItem({ id: "host-2", name: "Shield", type: "equipment", actor, parent: actor,
      system: { activities: {}, equipped: true }, flags: { [MODULE]: { sockets: [SocketSlot.makeDefault()] } } });
    other.uuid = `Actor.${actor.id}.Item.host-2`;
    other.sort = 1;
    hostItem.sort = 0;
    actor.items.set(other.id, other);
    documents.set(other.uuid, other);
    assert.equal((await SocketService.addGem(other, 0, createGem(actor, { id: "g2", name: "Keystone", events }), { gemEventChoices: { inserted: ["a"] } })).success, true);
    GemEventIndex.refreshItem(other);
    let later = null;
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      // While the first gem's pick is open, the actor finishes a short rest; the second gem's run waits behind it.
      if (prompts.length === 1) later = GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      return { keys: ["m"] };
    };

    await GemEventRestService.onRestCompleted(actor, {}, { type: "long" });
    await later;

    assert.equal(prompts.length, 2);
    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(temporary(other), []);
  });

  /** An insertion whose Inserted temporary grant prompt stays open until `close` is called. */
  async function pendingInsertion({ update } = {}) {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = update ?? (async (patch) => applyPatch(actor, patch));
    let opened;
    let answer;
    const prompted = new Promise((resolve) => { opened = resolve; });
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      opened();
      return new Promise((resolve) => { answer = resolve; });
    };
    const insertion = SocketService.addGem(hostItem, 0, createGem(actor, { events: { inserted: { steps: [tempStep()] } } }));
    await prompted;
    GemEventIndex.reset();
    GemEventIndex.bootstrap([actor]);
    return { actor, hostItem, close: async () => { answer(null); await insertion; } };
  }

  test("a rest clears only the marks pending when it happened, not one a pick opened right after it", async () => {
    const { actor, hostItem, close } = await pendingInsertion();
    try {
      const rested = GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      // A pick opened right after the rest (it already holds the new generation) marks the socket.
      const state = slotOf(hostItem)._gemEvents;
      state.pendingTemporary = [...state.pendingTemporary, { automationId: "later", type: "untilShortRest" }];
      GemEventIndex.refreshItem(hostItem);
      await rested;
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "later", type: "untilShortRest" }]);
    } finally {
      await close();
    }
  });

  test("a rest whose generation was not stored keeps the pending marks for the next rest", async () => {
    let refuse = true;
    const { actor, hostItem, close } = await pendingInsertion({
      update: async (patch) => {
        if (refuse) throw new Error("update refused");
        return applyPatch(actor, patch);
      }
    });
    try {
      await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilShortRest" }]);
      refuse = false;
      await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      assert.equal(slotOf(hostItem)._gemEvents.pendingTemporary, undefined);
    } finally {
      await close();
    }
  });

  test("a rest whose actor update a preUpdateActor hook vetoed (no error, nothing stored) keeps the pending marks", async () => {
    // As Foundry v13/v14: a preUpdateActor returning false resolves the update to undefined without throwing.
    const { actor, hostItem, close } = await pendingInsertion({ update: async () => undefined });
    try {
      await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilShortRest" }]);
    } finally {
      await close();
    }
  });

  test("a long rest stored without its long token keeps the marks a long rest ends", async () => {
    let actorRef;
    const { actor, hostItem, close } = await pendingInsertion({
      // A hook drops the long token from the update; the rest is otherwise stored.
      update: async (patch) => {
        const kept = Object.fromEntries(Object.entries(patch).filter(([key]) => !key.endsWith(".long")));
        return applyPatch(actorRef, kept);
      }
    });
    actorRef = actor;
    try {
      const state = slotOf(hostItem)._gemEvents;
      state.pendingTemporary = [{ automationId: "inserted", type: "untilLongRest" }];
      GemEventIndex.refreshItem(hostItem);
      await GemEventRestService.onRestCompleted(actor, {}, { type: "long" });
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilLongRest" }]);
    } finally {
      await close();
    }
  });

  test("a short rest leaves a pending mark until the next long rest; the long rest clears it", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    const events = { inserted: { steps: [tempStep({ duration: { type: "untilLongRest" } })] } };
    let opened;
    let answer;
    const prompted = new Promise((resolve) => { opened = resolve; });
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      opened();
      return new Promise((resolve) => { answer = resolve; });
    };
    const insertion = SocketService.addGem(hostItem, 0, createGem(actor, { events }));
    await prompted;
    GemEventIndex.reset();
    GemEventIndex.bootstrap([actor]);

    try {
      await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
      assert.deepEqual(slotOf(hostItem)._gemEvents.pendingTemporary, [{ automationId: "inserted", type: "untilLongRest" }]);
      await GemEventRestService.onRestCompleted(actor, {}, { type: "long" });
      assert.equal(slotOf(hostItem)._gemEvents.pendingTemporary, undefined);
    } finally {
      // The old dialog closes: nothing is left waiting for later tests.
      answer(null);
      await insertion;
    }
  });

  test("an insertion's temporary grant pick that is cancelled leaves no pending mark; one that is granted takes it out in its commit", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    const events = { inserted: { steps: [tempStep()] } };
    promptAnswer = null;
    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events }))).success, true);
    assert.equal(slotOf(hostItem)._gemEvents.pendingTemporary, undefined);

    const other = createHost({ owner: false, id: "actor-2" });
    other.actor.isOwner = true;
    other.actor.update = async (patch) => applyPatch(other.actor, patch);
    promptAnswer = ["m"];
    assert.equal((await SocketService.addGem(other.hostItem, 0, createGem(other.actor, { id: "g2", events }))).success, true);
    assert.deepEqual(temporary(other.hostItem).map((entry) => entry.names), [["Mend"]]);
    assert.equal(slotOf(other.hostItem)._gemEvents.pendingTemporary, undefined);
  });

  test("a temporary grant made on insertion marks the item, so the index finds it and a rest ends it", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    promptAnswer = ["m"];
    // The gem's only automation: Inserted, a temporary grant until the next short rest.
    const events = { inserted: { steps: [tempStep()] } };
    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor, { events }))).success, true);
    assert.deepEqual(temporary(hostItem).map((entry) => entry.names), [["Mend"]]);

    // The item hook's O(1) test sees the item flag; the index then holds the grant's expiry.
    assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], true);
    assert.equal(GemEventIndex.concernsItem(hostItem), true);
    GemEventIndex.refreshItem(hostItem);
    assert.deepEqual(GemEventIndex.restExpiring(actor, "short").map((entry) => entry.itemId), [hostItem.id]);
  });

  test("a temporary grant picked while an earlier empty socket was removed is granted in the gem's new socket", async () => {
    const host = createHost({ owner: false, slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] });
    const { actor, hostItem } = host;
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    actor.system = { attributes: { hp: { value: 20, temp: 0 } } };
    const events = withSubEvents([{ id: "d", event: "damageTaken", steps: [tempStep()] }]);
    assert.equal((await SocketService.addGem(hostItem, 1, createGem(actor, { events }), { gemEventChoices: { inserted: ["a"] } })).success, true);
    GemEventIndex.refreshItem(hostItem);
    globalThis.fromUuidSync = (uuid) => (uuid === actor.uuid ? actor : null);
    const instance = slotOf(hostItem, 1)._gemInstanceId;
    // The GM removes the empty socket 0 while the owner is choosing.
    GemChoicePrompt.ask = async (request) => {
      prompts.push(request);
      await SocketService.removeSlotWithContents(hostItem, 0, { bypassPermission: true });
      assert.equal(hostItem.flags[MODULE].sockets.length, 1);
      return { keys: ["m"] };
    };

    await hit(actor, 20, 13);

    assert.equal(slotOf(hostItem, 0)._gemInstanceId, instance);
    assert.deepEqual(tempCopies(hostItem), ["mend"]);
    assert.deepEqual(temporary(hostItem).map((entry) => entry.names), [["Mend"]]);
  });

  test("a temporary grant never doubles a ref the socket holds; with fewer than N left it grants nothing", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("a", "effect", "fire"), option("b", "effect", "frost")] }), chatStep("[{granted}]")] }
    ]), ["a"]);
    await hit(actor, 20, 19);
    assert.deepEqual(tempCopies(hostItem), ["frost"]);
    GemEventIndex.refreshItem(hostItem);
    await hit(actor, 19, 18);
    assert.equal(temporary(hostItem).length, 1);
    assert.deepEqual(chat.map((message) => message.content), ["[Ward of Frost]", "[]"]);
  });

  test("a grant for rounds needs a combat; it ends on the round it reaches, or with its combat", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ count: 2, duration: { type: "rounds", rounds: 2 } }), chatStep("[{granted}]")] }
    ]));
    await hit(actor, 20, 19);
    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(chat.map((message) => message.content), ["[]"]);

    const combat = fight(actor, { round: 3 });
    await hit(actor, 19, 18);
    assert.deepEqual(temporary(hostItem)[0].expires, { type: "rounds", combatId: "c1", round: 5 });
    assert.deepEqual(tempCopies(hostItem), ["frost", "mend"]);
    GemEventIndex.refreshItem(hostItem);
    // Its spent uses go back to the socket's copy when it ends (#63).
    activityBySource(hostItem, "mend").uses = { spent: 1 };

    combat.round = 4;
    assert.equal(GemEventTemporaryService.onUpdateCombat(combat, { round: 4 }), null);
    combat.round = 5;
    await GemEventTemporaryService.onUpdateCombat(combat, { round: 5 });
    assert.deepEqual(tempCopies(hostItem), []);
    assert.equal(Object.hasOwn(slotOf(hostItem)._gemEvents, "temporary"), false);
    assert.equal(ItemResolver.expandSnapshot(slotOf(hostItem)._gemData).system.activities.mend.uses.spent, 1);
    assert.match(toasts.at(-1)[1], /Ward of Frost, Mend from Ward Stone wore off/);

    GemEventIndex.refreshItem(hostItem);
    await hit(actor, 18, 17);
    GemEventIndex.refreshItem(hostItem);
    game.combats.delete("c1");
    await GemEventTemporaryService.onDeleteCombat(combat);
    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("a rest ends its temporary grants before its sub-events run, so the rest can renew one", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("b", "effect", "frost")] })] },
      { id: "s", event: "shortRest", steps: [tempStep({ id: "tmp2", mode: "random", options: [option("b", "effect", "frost")] })] },
      { id: "l", event: "longRest", steps: [] }
    ]));
    await hit(actor, 20, 19);
    GemEventIndex.refreshItem(hostItem);
    const first = temporary(hostItem)[0].tempId;

    await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
    GemEventIndex.refreshItem(hostItem);
    assert.deepEqual(tempCopies(hostItem), ["frost"]);
    assert.equal(temporary(hostItem).length, 1);
    assert.notEqual(temporary(hostItem)[0].tempId, first);
    assert.equal(temporary(hostItem)[0].automationId, "s");

    // A long rest ends "until the next short rest" too.
    await GemEventRestService.onRestCompleted(actor, {}, { type: "long" });
    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("reconciling a batch ends the grants of a combat that is gone", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", duration: { type: "rounds", rounds: 3 } })] }
    ]));
    fight(actor);
    await hit(actor, 20, 19);
    GemEventIndex.refreshItem(hostItem);
    game.combats.delete("c1");
    GemEventCoordinator.refreshActor(actor);

    await GemEventTemporaryService.reconcile([actor]);

    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("an automation's new grant pick and temporary grant are two commits in list order, the second seeing the first", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [{ id: "rg", kind: "regrant" }, tempStep({ mode: "random", count: 1, options: [option("b", "effect", "frost"), option("a", "effect", "fire")] })] }
    ]), ["a"]);
    const writes = [];
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (...args) => { writes.push(args); return update(...args); };
    promptAnswer = ["b"];

    await hit(actor, 20, 19);

    // The grant moved to frost: the temporary grant could only take fire back.
    assert.deepEqual(grantKeysOf(hostItem), ["b"]);
    assert.deepEqual(tempCopies(hostItem), ["fire"]);
    assert.deepEqual(hostEffects(hostItem), ["fire", "frost", "glow"]);
    // Each grant is its own verified commit, at its place in the list (CR-6 §4.2).
    assert.equal(writes.length, 2);
  });

  test("ask again never offers a ref that a temporary grant holds, and keeps the temporary copy", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("c", "activity", "bolt")] })] }
    ]), ["a"]);
    await hit(actor, 20, 19);
    const bolt = activityBySource(hostItem, "bolt")._id;
    promptAnswer = ["b"];

    assert.equal((await GemEventInstanceService.askAgain({ hostUuid: hostItem.uuid, slotIndex: 0, gemInstanceId: slotOf(hostItem)._gemInstanceId })).success, true);

    assert.deepEqual(prompts[0].options.find((entry) => entry.key === "c").unavailable, { reason: "Active as temporary" });
    assert.equal(activityBySource(hostItem, "bolt")._id, bolt);
    assert.deepEqual(tempCopies(hostItem), ["bolt"]);
  });

  test("extraction takes the temporary copies with the rest of the socket", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random" })] }
    ]));
    await hit(actor, 20, 19);
    await SocketService.removeGem(hostItem, 0);
    assert.deepEqual(tempCopies(hostItem), []);
    assert.deepEqual(hostItem.effects.contents, []);
  });

  test("a grant for rounds is not written once its combat reached the round it ends", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ duration: { type: "rounds", rounds: 1 } })] }
    ]));
    const combat = fight(actor, { round: 2 });
    const result = await SocketService.commitGemGrants(hostItem, 0, {
      gemInstanceId: slotOf(hostItem)._gemInstanceId,
      expectedKeys: ["a"],
      temporary: { tempId: "t1", stepId: "tmp", automationId: "d", keys: ["b"], expires: { type: "rounds", combatId: combat.id, round: 2 } }
    });
    assert.equal(result.reason, "temporary-expired");
    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("a socket write keeps going while a sub-event's prompt is open on the same actor", async () => {
    const slots = [SocketSlot.makeDefault(), SocketSlot.makeDefault()];
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep()] }
    ]), ["a"], { slots });
    let release;
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      return new Promise((resolve) => { release = () => resolve({ keys: ["b"] }); });
    };

    const running = hit(actor, 20, 19);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(prompts.length, 1);
    assert.equal((await SocketService.addGem(hostItem, 1, createGem(actor, { id: "ruby", name: "Ruby" }))).success, true);
    release();
    await running;
    assert.deepEqual(tempCopies(hostItem), ["frost"]);
  });

  test("a gem with sub-events only (nothing on Inserted) has a state from insertion and grants its temporary", async () => {
    const { actor, hostItem } = await socketed({ socketed: { subEvents: [
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random" })] }
    ] } }, []);
    assert.deepEqual(slotOf(hostItem)._gemEvents, { inserted: { outcome: "ran" } });

    await hit(actor, 20, 19);

    assert.equal(temporary(hostItem).length, 1);
    assert.equal(tempCopies(hostItem).length, 1);
  });

  test("a rest while a pick is still open: the pick grants nothing that the rest would have ended", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep()] }
    ]));
    let release;
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      return new Promise((resolve) => { release = () => resolve({ keys: ["b"] }); });
    };
    const running = hit(actor, 20, 19);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // A short rest with no document change; this actor has no rest sub-event and nothing to end yet.
    await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
    release();
    await running;

    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(tempCopies(hostItem), []);
  });

  test("a temporary copy stored without its mark is not a grant: the commit is rolled back", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("b", "effect", "frost")] })] }
    ]));
    const create = hostItem.createEmbeddedDocuments.bind(hostItem);
    hostItem.createEmbeddedDocuments = async (type, payloads, options) => {
      // A hook strips the mark.
      for (const payload of payloads) delete payload.flags[MODULE].sourceGem.temp;
      return create(type, payloads, options);
    };

    await hit(actor, 20, 19);

    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
  });

  test("an expiry whose stored socket keeps the old copy of the gem is rolled back", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("m", "activity", "mend")] })] }
    ]));
    await hit(actor, 20, 19);
    GemEventIndex.refreshItem(hostItem);
    activityBySource(hostItem, "mend").uses = { spent: 2 };
    const oldSnapshot = deepClone(slotOf(hostItem)._gemData);
    const update = actor.updateEmbeddedDocuments.bind(actor);
    let stale = 1;
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      const sockets = updates[0]?.[`flags.${MODULE}.sockets`];
      if (sockets && stale-- > 0) sockets[0] = { ...sockets[0], _gemData: oldSnapshot };
      return update(type, updates, options);
    };

    await GemEventTemporaryService.expire(actor, GemEventIndex.restExpiring(actor, "short"));

    assert.equal(temporary(hostItem).length, 1);
    assert.deepEqual(tempCopies(hostItem), ["mend"]);
  });

  test("healing an actor that only listens to damage does not look for a combat", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("hit")] }]));
    Object.defineProperty(game, "combats", { configurable: true, get() { throw new Error("combats read"); } });
    Object.defineProperty(game, "combat", { configurable: true, get() { throw new Error("combat read"); } });
    try {
      assert.equal(hit(actor, 10, 15), null);
    } finally {
      Object.defineProperty(game, "combats", { configurable: true, writable: true, value: new TestCollection() });
      Object.defineProperty(game, "combat", { configurable: true, writable: true, value: null });
    }
    assert.deepEqual(chat, []);
  });

  test("the card's Last shows a temporary grant made; out of combat there is a notice and nothing is written", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("m", "activity", "mend")] })] },
      { id: "h", event: "healed", steps: [tempStep({ id: "tmp-h", mode: "random", options: [option("b", "effect", "frost")], duration: { type: "rounds", rounds: 2 } })] }
    ]));
    await hit(actor, 20, 19);
    const view = () => {
      const slot = slotOf(hostItem);
      const copy = { ...ItemResolver.expandSnapshot(slot._gemData) };
      copy._source = deepClone(copy);
      copy[Constants.PROP_SOCKET_SOURCE] = { hostItem, slotIndex: 0, gemInstanceId: slot._gemInstanceId };
      return GemEventViewModelBuilder.build({ item: copy, user: game.user });
    };
    const lastOf = (id) => view().automations.find((automation) => automation.id === id).last?.text ?? null;
    assert.deepEqual([lastOf("d"), lastOf("h")], ["granted Mend", null]);

    const writes = [];
    const update = actor.updateEmbeddedDocuments.bind(actor);
    actor.updateEmbeddedDocuments = async (...args) => { writes.push(args); return update(...args); };
    await hit(actor, 19, 20);
    assert.deepEqual(writes, []);
    assert.match(toasts.at(-1)[1], /Ward Stone: Is healed grants nothing out of combat/);
    assert.equal(lastOf("h"), null);
  });

  test("a rest after the pick, while its commit waits in the host's queue: the queue drops the grant", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep(), chatStep("[{granted}]")] }
    ]));
    let unblock;
    const blocked = HostOperationQueue.enqueue(hostItem, () => new Promise((resolve) => { unblock = resolve; }));
    promptAnswer = ["b"];
    const running = hit(actor, 20, 19);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
    unblock();
    await blocked;
    await running;

    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(tempCopies(hostItem), []);
    assert.deepEqual(chat.map((message) => message.content), ["[]"]);
  });

  test("a host whose grants a rest could not end runs nothing more in that rest; the others do", async () => {
    const events = withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep({ mode: "random", options: [option("b", "effect", "frost")] })] },
      { id: "s", event: "shortRest", steps: [chatStep("{gem} rests.")] }
    ]);
    const { actor, hostItem } = await socketed(events);
    const second = actor.items.get("host-1");
    assert.equal(second, hostItem);
    const other = createTestItem({ id: "host-2", name: "Shield", type: "equipment", actor, parent: actor,
      system: { activities: {}, equipped: true }, flags: { [MODULE]: { sockets: [SocketSlot.makeDefault()] } } });
    other.uuid = `Actor.${actor.id}.Item.host-2`;
    other.sort = 1;
    hostItem.sort = 0;
    actor.items.set(other.id, other);
    documents.set(other.uuid, other);
    await SocketService.addGem(other, 0, createGem(actor, { id: "g2", name: "Keystone", events }), { gemEventChoices: { inserted: ["a"] } });
    GemEventIndex.refreshItem(other);
    await hit(actor, 20, 19);
    GemEventIndex.refreshItem(hostItem);
    GemEventIndex.refreshItem(other);
    chat.length = 0;
    // The first host keeps its frost copy: a hook vetoes the deletion.
    hostItem.deleteEmbeddedDocuments = async () => [];

    await GemEventRestService.onRestCompleted(actor, {}, { type: "short" });

    assert.equal(temporary(hostItem).length, 1);
    assert.equal(temporary(other).length, 0);
    assert.deepEqual(chat.map((message) => message.content), ["Keystone rests."]);
  });

  test("an occurrence out of combat stays out of combat, even if a combat starts while it waits", async () => {
    const slots = [SocketSlot.makeDefault(), SocketSlot.makeDefault()];
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep()] }
    ]), ["a"], { slots });
    await SocketService.addGem(hostItem, 1, createGem(actor, { id: "g2", name: "Keystone", events: withSubEvents([
      { id: "d2", event: "damageTaken", steps: [tempStep({ mode: "random", duration: { type: "rounds", rounds: 2 } })] }
    ]) }), { gemEventChoices: { inserted: ["a"] } });
    GemEventIndex.refreshItem(hostItem);
    let release;
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      return new Promise((resolve) => { release = () => resolve({ keys: ["b"] }); });
    };

    const running = hit(actor, 20, 19);
    await new Promise((resolve) => setTimeout(resolve, 0));
    fight(actor);
    release();
    await running;

    assert.equal((slotOf(hostItem, 1)._gemEvents.temporary ?? []).length, 0);
    assert.match(toasts.at(-1)[1], /Keystone: Takes damage grants nothing out of combat/);
  });

  for (const [duration, rest, kept] of [
    ["untilShortRest", "short", false],
    ["untilShortRest", "long", false],
    ["untilLongRest", "short", true],
    ["untilLongRest", "long", false]
  ]) {
    test(`a grant ${duration} picked across a ${rest} rest is ${kept ? "kept" : "dropped"}`, async () => {
      const { actor, hostItem } = await socketed(withSubEvents([
        { id: "d", event: "damageTaken", steps: [tempStep({ duration: { type: duration } })] }
      ]));
      let release;
      GemChoicePrompt.ask = (request) => {
        prompts.push(request);
        return new Promise((resolve) => { release = () => resolve({ keys: ["b"] }); });
      };
      const running = hit(actor, 20, 19);
      await new Promise((resolve) => setTimeout(resolve, 0));

      await GemEventRestService.onRestCompleted(actor, {}, { type: rest });
      release();
      await running;

      assert.deepEqual(tempCopies(hostItem), kept ? ["frost"] : []);
      assert.equal(temporary(hostItem).length, kept ? 1 : 0);
      // A short rest writes only the generation it advances.
      assert.deepEqual(Object.keys(actor.flags[MODULE].gemEventRests).sort(), rest === "long" ? ["any", "long"] : ["any"]);
    });
  }

  test("an expiry queued before an earlier socket is removed ends the grant where the gem moved", async () => {
    const slots = [SocketSlot.makeDefault(), SocketSlot.makeDefault()];
    const { actor, hostItem } = createHost({ owner: false, slots });
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    actor.system = { attributes: { hp: { value: 20, temp: 0 } } };
    const gem = createGem(actor, { events: withSubEvents([{ id: "d", event: "damageTaken", steps: [tempStep({ mode: "random" })] }]) });
    assert.equal((await SocketService.addGem(hostItem, 1, gem, { gemEventChoices: { inserted: ["a"] } })).success, true);
    GemEventIndex.refreshItem(hostItem);
    globalThis.fromUuidSync = (uuid) => (uuid === actor.uuid ? actor : null);
    await hit(actor, 20, 19);
    GemEventIndex.refreshItem(hostItem);
    assert.equal(slotOf(hostItem, 1)._gemEvents.temporary.length, 1);
    const instance = slotOf(hostItem, 1)._gemInstanceId;
    const entries = GemEventIndex.restExpiring(actor, "short");
    assert.deepEqual(entries.map((entry) => entry.slotIndex), [1]);

    // The empty socket 0 goes first in the host's queue; the expiry still names socket 1.
    const removing = SocketService.removeSlot(hostItem, 0, { bypassPermission: true });
    const failed = await GemEventTemporaryService.expire(actor, entries);
    await removing;

    assert.deepEqual([...failed], []);
    assert.equal(hostItem.flags[MODULE].sockets.length, 1);
    assert.equal(slotOf(hostItem, 0)._gemInstanceId, instance);
    assert.deepEqual(slotOf(hostItem, 0)._gemEvents.temporary ?? [], []);
    assert.deepEqual(tempCopies(hostItem), []);
    assert.deepEqual(hostEffects(hostItem), ["fire", "glow"]);
  });

  test("a rest written from an older copy is never lost: it neither sets long back nor repeats an earlier generation", async () => {
    const { actor } = await socketed(withSubEvents([{ id: "d", event: "damageTaken", steps: [chatStep("hit")] }]));
    // The stored actor, which every client's write lands on.
    const stored = { flags: { [MODULE]: { gemEventRests: { any: "a0", long: "l0" } } } };
    actor.update = async (patch) => applyPatch(stored, patch);
    actor.flags = deepClone(stored.flags);
    await GemEventRestService.onRestCompleted(actor, {}, { type: "long" });
    const afterLong = { ...stored.flags[MODULE].gemEventRests };
    assert.notEqual(afterLong.any, "a0");
    assert.notEqual(afterLong.long, "l0");
    // A pick made once the long rest is stored, until the next short rest.
    const picked = restGeneration(restCounts({ uuid: "Actor.elsewhere", flags: stored.flags }), "untilShortRest");

    // Another client, which has not seen the long rest yet, counts a short one.
    resetNotedRests();
    actor.flags = { [MODULE]: { gemEventRests: { any: "a0", long: "l0" } } };
    await GemEventTemporaryService.markRest(actor, "short");

    const now = stored.flags[MODULE].gemEventRests;
    assert.equal(now.long, afterLong.long);
    // The short rest is seen by the pick made before it.
    assert.notEqual(restGeneration(restCounts({ uuid: "Actor.elsewhere", flags: stored.flags }), "untilShortRest"), picked);
    assert.notEqual(now.any, afterLong.any);
  });

  test("the client that rested sees the rest at once: a choice answered before the count is stored grants nothing", async () => {
    const { actor, hostItem } = await socketed(withSubEvents([
      { id: "d", event: "damageTaken", steps: [tempStep()] }
    ]));
    const sent = [];
    let store;
    actor.update = (patch, options) => {
      sent.push(options);
      // The write is still in transit while the owner answers.
      return new Promise((resolve) => { store = () => resolve(applyPatch(actor, patch)); });
    };
    let release;
    GemChoicePrompt.ask = (request) => {
      prompts.push(request);
      return new Promise((resolve) => { release = () => resolve({ keys: ["b"] }); });
    };
    const running = hit(actor, 20, 19);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const resting = GemEventRestService.onRestCompleted(actor, {}, { type: "short" });
    release();
    await running;
    store();
    await resting;

    assert.deepEqual(temporary(hostItem), []);
    assert.deepEqual(tempCopies(hostItem), []);
    // Internal metadata: stored without rendering the actor's sheets.
    assert.equal(sent[0].render, false);
    assert.deepEqual(Object.keys(actor.flags[MODULE].gemEventRests), ["any"]);
  });
});

describe("gem events cost nothing to gems, items and actors without them", () => {
  let originalAsk;
  let restore;
  let calls;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
    GemEventIndex.reset();
    GemEventIndex.bootstrap([]);
    GemEventCoordinator.reset();
    GemEventCoordinator.refreshGm();
    calls = { expand: 0, read: 0, normalize: 0, plan: 0 };
    const spies = [
      [ItemResolver, "expandSnapshot", "expand"],
      [GemEventSchema, "read", "read"],
      [GemEventSchema, "normalize", "normalize"],
      [GemEventPlanner, "planInsertion", "plan"]
    ];
    const originals = spies.map(([owner, name, counter]) => {
      const original = owner[name];
      owner[name] = (...args) => { calls[counter] += 1; return original.apply(owner, args); };
      return () => { owner[name] = original; };
    });
    restore = () => originals.forEach((undo) => undo());
  });
  afterEach(() => {
    restore();
    GemEventIndex.reset();
    GemEventCoordinator.reset();
    cleanup(originalAsk);
  });

  test("inserting a gem without events into an empty socket reads no event configuration and decodes nothing", async () => {
    const { actor, hostItem } = createHost();
    assert.equal((await SocketService.addGem(hostItem, 0, createGem(actor))).success, true);
    assert.deepEqual(calls, { expand: 0, read: 0, normalize: 0, plan: 0 });
  });

  test("replacing and removing gems without events decode only the copy they give back, as before", async () => {
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "g1" }));
    calls = { expand: 0, read: 0, normalize: 0, plan: 0 };

    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "g2", name: "Ruby" }));
    assert.deepEqual(calls, { expand: 1, read: 0, normalize: 0, plan: 0 });

    calls = { expand: 0, read: 0, normalize: 0, plan: 0 };
    await SocketService.removeGem(hostItem, 0);
    assert.deepEqual(calls, { expand: 1, read: 0, normalize: 0, plan: 0 });
  });

  test("a gem without events going back to a stack compares no event configuration", async () => {
    const { actor, hostItem } = createHost();
    const sourceId = { core: { sourceId: "Compendium.gems.Item.ruby" } };
    createGem(actor, { id: "stack", name: "Ruby", quantity: 2, flags: sourceId });
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "g1", name: "Ruby", flags: sourceId }));
    calls = { expand: 0, read: 0, normalize: 0, plan: 0 };

    await SocketService.removeGem(hostItem, 0);

    assert.equal(calls.read, 0);
    assert.equal(calls.normalize, 0);
  });

  test("the event hooks leave at once for items, actors and combats without gem events", () => {
    const { actor, hostItem } = createHost();
    actor.isOwner = true;
    const throwing = new Proxy({}, { get() { throw new Error("read"); } });
    // Read at ready, like every world actor. Hit points, rests and combats: nothing indexed.
    GemEventIndex.bootstrap([actor]);
    GemEventHitPointSource.onPreUpdate(actor, throwing, {});
    assert.equal(GemEventHitPointSource.onUpdate(actor, throwing, {}), null);
    assert.equal(GemEventRestService.onRestCompleted(actor, {}, { type: "short" }), null);
    assert.equal(GemEventTemporaryService.onUpdateCombat({ id: "c" }, throwing), null);
    assert.equal(GemEventTemporaryService.onDeleteCombat({ id: "c" }), null);
    // An item update that does not touch the sockets is not re-read by the index.
    assert.equal(GemEventIndex.touchesSockets({ name: "Renamed", system: { quantity: 2 } }), false);
    assert.equal(GemEventIndex.isIndexed(actor), false);
    // A socketed gem without events leaves its slot as before: no state, no marker.
    assert.equal(ItemResolver.sanitizeSocketSlot({ gem: { name: "Ruby" }, _gemData: { name: "Ruby" } }, { slotIndex: 0 })._gemEvents, undefined);
    assert.equal(hostItem.flags[MODULE].sockets[0]._gemEvents, undefined);
    assert.deepEqual(calls, { expand: 0, read: 0, normalize: 0, plan: 0 });
  });

  test("a gem with Extracted steps only still posts them: its socketing leaves the state that marks it", async () => {
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: { extracted: { steps: [extractedChat] } } }));
    assert.deepEqual(slotOf(hostItem)._gemEvents, { inserted: { outcome: "ran" } });
    await SocketService.removeGem(hostItem, 0);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone takes back ."]);
  });

  test("the item flag is written with the sockets by event writes only", async () => {
    const { actor, hostItem } = createHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "plain", name: "Ruby" }));
    assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], undefined);
    await SocketService.removeGem(hostItem, 0);

    const events = { socketed: { subEvents: [{ id: "d", event: "damageTaken", steps: [{ id: "c", kind: "chatMessage", text: "!" }] }] } };
    await SocketService.addGem(hostItem, 0, createGem(actor, { id: "evented", events }));
    assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], true);
    await SocketService.removeGem(hostItem, 0);
    assert.equal(hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG], false);
  });

  test("a gem that gains events while its plain insertion waits in the queue is not socketed half planned", async () => {
    const { actor, hostItem } = createHost();
    const gem = createGem(actor, { name: "Ruby" });
    let unblock;
    const gate = new Promise((resolve) => { unblock = resolve; });
    const blocked = HostOperationQueue.enqueue(hostItem, () => gate);
    const inserting = SocketService.addGem(hostItem, 0, gem);
    gem.flags[MODULE] = { [Constants.FLAG_GEM_EVENTS]: automations(wardEvents()) };
    unblock();
    await blocked;
    const result = await inserting;
    assert.equal(result.reason, "gem-event-changed");
    assert.equal(slotOf(hostItem).gem, null);
    assert.equal(actor.items.has(gem.id), true);
  });
});

describe("hit point sub-events that need no combat", () => {
  let originalAsk;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
    GemEventIndex.reset();
    GemEventIndex.bootstrap([]);
    GemEventCoordinator.reset();
    GemEventCoordinator.refreshGm();
    GemEventLimiter.reset();
  });
  afterEach(() => {
    GemEventIndex.reset();
    GemEventCoordinator.reset();
    GemEventLimiter.reset();
    delete game.combats;
    delete game.combat;
    cleanup(originalAsk);
  });

  test("a chat-only sub-event without a limit posts without ever reading a combat, even when seen twice", async () => {
    const { actor, hostItem } = createHost({ owner: false });
    actor.system = { attributes: { hp: { value: 20, temp: 0 } } };
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: {
      socketed: { subEvents: [{ id: "d", event: "damageTaken", steps: [{ id: "c", kind: "chatMessage", text: "{amount} taken", visibility: "everyone" }] }] }
    } }));
    GemEventIndex.refreshItem(hostItem);
    Object.defineProperty(game, "combats", { configurable: true, get() { throw new Error("combats read"); } });
    Object.defineProperty(game, "combat", { configurable: true, get() { throw new Error("combat read"); } });

    const options = {};
    const changes = { system: { attributes: { hp: { value: 15 } } } };
    GemEventHitPointSource.onPreUpdate(actor, changes, options);
    actor.system.attributes.hp = { value: 15, temp: 0 };
    await GemEventHitPointSource.onUpdate(actor, changes, options);
    assert.equal(GemEventHitPointSource.onUpdate(actor, changes, options), null);

    assert.deepEqual(chat.map((message) => message.content), ["5 taken"]);
  });
});

describe("the index's item flag survives rollbacks", () => {
  let originalAsk;
  let hooks;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
    GemEventIndex.reset();
    hooks = {};
    Hooks.on = (name, fn) => { (hooks[name] ??= []).push(fn); };
    Hooks.once = Hooks.on;
    GemEventIndex.register();
    (hooks.ready ?? []).forEach((fn) => fn());
  });
  afterEach(() => {
    GemEventIndex.reset();
    cleanup(originalAsk);
  });

  const subEvented = (extra = {}) => ({
    ...extra,
    socketed: { subEvents: [{ id: "d", event: "damageTaken", steps: [{ id: "c", kind: "chatMessage", text: "!" }] }] }
  });

  /** A host whose actor's item updates reach the registered updateItem hook, as in Foundry. */
  function hookedHost(options = {}) {
    const host = createHost({ owner: false, ...options });
    const update = host.actor.updateEmbeddedDocuments.bind(host.actor);
    host.fail = () => false;
    host.actor.updateEmbeddedDocuments = async (type, updates, updateOptions) => {
      if (host.fail(updates)) throw new Error("write failed");
      const result = await update(type, updates, updateOptions);
      for (const { _id, ...changes } of updates) {
        const item = host.actor.items.get(_id);
        (hooks.updateItem ?? []).forEach((fn) => fn(item, changes, updateOptions));
      }
      return result;
    };
    return host;
  }
  const flagOf = (hostItem) => hostItem.flags[MODULE][GemEventIndex.ITEM_FLAG];

  test("a failed physical removal puts the last event back: flag true and the item indexed again", async () => {
    const host = hookedHost();
    const { actor, hostItem } = host;
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: subEvented() }));
    assert.equal(flagOf(hostItem), true);
    assert.equal(GemEventIndex.has(actor, "damageTaken"), true);
    // The extraction goes through (flag false, item out of the index); removing the socket itself fails.
    host.fail = (updates) => updates[0]?.[`flags.${MODULE}.sockets`]?.length === 0;

    await assert.rejects(SocketService.removeSlotWithContents(hostItem, 0), /write failed/);

    assert.ok(slotOf(hostItem)._gemEventsOn);
    assert.equal(flagOf(hostItem), true);
    assert.equal(GemEventIndex.has(actor, "damageTaken"), true);
  });

  test("an insertion rolled back after its write leaves an item without events unmarked and unindexed", async () => {
    CONFIG.DND5E.activityTypes.attack.documentClass = class extends Activity { _preCreate() { return false; } };
    const { actor, hostItem } = hookedHost();
    const result = await SocketService.addGem(hostItem, 0, createGem(actor, { events: subEvented(wardEvents()) }), { gemEventChoices: { inserted: ["c"] } });

    assert.equal(result.reason, "grant-not-applied");
    assert.equal(slotOf(hostItem).gem, null);
    assert.notEqual(flagOf(hostItem), true);
    assert.equal(GemEventIndex.has(actor, "damageTaken"), false);
    assert.equal(GemEventIndex.isIndexed(actor), false);
  });

  test("an event write whose item flag a hook keeps from changing is rolled back", async () => {
    const { actor, hostItem } = hookedHost();
    const update = actor.updateEmbeddedDocuments;
    actor.updateEmbeddedDocuments = async (type, updates, options) => {
      // A hook strips the item flag from the socket write.
      for (const entry of updates) delete entry[`flags.${MODULE}.${GemEventIndex.ITEM_FLAG}`];
      return update(type, updates, options);
    };

    const result = await SocketService.addGem(hostItem, 0, createGem(actor, { events: subEvented() }));

    assert.equal(result.reason, "socket-write-cancelled");
    assert.equal(slotOf(hostItem).gem, null);
    assert.equal(GemEventIndex.isIndexed(actor), false);
  });

  test("a plain socket write after all this reads no slot again", async () => {
    const { actor, hostItem } = hookedHost();
    await SocketService.addGem(hostItem, 0, createGem(actor, { events: subEvented() }));
    await SocketService.removeGem(hostItem, 0);
    assert.equal(flagOf(hostItem), false);
    const peek = SocketStore.peekSlots;
    let reads = 0;
    SocketStore.peekSlots = (...args) => { reads += 1; return peek.apply(SocketStore, args); };
    try {
      (hooks.updateItem ?? []).forEach((fn) => fn(hostItem, { [`flags.${MODULE}.sockets`]: [] }, {}));
    } finally {
      SocketStore.peekSlots = peek;
    }
    assert.equal(reads, 0);
  });
});

describe("CR-6 automations at run time", () => {
  let originalAsk;
  let created;
  let rolls;
  beforeEach(() => {
    originalAsk = GemChoicePrompt.ask;
    install();
    GemEventIndex.reset();
    GemEventIndex.bootstrap([]);
    GemEventCoordinator.reset();
    GemEventCoordinator.refreshGm();
    GemEventLimiter.reset();
    GemEventChain.reset();
    GemActivityConsequence.reset();
    resetNotedRests();
    game.combats = new TestCollection();
    game.combat = null;
    created = [];
    rolls = [];
    let next = 0;
    CONFIG.ActiveEffect = {
      documentClass: {
        // Like Foundry, creation writes onto the data it gets: frozen data would throw.
        async create(data, options) {
          data._stats = { created: true };
          data.flags[MODULE].touched = true;
          next += 1;
          const actor = options.parent;
          const effect = {
            id: `ae${next}`,
            uuid: `${actor.uuid}.ActiveEffect.ae${next}`,
            name: data.name,
            flags: data.flags,
            disabled: Boolean(data.disabled),
            duration: { expired: false },
            data
          };
          actor.effects.set(effect.id, effect);
          created.push({ data, options });
          return effect;
        }
      }
    };
    globalThis.Roll = class {
      constructor(formula, data) { this.formula = formula; this.data = data; }
      async evaluate() {
        const expression = this.formula.replace(/@(event|scEvent)\.amount/g, () => String(this.data.event.amount));
        if (!/^[\d\s+\-*/().]+$/.test(expression)) throw new Error("bad formula");
        this.total = Function(`return (${expression})`)();
        return this;
      }
      async toMessage(data) { rolls.push({ formula: this.formula, total: this.total, ...data }); }
    };
  });
  afterEach(() => {
    GemEventIndex.reset();
    GemEventCoordinator.reset();
    GemEventLimiter.reset();
    GemEventChain.reset();
    delete game.combats;
    delete game.combat;
    delete globalThis.Roll;
    cleanup(originalAsk);
  });

  const auto = (id, event, consequences, extra = {}) => ({ id, event, consequences, ...extra });
  const say = (id, value) => ({ id, type: "message", value, visibility: "everyone" });
  const grantConsequence = (extra = {}) => ({ ...grantStep(extra), type: "grant", kind: undefined });
  const gemConfig = (...list) => ({ version: 2, automations: list });
  const marks = (actor) => Array.from(actor.effects.values()).map((effect) => ({ name: effect.name, ...effect.flags[MODULE].gemEvent }));

  /** A host on an actor at 20 hit points with an effects collection, conditions and damage. */
  function actorHost(hostOptions = {}) {
    const host = createHost({ owner: false, ...hostOptions });
    const { actor } = host;
    actor.isOwner = true;
    actor.update = async (patch) => applyPatch(actor, patch);
    actor.system = { attributes: { hp: { value: 20, temp: 0 } } };
    actor.effects = new TestCollection();
    actor.statuses = [];
    actor.toggleStatusEffect = async (id, options) => { actor.statuses.push([id, options]); };
    actor.getRollData = () => ({ prof: 2 });
    actor.getActiveTokens = () => [];
    const deleteItems = actor.deleteEmbeddedDocuments.bind(actor);
    actor.effectDeletes = [];
    actor.deleteEmbeddedDocuments = async (type, ids, options) => {
      if (type !== "ActiveEffect") return deleteItems(type, ids, options);
      actor.effectDeletes.push({ ids, options });
      for (const id of ids) actor.effects.delete(id);
      return [];
    };
    globalThis.fromUuidSync = (uuid) => (uuid === actor.uuid ? actor : null);
    return host;
  }

  async function insert(host, config, { keys = ["a"], id = "gem-1", flags } = {}) {
    const result = await SocketService.addGem(host.hostItem, 0, createGem(host.actor, { id, events: config, flags }), { gemEventChoices: { inserted: keys } });
    GemEventIndex.refreshItem(host.hostItem);
    return result;
  }

  /** An actor update from `from` to `to` hit points, through both hooks. */
  function hit(actor, from, to, options = {}) {
    const changes = { system: { attributes: { hp: { value: to } } } };
    actor.system.attributes.hp = { value: from, temp: 0 };
    GemEventHitPointSource.onPreUpdate(actor, changes, options);
    actor.system.attributes.hp = { value: to, temp: 0 };
    return GemEventHitPointSource.onUpdate(actor, changes, options);
  }

  test("consequences run in list order; one that fails stops neither the next nor the next automation of the event", async () => {
    const host = actorHost({ equipped: false });
    host.actor.toggleStatusEffect = async () => { throw new Error("status broke"); };
    await insert(host, gemConfig(
      auto("first", "inserted", [say("m1", "one"), { id: "s", type: "status", value: "blinded" }, say("m2", "two")]),
      auto("off", "inserted", [say("m3", "never")], { condition: { type: "hostEquipped" } }),
      auto("second", "inserted", [say("m4", "three")])
    ), { keys: [] });
    assert.deepEqual(chat.map((message) => message.content), ["one", "two", "three"]);
  });

  test("{granted} names the socket's grant, then what each grant of the automation granted", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("in", "inserted", [
      grantConsequence(),
      say("before", "before [{granted}]"),
      { id: "t", type: "tempGrant", options: [option("m", "activity", "mend")], count: 1, mode: "random", duration: { type: "untilShortRest" } },
      say("after", "after [{granted}] for {duration}")
    ])));
    assert.deepEqual(chat.map((message) => message.content), ["before [Ward of Fire]", "after [Mend] for until the next short rest"]);
  });

  const inlineOn = (hostItem) => hostItem.effects.contents
    .filter((effect) => effect.flags?.[MODULE]?.sourceGem?.inline)
    .map((effect) => ({ name: effect.name, slot: effect.flags[MODULE].sourceGem.slot, ...effect.flags[MODULE].sourceGem.inline }));

  test("an effect on the gem goes on the host item, marked as a copy of its socket, from a fresh copy; one copy per instance and consequence", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("in", "inserted", [{ id: "e1", type: "effect", effect: { name: "Aegis", changes: [] }, target: "gem" }]),
      auto("hurt", "damageTaken", [{ id: "e1b", type: "effect", effect: { name: "Aegis II", changes: [] } }])
    ));
    const instance = slotOf(host.hostItem)._gemInstanceId;
    assert.deepEqual(inlineOn(host.hostItem), [{ name: "Aegis", slot: 0, gemInstanceId: instance, automationId: "in", consequenceId: "e1" }]);
    assert.deepEqual(marks(host.actor), []);
    const aegis = host.hostItem.effects.contents.find((effect) => effect.name === "Aegis");
    assert.equal(aegis.toObject().origin, host.hostItem.uuid);

    await hit(host.actor, 20, 18);
    await hit(host.actor, 18, 15);
    assert.deepEqual(inlineOn(host.hostItem).map((entry) => entry.name), ["Aegis", "Aegis II"]);
    // Expired: replaced by a new copy.
    const second = host.hostItem.effects.contents.find((effect) => effect.name === "Aegis II");
    second.duration = { expired: true };
    await hit(host.actor, 15, 14);
    assert.equal(host.hostItem.effects.contents.some((effect) => effect.id === second.id), false);
    assert.deepEqual(inlineOn(host.hostItem).map((entry) => entry.name), ["Aegis", "Aegis II"]);
    // The grant's copies still verify as before: the inline copy is not taken for one.
    assert.deepEqual(hostEffects(host.hostItem).filter(Boolean), ["fire", "frost", "glow"]);
  });

  test("an effect on the actor: marked, without transfer, for its own duration; disabled by hand kept, expired replaced", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("hurt", "damageTaken", [{ id: "e2", type: "effect", effect: { name: "Rage", changes: [] }, target: "actor" }])), { keys: [] });
    await hit(host.actor, 20, 18);
    await hit(host.actor, 18, 15);
    const instance = slotOf(host.hostItem)._gemInstanceId;
    assert.deepEqual(marks(host.actor), [{ name: "Rage", gemInstanceId: instance, hostUuid: host.hostItem.uuid, automationId: "hurt", consequenceId: "e2", target: "actor" }]);
    assert.deepEqual([created[0].data.transfer, created[0].data.origin, created[0].options[MODULE].gemEventDepth], [false, host.hostItem.uuid, 1]);
    const rage = Array.from(host.actor.effects.values())[0];
    rage.disabled = true;
    await hit(host.actor, 15, 14);
    assert.equal(host.actor.effects.has(rage.id), true);
    rage.duration.expired = true;
    await hit(host.actor, 14, 13);
    assert.equal(host.actor.effects.has(rage.id), false);
    assert.deepEqual(marks(host.actor).map((mark) => mark.name), ["Rage"]);
    // It stays after the extraction.
    await SocketService.removeGem(host.hostItem, 0);
    assert.deepEqual(marks(host.actor).map((mark) => mark.name), ["Rage"]);
  });

  test("an effect on the gem is not taken for a grant: a swap, a temporary grant and its expiry keep it and still verify", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("in", "inserted", [grantConsequence(), { id: "e1", type: "effect", effect: { name: "Aegis" } }]),
      auto("rest", "shortRest", [{ id: "t", type: "tempGrant", options: [option("m", "activity", "mend")], count: 1, mode: "random", duration: { type: "untilLongRest" } }])
    ), { keys: ["a"] });
    const aegis = inlineOn(host.hostItem);
    assert.equal(aegis.length, 1);
    promptAnswer = ["b"];
    assert.equal((await GemEventInstanceService.askAgain({ hostUuid: host.hostItem.uuid, slotIndex: 0, gemInstanceId: slotOf(host.hostItem)._gemInstanceId })).success, true);
    assert.deepEqual(hostEffects(host.hostItem).filter(Boolean), ["frost", "glow"]);
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });
    assert.equal(slotOf(host.hostItem)._gemEvents.temporary.length, 1);
    // As the updateItem hook does in Foundry.
    GemEventIndex.refreshItem(host.hostItem);
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "long" });
    assert.equal(slotOf(host.hostItem)._gemEvents.temporary, undefined);
    assert.deepEqual(inlineOn(host.hostItem), aegis);
  });

  test("an effect on the gem works for a host that is not on an actor", async () => {
    const actor = createTestActor({ id: "holder", items: [] });
    const hostItem = createTestItem({ id: "loose", uuid: "Item.loose", name: "Staff", type: "weapon", system: { activities: {} } });
    hostItem.flags[MODULE] = { sockets: [{ gem: { name: "Ward Stone" }, _gemInstanceId: "solo", _gemData: ItemResolver.compactSnapshot({ name: "Ward Stone", type: "loot",
      flags: { [MODULE]: { [Constants.FLAG_GEM_EVENTS]: gemConfig(auto("rest", "shortRest", [{ id: "e", type: "effect", effect: { name: "Aegis" } }])) } } }) }] };
    assert.equal(actor.items.size, 0);
    await GemAutomationRunner.run({ hostItem, slotIndex: 0, gemInstanceId: "solo", automationId: "rest", event: "shortRest" });
    assert.deepEqual(inlineOn(hostItem).map((entry) => [entry.name, entry.slot]), [["Aegis", 0]]);
  });

  test("the configuration is never handed to creation: frozen stored data still creates", async () => {
    const host = actorHost();
    const effect = Object.freeze({ name: "Aegis", flags: Object.freeze({ other: Object.freeze({ x: 1 }) }), changes: Object.freeze([]) });
    const config = gemConfig(auto("in", "inserted", [{ id: "e1", type: "effect", effect, target: "actor" }]));
    const original = GemEventSchema.read;
    // Reads hand out frozen objects, as a frozen document source would.
    GemEventSchema.read = (gem) => {
      const value = original.call(GemEventSchema, gem);
      for (const automation of value.automations) for (const consequence of automation.consequences) if (consequence.effect) Object.freeze(consequence.effect);
      return value;
    };
    try {
      await insert(host, config);
    } finally {
      GemEventSchema.read = original;
    }
    assert.deepEqual(marks(host.actor).map((mark) => mark.name), ["Aegis"]);
  });

  test("effects on the gem leave with the gem's copies: extraction, replacement and removing the socket; actor effects stay", async () => {
    const config = () => gemConfig(
      auto("in", "inserted", [
        { id: "e1", type: "effect", effect: { name: "Aegis" }, target: "gem" },
        { id: "e2", type: "effect", effect: { name: "Glow" }, target: "actor" }
      ]),
      auto("out", "extracted", [{ id: "e3", type: "effect", effect: { name: "Afterglow" }, target: "actor" }]),
      // Invalid there (no socket holds the effect once the gem is out): the automation is skipped.
      auto("orphan", "extracted", [{ id: "e4", type: "effect", effect: { name: "Orphan" }, target: "gem" }])
    );
    const extracted = actorHost();
    await insert(extracted, config());
    assert.deepEqual(inlineOn(extracted.hostItem).map((entry) => entry.name), ["Aegis"]);
    assert.equal((await SocketService.removeGem(extracted.hostItem, 0)).success, true);
    assert.deepEqual(inlineOn(extracted.hostItem), []);
    assert.deepEqual(Array.from(extracted.actor.effects.values()).map((effect) => effect.name).sort(), ["Afterglow", "Glow"]);

    const replaced = actorHost({ id: "actor-2" });
    await insert(replaced, config());
    await SocketService.addGem(replaced.hostItem, 0, createGem(replaced.actor, { id: "plain", name: "Ruby" }));
    assert.deepEqual(inlineOn(replaced.hostItem), []);

    const removed = actorHost({ id: "actor-3" });
    await insert(removed, config());
    await SocketService.removeSlotWithContents(removed.hostItem, 0, { bypassPermission: true });
    assert.equal(removed.hostItem.flags[MODULE].sockets.length, 0);
    assert.deepEqual(inlineOn(removed.hostItem), []);
  });

  test("an effect on the gem moves with its socket when an earlier socket is removed", async () => {
    const host = actorHost({ slots: [SocketSlot.makeDefault(), SocketSlot.makeDefault()] });
    const result = await SocketService.addGem(host.hostItem, 1, createGem(host.actor, {
      events: gemConfig(auto("in", "inserted", [{ id: "e1", type: "effect", effect: { name: "Aegis" } }]))
    }));
    assert.equal(result.success, true);
    assert.deepEqual(inlineOn(host.hostItem).map((entry) => entry.slot), [1]);
    await SocketService.removeSlotWithContents(host.hostItem, 0, { bypassPermission: true });
    assert.equal(host.hostItem.flags[MODULE].sockets.length, 1);
    assert.deepEqual(inlineOn(host.hostItem).map((entry) => entry.slot), [0]);
    assert.equal((await SocketService.removeGem(host.hostItem, 0)).success, true);
    assert.deepEqual(inlineOn(host.hostItem), []);
  });

  test("Remove effect: this instance's in both places, narrowed to one consequence, by name, by UUID; never an item's", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("in", "inserted", [
        { id: "e1", type: "effect", effect: { name: "Aegis" }, target: "actor" },
        { id: "e2", type: "effect", effect: { name: "Glow" }, target: "actor" },
        { id: "e3", type: "effect", effect: { name: "Halo" }, target: "gem" }
      ]),
      auto("rest", "shortRest", [{ id: "r1", type: "removeEffect", effectOf: "e1" }]),
      auto("long", "longRest", [{ id: "r2", type: "removeEffect" }, { id: "r3", type: "removeEffect", value: "blessed" }, { id: "r4", type: "removeEffect", value: "Actor.hero.ActiveEffect.x9" }])
    ));
    host.actor.effects.set("b", { id: "b", uuid: "Actor.actor-1.ActiveEffect.b", name: "Blessed", flags: {} });
    host.actor.effects.set("x9", { id: "x9", uuid: "Actor.hero.ActiveEffect.x9", name: "Marked", flags: {} });
    host.hostItem.effects.contents.push({ id: "item-effect", name: "Blessed", flags: { [MODULE]: {} } });
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });
    assert.deepEqual(Array.from(host.actor.effects.values()).map((effect) => effect.name).sort(), ["Blessed", "Glow", "Marked"]);
    assert.deepEqual(inlineOn(host.hostItem).map((entry) => entry.name), ["Halo"]);
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "long" });
    assert.deepEqual(Array.from(host.actor.effects.values()), []);
    assert.deepEqual(inlineOn(host.hostItem), []);
    assert.equal(host.hostItem.effects.contents.some((effect) => effect.id === "item-effect"), true);
  });

  test("a prompt open, the gem extracted, then the answer: no effect is left behind", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("hurt", "damageTaken", [
      { id: "t", type: "tempGrant", options: [option("b", "effect", "frost"), option("m", "activity", "mend")], count: 1, mode: "player" },
      { id: "e", type: "effect", effect: { name: "Aegis" }, target: "gem" },
      { id: "f", type: "effect", effect: { name: "Rage" }, target: "actor" },
      say("m", "still here")
    ])), { keys: [] });
    GemChoicePrompt.ask = async () => {
      await SocketService.removeGem(host.hostItem, 0);
      return { keys: ["b"] };
    };
    chat.length = 0;
    await hit(host.actor, 20, 15);
    assert.deepEqual(inlineOn(host.hostItem), []);
    assert.deepEqual(Array.from(host.actor.effects.values()), []);
    assert.deepEqual(chat, []);
  });

  test("damage on damageTaken applies once and does not fire again; the system's update carries both marks", async () => {
    game.modules.set("sc-resources", { active: true, api: {} });
    const host = actorHost();
    CONFIG.DND5E.damageTypes = { fire: { label: "Fire" } };
    const seen = [];
    host.actor.applyDamage = async (damages) => {
      seen.push(damages);
      // dnd5e updates the actor without the caller's options.
      const options = {};
      const changes = { system: { attributes: { hp: { value: host.actor.system.attributes.hp.value - damages[0].value } } } };
      GemEventHitPointSource.onPreUpdate(host.actor, changes, options);
      seen.push(options);
      host.actor.system.attributes.hp.value = changes.system.attributes.hp.value;
      await GemEventHitPointSource.onUpdate(host.actor, changes, options);
    };
    await insert(host, gemConfig(auto("hurt", "damageTaken", [{ id: "d", type: "damage", value: "@event.amount + 1", damageType: "fire" }])), { keys: [] });

    await hit(host.actor, 20, 17);
    assert.deepEqual(seen[0], [{ value: 4, type: "fire" }]);
    assert.deepEqual(seen[1], { [MODULE]: { gemEventDepth: 1 }, "sc-resources": { cause: { depth: 1 } } });
    assert.equal(seen.length, 2);
    assert.deepEqual(rolls.map((roll) => roll.total), [4]);
    assert.equal(GemEventChain.size, 0);

    // After the damage, a new hit on this actor fires as a root update.
    await hit(host.actor, 13, 12);
    assert.equal(seen.filter(Array.isArray).length, 2);
  });

  test("the guard is this actor's, on this client, only while the damage applies", async () => {
    const host = actorHost();
    const other = { uuid: "Actor.other" };
    const release = GemEventChain.expect(host.actor, 1, { count: 1 });
    const otherOptions = {};
    assert.equal(GemEventChain.consume(other, otherOptions), false);
    assert.deepEqual(otherOptions, {});
    release();
    const later = {};
    assert.equal(GemEventChain.consume(host.actor, later), false);
    assert.equal(GemEventChain.size, 0);
  });

  test("SC Resources' consequence that changes hit points (cause depth) never fires gem hit point automations", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("hurt", "damageTaken", [say("m", "hurt")])), { keys: [] });
    chat.length = 0;
    await hit(host.actor, 20, 15, { "sc-resources": { cause: { depth: 1 } } });
    await hit(host.actor, 15, 12, { [MODULE]: { gemEventDepth: 1 } });
    assert.deepEqual(chat, []);
    await hit(host.actor, 12, 10);
    assert.deepEqual(chat.map((message) => message.content), ["hurt"]);
  });

  test("without SC Resources its consequences are skipped without a write, and the GM is told", async () => {
    const host = actorHost();
    toasts.length = 0;
    await insert(host, gemConfig(auto("in", "inserted", [
      { id: "v", type: "event", value: "rage" },
      { id: "r", type: "resource", resourceId: "blood", value: "2" },
      say("m", "done")
    ])), { keys: [] });
    assert.deepEqual(chat.map((message) => message.content), ["done"]);
    assert.equal(toasts.filter(([, text]) => /SC Resources is not active/.test(text)).length, 2);
  });

  test("with SC Resources: events and resource changes carry a key per occurrence, the same for a delivery again", async () => {
    const emitted = [];
    const changed = [];
    game.modules.set("sc-resources", { active: true, api: {
      events: { emit: async (...args) => { emitted.push(args); return { ok: true }; } },
      add: async (...args) => { changed.push(args); return { ok: true }; }
    } });
    const host = actorHost();
    await insert(host, gemConfig(auto("hurt", "damageTaken", [
      { id: "v", type: "event", value: "rage" },
      { id: "r", type: "resource", resourceId: "blood", operation: "add", value: "@event.amount * 2" }
    ])), { keys: [] });

    await hit(host.actor, 20, 17);
    await hit(host.actor, 17, 15);
    assert.deepEqual(emitted.map(([id, actor, context, options]) => [id, actor === host.actor, context.amount, options.depth]), [["rage", true, 3, 1], ["rage", true, 2, 1]]);
    assert.deepEqual(changed.map(([actor, resourceId, amount, options]) => [actor === host.actor, resourceId, amount, options.cause.depth, options.reason]),
      [[true, "blood", 6, 1, "sc-simple-sockets:gem-event"], [true, "blood", 4, 1, "sc-simple-sockets:gem-event"]]);
    const [first, second] = emitted.map(([, , , options]) => options.eventKey);
    assert.notEqual(first, second);
    for (const key of [first, second, ...changed.map(([, , , options]) => options.operationId)]) {
      assert.match(key, /^[A-Za-z0-9_-]{1,64}$/);
      assert.match(key, /^[A-Za-z0-9_:-]{1,96}$/);
    }
    // The same occurrence delivered again gives the same keys.
    const target = { ...GemAutomationRunner.targets(host.actor, "damageTaken")[0], event: "damageTaken", amount: 1, occurrence: "stamp-d" };
    await GemAutomationRunner.run(target);
    await GemAutomationRunner.run(target);
    assert.equal(emitted.at(-1)[3].eventKey, emitted.at(-2)[3].eventKey);
    assert.equal(changed.at(-1)[3].operationId, changed.at(-2)[3].operationId);
    assert.notEqual(emitted.at(-1)[3].eventKey, first);

    // A copy of the item on the same actor (the same gem instance) is another run: SC Resources keys by actor and key.
    const copy = createTestItem({ id: "host-copy", name: "Staff", type: "weapon", actor: host.actor, parent: host.actor,
      system: deepClone(host.hostItem.system), flags: deepClone(host.hostItem.flags) });
    copy.uuid = `${host.actor.uuid}.Item.host-copy`;
    host.actor.items.set(copy.id, copy);
    await GemAutomationRunner.run({ ...target, hostItem: copy, itemId: copy.id });
    assert.notEqual(emitted.at(-1)[3].eventKey, emitted.at(-2)[3].eventKey);
    assert.notEqual(changed.at(-1)[3].operationId, changed.at(-2)[3].operationId);
  });

  test("a refusal from SC Resources is logged with its reason and id, without a toast, and the next consequence runs", async () => {
    game.modules.set("sc-resources", { active: true, api: { add: async () => ({ ok: false, reason: "not-found" }) } });
    const host = actorHost();
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(" "));
    toasts.length = 0;
    try {
      await insert(host, gemConfig(auto("in", "inserted", [
        { id: "r", type: "resource", resourceId: "blood", operation: "add", value: "2" },
        say("m", "next")
      ])), { keys: [] });
    } finally {
      console.warn = warn;
    }
    const refused = warnings.filter((text) => text.includes("not-found"));
    assert.equal(refused.length, 1);
    assert.match(refused[0], /\[sc-simple-sockets\].*resource blood.*not-found/);
    assert.deepEqual(chat.map((message) => message.content), ["next"]);
    assert.deepEqual(toasts, []);
  });

  test("a hit point run checks only its own automation", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("hurt", "damageTaken", [say("m", "hurt")]),
      auto("rest", "longRest", [say("n", "rested")]),
      auto("broken", "shortRest", [{ id: "x", type: "useActivity" }])
    ), { keys: [] });
    const validate = GemEventSchema.validateNormalized;
    let whole = 0;
    GemEventSchema.validateNormalized = (...args) => { whole += 1; return validate.apply(GemEventSchema, args); };
    try {
      chat.length = 0;
      await hit(host.actor, 20, 15);
    } finally {
      GemEventSchema.validateNormalized = validate;
    }
    assert.deepEqual(chat.map((message) => message.content), ["hurt"]);
    assert.equal(whole, 0);
  });

  test("each rest has its own identity: two rests fire with two keys", async () => {
    const emitted = [];
    game.modules.set("sc-resources", { active: true, api: { events: { emit: async (...args) => { emitted.push(args[3].eventKey); return { ok: true }; } } } });
    const host = actorHost();
    await insert(host, gemConfig(auto("rest", "shortRest", [{ id: "v", type: "event", value: "rested" }])), { keys: [] });
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });
    assert.equal(emitted.length, 2);
    assert.notEqual(emitted[0], emitted[1]);
  });

  test("macros: a GM's runs with the actor and the event; another author's, one on hit points or a script without SC Resources' policy does not", async () => {
    const ran = [];
    const macros = {
      "Macro.gm": { documentName: "Macro", author: { isGM: true }, execute: async (scope) => ran.push(["gm", scope]) },
      "Macro.player": { documentName: "Macro", author: { isGM: false }, execute: async () => ran.push(["player"]) }
    };
    globalThis.fromUuid = async (uuid) => macros[uuid] ?? documents.get(uuid) ?? null;
    globalThis.__gemScriptRan = [];
    const script = "globalThis.__gemScriptRan.push(gemEvent.event)";
    const host = actorHost();
    toasts.length = 0;
    await insert(host, gemConfig(
      auto("in", "inserted", [
        { id: "a", type: "macro", value: "Macro.gm" },
        { id: "b", type: "macro", value: "Macro.player" },
        { id: "c", type: "macro", script }
      ]),
      auto("hurt", "damageTaken", [{ id: "d", type: "macro", value: "Macro.gm" }])
    ), { keys: [] });
    assert.deepEqual(ran.map(([who]) => who), ["gm"]);
    assert.equal(ran[0][1].actor, host.actor);
    assert.deepEqual(ran[0][1].gemEvent, { gem: "Ward Stone", item: "Staff", event: "inserted", amount: null });
    assert.deepEqual(globalThis.__gemScriptRan, []);

    // The automation is invalid on hit points (§17): it is never run.
    await hit(host.actor, 20, 15);
    assert.equal(ran.length, 1);
    delete globalThis.__gemScriptRan;
  });

  test("an inline script runs only as the world's script mode lets it, with or without SC Resources", async () => {
    globalThis.__gemScriptRan = [];
    const script = "globalThis.__gemScriptRan.push(gemEvent.event)";
    const host = actorHost();
    const config = gemConfig(auto("rest", "shortRest", [{ id: "c", type: "macro", script }]));
    await insert(host, config, { keys: [] });
    const rest = () => GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });

    // Default world: approvals on, none given. SC Resources' own approval is not ours.
    await rest();
    game.modules.set("sc-resources", { active: true, api: { conditions: { scriptBlocked: () => null, isScriptApproved: () => true } } });
    await rest();
    assert.deepEqual(globalThis.__gemScriptRan, []);
    game.modules.delete("sc-resources");
    await scriptSettings("approved", [script]);
    await rest();
    // Approved, then scripts turned off: it does not run.
    await scriptSettings("off", [script]);
    await rest();
    // Another text is not approved.
    await scriptSettings("approved", [`${script};`]);
    await rest();
    await scriptSettings("all", []);
    await rest();
    assert.deepEqual(globalThis.__gemScriptRan, ["shortRest", "shortRest"]);
    delete globalThis.__gemScriptRan;
  });

  test("a gem activity is used on this socket's copy only; the client of the actor's player uses it", async () => {
    const used = [];
    const host = actorHost();
    host.actor.testUserPermission = (user) => user?.id === "player";
    await insert(host, gemConfig(
      auto("in", "inserted", [grantConsequence({ count: 1 })]),
      auto("rest", "shortRest", [{ id: "u", type: "activity", value: "bolt", consume: false }])
    ), { keys: ["c"] });
    const copy = activityBySource(host.hostItem, "bolt");
    // The host item's activities, as dnd5e documents with use().
    host.hostItem.system.activities = { contents: Object.values(host.hostItem.system.activities).map((activity) => ({ ...activity, id: activity._id, item: host.hostItem, use: async (...args) => used.push([activity._id, ...args]) })) };
    const queries = [];
    documents.set(host.actor.uuid, host.actor);
    game.release = { generation: 14 };
    game.users.find((user) => user.id === "player").query = async (...args) => queries.push(args);

    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });
    assert.equal(queries.length, 1);
    assert.equal(queries[0][0], GemActivityConsequence.QUERY);
    assert.deepEqual(queries[0][1].activityRef, { value: "bolt", hostItemUuid: host.hostItem.uuid, gemInstanceId: slotOf(host.hostItem)._gemInstanceId });

    // The player's client: from the GM, resolved on its own actor, used with a dialog.
    game.user.isGM = false;
    game.user.id = "player";
    host.hostItem.testUserPermission = () => true;
    assert.deepEqual(await GemActivityConsequence.handleQuery(queries[0][1], { user: { id: "gm", isGM: true } }), { ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(used, [[copy._id, { consume: false }, {}, {}]]);
    // A sender who is neither a GM nor an owner is refused.
    assert.equal((await GemActivityConsequence.handleQuery(queries[0][1], { user: { id: "x", isGM: false } })).reason, "permission");
    // The socket's gem was swapped: the same id in another instance is not this one.
    assert.equal((await GemActivityConsequence.handleQuery({ ...queries[0][1], activityRef: { ...queries[0][1].activityRef, gemInstanceId: "other" } }, { user: { id: "gm", isGM: true } })).reason, "activity-not-found");
  });

  test("a temporary pool of an Inserted automation is never copied passively; only its grant brings it, marked", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("in", "inserted", [
      { id: "t", type: "tempGrant", options: [option("g", "effect", "glow")], count: 1, mode: "random", duration: { type: "untilLongRest" } }
    ], { condition: { type: "hostEquipped" } })), { keys: [] });
    const glow = host.hostItem.effects.contents.filter((effect) => effect.flags[MODULE].sourceGem.sourceId === "glow");
    assert.deepEqual(glow.map((effect) => effect.flags[MODULE].sourceGem.temp ?? null).length, 1);
    assert.ok(glow[0].flags[MODULE].sourceGem.temp);

    // With its condition false nothing of the pool reaches the host.
    const off = actorHost({ id: "actor-2", equipped: false });
    await insert(off, gemConfig(auto("in", "inserted", [
      { id: "t", type: "tempGrant", options: [option("g", "effect", "glow")], count: 1, mode: "random", duration: { type: "untilLongRest" } }
    ], { condition: { type: "hostEquipped" } })), { keys: [], id: "gem-2" });
    assert.deepEqual(hostEffects(off.hostItem), ["fire", "frost"]);
  });

  test("unequipped while the choice is open: refused, nothing consumed; equipped after an unconditional plan: refused too", async () => {
    const host = actorHost();
    const conditional = wardEvents({ condition: { type: "hostEquipped" } });
    const gem = createGem(host.actor, { events: conditional });
    GemChoicePrompt.ask = async () => {
      host.hostItem.system.equipped = false;
      return { keys: ["a"] };
    };
    const result = await SocketService.addGem(host.hostItem, 0, gem);
    assert.equal(result.reason, "gem-event-changed");
    assert.equal(slotOf(host.hostItem).gem, null);
    assert.equal(host.actor.items.has(gem.id), true);
    assert.deepEqual(chat, []);

    // Planned while unequipped (nothing to ask), equipped while the insertion waits in the queue.
    let unblock;
    const gate = new Promise((resolve) => { unblock = resolve; });
    const blocked = HostOperationQueue.enqueue(host.hostItem, () => gate);
    const inserting = SocketService.addGem(host.hostItem, 0, gem);
    await new Promise((resolve) => setTimeout(resolve, 0));
    host.hostItem.system.equipped = true;
    unblock();
    await blocked;
    assert.equal((await inserting).reason, "gem-event-changed");
    assert.equal(host.actor.items.has(gem.id), true);

    // No change: inserted, the grant and its message.
    GemChoicePrompt.ask = async () => ({ keys: ["b"] });
    assert.equal((await SocketService.addGem(host.hostItem, 0, gem)).success, true);
    assert.deepEqual(chat.map((message) => message.content), ["Ward Stone grants Ward of Frost."]);
  });

  test("a decided gem with its automation off still grants its record; the automation's other consequences do not run", async () => {
    const host = actorHost();
    const fixed = { stepId: "grant", pool: [{ type: "effect", id: "fire" }, { type: "effect", id: "frost" }], granted: [{ type: "effect", id: "frost" }], names: ["Ward of Frost"], mode: "player" };
    await insert(host, wardEvents({ enabled: false }, { permanence: "permanent" }), { keys: [], flags: { [MODULE]: { gemEventsFixed: fixed } } });
    assert.deepEqual(hostEffects(host.hostItem), ["frost", "glow"]);
    assert.deepEqual(chat, []);
  });

  /**
   * A dnd5e combat of `hosts` with the module registered on it, reporting its
   * recoveries through the hook the module listens to. `launch` starts one
   * phase, `fire` waits for its gem work, `pass` hands the turn over.
   */
  async function combatOf(hosts, { round = 1, turn = 0, id = "c1", ...native } = {}) {
    const hooks = {};
    const add = (name, callback) => { (hooks[name] ??= []).push(callback); };
    const { on, once } = Hooks;
    const runs = [];
    const dispatches = [];
    game.system = { id: "dnd5e" };
    CONFIG.Combat = { documentClass: createCombatClass({
      ...native,
      call: (name, ...args) => { for (const callback of hooks[name] ?? []) callback(...args); }
    }) };
    // A module file registers once: this copy has not registered yet.
    const { GemRecoveryService: Recovery } = await import(`../scripts/core/services/GemRecoveryService.js?registered=${++registeredCopies}`);
    Recovery.recoverCombatCharges = (...args) => GemRecoveryService.recoverCombatCharges(...args);
    const { preparePhase } = GemEventTurnSource;
    GemEventTurnSource.preparePhase = (...args) => {
      const { ordered, run } = preparePhase(...args);
      const index = runs.push(null) - 1;
      return { ordered, run: () => {
        dispatches.push([args[1], args[2]?.id]);
        return (runs[index] = run());
      } };
    };
    try {
      Object.assign(Hooks, { on: add, once: add });
      Recovery.register();
      GemEventTurnSource.register();
      for (const callback of hooks.init) callback();
    } finally {
      Object.assign(Hooks, { on, once });
      GemEventTurnSource.preparePhase = preparePhase;
    }
    const combat = Object.assign(new CONFIG.Combat.documentClass(), { id, round, turn, started: true });
    combat.combatants = hosts.map((host, index) => ({ id: `combatant-${index}`, actor: host.actor, combat }));
    const [combatant] = combat.combatants;
    game.combats.set(id, combat);
    game.combat = combat;
    const launch = (event, state = { round: combat.round, turn: combat.turn }, participant = combatant) => {
      const index = runs.length;
      const advanced = event === "round" ? combat._onStartRound(state)
        : event === "turnStart" ? combat._onStartTurn(participant, state)
          : combat._onEndTurn(participant, state);
      return { advanced, settled: runs[index] };
    };
    /** The turn passes from one combatant to the next, at the given positions of the order. */
    const pass = (from, to, { fromTurn = from, toTurn = to } = {}) => {
      const at = (index, position) => ({ round: 1, turn: position, combatantId: combat.combatants[index].id, combatant: combat.combatants[index] });
      combat.previous = at(from, fromTurn);
      combat.current = at(to, toTurn);
      return combat._manageTurnEvents();
    };
    return { combat, combatant, launch, runs, dispatches, pass, fire: (...args) => launch(...args).settled };
  }

  test("turns: only the bearer's actual start and end fire, with automations in list order", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("s1", "turnStart", [say("a", "starts")]),
      auto("e1", "turnEnd", [say("b", "ends")]),
      auto("s2", "turnStart", [say("c", "second")]),
      auto("off", "turnStart", [say("d", "off")], { enabled: false })
    ), { keys: [] });
    chat.length = 0;
    const { combat, fire } = await combatOf([host, actorHost({ id: "actor-2" })]);
    await fire("round");
    await fire("turnStart", undefined, combat.combatants[1]);
    await fire("turnStart", { round: 1, turn: 0, skipped: true });
    await combat._recoverUses({ turn: true, turnEnd: true, turnStart: true });
    assert.deepEqual(chat, []);

    await fire("turnStart");
    assert.deepEqual(chat.map((message) => message.content), ["starts", "second"]);
    await fire("turnEnd");
    assert.deepEqual(chat.map((message) => message.content), ["starts", "second", "ends"]);
  });

  test("turns: a delayed native recovery keeps its original round and does not consume the next turn's event", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    let releaseNative;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const pending = new Promise((resolve) => { releaseNative = resolve; });
    const frames = [];
    const run = GemAutomationRunner.run;
    GemAutomationRunner.run = (occurrence) => {
      frames.push(occurrence.combat);
      return run(occurrence);
    };
    try {
      let first = true;
      const { combat, launch } = await combatOf([host], { recoverNative: async () => {
        if (first) {
          first = false;
          markStarted();
          await pending;
        }
        return true;
      } });
      const roundOne = launch("turnStart");
      await started;
      await roundOne.advanced;
      combat.round = 2;
      const roundTwo = launch("turnStart");
      await roundTwo.advanced;
      await settle();
      assert.deepEqual(chat, [], "neither turn acts on the other one's recovery");
      releaseNative();
      await Promise.all([roundOne.settled, roundTwo.settled]);
      assert.deepEqual(frames, [{ combatId: "c1", round: 1, turn: 0 }, { combatId: "c1", round: 2, turn: 0 }]);
      assert.equal(chat.length, 2);
    } finally {
      releaseNative();
      GemAutomationRunner.run = run;
    }
  });

  test("turns: overlapping Foundry transitions preserve the order at the same initiative slot", async () => {
    const host = actorHost();
    const replacement = actorHost({ id: "next" });
    await insert(host, gemConfig(
      auto("s", "turnStart", [say("a", "starts")]),
      auto("e", "turnEnd", [say("b", "ends")])
    ), { keys: [] });
    await insert(replacement, gemConfig(auto("new", "turnStart", [say("a", "replacement starts")])), { keys: [], id: "gem-2" });
    chat.length = 0;
    let finish;
    const paused = new Promise((resolve) => { finish = resolve; });
    const { combat, runs, dispatches, pass } = await combatOf([actorHost({ id: "prev" }), host, replacement], {
      onEndTurn: (combatant) => (combatant.id === "combatant-0" ? paused : undefined)
    });
    const [a, b, c] = combat.combatants;
    const earlier = pass(0, 1);
    try {
      await pass(1, 2, { toTurn: 1 });
      assert.deepEqual(chat, []);
    } finally {
      finish();
    }
    await earlier;
    await Promise.all(runs);
    assert.deepEqual(dispatches, [["turnEnd", a.id], ["turnStart", b.id], ["turnEnd", b.id], ["turnStart", c.id]]);
    assert.deepEqual(chat.map((message) => message.content).filter((line) => line !== "replacement starts"), ["starts", "ends"]);
  });

  test("turns: each queued automation is dispatched after its charge recovery even with an earlier prompt open", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    const order = [];
    let available = 0;
    let resolvePrompt;
    const openPrompt = new Promise((resolve) => { resolvePrompt = resolve; });
    const actorQueue = GemEventSequencer.run(`gem-events:${host.actor.uuid}`, () => openPrompt);
    const recover = GemRecoveryService.recoverCombatCharges;
    const run = GemAutomationRunner.run;
    GemRecoveryService.recoverCombatCharges = async (_actor, periods) => {
      assert.ok(periods.includes("turnStart"));
      order.push("recover");
      available = 1;
    };
    GemAutomationRunner.run = async (event) => {
      assert.equal(available, 1);
      available -= 1;
      order.push(`spend ${event.combat.round}`);
      return run(event);
    };
    try {
      const { combat, launch } = await combatOf([host]);
      const roundOne = launch("turnStart");
      await roundOne.advanced;
      combat.round = 2;
      const roundTwo = launch("turnStart");
      await roundTwo.advanced;
      assert.deepEqual(order, []);
      resolvePrompt();
      await Promise.all([actorQueue, roundOne.settled, roundTwo.settled]);
      assert.deepEqual(order, ["recover", "spend 1", "recover", "spend 2"]);
      assert.equal(chat.length, 2);
    } finally {
      resolvePrompt();
      GemRecoveryService.recoverCombatCharges = recover;
      GemAutomationRunner.run = run;
    }
  });

  const settle = () => new Promise((resolve) => { setTimeout(resolve, 20); });

  test("turns: each native recovery gives the gem charges back once, with and without turn automations", async () => {
    const plain = actorHost();
    const turns = actorHost({ id: "actor-2" });
    await insert(turns, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    let saidBeforeCharges = null;
    GemRecoveryService.recoverCombatCharges = async (actor, periods) => {
      recovered.push(`${actor.id} ${periods.join("+")}`);
      if (saidBeforeCharges !== null || actor.id !== "actor-2") return;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      saidBeforeCharges = chat.length;
    };
    try {
      const { combat, pass } = await combatOf([plain, turns]);
      const during = async (work) => {
        recovered.length = 0;
        await work();
        await settle();
        return [...recovered].sort();
      };
      assert.deepEqual(await during(() => pass(0, 1)), ["actor-1 turn", "actor-1 turnEnd", "actor-2 turn+turnStart"]);
      assert.equal(saidBeforeCharges, 0, "the charges are back before the automation runs");
      assert.deepEqual(chat.map((message) => message.content), ["starts"]);
      assert.deepEqual(await during(() => combat._onStartRound({ round: 2 })), ["actor-1 round", "actor-2 round"]);
      assert.deepEqual(await during(() => combat._recoverUses({ encounter: true })), ["actor-1 encounter", "actor-2 encounter"]);
      assert.deepEqual(await during(() => combat._recoverUses({ initiative: combat.combatants[1] })), ["actor-2 initiative"]);
      assert.deepEqual(await during(() => combat._recoverUses({ turn: true, turnEnd: true, turnStart: true })),
        ["actor-1 turn+turnEnd+turnStart", "actor-2 turn+turnEnd+turnStart"]);
      assert.equal(chat.length, 1);
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: the slow recoveries of two turns in a row each count once", async () => {
    const hosts = [actorHost(), actorHost({ id: "actor-2" }), actorHost({ id: "actor-3" })];
    for (const [index, host] of hosts.entries()) {
      await insert(host, gemConfig(auto("s", "turnStart", [say("a", `starts ${index}`)])), { keys: [], id: `gem-${index}` });
    }
    chat.length = 0;
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (actor, periods) => { recovered.push(`${actor.id} ${periods.join("+")}`); };
    try {
      const { combat } = await combatOf(hosts, {
        recoverNative: () => new Promise((resolve) => { setTimeout(resolve, 5); })
      });
      const [first, second] = combat.combatants;
      await Promise.all([combat._onStartTurn(first, { round: 1, turn: 0 }), combat._onStartTurn(second, { round: 1, turn: 1 })]);
      for (let wait = 0; wait < 25 && (recovered.length < 6 || chat.length < 2); wait += 1) await settle();
      assert.deepEqual([...recovered].sort(), ["actor-1 turn", "actor-1 turn+turnStart",
        "actor-2 turn", "actor-2 turn+turnStart", "actor-3 turn", "actor-3 turn"]);
      assert.deepEqual(chat.map((message) => message.content).sort(), ["starts 0", "starts 1"]);
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: the active combatant can act while a later combatant is still recovering", async () => {
    const host = actorHost();
    const other = actorHost({ id: "actor-2" });
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    const blocked = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { combat } = await combatOf([host, other], {
      async recoverNative(combatant) {
        if (combatant.actor === other.actor) {
          blocked.resolve();
          await resume.promise;
        }
      }
    });
    try {
      await combat._onStartTurn(combat.combatants[0], { round: 1, turn: 0 });
      await blocked.promise;
      await settle();
      assert.deepEqual(chat.map((message) => message.content), ["starts"]);
    } finally {
      resume.resolve();
      await settle();
    }
  });

  test("turns: initiative never waits for a round's recovery, with or without turn automations", async () => {
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async () => {};
    try {
      for (const automated of [false, true]) {
        const host = actorHost({ id: `actor-${automated}` });
        if (automated) await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
        const resume = Promise.withResolvers();
        const started = [];
        const { combat } = await combatOf([host], {
          async recoverNative(_combatant, periods) {
            started.push(periods.join("+"));
            if (periods.includes("round")) await resume.promise;
          }
        });
        try {
          await combat._onStartRound({ round: 1 });
          void combat._recoverUses({ initiative: combat.combatants[0] });
          await settle();
          assert.deepEqual(started, ["round", "initiative"]);
        } finally {
          resume.resolve();
          await settle();
        }
      }
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: the next turn's native recovery starts at once, with or without turn automations", async () => {
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async () => {};
    try {
      for (const automated of [false, true]) {
        const host = actorHost({ id: `actor-${automated}` });
        if (automated) await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
        const resume = Promise.withResolvers();
        const started = [];
        try {
          const { combat } = await combatOf([host], {
            async recoverNative(_combatant, periods) { started.push(periods.join("+")); await resume.promise; }
          });
          const [combatant] = combat.combatants;
          await combat._onEndTurn(combatant, { round: 1, turn: 0 });
          await combat._onStartTurn(combatant, { round: 2, turn: 0 });
          // Defeated right after: its recovery is already on its way.
          combatant.isDefeated = true;
          await settle();
          assert.deepEqual(started, ["turnEnd", "turn+turnStart"]);
        } finally {
          resume.resolve();
          await settle();
        }
      }
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: a recovery of another kind keeps its charges at any point of a turn's", async () => {
    const recover = GemRecoveryService.recoverCombatCharges;
    let recovered = [];
    GemRecoveryService.recoverCombatCharges = async (actor, periods) => { recovered.push(`${actor.id} ${periods.join("+")}`); };
    try {
      const host = actorHost();
      await insert(host, gemConfig(auto("e", "turnEnd", [say("a", "ends")])), { keys: [] });
      const { combat } = await combatOf([actorHost({ id: "actor-2" }), host, actorHost({ id: "actor-3" })]);
      const bearer = combat.combatants[1];
      const others = {
        "actor-1 initiative": { initiative: bearer },
        "actor-1 encounter": { encounter: true },
        "actor-1 turn+turnEnd+turnStart": { turn: true, turnEnd: true, turnStart: true }
      };
      for (const [expected, types] of Object.entries(others)) {
        for (let steps = 0; steps < 25; steps += 1) {
          recovered = [];
          void combat._onEndTurn(bearer, { round: steps + 1, turn: 1 });
          for (let step = 0; step < steps; step += 1) await Promise.resolve();
          void combat._recoverUses(types);
          await new Promise((resolve) => { setTimeout(resolve, 0); });
          assert.deepEqual(recovered.filter((line) => line.startsWith("actor-1")).sort(), [expected, "actor-1 turnEnd"].sort(), `${expected} after ${steps} steps`);
        }
      }
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: a macro's recovery of the same kind keeps its charges at any point of the turn's", async () => {
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (actor, periods) => { if (actor.id === "actor-1") recovered.push(periods); };
    try {
      const host = actorHost();
      await insert(host, gemConfig(auto("e", "turnEnd", [say("a", "ends")])), { keys: [] });
      const { combat, combatant } = await combatOf([host, actorHost({ id: "actor-2" })]);
      for (const isDefeated of [false, true]) {
        combatant.isDefeated = isDefeated;
        for (let steps = 0; steps < 25; steps += 1) {
          recovered.length = 0;
          void combat._onEndTurn(combatant, { round: steps + (isDefeated ? 101 : 1), turn: 0 });
          for (let step = 0; step < steps; step += 1) await Promise.resolve();
          void combat.recoverCombatUses(combatant, ["turnEnd"]);
          await new Promise((resolve) => { setTimeout(resolve, 0); });
          assert.equal(recovered.length, isDefeated ? 1 : 2, `defeated: ${isDefeated}, after ${steps} steps`);
        }
      }
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: a recovery someone starts by hand after a turn keeps its charges", async () => {
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (_actor, periods) => { recovered.push(periods); };
    try {
      const host = actorHost();
      await insert(host, gemConfig(auto("e", "turnEnd", [say("a", "ends")])), { keys: [] });
      const { combat, combatant } = await combatOf([host, actorHost({ id: "actor-2" })]);
      // A defeated bearer's turn ends too, with no recovery of its own.
      for (const isDefeated of [false, true]) {
        combatant.isDefeated = isDefeated;
        await combat._onEndTurn(combatant, { round: isDefeated ? 2 : 1, turn: 0 });
        await settle();
        const byHand = ["turnEnd"];
        await combat.recoverCombatUses(combatant, byHand);
        await settle();
        assert.equal(recovered.filter((periods) => periods === byHand).length, 1, `defeated: ${isDefeated}`);
      }
      assert.equal(recovered.length, 3);
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: the recovery at the end of a combat is never taken for a turn's", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (_actor, periods) => { recovered.push(periods.join("+")); };
    try {
      const { combat } = await combatOf([host, actorHost({ id: "actor-2" })]);
      // The end of the first one's turn reads the types for the second one, and recovers nothing of it.
      await combat._onEndTurn(combat.combatants[0], { round: 1, turn: 0 });
      await settle();
      recovered.length = 0;
      await combat._recoverUses({ turn: true, turnEnd: true, turnStart: true });
      await settle();
      assert.deepEqual(recovered, ["turn+turnEnd+turnStart", "turn+turnEnd+turnStart"]);
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: a gem inserted during its own turn's recovery next acts only after the next turn's", async () => {
    const host = actorHost();
    const order = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (_actor, periods) => { order.push(`charges ${periods.join("+")}`); };
    const gates = [Promise.withResolvers(), Promise.withResolvers()];
    let index = 0;
    try {
      const { launch } = await combatOf([host], { recoverNative: () => gates[index++].promise });
      await launch("turnStart", { round: 1, turn: 0 }).advanced;
      await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
      chat.length = 0;
      const { advanced, settled } = launch("turnStart", { round: 2, turn: 0 });
      await advanced;
      gates[0].resolve();
      await settle();
      assert.deepEqual([order.length, chat.length], [1, 0]);
      gates[1].resolve();
      await settled;
      assert.deepEqual([order.length, chat.length], [2, 1]);
    } finally {
      for (const gate of gates) gate.resolve();
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: a gem extracted during a recovery leaves the next turn's own recovery to the next turn", async () => {
    const recover = GemRecoveryService.recoverCombatCharges;
    // The earlier turn's recovery waits before the bearer's notice, or after it on the next combatant.
    for (const paused of ["combatant-0", "combatant-1"]) {
      const host = actorHost({ id: `bearer-${paused}` });
      await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
      const recovered = [];
      GemRecoveryService.recoverCombatCharges = async (actor, periods) => { if (actor === host.actor) recovered.push(periods); };
      const answer = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const prompt = GemEventSequencer.run(`gem-events:${host.actor.uuid}`, () => answer.promise);
      const native = [];
      let slow = true;
      try {
        const { combat, launch } = await combatOf([host, actorHost({ id: "actor-2" }), actorHost({ id: "actor-3" })], {
          async recoverNative(combatant, periods) {
            if (combatant.actor === host.actor) native.push(periods);
            if (slow && combatant.id === paused) await resume.promise;
          }
        });
        await launch("turnStart", { round: 1, turn: 1 }, combat.combatants[1]).advanced;
        await settle();
        slow = false;
        assert.equal((await SocketService.removeGem(host.hostItem, 0)).success, true);
        GemEventIndex.refreshItem(host.hostItem);
        await launch("turnStart", { round: 1, turn: 2 }, combat.combatants[2]).advanced;
        await settle();
        resume.resolve();
        await settle();
        // The prompt holds the earlier turn's only.
        assert.equal(native.length, 2);
        assert.equal(recovered.length, 1, paused);
        assert.equal(recovered[0], native[1], paused);
        answer.resolve();
        await settle();
        assert.equal(recovered.length, 2, paused);
        assert.equal(recovered[1], native[0], paused);
      } finally {
        answer.resolve();
        resume.resolve();
        await prompt;
        await settle();
        GemRecoveryService.recoverCombatCharges = recover;
      }
    }
  });

  test("turns: a gem inserted during a native recovery loses no charges and gains none twice", async () => {
    const host = actorHost();
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (actor, periods) => { recovered.push(`${actor.id} ${periods.join("+")}`); };
    const resume = Promise.withResolvers();
    let slow = true;
    try {
      const { combat, launch } = await combatOf([host, actorHost({ id: "actor-2" }), actorHost({ id: "actor-3" })], {
        async recoverNative() { if (slow) await resume.promise; }
      });
      // The recovery of a turn before the gem, still running as the next turn's begins.
      await launch("turnStart", { round: 1, turn: 1 }, combat.combatants[1]).advanced;
      await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
      chat.length = 0;
      await launch("turnStart", { round: 1, turn: 2 }, combat.combatants[2]).advanced;
      slow = false;
      resume.resolve();
      await settle();
      assert.deepEqual([...recovered].sort(), ["actor-1 turn", "actor-1 turn", "actor-2 turn", "actor-2 turn+turnStart",
        "actor-3 turn", "actor-3 turn+turnStart"]);
      await launch("turnStart", { round: 2, turn: 0 }).advanced;
      await settle();
      assert.equal(recovered.filter((line) => line === "actor-1 turn+turnStart").length, 1);
      assert.deepEqual(chat.map((message) => message.content), ["starts"]);
    } finally {
      resume.resolve();
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: an open prompt does not hold back the charges of an actor without turn automations", async () => {
    const plain = actorHost();
    const other = actorHost({ id: "actor-2" });
    let answer;
    const prompt = GemEventSequencer.run(`gem-events:${plain.actor.uuid}`, () => new Promise((resolve) => { answer = resolve; }));
    const recovered = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (actor, periods) => { recovered.push(`${actor.id} ${periods.join("+")}`); };
    try {
      const { pass } = await combatOf([plain, other]);
      await pass(1, 0);
      await settle();
      assert.ok(recovered.includes("actor-1 turn+turnStart"));
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
      answer();
      await prompt;
    }
  });

  test("turns: a module that awaits a companion's turn inside the bearer's does not stop the combat", async () => {
    const bearer = actorHost();
    const companion = actorHost({ id: "actor-2" });
    await insert(bearer, gemConfig(auto("s", "turnStart", [say("a", "bearer starts")])), { keys: [] });
    await insert(companion, gemConfig(auto("s", "turnStart", [say("a", "companion starts")])), { keys: [], id: "gem-2" });
    chat.length = 0;
    const { pass } = await combatOf([bearer, companion, actorHost({ id: "actor-3" })], {
      async onStartTurn(combatant, state) {
        if (combatant.id === "combatant-0") await this._onStartTurn(this.combatants[1], state);
      }
    });
    const passed = await Promise.race([pass(2, 0).then(() => true), new Promise((resolve) => { setTimeout(resolve, 500, false); })]);
    assert.equal(passed, true, "the change of turn completes");
    await settle();
    assert.deepEqual(chat.map((message) => message.content).sort(), ["bearer starts", "companion starts"]);
  });

  test("turns: a companion's start precedes its end when shared turns overlap", async () => {
    const companion = actorHost({ id: "companion" });
    await insert(companion, gemConfig(
      auto("s", "turnStart", [say("a", "companion starts")]),
      auto("e", "turnEnd", [say("b", "companion ends")])
    ), { keys: [] });
    chat.length = 0;
    let pauseStart;
    let resumeStart;
    const paused = new Promise((resolve) => { pauseStart = resolve; });
    const resume = new Promise((resolve) => { resumeStart = resolve; });
    const leader = actorHost({ id: "leader" });
    const { pass } = await combatOf([actorHost({ id: "previous" }), leader, companion, actorHost({ id: "next" })], {
      async onStartTurn(combatant, state) {
        if (combatant.actor !== leader.actor) return;
        pauseStart();
        await resume;
        await this._onStartTurn(this.combatants[2], state);
      },
      async onEndTurn(combatant, state) {
        if (combatant.actor !== leader.actor) return;
        await this._onEndTurn(this.combatants[2], state);
      }
    });
    const earlier = pass(0, 1);
    try {
      await paused;
      await pass(1, 3);
    } finally {
      resumeStart();
    }
    await earlier;
    for (let wait = 0; wait < 25 && chat.length < 2; wait += 1) await settle();
    assert.deepEqual(chat.map((message) => message.content), ["companion starts", "companion ends"]);
  });

  test("turns: a defeated combatant's actual turn still ends, and cancelled native recovery stays cancelled", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("s", "turnStart", [say("a", "starts")]),
      auto("e", "turnEnd", [say("a", "ends")])
    ), { keys: [] });
    chat.length = 0;
    const calls = [];
    const recover = GemRecoveryService.recoverCombatCharges;
    GemRecoveryService.recoverCombatCharges = async (...args) => calls.push(args);
    try {
      const { combat, combatant, fire } = await combatOf([host], { recoverNative: async () => false, round: 2 });
      await fire("turnStart");
      combatant.isDefeated = true;
      combat.turn = 0;
      await fire("turnEnd", { round: 1, turn: 3 });
      assert.deepEqual(calls, []);
      assert.deepEqual(chat.map((message) => message.content), ["starts", "ends"]);
    } finally {
      GemRecoveryService.recoverCombatCharges = recover;
    }
  });

  test("turns: stepping back and forward again runs a turn once; the next round runs it again", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    const { combat, fire } = await combatOf([host]);
    await fire("turnStart");
    await fire("turnStart");
    combat.round = 2;
    await fire("turnStart");
    assert.equal(chat.length, 2);
  });

  test("turns: no automation runs for a missing actor or on the wrong client", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    const { combat, fire } = await combatOf([host, { actor: null }]);
    await fire("turnStart", undefined, combat.combatants[1]);
    const user = game.user;
    game.user = { ...user, id: "someone-else" };
    try {
      await fire("turnStart");
      assert.deepEqual(chat, []);
    } finally {
      game.user = user;
    }
    await fire("turnStart");
    assert.deepEqual(chat.map((message) => message.content), ["starts"]);
  });

  test("turns: a host deleted while native recovery is pending no longer runs its automation", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [say("a", "starts")])), { keys: [] });
    chat.length = 0;
    let finish;
    const nativeRecovery = new Promise((resolve) => { finish = resolve; });
    const { launch } = await combatOf([host], { recoverNative: () => nativeRecovery });
    const { advanced, settled } = launch("turnStart");
    await advanced;
    host.actor.items.delete(host.hostItem.id);
    finish(true);
    await settled;
    assert.deepEqual(chat, []);
  });

  test("turns: a temporary grant cannot write to its host deleted while the player picks", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [
      { id: "t", type: "tempGrant", options: [option("a", "effect", "fire"), option("b", "effect", "frost")],
        count: 1, mode: "player", duration: { type: "untilLongRest" } },
      say("m", "started")
    ])), { keys: [] });
    chat.length = 0;
    let asked = false;
    let writes = 0;
    const update = host.actor.updateEmbeddedDocuments.bind(host.actor);
    host.actor.updateEmbeddedDocuments = (...args) => {
      writes += 1;
      return update(...args);
    };
    GemChoicePrompt.ask = async () => {
      asked = true;
      host.actor.items.delete(host.hostItem.id);
      return { keys: ["b"] };
    };
    const { fire } = await combatOf([host]);
    await fire("turnStart");
    assert.equal(asked, true);
    assert.equal(writes, 0);
    assert.equal(slotOf(host.hostItem)._gemEvents.temporary, undefined);
    assert.deepEqual(chat, []);
  });

  test("turns: replay after a client reload keeps the same SC Resources key", async () => {
    const keys = [];
    game.modules.set("sc-resources", { active: true, api: {
      add: async (_actor, _id, _value, options) => { keys.push(options.operationId); return { ok: true }; }
    } });
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnStart", [
      { id: "r", type: "resource", resourceId: "mana", operation: "add", value: "1" }
    ])), { keys: [] });
    const { combat, fire } = await combatOf([host]);
    await fire("turnStart");
    GemEventLimiter.reset();
    await fire("turnStart");
    combat.round += 1;
    await fire("turnStart");
    assert.equal(keys.length, 3);
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[1], keys[2]);
  });

  test("turns: an end-of-turn grant counts from the round the combat is in, also for the last combatant", async () => {
    const host = actorHost({ equipped: false });
    await insert(host, gemConfig(auto("s", "turnEnd", [
      { id: "t", type: "tempGrant", options: [option("b", "effect", "frost")], count: 1, duration: { type: "rounds", rounds: 1 } },
      say("a", "{granted} for {duration}")
    ], { condition: { type: "hostEquipped" } })), { keys: [] });
    chat.length = 0;
    const { combat, fire } = await combatOf([host], { round: 3 });
    const expires = () => (slotOf(host.hostItem)._gemEvents.temporary ?? []).map((entry) => entry.expires);
    await fire("turnEnd", { round: 2, turn: 3 });
    assert.deepEqual(chat, []);
    host.hostItem.system.equipped = true;
    // Last in the order: the round changed as its turn ended.
    combat.round = 4;
    await fire("turnEnd", { round: 3, turn: 3 });
    assert.deepEqual(expires(), [{ type: "rounds", combatId: "c1", round: 5 }]);
    assert.equal(chat.length, 1);
    assert.match(chat[0].content, /^Ward of Frost for /);
  });

  test("turns: a one-round grant is renewed when the next round begins before the earlier one is written", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnEnd", [
      { id: "t", type: "tempGrant", options: [option("b", "effect", "frost")], count: 1, duration: { type: "rounds", rounds: 1 } },
      say("a", "{granted}")
    ])), { keys: [] });
    chat.length = 0;
    const { combat, fire } = await combatOf([host], { round: 2 });
    const commit = SocketService.commitGemGrants;
    let nextRound = null;
    SocketService.commitGemGrants = async (...args) => {
      const result = await commit.apply(SocketService, args);
      if (nextRound) return result;
      // The write was on its way as the round changed: its end was not known yet.
      combat.round = 3;
      nextRound = fire("turnEnd", { round: 2, turn: 0 });
      return result;
    };
    try {
      await fire("turnEnd", { round: 1, turn: 0 });
      await nextRound;
    } finally {
      SocketService.commitGemGrants = commit;
    }
    assert.deepEqual(slotOf(host.hostItem)._gemEvents.temporary.map((entry) => entry.expires), [{ type: "rounds", combatId: "c1", round: 4 }]);
    assert.deepEqual(chat.map((message) => message.content), ["Ward of Frost", "Ward of Frost"]);
  });

  test("turns: an end-of-turn grant in the middle of a round ends with that round", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnEnd", [
      { id: "t", type: "tempGrant", options: [option("b", "effect", "frost")], count: 1, duration: { type: "rounds", rounds: 1 } }
    ])), { keys: [] });
    const { fire } = await combatOf([host], { round: 3 });
    await fire("turnEnd", { round: 3, turn: 0 });
    assert.deepEqual(slotOf(host.hostItem)._gemEvents.temporary.map((entry) => entry.expires), [{ type: "rounds", combatId: "c1", round: 4 }]);
  });

  test("turns: end-of-turn deduplication uses the ending round when combat already advanced", async () => {
    const host = actorHost();
    await insert(host, gemConfig(auto("s", "turnEnd", [say("a", "ends")])), { keys: [] });
    chat.length = 0;
    const { fire } = await combatOf([host], { round: 2 });
    await fire("turnEnd", { round: 1, turn: 0 });
    await fire("turnEnd", { round: 1, turn: 0 });
    await fire("turnEnd", { round: 2, turn: 0 });
    assert.equal(chat.length, 2);
  });

  test("a resource that requires a maximum: a reserve without one, or no reserve, is left alone with no toast", async () => {
    const reserves = { mana: { value: 1, max: 3 }, blood: { value: 1, max: null } };
    game.modules.set("sc-resources", { active: true, api: {
      getMax: (_actor, id) => reserves[id]?.max ?? null,
      add: async (_actor, id, amount) => {
        if (!reserves[id]) return { ok: false, reason: "not-found" };
        reserves[id].value = Math.min(reserves[id].max ?? Infinity, reserves[id].value + amount);
        return { ok: true };
      }
    } });
    const host = actorHost();
    const restore = (id, resourceId, extra = {}) => ({ id, type: "resource", resourceId, operation: "add", value: "1", ...extra });
    await insert(host, gemConfig(
      auto("strict", "shortRest", [
        restore("mana", "mana", { requireMax: true }),
        ...["blood", "ghost"].map((id) => restore(id, id, { requireMax: true, value: "1d4" }))
      ]),
      auto("loose", "longRest", [restore("free", "blood")])
    ), { keys: [] });
    toasts.length = 0;
    let formulasEvaluated = 0;
    globalThis.Roll = class { async evaluate() { formulasEvaluated += 1; throw new Error("invalid formula"); } };
    for (let rest = 0; rest < 3; rest += 1) await GemEventRestService.onRestCompleted(host.actor, {}, { type: "short" });
    assert.deepEqual(reserves, { mana: { value: 3, max: 3 }, blood: { value: 1, max: null } });
    assert.deepEqual(toasts, []);
    assert.equal(formulasEvaluated, 0);
    // Without the requirement an unbounded reserve still changes.
    await GemEventRestService.onRestCompleted(host.actor, {}, { type: "long" });
    assert.equal(reserves.blood.value, 2);
  });

  test("two hit point automations of one socket run in list order, each with its own limit", async () => {
    const host = actorHost();
    await insert(host, gemConfig(
      auto("turn", "damageTaken", [say("a", "once")], { limit: "oncePerTurn" }),
      auto("round", "damageTaken", [say("c", "round")], { limit: "oncePerRound" }),
      auto("every", "damageTaken", [say("b", "always")])
    ), { keys: [] });
    const combat = { id: "c1", round: 1, turn: 0, started: true, combatants: [{ actor: host.actor }] };
    game.combats.set("c1", combat);
    game.combat = combat;
    chat.length = 0;
    await hit(host.actor, 20, 19);
    await hit(host.actor, 19, 18);
    assert.deepEqual(chat.map((message) => message.content), ["once", "round", "always", "always"]);
    assert.deepEqual(GemEventIndex.entries(host.actor, "damageTaken").map((entry) => [entry.automationId, entry.limit]), [["turn", "oncePerTurn"], ["round", "oncePerRound"], ["every", "every"]]);
  });
});
