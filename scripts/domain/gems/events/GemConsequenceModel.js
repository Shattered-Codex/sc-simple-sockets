import { Compatibility } from "../../../core/support/Compatibility.js";

const text = (value, max = Infinity) => String(value ?? "").trim().slice(0, max);
const pick = (value, choices, fallback = choices[0]) => (choices.includes(value) ? value : fallback);
const plainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * One consequence of a gem automation (architecture-cr6.md §1.1): the gem's
 * three grants (`grant`, `regrant`, `tempGrant`) and the ten types of SC
 * Resources' ConsequenceModel, with its keys. Normalization keeps what the
 * editor and validation need to name a problem (an unknown type, an invalid
 * id); it never runs anything. The inline effect is sanitized as SC
 * Resources sanitizes its own (§5.1): JSON data only, so an automation never
 * carries code in an effect.
 */
export class GemConsequenceModel {
  static GRANT = "grant";
  static REGRANT = "regrant";
  static TEMP_GRANT = "tempGrant";
  static STATUS = "status";
  static EFFECT = "effect";
  static REMOVE_STATUS = "removeStatus";
  static REMOVE_EFFECT = "removeEffect";
  static ACTIVITY = "activity";
  static EVENT = "event";
  static MESSAGE = "message";
  static MACRO = "macro";
  static DAMAGE = "damage";
  static RESOURCE = "resource";

  /** In the order of the editor's menu. */
  static TYPES = Object.freeze([
    "grant", "regrant", "tempGrant", "status", "effect", "removeStatus", "removeEffect",
    "activity", "event", "message", "macro", "damage", "resource"
  ]);
  static GRANT_TYPES = Object.freeze(["grant", "regrant", "tempGrant"]);
  /** Consequences that act on the host's actor: without one they are skipped. */
  static ACTOR_TYPES = Object.freeze(["status", "effect", "removeStatus", "removeEffect", "activity", "event", "macro", "damage", "resource"]);

  static MAX = 20;
  static MAX_SCRIPT_LENGTH = 8192;
  static MAX_MESSAGE_LENGTH = 500;
  static MAX_EFFECT_BYTES = 16_384;
  static MAX_EFFECT_CHANGES = 50;

  static MODE_PLAYER = "player";
  static MODE_RANDOM = "random";
  static PERMANENCE_UNTIL_EXTRACTED = "untilExtracted";
  static PERMANENCE_PERMANENT = "permanent";
  static DURATION_TYPES = Object.freeze(["untilShortRest", "untilLongRest", "rounds"]);
  static REF_TYPES = Object.freeze(["effect", "activity"]);
  /** Where an inline effect goes (architecture-cr6.md §18): the host item while socketed, or the actor. */
  static TARGET_GEM = "gem";
  static TARGET_ACTOR = "actor";
  static TARGETS = Object.freeze(["gem", "actor"]);
  /**
   * dnd5e never suppresses a condition or an enchantment on an item, so
   * through the gem they would ignore equipped and attunement
   * (architecture-cr6.md §18, review 2): a condition goes on the host as a
   * base effect with the same statuses; an enchantment has no meaning there.
   */
  static GEM_REFUSED_EFFECT_TYPES = Object.freeze(["enchantment"]);
  static GEM_BASE_EFFECT_TYPES = Object.freeze(["condition"]);
  static VISIBILITY_EVERYONE = "everyone";
  static VISIBILITY_GM = "gm";
  static VISIBILITY_OWNER = "owner";
  static RESOURCE_OPERATIONS = Object.freeze(["add", "subtract", "set"]);

  /** SC Resources' id formats (EventId, ResourceId). */
  static EVENT_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
  static RESOURCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

