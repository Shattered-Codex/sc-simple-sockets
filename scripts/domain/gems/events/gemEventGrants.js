import { GemEventSchema } from "./GemEventSchema.js";
import { Dnd5eActivityCompatibility } from "../../../core/support/Dnd5eActivityCompatibility.js";

/**
 * Grant helpers shared by planning, prompts and the view model
 * (architecture.md §13.2, §15.3, §16; architecture-cr6.md §1.1). A "step"
 * here is a grant or temporary grant consequence: `{ id, type, question,
 * options, count, mode, ... }`. Pure functions over source data.
 */

export const refKey = (ref) => `${ref?.type}:${ref?.id}`;

/** Why an option cannot be granted on this host, or null. */
export const UNAVAILABLE_MISSING = "missing";
export const UNAVAILABLE_NOT_PASSIVE = "notPassive";
export const UNAVAILABLE_INCOMPATIBLE = "incompatible";
export const UNAVAILABLE_TEMPORARY = "temporary";
export const UNAVAILABLE_GRANTED = "granted";

/**
 * Whether a permanent record granted its whole pool (N of N): neither asked
 * nor drawn, whatever its mode says.
 */
export function wholePool(fixed) {
  return (fixed?.pool?.length ?? 0) > 0 && fixed.granted.length === fixed.pool.length;
}

/**
 * Each option of a pool with whether it can be granted on `hostItem`:
 * `[{ key, ref, label, eligible, reason }]`. The ref must exist in the gem's
 * effective documents, an effect must be passive, an activity's type must be
 * accepted by the host, and `exclude` (refs already granted in the slot) is
 * left out so nothing is granted twice.
 */
export function eligibility(gem, hostItem, step, { exclude = [] } = {}) {
  const source = gem?._source ?? gem?.toObject?.() ?? gem ?? {};
  const activities = new Map(GemEventSchema.gemActivities(gem).map((activity) => [activity.id, activity]));
  const effects = new Set((source.effects ?? []).map((effect) => effect?._id).filter(Boolean));
  const passive = new Set(GemEventSchema.passiveEffects(gem).map((effect) => effect.id));
  const excluded = new Map(exclude.map((entry) => [refKey(entry.ref ?? entry), entry.reason ?? UNAVAILABLE_GRANTED]));
  return (step?.options ?? []).map((option) => {
    let reason = null;
    if (option.ref.type === "activity") {
      const activity = activities.get(option.ref.id);
      if (!activity) reason = UNAVAILABLE_MISSING;
      else if (!isActivityAvailable(activity.type, hostItem)) reason = UNAVAILABLE_INCOMPATIBLE;
    } else if (!effects.has(option.ref.id)) {
      reason = UNAVAILABLE_MISSING;
    } else if (!passive.has(option.ref.id)) {
      reason = UNAVAILABLE_NOT_PASSIVE;
    }
    reason ??= excluded.get(refKey(option.ref)) ?? null;
    return { key: option.id, ref: option.ref, label: option.label, eligible: reason === null, reason };
  });
}

/** The same check the activity transfer makes before creating a copy. */
export function isActivityAvailable(type, hostItem) {
  const ActivityClass = globalThis.CONFIG?.DND5E?.activityTypes?.[type]?.documentClass;
  if (!ActivityClass) return false;
  return typeof ActivityClass.availableForItem !== "function" || ActivityClass.availableForItem(hostItem) !== false;
}

/**
 * N distinct keys drawn from `keys` without repetition (Fisher–Yates), with
 * Foundry's generator unless one is given.
 */
export function drawKeys(keys, count, random = globalThis.CONFIG?.Dice?.randomUniform ?? Math.random) {
  const pool = [...keys];
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [pool[index], pool[other]] = [pool[other], pool[index]];
  }
  return pool.slice(0, count);
}

/**
 * Refs the module must not transfer on its own (they are granted only by a
 * consequence): the grant's pool, the pool of a permanent decision and the
 * pools of every temporary grant, whatever its automation's event, state or
 * condition (architecture-cr6.md §15.6). `{ effects: Set<id>, activities: Set<id> }`.
 */
export function controlledRefs(config, fixed) {
  const effects = new Set();
  const activities = new Set();
  const add = (ref) => (ref.type === "effect" ? effects : activities).add(ref.id);
  for (const option of GemEventSchema.grantConsequence(config)?.options ?? []) add(option.ref);
  for (const ref of fixed?.pool ?? []) add(ref);
  for (const automation of config?.automations ?? []) {
    for (const consequence of automation.consequences ?? []) {
      if (consequence.type === GemEventSchema.TYPE_TEMP_GRANT) for (const option of consequence.options ?? []) add(option.ref);
    }
  }
  return { effects, activities };
}

