import { Constants } from "../Constants.js";
import { SocketStore } from "../SocketStore.js";
import { normalizeGemEventsOn } from "../../domain/gems/events/gemEventInstanceState.js";
import { hostInstanceKey } from "../../domain/gems/events/gemEventKeys.js";

/**
 * Which actors have socketed gems with automations, and which temporary
 * grants expire with which combat (architecture.md §18.1, §19.2, §19.3).
 *
 * Built off the hot hooks: once at `ready` and for each new batch of
 * synthetic actors, reading only the sockets flag of each item and the
 * compact slot marker `_gemEventsOn`, never a gem snapshot. Kept up to date
 * by item, actor and token hooks that touch sockets. Hot hooks then ask
 * `has(actor, event)` in O(1): a cold index, an empty world or an actor
 * without that automation answer false without reading anything.
 */
export class GemEventIndex {
  static COLD = "cold";
  static READY = "ready";

  /**
   * Item flag, written with the sockets by the writes of gem events: true
   * while a socket of the item holds a gem with automations or temporary
   * grants. Item hooks test it in O(1) instead of reading the sockets.
   */
  static ITEM_FLAG = "gemEventSlots";

  static #state = GemEventIndex.COLD;
  static #count = 0;
  /** actorUuid → { actor, items: Map<itemId, entries[]>, byEvent: Map<event, entries[]> } */
  static #byActor = new Map();
  /** combatId → { order: expiry rounds ascending, buckets: Map<expiryRound, entries[]> } */
  static #byCombat = new Map();
  /** actorUuid → { untilShortRest: entries[], untilLongRest: entries[] } */
  static #byRest = new Map();
  /** tokenUuid → uuid of the synthetic actor indexed for it */
  static #syntheticByToken = new Map();
  /**
   * Actors whose whole inventory was read, with or without entries. An item
   * hook reads only its own item, so an actor indexed that way (a token of a
   * scene this client never loaded) may hold only part of its entries until
   * it is read in full. A token's actor can also change through its base
   * actor without an item hook of its own: `canvasReady` reads the scene's
   * tokens again in full (`rereadTokens`).
   */
  static #fullyRead = new Set();
  /**
   * Base actor UUID → (synthetic actor UUID → its token), for the unlinked
   * tokens this client read. Foundry gives a token its base actor's item
   * changes with no item hook of the token's own: the base actor's item
   * hooks re-read these tokens instead.
   */
  static #syntheticsByBase = new Map();
  /** Synthetic actors a base actor's change made out of date, until they are read again. */
  static #stale = new Set();
  static #listeners = new Set();
  static #leaveListeners = new Set();
  static #registered = false;

  static get state() {
    return GemEventIndex.#state;
  }

  /** Indexed socket entries with automations, across the world. */
  static get count() {
    return GemEventIndex.#count;
  }

