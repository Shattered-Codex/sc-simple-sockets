/**
 * The per-socketing state of a gem's events, kept in its slot as
 * `slot._gemEvents`, and the compact marker `slot._gemEventsOn` that lists
 * the gem's automations of events that happen while it stays socketed
 * (architecture-cr6.md §1.2). No imports: slot normalization reads both, and
 * that code sits below everything else gem events use.
 */
export const GEM_EVENT_OUTCOME_RAN = "ran";
export const GEM_EVENT_OUTCOME_SKIPPED_INVALID = "skipped-invalid";
export const GEM_EVENT_OUTCOME_SKIPPED_CONDITION = "skipped-condition";
export const GEM_EVENT_OUTCOME_SKIPPED_DISABLED = "skipped-disabled";
/** Fewer than N grant options can take effect on this host (architecture §16.1). */
export const GEM_EVENT_OUTCOME_SKIPPED_UNAVAILABLE = "skipped-unavailable";
export const GEM_EVENT_OUTCOMES = Object.freeze([
  GEM_EVENT_OUTCOME_RAN,
  GEM_EVENT_OUTCOME_SKIPPED_INVALID,
  GEM_EVENT_OUTCOME_SKIPPED_CONDITION,
  GEM_EVENT_OUTCOME_SKIPPED_DISABLED,
  GEM_EVENT_OUTCOME_SKIPPED_UNAVAILABLE
]);

export const GEM_EVENT_LIMITS = Object.freeze(["every", "oncePerRound", "oncePerTurn"]);

const text = (value) => String(value ?? "").trim();
const textList = (value) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);
const refList = (value) => (Array.isArray(value) ? value : [])
  .map((ref) => ({ type: text(ref?.type), id: text(ref?.id) }))
  .filter((ref) => (ref.type === "effect" || ref.type === "activity") && ref.id);

/**
 * The slot's event state, or null when it holds nothing valid:
 * `{ inserted: { outcome, grant }, temporary: [...], rest }`.
 */
export function normalizeGemEventInstanceState(raw) {
  const inserted = raw?.inserted;
  if (!inserted || typeof inserted !== "object" || !GEM_EVENT_OUTCOMES.includes(inserted.outcome)) {
    return null;
  }
  const grantRefs = refList(inserted.grant?.refs);
  const grant = grantRefs.length || (Array.isArray(inserted.grant?.unavailable) && inserted.grant.unavailable.length)
    ? {
      stepId: text(inserted.grant.stepId),
      keys: textList(inserted.grant.keys),
      refs: grantRefs,
      names: textList(inserted.grant.names),
      mode: inserted.grant.mode === "random" ? "random" : "player",
      userId: text(inserted.grant.userId) || null,
      rolled: inserted.grant.rolled === true,
      permanent: inserted.grant.permanent === true,
      unavailable: (Array.isArray(inserted.grant.unavailable) ? inserted.grant.unavailable : [])
        .map((entry) => ({ name: text(entry?.name), reason: text(entry?.reason) }))
        .filter((entry) => entry.name)
    }
    : null;

  const temporary = (Array.isArray(raw.temporary) ? raw.temporary : [])
    .map((entry) => ({
      tempId: text(entry?.tempId),
      stepId: text(entry?.stepId),
      automationId: text(entry?.automationId),
      refs: refList(entry?.refs),
      names: textList(entry?.names),
      expires: normalizeExpiry(entry?.expires),
      at: Number(entry?.at) || 0
    }))
    .filter((entry) => entry.tempId && entry.refs.length && entry.expires);

  const rest = raw.rest && typeof raw.rest === "object" && text(raw.rest.event)
    ? {
      event: text(raw.rest.event),
      automationId: text(raw.rest.automationId),
      keys: textList(raw.rest.keys),
      names: textList(raw.rest.names),
      kept: raw.rest.kept === true,
      at: Number(raw.rest.at) || 0
    }
    : null;

  // Inserted automations whose temporary grant until a rest is still being
  // picked: the index finds the actor by them, so a rest on any client
  // advances its rest generation and the pick grants nothing it ended (§19.4).
  const pendingTemporary = (Array.isArray(raw.pendingTemporary) ? raw.pendingTemporary : [])
    .map((entry) => ({ automationId: text(entry?.automationId), type: text(entry?.type) }))
    .filter((entry) => entry.automationId && (entry.type === "untilShortRest" || entry.type === "untilLongRest"));

  // What each automation last did that changed the socket: `{ [automationId]: { result, names, at } }`.
  // Written only by a commit that already happens (insertion, a grant): never a write of its own.
  const last = Object.fromEntries(Object.entries(raw.last && typeof raw.last === "object" ? raw.last : {})
    .map(([automationId, entry]) => [text(automationId), {
      result: entry?.result === "swapped" ? "swapped" : "granted",
      names: textList(entry?.names),
      at: Number(entry?.at) || 0
    }])
    .filter(([automationId, entry]) => automationId && entry.names.length));

  return {
    inserted: { outcome: inserted.outcome, ...(grant ? { grant } : {}) },
    ...(Object.keys(last).length ? { last } : {}),
    ...(temporary.length ? { temporary } : {}),
    ...(pendingTemporary.length ? { pendingTemporary } : {}),
    ...(rest ? { rest } : {})
  };
}

/**
 * The slot's automation marker, `[{ event, automationId, limit, rounds? }]`,
 * or null. Written with the sockets at insertion so indexes never decode
 * `_gemData`.
 */
export function normalizeGemEventsOn(raw) {
  const entries = (Array.isArray(raw) ? raw : [])
    .map((entry) => ({
      event: text(entry?.event),
      automationId: text(entry?.automationId),
      limit: GEM_EVENT_LIMITS.includes(entry?.limit) ? entry.limit : "every",
      ...(entry?.rounds === true ? { rounds: true } : {})
    }))
    .filter((entry) => entry.event && entry.automationId);
  return entries.length ? entries : null;
}

function normalizeExpiry(raw) {
  const type = text(raw?.type);
  if (type === "untilShortRest" || type === "untilLongRest") return { type };
  if (type === "rounds") {
    const combatId = text(raw?.combatId);
    const round = Math.trunc(Number(raw?.round));
    return combatId && round > 0 ? { type, combatId, round } : null;
  }
  return null;
}