/**
 * What the gem's sheet marks on its own documents: each ref `controlledRefs`
 * holds back, "chosen" when the permanent decision granted it (it always
 * goes), else "pool", with the grants that may grant it in automation
 * order; and the decision's reserve, the documents `projectPermanent` took
 * off the gem.
 * `{ effects: Map<id, Mark>, activities: Map<id, Mark>, reserve: [{ type, id, name, img }] }`,
 * `Mark = { state: "pool" | "chosen", sources: [{ kind: "grant" | "tempGrant", event, automationId, whole }] }`;
 * `whole` is a pool granted entire (N of N), with neither a prompt nor a draw.
 */
export function poolMarks(config, fixed) {
  const effects = new Map();
  const activities = new Map();
  const mark = (ref, source) => {
    const marks = ref.type === "effect" ? effects : activities;
    const entry = marks.get(ref.id) ?? { state: "pool", sources: [] };
    // An automation has one event: its id names the source, null only for a removed grant.
    const known = entry.sources.some((other) => other.kind === source.kind && other.automationId === source.automationId);
    if (!known) entry.sources.push({ ...source });
    marks.set(ref.id, entry);
  };
  const grant = GemEventSchema.grantConsequence(config);
  // The planner and the runner's own test: N of N grants every option.
  const whole = (step) => (step?.options?.length ?? 0) > 0 && step.count === step.options.length;
  const grantSource = {
    kind: "grant", event: GemEventSchema.EVENT_INSERTED, automationId: GemEventSchema.grantAutomation(config)?.id ?? null, whole: whole(grant)
  };
  // A decided pool is the Inserted grant's: the one it was decided by (same step id),
  // even after its options were edited; a grant that replaced it names no automation.
  // Whole is the decision's own (N of N when decided), whatever the grant says now.
  const decidedSource = {
    ...grantSource,
    automationId: grant && grant.id === fixed?.stepId ? grantSource.automationId : null,
    whole: wholePool(fixed)
  };
  let decidedMarked = false;
  for (const automation of config?.automations ?? []) {
    for (const consequence of automation.consequences ?? []) {
      if (consequence === grant) {
        // The decision first: a decided ref reads as decided, not as the grant's current N.
        for (const ref of fixed?.pool ?? []) mark(ref, decidedSource);
        for (const option of consequence.options ?? []) mark(option.ref, grantSource);
        decidedMarked = true;
      } else if (consequence.type === GemEventSchema.TYPE_TEMP_GRANT) {
        for (const option of consequence.options ?? []) mark(option.ref, { kind: "tempGrant", event: automation.event, automationId: automation.id, whole: whole(consequence) });
      }
    }
  }
  if (!decidedMarked) for (const ref of fixed?.pool ?? []) mark(ref, decidedSource);
  for (const ref of fixed?.granted ?? []) {
    const entry = (ref.type === "effect" ? effects : activities).get(ref.id);
    if (entry) entry.state = "chosen";
  }

  const isDocument = (value) => Boolean(value) && typeof value === "object";
  const reserve = [
    ...(fixed?.reserve?.effects ?? []).filter(isDocument)
      .map((effect) => ({ type: "effect", id: effect._id ?? "", name: effect.name ?? "", img: effect.img ?? "" })),
    ...Object.entries(fixed?.reserve?.activities ?? {}).filter(([, activity]) => isDocument(activity))
      .map(([id, activity]) => ({ type: "activity", id, name: activity.name ?? "", img: GemEventSchema.activityImg(activity) }))
  ];
  return { effects, activities, reserve };
}

/** Display name of a ref: the option's label, else the document's name. */
export function refName(gem, ref, label = "") {
  if (label) return label;
  const source = gem?._source ?? gem?.toObject?.() ?? gem ?? {};
  if (ref?.type === "activity") return source.system?.activities?.[ref.id]?.name ?? ref.id;
  return (source.effects ?? []).find((effect) => effect?._id === ref?.id)?.name ?? ref?.id ?? "";
}

/**
 * The permanent projection of a gem's data (§16.2): the pool documents not
 * granted leave the data and go, whole, to the decision's reserve.
 * `gemUuid` is the gem's UUID while its data is that gem's: an activity's
 * reference to one of the gem's own effects by that absolute UUID (dnd5e 6),
 * kept or reserved, is stored by the embedded id, since the gem gets another
 * UUID when it goes back to an inventory. References to other effects stay as they are.
 * Returns `{ source, reserve }`; `source` is a new object.
 */