  /** O(1): whether `actor` has a socketed gem with an automation of this type. */
  static has(actor, event) {
    if (GemEventIndex.#state !== GemEventIndex.READY || GemEventIndex.#count === 0) return false;
    return GemEventIndex.#byActor.get(actor?.uuid)?.byEvent.has(event) ?? false;
  }

  /** `[{ actorUuid, itemId, slotIndex, gemInstanceId, automationId, event, limit, rounds? }]` */
  static entries(actor, event) {
    return GemEventIndex.#byActor.get(actor?.uuid ?? actor)?.byEvent.get(event) ?? [];
  }

  /**
   * Every temporary grant indexed for an actor: by round
   * (`{ combatId, round, ... }`) and by rest (`{ type, ... }`), for reconciling a batch.
   */
  static temporaries(actor) {
    const record = GemEventIndex.#byActor.get(actor?.uuid ?? actor);
    if (!record) return [];
    return Array.from(record.items.values()).flatMap((stored) => [...stored.temporary, ...stored.rest]);
  }

  /** Temporary grants of a combat that expire at or before `round`. */
  static expiringIn(combatId, round = Infinity) {
    const combat = GemEventIndex.#byCombat.get(combatId);
    if (!combat) return [];
    // Rounds are kept in ascending order: stop at the first one still to come.
    const due = [];
    for (const expiry of combat.order) {
      if (expiry > round) break;
      due.push(...combat.buckets.get(expiry));
    }
    return due;
  }

  static hasCombat(combatId) {
    return GemEventIndex.#byCombat.has(combatId);
  }

  /**
   * Temporary grants of an actor that a rest of this type ends, whether or
   * not the gem has rest automations: a short rest ends `untilShortRest`, a
   * long rest both.
   */
  static restExpiring(actor, restType) {
    if (GemEventIndex.#state !== GemEventIndex.READY) return [];
    const rests = GemEventIndex.#byRest.get(actor?.uuid ?? actor);
    if (!rests) return [];
    return restType === "long" ? [...rests.untilShortRest, ...rests.untilLongRest] : [...rests.untilShortRest];
  }

  /** O(1): whether the actor's whole inventory was read (every world actor at ready, a scene's tokens at canvasReady). */
  static isRead(actor) {
    return GemEventIndex.#fullyRead.has(actor?.uuid ?? actor);
  }

  /**
   * Pending picks of Inserted temporary grants (the slots' `pendingTemporary`
   * marks) that a rest of this type ends: a short rest those until the next
   * short rest, a long rest both. A pick whose client went away leaves its
   * mark behind; the first such rest takes it out.
   */
  static pendingExpiring(actor, restType) {
    if (GemEventIndex.#state !== GemEventIndex.READY) return [];
    const record = GemEventIndex.#byActor.get(actor?.uuid ?? actor);
    if (!record) return [];
    return Array.from(record.items.values()).flatMap((stored) => stored.pending ?? [])
      .filter((entry) => restType === "long" || entry.type === "untilShortRest");
  }

  /** O(1): whether an actor has anything indexed (automations or temporary grants). */
  static isIndexed(actor) {
    return GemEventIndex.#state === GemEventIndex.READY && GemEventIndex.#byActor.has(actor?.uuid ?? actor);
  }

  static indexedActors() {
    return Array.from(GemEventIndex.#byActor.values(), (entry) => entry.actor);
  }

  /** Listeners get the actors of each new batch (bootstrap, synthetic actors, new slots). */
  static onBatchIndexed(listener) {
    GemEventIndex.#listeners.add(listener);
    return () => GemEventIndex.#listeners.delete(listener);
  }

  /** Reads the sockets flag of every item of `actors`; the index is ready afterwards. */
  static bootstrap(actors) {
    const batch = [];
    for (const actor of actors ?? []) {
      if (GemEventIndex.#readActor(actor)) batch.push(actor);
    }
    GemEventIndex.#state = GemEventIndex.READY;
    GemEventIndex.#notify(batch);
  }

  /**
   * Reads actors not read in full yet (synthetic actors of a scene): new
   * ones, and ones an item hook indexed with only part of their items.
   */
  static indexActors(actors, token = null) {
    const batch = [];
    for (const actor of actors ?? []) {
      if (!actor?.uuid) continue;
      GemEventIndex.#mapToken(actor, token);
      if (GemEventIndex.#fullyRead.has(actor.uuid)) continue;
      if (GemEventIndex.#readActor(actor)) batch.push(actor);
    }
    GemEventIndex.#notify(batch);
  }

  /**
   * Reads the synthetic actors of these tokens again in full, replacing what
   * the index held for them. A scene load is where a token's actor may have
   * changed with no item hook of its own (its base actor's items changed
   * while the scene was closed). Reads only the sockets flag and the markers;
   * gem instances still there are not reported as left.
   */
  static rereadTokens(tokens) {
    const batch = [];
    for (const token of tokens ?? []) {
      const actor = token?.actor;
      if (token?.actorLink || !actor?.uuid) continue;
      GemEventIndex.#mapToken(actor, token);
      if (GemEventIndex.#reread(actor)) batch.push(actor);
    }
    GemEventIndex.#notify(batch);
  }

  /**
   * Reads one actor again in full: a stamped update this client could not
   * place (another client found hit point automations this one does not
   * hold). Rare: the two clients' copies of the actor differ.
   */
  static rereadActor(actor) {
    if (GemEventIndex.#state !== GemEventIndex.READY || !actor?.uuid) return;
    GemEventIndex.#mapToken(actor, null);
    if (GemEventIndex.#reread(actor)) GemEventIndex.#notify([actor]);
  }

  static #mapToken(actor, token) {
    const tokenDocument = token ?? actor.token ?? null;
    const tokenUuid = tokenDocument?.uuid ?? null;
    if (!tokenUuid || actor.token?.actorLink || tokenDocument.actorLink) return;
    GemEventIndex.#syntheticByToken.set(tokenUuid, actor.uuid);
    const baseUuid = tokenDocument.baseActor?.uuid ?? (tokenDocument.actorId ? `Actor.${tokenDocument.actorId}` : null);
    if (!baseUuid) return;
    const synthetics = GemEventIndex.#syntheticsByBase.get(baseUuid) ?? new Map();
    synthetics.set(actor.uuid, tokenDocument);
    GemEventIndex.#syntheticsByBase.set(baseUuid, synthetics);
  }

  /**
   * An item of `item`'s actor gained, changed or lost gem events: the
   * unlinked tokens of that actor this client read get the change with no
   * hook of their own. They are read again once the update is over (out of
   * the hook, when Foundry has updated them). O(1) for an actor without tokens read.
   */
  static #inheritChange(item) {
    const synthetics = GemEventIndex.#syntheticsByBase.get(GemEventIndex.#actorOf(item)?.uuid);
    if (!synthetics?.size) return;
    // Out of date now: a hit point update before the read below reads them itself (ensureActor).
    for (const uuid of synthetics.keys()) {
      GemEventIndex.#fullyRead.delete(uuid);
      GemEventIndex.#stale.add(uuid);
    }
    setTimeout(() => {
      const batch = [];
      for (const [uuid, token] of Array.from(synthetics)) {
        if (!GemEventIndex.#stale.has(uuid)) continue;
        const actor = token.actor;
        if (!actor?.uuid || actor.uuid !== uuid) continue;
        if (GemEventIndex.#reread(actor)) batch.push(actor);
      }
      GemEventIndex.#notify(batch);
    }, 0);
  }

  /** @returns {boolean} Whether the actor has entries after the read. */
  static #reread(actor) {
    GemEventIndex.#stale.delete(actor.uuid);
    const record = GemEventIndex.#byActor.get(actor.uuid);
    const before = new Set();
    for (const itemId of Array.from(record?.items.keys() ?? [])) {
      for (const id of GemEventIndex.#instancesOf(GemEventIndex.#dropItem(actor.uuid, itemId))) before.add(id);
    }
    GemEventIndex.#readActor(actor);
    const after = new Set();
    for (const stored of GemEventIndex.#byActor.get(actor.uuid)?.items.values() ?? []) {
      for (const id of GemEventIndex.#instancesOf(stored)) after.add(id);
    }
    GemEventIndex.#notifyLeft([...before].filter((id) => !after.has(id)));
    return GemEventIndex.#byActor.has(actor.uuid);
  }

  /**
   * Reads an actor in full when it is needed. A synthetic actor of a scene
   * this client never loaded is not read by `canvasReady`: a hit point update
   * of it (made here, or stamped by another client) is the first this client
   * hears of it, or item hooks gave it only part of its entries. Its items
   * are read once; O(1) when the actor was read in full already.
   */
  static ensureActor(actor) {
    if (GemEventIndex.#state !== GemEventIndex.READY || !actor?.uuid) return;
    if (GemEventIndex.#fullyRead.has(actor.uuid)) return;
    // Out of date (its base actor changed): read again in full, replacing its entries.
    if (GemEventIndex.#stale.has(actor.uuid)) GemEventIndex.rereadActor(actor);
    else GemEventIndex.indexActors([actor], actor.token ?? null);
  }

  /**
   * The update that keeps the item flag right for `slots`, to write with them:
   * `{}` when it does not change. Only writes that involve gem events call it.
   */
  static itemFlagUpdate(item, slots) {
    const next = (Array.isArray(slots) ? slots : [])
      .some((slot) => Boolean(slot?._gemEventsOn) || Boolean(slot?._gemEvents?.temporary?.length)
        || Boolean(slot?._gemEvents?.pendingTemporary?.length));
    const current = item?.flags?.[Constants.MODULE_ID]?.[GemEventIndex.ITEM_FLAG] === true;
    return next === current ? {} : { [`flags.${Constants.MODULE_ID}.${GemEventIndex.ITEM_FLAG}`]: next };
  }

  /** Whether the item's stored flag matches its stored sockets (checked after an event write). */
  static itemFlagStored(item) {
    return !Object.keys(GemEventIndex.itemFlagUpdate(item, SocketStore.peekSlots(item))).length;
  }

  /**
   * O(1): whether an item's socket change concerns the index: the item is
   * marked, or it had entries (its last one may just have left).
   */
  static concernsItem(item) {
    if (item?.flags?.[Constants.MODULE_ID]?.[GemEventIndex.ITEM_FLAG] === true) return true;
    const actor = GemEventIndex.#actorOf(item);
    return Boolean(actor && GemEventIndex.#byActor.get(actor.uuid)?.items.has(item.id));
  }

  /** O(1) on the change keys: whether an item update touches its sockets. */
  static touchesSockets(changes) {
    if (!changes || typeof changes !== "object") return false;
    if (changes.flags?.[Constants.MODULE_ID]?.[Constants.FLAGS.sockets] !== undefined) return true;
    const path = `flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`;
    return Object.prototype.hasOwnProperty.call(changes, path);
  }

  /** Re-reads one item's sockets (created, updated or moved). */
  static refreshItem(item) {
    const actor = GemEventIndex.#actorOf(item);
    if (!actor) return;
    const had = GemEventIndex.#byActor.has(actor.uuid);
    const before = GemEventIndex.#instancesOf(GemEventIndex.#dropItem(actor.uuid, item.id));
    const entries = GemEventIndex.#readItem(actor, item);
    if (GemEventIndex.#hasEntries(entries)) {
      GemEventIndex.#store(actor, item.id, entries);
      // A new actor, or slots bringing temporary grants, are a batch to reconcile.
      if (!had || entries.temporary.length || entries.rest.length) GemEventIndex.#notify([actor]);
    }
    // An instance still socketed, maybe at another index, has not left.
    const after = GemEventIndex.#instancesOf(entries);
    GemEventIndex.#notifyLeft([...before].filter((id) => !after.has(id)));
  }

  static removeItem(item) {
    const actor = GemEventIndex.#actorOf(item);
    if (actor) GemEventIndex.#notifyLeft([...GemEventIndex.#instancesOf(GemEventIndex.#dropItem(actor.uuid, item.id))]);
  }

  static removeActor(actorUuid) {
    GemEventIndex.#fullyRead.delete(actorUuid);
    GemEventIndex.#stale.delete(actorUuid);
    for (const [baseUuid, synthetics] of GemEventIndex.#syntheticsByBase) {
      if (synthetics.delete(actorUuid) && !synthetics.size) GemEventIndex.#syntheticsByBase.delete(baseUuid);
    }
    const record = GemEventIndex.#byActor.get(actorUuid);
    if (!record) return;
    for (const itemId of Array.from(record.items.keys())) {
      GemEventIndex.#notifyLeft([...GemEventIndex.#instancesOf(GemEventIndex.#dropItem(actorUuid, itemId))]);
    }
  }

  /**
   * Listeners get the gem instances that left their host item (extracted,
   * replaced, deleted), as `hostInstanceKey`s: the same instance on another
   * host (a duplicated item) has not left.
   */
  static onInstancesLeft(listener) {
    GemEventIndex.#leaveListeners.add(listener);
    return () => GemEventIndex.#leaveListeners.delete(listener);
  }

  /** The gem instances on this host item, as `hostInstanceKey`s. */
  static #instancesOf(stored) {
    if (!stored) return new Set();
    return new Set([...stored.slots, ...stored.temporary, ...stored.rest, ...(stored.pending ?? [])]
      .filter((entry) => entry.gemInstanceId)
      .map((entry) => hostInstanceKey(entry)));
  }

  static #notifyLeft(ids) {
    if (!ids.length) return;
    for (const listener of GemEventIndex.#leaveListeners) listener(ids);
  }

  /** Test support: back to an empty, cold index. */
  static reset() {
    GemEventIndex.#state = GemEventIndex.COLD;
    GemEventIndex.#count = 0;
    GemEventIndex.#byActor.clear();
    GemEventIndex.#byCombat.clear();
    GemEventIndex.#byRest.clear();
    GemEventIndex.#syntheticByToken.clear();
    GemEventIndex.#fullyRead.clear();
    GemEventIndex.#syntheticsByBase.clear();
    GemEventIndex.#stale.clear();
    GemEventIndex.#listeners.clear();
    GemEventIndex.#leaveListeners.clear();
    GemEventIndex.#registered = false;
  }

  /**
   * A scene was deleted: its tokens' synthetic actors leave the index (entries,
   * temporary grants, the base actor's list), as deleteToken would do.
   * O(tokens read here); scenes are rarely deleted.
   */
  static forgetScene(scene) {
    const prefix = scene?.uuid ? `${scene.uuid}.Token.` : null;
    if (!prefix) return;
    // A token's synthetic actor UUID starts with its token's. Item hooks may
    // have indexed one with no token mapping (a scene this client never loaded).
    const actors = new Set([...GemEventIndex.#byActor.keys(), ...GemEventIndex.#fullyRead, ...GemEventIndex.#stale]
      .filter((uuid) => typeof uuid === "string" && uuid.startsWith(prefix)));
    for (const [tokenUuid, actorUuid] of Array.from(GemEventIndex.#syntheticByToken)) {
      if (!tokenUuid.startsWith(prefix)) continue;
      actors.add(actorUuid);
      GemEventIndex.#syntheticByToken.delete(tokenUuid);
    }
    for (const actorUuid of actors) GemEventIndex.removeActor(actorUuid);
  }

  /**
   * A token whose actor link or base actor changed gets a new synthetic actor
   * (Foundry drops the cached one): forget the old one, index the new one.
   */
  static refreshToken(token) {
    const tokenUuid = token?.uuid;
    if (!tokenUuid) return;
    const previous = GemEventIndex.#syntheticByToken.get(tokenUuid);
    if (previous) {
      GemEventIndex.removeActor(previous);
      GemEventIndex.#syntheticByToken.delete(tokenUuid);
    }
    if (!token.actorLink && token.actor) GemEventIndex.indexActors([token.actor], token);
  }

  static register() {
    if (GemEventIndex.#registered) return;
    GemEventIndex.#registered = true;
    Hooks.once("ready", () => {
      GemEventIndex.bootstrap(game.actors ?? []);
      // Combats already running may hold unlinked tokens of scenes this client
      // has not loaded: their grants for rounds must still end with the rounds.
      for (const combat of game.combats ?? []) GemEventIndex.#indexCombatants(combat?.combatants);
    });
    Hooks.on("createCombat", (combat) => GemEventIndex.#indexCombatants(combat?.combatants));
    Hooks.on("createCombatant", (combatant) => GemEventIndex.#indexCombatants([combatant]));
    Hooks.on("canvasReady", (canvas) => {
      // A scene load reads its unlinked tokens again in full (their base actors may have changed meanwhile).
      GemEventIndex.rereadTokens(GemEventIndex.#syntheticActors(canvas?.scene));
    });
    Hooks.on("createToken", (token) => {
      if (!token?.actorLink && token?.actor) GemEventIndex.indexActors([token.actor], token);
    });
    Hooks.on("deleteToken", (token) => {
      const previous = GemEventIndex.#syntheticByToken.get(token?.uuid);
      if (previous) {
        GemEventIndex.removeActor(previous);
        GemEventIndex.#syntheticByToken.delete(token.uuid);
      }
    });
    // Deleting a scene does not call deleteToken for its tokens (v14): forget the ones read here.
    Hooks.on("deleteScene", (scene) => GemEventIndex.forgetScene(scene));
    Hooks.on("updateToken", (token, changes) => {
      // Direct properties of the expanded changes: no key enumeration.
      if (changes && (changes.actorLink !== undefined || changes.actorId !== undefined)) GemEventIndex.refreshToken(token);
    });
    // An item without gem events is never re-read: its flag and the index answer in O(1).
    // A change that concerns the index also reaches the actor's unlinked tokens.
    Hooks.on("createItem", (item) => {
      if (GemEventIndex.#state !== GemEventIndex.READY || !GemEventIndex.concernsItem(item)) return;
      GemEventIndex.refreshItem(item);
      GemEventIndex.#inheritChange(item);
    });
    Hooks.on("updateItem", (item, changes) => {
      if (GemEventIndex.#state !== GemEventIndex.READY || !GemEventIndex.touchesSockets(changes)
        || !GemEventIndex.concernsItem(item)) return;
      GemEventIndex.refreshItem(item);
      GemEventIndex.#inheritChange(item);
    });
    Hooks.on("deleteItem", (item) => {
      const concerned = GemEventIndex.#state === GemEventIndex.READY && GemEventIndex.concernsItem(item);
      GemEventIndex.removeItem(item);
      if (concerned) GemEventIndex.#inheritChange(item);
    });
    Hooks.on("deleteActor", (actor) => GemEventIndex.removeActor(actor?.uuid));
  }

  /**
   * Reads the actor's items the index does not hold yet (the ones it holds
   * are kept current by the item hooks) and marks it read in full.
   * @returns {boolean} Whether new entries were found.
   */
  static #readActor(actor) {
    if (!actor?.uuid) return false;
    const held = GemEventIndex.#byActor.get(actor.uuid)?.items;
    let found = false;
    for (const item of actor.items ?? []) {
      if (held?.has(item.id)) continue;
      const entries = GemEventIndex.#readItem(actor, item);
      if (GemEventIndex.#hasEntries(entries)) {
        GemEventIndex.#store(actor, item.id, entries);
        found = true;
      }
    }
    GemEventIndex.#fullyRead.add(actor.uuid);
    return found;
  }

  /** Only the sockets flag and the compact markers: no snapshot is decoded. */
  static #readItem(actor, item) {
    const slots = [];
    const temporary = [];
    const rest = [];
    const pending = [];
    SocketStore.peekSlots(item).forEach((slot, slotIndex) => {
      if (!slot?._gemEventsOn && !slot?._gemEvents?.temporary && !slot?._gemEvents?.pendingTemporary) return;
      const gemInstanceId = slot._gemInstanceId ?? null;
      for (const marker of normalizeGemEventsOn(slot._gemEventsOn) ?? []) {
        slots.push({ actorUuid: actor.uuid, itemId: item.id, slotIndex, gemInstanceId, ...marker });
      }
      for (const entry of Array.isArray(slot._gemEvents?.temporary) ? slot._gemEvents.temporary : []) {
        const combatId = String(entry?.expires?.combatId ?? "");
        const round = Math.trunc(Number(entry?.expires?.round));
        if (entry?.expires?.type === "rounds" && combatId && round > 0) {
          temporary.push({ actorUuid: actor.uuid, itemId: item.id, slotIndex, gemInstanceId, tempId: entry.tempId, combatId, round });
        } else if (entry?.expires?.type === "untilShortRest" || entry?.expires?.type === "untilLongRest") {
          rest.push({ actorUuid: actor.uuid, itemId: item.id, slotIndex, gemInstanceId, tempId: entry.tempId, type: entry.expires.type });
        }
      }
      // A temporary grant until a rest still being picked: indexed, so a rest anywhere counts (§19.4).
      for (const entry of Array.isArray(slot._gemEvents?.pendingTemporary) ? slot._gemEvents.pendingTemporary : []) {
        pending.push({ actorUuid: actor.uuid, itemId: item.id, slotIndex, gemInstanceId, automationId: entry?.automationId, type: entry?.type });
      }
    });
    return { slots, temporary, rest, pending };
  }

  /** Binary search: where `round` goes in the ascending `order`. */
  static #insertionPoint(order, round) {
    let low = 0;
    let high = order.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (order[middle] < round) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  static #hasEntries(entries) {
    return entries.slots.length > 0 || entries.temporary.length > 0 || entries.rest.length > 0 || entries.pending.length > 0;
  }

  static #store(actor, itemId, { slots, temporary, rest, pending = [] }) {
    let record = GemEventIndex.#byActor.get(actor.uuid);
    if (!record) {
      record = { actor, items: new Map(), byEvent: new Map() };
      GemEventIndex.#byActor.set(actor.uuid, record);
    }
    record.items.set(itemId, { slots, temporary, rest, pending });
    if (rest.length) {
      const rests = GemEventIndex.#byRest.get(actor.uuid) ?? { untilShortRest: [], untilLongRest: [] };
      for (const entry of rest) rests[entry.type].push(entry);
      GemEventIndex.#byRest.set(actor.uuid, rests);
    }
    for (const entry of slots) {
      const list = record.byEvent.get(entry.event) ?? [];
      list.push(entry);
      record.byEvent.set(entry.event, list);
    }
    GemEventIndex.#count += slots.length;
    for (const entry of temporary) {
      const combat = GemEventIndex.#byCombat.get(entry.combatId) ?? { order: [], buckets: new Map() };
      const bucket = combat.buckets.get(entry.round);
      if (bucket) {
        bucket.push(entry);
      } else {
        combat.buckets.set(entry.round, [entry]);
        const at = GemEventIndex.#insertionPoint(combat.order, entry.round);
        combat.order.splice(at, 0, entry.round);
      }
      GemEventIndex.#byCombat.set(entry.combatId, combat);
    }
  }

  /** Removes an item's entries and returns them (null when there were none). */
  static #dropItem(actorUuid, itemId) {
    const record = GemEventIndex.#byActor.get(actorUuid);
    const stored = record?.items.get(itemId);
    if (!stored) return null;
    record.items.delete(itemId);
    GemEventIndex.#count -= stored.slots.length;
    for (const [event, list] of record.byEvent) {
      const kept = list.filter((entry) => entry.itemId !== itemId);
      if (kept.length) record.byEvent.set(event, kept);
      else record.byEvent.delete(event);
    }
    for (const entry of stored.temporary) {
      const combat = GemEventIndex.#byCombat.get(entry.combatId);
      if (!combat) continue;
      const kept = (combat.buckets.get(entry.round) ?? []).filter((other) => other !== entry);
      if (kept.length) {
        combat.buckets.set(entry.round, kept);
      } else {
        combat.buckets.delete(entry.round);
        combat.order.splice(combat.order.indexOf(entry.round), 1);
      }
      if (!combat.order.length) GemEventIndex.#byCombat.delete(entry.combatId);
    }
    const rests = GemEventIndex.#byRest.get(actorUuid);
    if (rests && stored.rest.length) {
      rests.untilShortRest = rests.untilShortRest.filter((entry) => entry.itemId !== itemId);
      rests.untilLongRest = rests.untilLongRest.filter((entry) => entry.itemId !== itemId);
      if (!rests.untilShortRest.length && !rests.untilLongRest.length) GemEventIndex.#byRest.delete(actorUuid);
    }
    if (!record.items.size) GemEventIndex.#byActor.delete(actorUuid);
    return stored;
  }

  static #actorOf(item) {
    const parent = item?.parent;
    return parent?.documentName === "Actor" ? parent : null;
  }

  /** Reads the unlinked tokens' actors of these combatants (cold: a combat or combatant created, or ready). */
  static #indexCombatants(combatants) {
    if (GemEventIndex.#state !== GemEventIndex.READY) return;
    for (const combatant of combatants ?? []) {
      const token = combatant?.token;
      if (token && !token.actorLink && token.actor) GemEventIndex.indexActors([token.actor], token);
    }
  }

  static #syntheticActors(scene) {
    return Array.from(scene?.tokens ?? [])
      .filter((token) => !token?.actorLink && token?.actor);
  }

  static #notify(actors) {
    if (!actors.length) return;
    for (const listener of GemEventIndex.#listeners) {
      try {
        listener(actors);
      } catch (error) {
        console.error(`[${Constants.MODULE_ID}] gem event index listener failed`, error);
      }
    }
  }
}