  /** A new id for an automation or a consequence: letters and digits only. */
  static newId() {
    const id = String(globalThis.foundry?.utils?.randomID?.() ?? Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_]/g, "");
    return id.slice(0, 32) || Math.random().toString(36).slice(2, 18);
  }

  /**
   * The consequence `raw`, normalized for its type. An unknown type keeps
   * `{ id, type }` only, so validation names it.
   */
  static normalize(raw) {
    const data = raw && typeof raw === "object" ? raw : {};
    const id = text(data.id);
    const type = text(data.type);
    switch (type) {
      case "grant":
      case "tempGrant":
        return GemConsequenceModel.#pool(id, type, data);
      case "regrant":
        return { id, type };
      case "status":
      case "removeStatus":
        return { id, type, value: text(data.value, 64) };
      case "effect": {
        const effect = GemConsequenceModel.inlineEffect(data.effect);
        return {
          id,
          type,
          effect,
          name: effect?.name ?? text(data.name, 128),
          img: effect?.img ?? text(data.img, 512),
          // Anything else, the old `lasts` included (never published), is the default.
          target: pick(data.target, GemConsequenceModel.TARGETS)
        };
      }
      case "removeEffect": {
        const value = text(data.value, 256);
        // A name typed in place of a UUID is its own name.
        const named = value && !GemConsequenceModel.isUuid(value);
        return { id, type, value, name: named ? "" : text(data.name, 128), effectOf: text(data.effectOf, 64) };
      }
      case "activity":
        return { id, type, value: text(data.value, 256), name: text(data.name, 128), img: text(data.img, 512), consume: data.consume !== false };
      case "event":
        return { id, type, value: text(data.value, 64) };
      case "message":
        return {
          id,
          type,
          value: String(data.value ?? "").slice(0, GemConsequenceModel.MAX_MESSAGE_LENGTH),
          // Fails closed: only an explicit choice makes a message reach players.
          visibility: pick(data.visibility, [GemConsequenceModel.VISIBILITY_EVERYONE, GemConsequenceModel.VISIBILITY_OWNER], GemConsequenceModel.VISIBILITY_GM)
        };
      case "macro": {
        const script = typeof data.script === "string" ? data.script.trim() : "";
        return {
          id,
          type,
          value: text(data.value, 256),
          name: text(data.name, 128),
          img: text(data.img, 512),
          // Longer than an approval may be: dropped, never cut into other code.
          script: script.length <= GemConsequenceModel.MAX_SCRIPT_LENGTH ? script : ""
        };
      }
      case "damage":
        return {
          id,
          type,
          value: text(data.value, 256),
          damageType: text(data.damageType, 32),
          ...(data.chat === false ? { chat: false } : {})
        };
      case "resource":
        return {
          id,
          type,
          resourceId: text(data.resourceId, 64),
          operation: pick(data.operation, GemConsequenceModel.RESOURCE_OPERATIONS),
          value: text(data.value, 256),
          // Stored only when on: a consequence saved before it existed stays the same.
          ...(data.requireMax === true ? { requireMax: true } : {})
        };
      default:
        return { id, type };
    }
  }

  /**
   * A self-contained effect source (SC Resources' `inlineEffect`): a plain
   * object, copied as JSON, at most 16 KB, without `_id`, `origin` or
   * `transfer`, with up to 50 changes. Null when it is not one.
   */
  static inlineEffect(value) {
    if (!plainObject(value)) return null;
    let copy;
    try {
      copy = JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
    if (!plainObject(copy) || JSON.stringify(copy).length > GemConsequenceModel.MAX_EFFECT_BYTES) return null;
    delete copy._id;
    delete copy.origin;
    delete copy.transfer;
    GemConsequenceModel.clearStart(copy);
    copy.name = text(copy.name, 128) || "Effect";
    copy.img = text(copy.img, 512);
    if (copy.changes !== undefined && !Array.isArray(copy.changes)) return null;
    if (Array.isArray(copy.changes) && copy.changes.length > GemConsequenceModel.MAX_EFFECT_CHANGES) return null;
    if (copy.flags !== undefined && !plainObject(copy.flags)) return null;
    return copy;
  }

  /**
   * Removes, in place, when an effect's data says it started: v14 `start`,
   * and v13 `duration.startTime`, `startRound`, `startTurn` and `combat`. An
   * effect copied from an actor keeps its old start, so a copy created later
   * would be expired at once; without one, Foundry starts it on creation.
   * The configured duration (seconds, rounds, turns, value and units) stays.
   */
  static clearStart(effect) {
    if (!effect || typeof effect !== "object") return effect;
    delete effect.start;
    if (effect.duration && typeof effect.duration === "object") {
      // `expired` is the source's own state, never the copy's.
      for (const key of ["startTime", "startRound", "startTurn", "combat", "expired"]) delete effect.duration[key];
    }
    return effect;
  }

  /** Why an inline effect cannot go on the gem (`effect-gem-type`), or null. */
  static gemTargetBlocked(effect) {
    return GemConsequenceModel.gemTargetReason(effect) ? "effect-gem-type" : null;
  }

  /**
   * What keeps an inline effect off the gem, or null: `"type"` for an
   * enchantment, `"levels"` for a condition with levels (dnd5e 6 Exhaustion:
   * its statuses and penalties come from its level, which a base effect on
   * the host loses). A condition without levels goes on the host as a base
   * effect.
   */
  static gemTargetReason(effect) {
    if (GemConsequenceModel.GEM_REFUSED_EFFECT_TYPES.includes(effect?.type)) return "type";
    if (effect?.type === "condition" && GemConsequenceModel.#leveled(effect)) return "levels";
    return null;
  }

  /** A level in its system data, or a status the world declares with levels. */
  static #leveled(effect) {
    if (typeof effect.system?.level === "number") return true;
    const statuses = Array.isArray(effect.statuses) ? effect.statuses : [];
    if (!statuses.length) return false;
    const leveled = new Set(Compatibility.statusEffects().filter((status) => status?.levels).map((status) => status.id));
    return statuses.some((id) => leveled.has(id));
  }

  /**
   * Whether a value is a document's UUID (`Item.abc.ActiveEffect.def`, a
   * compendium's) rather than text such as an effect's name or a gem
   * activity's id.
   */
  static isUuid(value) {
    const source = String(value ?? "").trim();
    return /^Compendium\.\S+$/.test(source) || /^[A-Z][A-Za-z]*\.[A-Za-z0-9]+(\.[A-Z][A-Za-z]*\.[A-Za-z0-9]+)*$/.test(source);
  }

  static isGrant(type) {
    return GemConsequenceModel.GRANT_TYPES.includes(type);
  }

  static #pool(id, type, data) {
    const consequence = {
      id,
      type,
      question: text(data.question),
      options: (Array.isArray(data.options) ? data.options : []).map((option) => ({
        id: text(option?.id),
        ref: {
          type: GemConsequenceModel.REF_TYPES.includes(option?.ref?.type) ? option.ref.type : "",
          id: text(option?.ref?.id)
        },
        label: text(option?.label)
      })),
      count: data.count === undefined || data.count === null || data.count === "" ? 1 : Number(data.count),
      mode: data.mode === GemConsequenceModel.MODE_RANDOM ? GemConsequenceModel.MODE_RANDOM : GemConsequenceModel.MODE_PLAYER
    };
    if (type === "grant") {
      consequence.permanence = data.permanence === GemConsequenceModel.PERMANENCE_PERMANENT
        ? GemConsequenceModel.PERMANENCE_PERMANENT
        : GemConsequenceModel.PERMANENCE_UNTIL_EXTRACTED;
    } else {
      const durationType = pick(data.duration?.type, GemConsequenceModel.DURATION_TYPES);
      consequence.duration = durationType === "rounds" ? { type: durationType, rounds: Number(data.duration?.rounds) } : { type: durationType };
    }
    return consequence;
  }
}