export function projectPermanent(source, pool, granted, { gemUuid = null } = {}) {
  const keep = new Set(granted.map(refKey));
  const rejected = pool.filter((ref) => !keep.has(refKey(ref)));
  const rejectedEffects = new Set(rejected.filter((ref) => ref.type === "effect").map((ref) => ref.id));
  const rejectedActivities = new Set(rejected.filter((ref) => ref.type === "activity").map((ref) => ref.id));
  const next = structuredClone(source ?? {});
  const reserve = { effects: [], activities: {} };
  next.effects = (next.effects ?? []).filter((effect) => {
    if (!rejectedEffects.has(effect?._id)) return true;
    reserve.effects.push(effect);
    return false;
  });
  const activities = next.system?.activities ?? {};
  for (const id of Object.keys(activities)) {
    const activity = localEffectReferences(activities[id], gemUuid);
    if (!rejectedActivities.has(id)) continue;
    reserve.activities[id] = activity;
    delete activities[id];
  }
  return { source: next, reserve };
}

/** An activity whose references by UUID to effects of the item `itemUuid` use the embedded id. */
function localEffectReferences(activity, itemUuid) {
  if (!itemUuid || !Array.isArray(activity?.effects)) return activity;
  activity.effects = activity.effects.map((reference) => {
    if (!reference?.uuid) return reference;
    const id = Dnd5eActivityCompatibility.getLocalEffectId(reference, { uuid: itemUuid });
    if (!id) return reference;
    const { uuid: _uuid, ...local } = reference;
    return { ...local, _id: id };
  });
  return activity;
}

/**
 * A decided gem's data with its reserve back in place (§16.2): every
 * document of the decided pool, for a new pick that may grant a rejected one.
 * Gems without a reserve come back unchanged (a new object either way).
 */
export function withReserve(source) {
  const next = structuredClone(source ?? {});
  const reserve = GemEventSchema.readFixed(next)?.reserve;
  if (!reserve) return next;
  const present = new Set((next.effects ?? []).map((effect) => effect?._id));
  next.effects = [...(next.effects ?? []), ...reserve.effects.filter((effect) => !present.has(effect?._id))];
  next.system ??= {};
  next.system.activities = { ...reserve.activities, ...(next.system.activities ?? {}) };
  return next;
}

/**
 * What undoing a decided gem's choice puts back (§16.2): its reserve's
 * documents that are not on the gem, with their own ids, so the decided pool's
 * refs find them again. `{ effects: [], activities: {} }` when there is no
 * decision or nothing is missing.
 */
export function reserveToRestore(source) {
  const reserve = GemEventSchema.readFixed(source)?.reserve;
  const present = new Set((source?.effects ?? []).map((effect) => effect?._id));
  const activities = source?.system?.activities ?? {};
  const isDocument = (value) => Boolean(value) && typeof value === "object";
  return {
    effects: (reserve?.effects ?? []).filter((effect) => isDocument(effect) && effect._id && !present.has(effect._id))
      .map((effect) => structuredClone(effect)),
    activities: Object.fromEntries(Object.entries(reserve?.activities ?? {})
      .filter(([id, activity]) => isDocument(activity) && !Object.hasOwn(activities, id))
      .map(([id, activity]) => [id, structuredClone(activity)]))
  };
}

/**
 * The grant a new pick of a socketed gem uses ("Ask again", a regrant): the
 * gem's grant consequence, or, for a decided gem, its decided pool, labelled
 * from the current grant where they match. N is the decision's own.
 */
export function selectionStep(config, fixed) {
  const step = GemEventSchema.grantConsequence(config);
  if (!fixed) return step;
  const byRef = new Map((step?.options ?? []).map((option) => [refKey(option.ref), option]));
  const options = fixed.pool.map((ref) => byRef.get(refKey(ref)) ?? { id: refKey(ref), ref, label: "" });
  return {
    id: fixed.stepId || step?.id || "grant",
    type: GemEventSchema.TYPE_GRANT,
    question: step?.question ?? "",
    options,
    count: fixed.granted.length,
    mode: fixed.mode,
    permanence: GemEventSchema.PERMANENCE_PERMANENT
  };
}

/** Plain text of an HTML description, cut for a prompt card. */
export function shortDescription(html, max = 140) {
  const text = String(html ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
