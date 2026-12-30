/**
 * The identity of one run of a gem consequence (architecture-cr6.md §15.2,
 * §16.5): the same occurrence delivered again gives the same key, so SC
 * Resources answers `replayed` instead of firing or changing twice.
 *
 * `occurrence` is what the source already knows: `i`/`x` + the gem instance
 * (insertion, extraction), the hit point stamp + `d|h|z`, or `r` + the rest
 * token + `s|l`, or the combatant's turn position and event. The host item's
 * UUID is part of it: one rest on an actor with two copies of a socketed
 * item (the same gem instance) is two runs, and SC
 * Resources keys its ledger by actor and key. Each component is hashed at a
 * fixed width, so nothing is cut and the key always fits SC Resources' event
 * key (64, `[A-Za-z0-9_-]`) and operation id (96, `[A-Za-z0-9_:-]`) patterns.
 */
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK = (1n << 64n) - 1n;

/** FNV-1a, 64 bits, in base 36, the last `width` digits. */
export function hash36(value, width) {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(String(value ?? ""))) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & MASK;
  }
  return hash.toString(36).padStart(13, "0").slice(-width);
}

/** `gs-` + occurrence (10) + host item (10) + instance (10) + automation (8) + consequence (8): 49 characters. */
export function consequenceKey({ occurrence, hostUuid = "", gemInstanceId, automationId, consequenceId }) {
  return `gs-${hash36(occurrence, 10)}${hash36(hostUuid, 10)}${hash36(gemInstanceId, 10)}${hash36(automationId, 8)}${hash36(consequenceId, 8)}`;
}

export const insertionOccurrence = (gemInstanceId) => `i${gemInstanceId ?? ""}`;
export const extractionOccurrence = (gemInstanceId) => `x${gemInstanceId ?? ""}`;
export const restOccurrence = (token, restType) => `r${token ?? ""}${restType === "long" ? "l" : "s"}`;
/** One combatant's turn starting or ending, at one point of its combat. */
export const turnKey = ({ combatId, round, turn }, combatant, event) => (
  `t${combatId}:${round}:${turn}:${combatant.id}:${event}`
);
export const hitPointOccurrence = (stampKey, suffix) => `${stampKey ?? ""}${suffix ?? ""}`;

/**
 * A gem instance on its host item (the actor's or token's UUID and the item
 * id): a duplicated item, or two tokens of one base actor, carry the same
 * instance on different hosts.
 */
export const hostInstanceKey = ({ actorUuid, itemId, gemInstanceId }) => `${actorUuid ?? ""}:${itemId ?? ""}:${gemInstanceId ?? ""}`;
