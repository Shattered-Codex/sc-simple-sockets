import { hostInstanceKey } from "../../domain/gems/events/gemEventKeys.js";

/**
 * In-memory anti-spam for hit point automations, on the executor
 * (architecture.md §18.5, §19.2). Nothing is written to any document:
 * - each hit point event or turn runs once (`firstTime`), keys kept 60 s and capped;
 * - `oncePerRound` / `oncePerTurn` allow one run per host item, gem
 *   instance and automation in the round or turn the event happened in
 *   (a duplicated item, or two tokens of one base actor, carry the same
 *   instance on different hosts). Outside combat a limit does not restrict.
 *   `allows` only checks; `record` uses the run, once the automation is
 *   accepted (enabled, its condition true).
 * A new executor (the GM leaves) starts empty: at worst one extra run.
 * One entry per gem instance and limited automation at most; a combat's go
 * when it ends.
 */
export class GemEventLimiter {
  static KEY_TTL_MS = 60_000;
  static MAX_KEYS = 500;

  /** eventKey → time it was seen, oldest first */
  static #seen = new Map();
  /** `${hostInstanceKey}:${automationId}` → { combatId, round, turn, instance: hostInstanceKey } */
  static #last = new Map();
  /** combatId → keys of #last, so a combat ends its own limits in O(its limits) */
  static #byCombat = new Map();
  /** hostInstanceKey → keys of #last, so an instance that leaves its host takes its limits there */
  static #byInstance = new Map();

  /** Whether `key` is new; it is remembered either way. */
  static firstTime(key, now = Date.now()) {
    for (const [seenKey, at] of GemEventLimiter.#seen) {
      if (now - at <= GemEventLimiter.KEY_TTL_MS && GemEventLimiter.#seen.size < GemEventLimiter.MAX_KEYS) break;
      GemEventLimiter.#seen.delete(seenKey);
    }
    if (GemEventLimiter.#seen.has(key)) return false;
    GemEventLimiter.#seen.set(key, now);
    return true;
  }

  /**
   * Whether `entry` (`{ actorUuid, itemId, gemInstanceId, automationId, limit }`)
   * may run in `combat` (`{ combatId, round, turn }` or null). Records nothing.
   */
  static allows(entry, combat) {
    if (!entry?.limit || entry.limit === "every" || !combat) return true;
    const last = GemEventLimiter.#last.get(GemEventLimiter.#key(entry));
    return !(last && last.combatId === combat.combatId && last.round === combat.round
      && (entry.limit === "oncePerRound" || last.turn === combat.turn));
  }

  /** Records a run of `entry` in `combat`: its limit is used there. */
  static record(entry, combat) {
    if (!entry?.limit || entry.limit === "every" || !combat) return;
    const key = GemEventLimiter.#key(entry);
    const last = GemEventLimiter.#last.get(key);
    if (last && last.combatId !== combat.combatId) GemEventLimiter.#unlink(GemEventLimiter.#byCombat, last.combatId, key);
    const instance = hostInstanceKey(entry);
    GemEventLimiter.#last.set(key, { combatId: combat.combatId, round: combat.round, turn: combat.turn, instance });
    GemEventLimiter.#link(GemEventLimiter.#byCombat, combat.combatId, key);
    GemEventLimiter.#link(GemEventLimiter.#byInstance, instance, key);
  }

  /** The host item (its actor's UUID and its id) and the socket's gem instance, with the automation. */
  static #key(entry) {
    return `${hostInstanceKey(entry)}:${entry.automationId}`;
  }

  /** A combat ended: its limits go. O(1) for a combat without any. */
  static forgetCombat(combatId) {
    const keys = GemEventLimiter.#byCombat.get(combatId);
    if (!keys) return;
    GemEventLimiter.#byCombat.delete(combatId);
    for (const key of keys) {
      const last = GemEventLimiter.#last.get(key);
      GemEventLimiter.#last.delete(key);
      GemEventLimiter.#unlink(GemEventLimiter.#byInstance, last?.instance, key);
    }
  }

  /**
   * Gem instances left their host items (§19.2), as `hostInstanceKey`s: their
   * limits there go. A socket renumbered keeps its instance; a copy of the
   * instance on another host keeps its own.
   */
  static forgetInstances(instanceKeys) {
    for (const id of instanceKeys ?? []) {
      const keys = GemEventLimiter.#byInstance.get(id);
      if (!keys) continue;
      GemEventLimiter.#byInstance.delete(id);
      for (const key of keys) {
        const last = GemEventLimiter.#last.get(key);
        GemEventLimiter.#last.delete(key);
        GemEventLimiter.#unlink(GemEventLimiter.#byCombat, last?.combatId, key);
      }
    }
  }

  /** Test support: how many limits are kept. */
  static get size() {
    return GemEventLimiter.#last.size;
  }

  /** Test support. */
  static reset() {
    GemEventLimiter.#seen.clear();
    GemEventLimiter.#last.clear();
    GemEventLimiter.#byCombat.clear();
    GemEventLimiter.#byInstance.clear();
  }

  static #link(map, id, key) {
    const keys = map.get(id) ?? new Set();
    keys.add(key);
    map.set(id, keys);
  }

  static #unlink(map, id, key) {
    const keys = map.get(id);
    if (!keys) return;
    keys.delete(key);
    if (!keys.size) map.delete(id);
  }
}
