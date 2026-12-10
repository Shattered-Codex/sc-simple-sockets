import { Constants } from "../Constants.js";
import { ScResourcesBridge } from "../integrations/sc-resources/ScResourcesBridge.js";

/**
 * The chain guard of hit point automations (architecture-cr6.md §15.1,
 * §16.1, §17), modelled on SC Resources' `ConsequenceDepth.expect`.
 *
 * dnd5e's `Actor5e#applyDamage` updates the actor without the options its
 * caller passes, so a damage consequence cannot mark that write itself. It
 * announces it instead: `during(actor, depth, { count: 1 }, task)` expects
 * the next `count` updates of this actor on this client while `task` runs,
 * and `consume` (the first line of the hit point source's `preUpdateActor`)
 * takes one, stamping our depth and SC Resources' cause depth into the
 * update's options. Updates of other actors, of other clients, or after the
 * task are never affected; with nothing expected `consume` leaves in O(1).
 */
export class GemEventChain {
  static TIMEOUT_MS = 10000;
  /** actorUuid → [{ depth, remaining, release }] */
  static #expected = new Map();

  /**
   * The next `count` updates of `actor` on this client carry `depth`.
   * Returns a function that withdraws what is left; what is not used expires.
   */
  static expect(actor, depth, { count = 1, timeoutMs = GemEventChain.TIMEOUT_MS } = {}) {
    const uuid = actor?.uuid;
    const level = Math.max(1, Math.trunc(Number(depth)) || 1);
    if (!uuid || !(count >= 1)) return () => {};
    const entries = GemEventChain.#expected.get(uuid) ?? [];
    const entry = { depth: level, remaining: count, release: null, timer: null };
    let released = false;
    entry.release = () => {
      if (released) return;
      released = true;
      clearTimeout(entry.timer);
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
      if (!entries.length && GemEventChain.#expected.get(uuid) === entries) GemEventChain.#expected.delete(uuid);
    };
    entry.timer = setTimeout(entry.release, timeoutMs);
    entry.timer?.unref?.();
    entries.push(entry);
    GemEventChain.#expected.set(uuid, entries);
    return entry.release;
  }

  /** Runs `task`, whose own updates of `actor` are expected; nothing is expected once it settles. */
  static async during(actor, depth, expectation, task) {
    const release = GemEventChain.expect(actor, depth, expectation);
    try {
      return await task();
    } finally {
      release();
    }
  }

  /**
   * Hot. Whether this update of `actor` is one a consequence announced: if
   * so it is used up and `options` is stamped as a chained write. A write
   * that already carries our depth is ours and takes nothing.
   */
  static consume(actor, options) {
    if (GemEventChain.#expected.size === 0 || !options || typeof options !== "object") return false;
    const entries = GemEventChain.#expected.get(actor?.uuid);
    if (!entries?.length) return false;
    if (options[Constants.MODULE_ID]?.gemEventDepth) return false;
    const entry = entries[0];
    entry.remaining -= 1;
    if (entry.remaining <= 0) entry.release();
    // A new namespace object: the caller's options are never edited in place.
    options[Constants.MODULE_ID] = { ...(options[Constants.MODULE_ID] ?? {}), gemEventDepth: entry.depth };
    const cause = ScResourcesBridge.causeOptions(entry.depth);
    for (const [key, value] of Object.entries(cause)) {
      const current = options[key] && typeof options[key] === "object" ? options[key] : {};
      options[key] = { ...current, cause: { ...(current.cause ?? {}), ...value.cause } };
    }
    return true;
  }

  /** Test support: how many actors have updates expected. */
  static get size() {
    return GemEventChain.#expected.size;
  }

  /** Test support. */
  static reset() {
    for (const entries of [...GemEventChain.#expected.values()]) {
      for (const entry of [...entries]) entry.release();
    }
    GemEventChain.#expected.clear();
  }
}
