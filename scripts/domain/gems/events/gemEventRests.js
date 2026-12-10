import { Constants } from "../../../core/Constants.js";

/**
 * The rests an actor with gem events has finished (architecture.md §19.4),
 * as two generations: `any` changes on every rest, `long` only on long rests.
 * Each rest writes a new random token, not a count, and only for the
 * generations it advances: a client that has not seen another client's rest
 * yet still writes a value no earlier pick holds, so a rest is never lost to
 * a stale read-and-increment. Kept in the actor's flags by the client that
 * rested, and noted on that client at once, so its own commits see the rest
 * before the write comes back. Every client and the host's queue read it in
 * O(1): a temporary grant until the next rest, picked while a rest that ends
 * it happened, is not granted. A short rest ends `untilShortRest` only; a
 * long rest ends both, the same matrix as GemEventIndex.restExpiring.
 */
export const REST_COUNT_FLAG = "gemEventRests";

/** actorUuid → `{ any, long, base: { any, long } }`: tokens noted here, and the stored ones they replace */
const noted = new Map();

const token = (value) => (value === undefined || value === null ? "" : String(value));

function stored(actor) {
  const value = actor?.flags?.[Constants.MODULE_ID]?.[REST_COUNT_FLAG];
  return { any: token(value?.any), long: token(value?.long) };
}

/** The actor's rest generations, `{ any, long }` (opaque tokens, "" before any rest). */
export function restCounts(actor) {
  const current = stored(actor);
  const local = noted.get(actor?.uuid);
  if (!local) return current;
  // A noted token stands until the stored value changes: to it, or to a later rest's.
  return {
    any: current.any === local.base.any ? local.any : current.any,
    long: current.long === local.base.long ? local.long : current.long
  };
}

/**
 * The generation a temporary grant `until` this duration type compares:
 * a grant until the next short rest ends with any rest, one until the next
 * long rest only with a long rest. Null for any other type (rounds).
 */
export function restGeneration(counts, durationType) {
  if (durationType === "untilShortRest") return counts.any;
  if (durationType === "untilLongRest") return counts.long;
  return null;
}

/**
 * Notes a rest (`"short"` or `"long"`) of `actor` on this client and returns
 * the tokens to store: `{ any }`, and `long` for a long rest.
 */
export function noteRest(actor, restType) {
  const base = stored(actor);
  const current = restCounts(actor);
  const next = { any: foundry.utils.randomID(), ...(restType === "long" ? { long: foundry.utils.randomID() } : {}) };
  if (actor?.uuid) noted.set(actor.uuid, { any: next.any, long: next.long ?? current.long, base });
  return next;
}

/** Test support. */
export function resetNotedRests() {
  noted.clear();
}
