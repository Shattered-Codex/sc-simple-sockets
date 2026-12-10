import { Constants } from "../../../core/Constants.js";
import { Compatibility } from "../../../core/support/Compatibility.js";
import { Dnd5eActivityCompatibility } from "../../../core/support/Dnd5eActivityCompatibility.js";
import { GEM_EVENT_TOKENS, unknownTokens } from "./gemEventText.js";
import { GemEventCatalog } from "./GemEventCatalog.js";
import { GemConsequenceModel } from "./GemConsequenceModel.js";
import {
  GEM_EVENT_LIMITS,
  GEM_EVENT_OUTCOMES,
  GEM_EVENT_OUTCOME_RAN,
  GEM_EVENT_OUTCOME_SKIPPED_CONDITION,
  GEM_EVENT_OUTCOME_SKIPPED_DISABLED,
  GEM_EVENT_OUTCOME_SKIPPED_INVALID,
  GEM_EVENT_OUTCOME_SKIPPED_UNAVAILABLE,
  normalizeGemEventInstanceState
} from "./gemEventInstanceState.js";

/**
 * The automations an author configures on a gem, stored in its flags
 * (architecture-cr6.md §1.1):
 * `flags.<module>.gemEvents = { version: 2, automations: [{ id, event,
 * enabled, condition, limit, consequences }] }`. Any other shape reads as a
 * gem without automations (§10: no converter). Reads, normalizes and checks
 * that data; the same checks serve the editor and the runtime, which skips
 * an automation with errors (warnings do not skip it).
 *
 * Problems are codes with the field they concern (`options.2.ref`), a
 * severity and the values a message needs; the UI turns them into text.
 */
export class GemEventSchema {
  static FLAG = Constants.FLAG_GEM_EVENTS;
  static VERSION = 2;
  static FIXED_FLAG = "gemEventsFixed";

  static EVENT_INSERTED = GemEventCatalog.INSERTED;
  static EVENT_EXTRACTED = GemEventCatalog.EXTRACTED;

  static TYPE_GRANT = GemConsequenceModel.GRANT;
  static TYPE_REGRANT = GemConsequenceModel.REGRANT;
  static TYPE_TEMP_GRANT = GemConsequenceModel.TEMP_GRANT;
  static TYPE_EFFECT = GemConsequenceModel.EFFECT;
  static TYPE_MESSAGE = GemConsequenceModel.MESSAGE;
  static TYPE_MACRO = GemConsequenceModel.MACRO;

  static MODE_PLAYER = GemConsequenceModel.MODE_PLAYER;
  static MODE_RANDOM = GemConsequenceModel.MODE_RANDOM;
  static PERMANENCE_UNTIL_EXTRACTED = GemConsequenceModel.PERMANENCE_UNTIL_EXTRACTED;
  static PERMANENCE_PERMANENT = GemConsequenceModel.PERMANENCE_PERMANENT;
  static DURATION_TYPES = GemConsequenceModel.DURATION_TYPES;
  static REF_TYPES = GemConsequenceModel.REF_TYPES;
  static LIMITS = GEM_EVENT_LIMITS;
  static SEVERITY_ERROR = "error";
  static SEVERITY_WARNING = "warning";

  static CONDITION_HOST_EQUIPPED = "hostEquipped";
  static CONDITION_TYPES = Object.freeze([GemEventSchema.CONDITION_HOST_EQUIPPED]);

  static VISIBILITY_EVERYONE = GemConsequenceModel.VISIBILITY_EVERYONE;
  static VISIBILITY_GM = GemConsequenceModel.VISIBILITY_GM;
  static VISIBILITY_OWNER = GemConsequenceModel.VISIBILITY_OWNER;

  static OUTCOME_RAN = GEM_EVENT_OUTCOME_RAN;
  static OUTCOME_SKIPPED_INVALID = GEM_EVENT_OUTCOME_SKIPPED_INVALID;
  static OUTCOME_SKIPPED_CONDITION = GEM_EVENT_OUTCOME_SKIPPED_CONDITION;
  static OUTCOME_SKIPPED_DISABLED = GEM_EVENT_OUTCOME_SKIPPED_DISABLED;
  static OUTCOME_SKIPPED_UNAVAILABLE = GEM_EVENT_OUTCOME_SKIPPED_UNAVAILABLE;
  static OUTCOMES = GEM_EVENT_OUTCOMES;

  /** See `normalizeGemEventInstanceState`. */
  static normalizeInstanceState(raw) {
    return normalizeGemEventInstanceState(raw);
  }

  /**
   * O(1), before any normalization: whether `gem` carries gem event flags at
   * all (a configuration or a permanent decision). Gems without them never
   * pay for reading one.
   */
  static hasEventFlags(gem) {
    const flags = GemEventSchema.#sourceOf(gem)?.flags?.[Constants.MODULE_ID];
    return Boolean(flags) && (flags[GemEventSchema.FLAG] !== undefined || flags[GemEventSchema.FIXED_FLAG] !== undefined);
  }

  /** The normalized configuration of a gem (document or source data). */
  static read(gem) {
    const source = GemEventSchema.#sourceOf(gem);
    return GemEventSchema.normalize(source?.flags?.[Constants.MODULE_ID]?.[GemEventSchema.FLAG]);
  }

  /** `{ version: 2, automations }`; any other shape is a gem without automations. */
  static normalize(raw) {
    const automations = raw && typeof raw === "object" && Number(raw.version) === GemEventSchema.VERSION && Array.isArray(raw.automations)
      ? raw.automations.map((automation) => GemEventSchema.normalizeAutomation(automation))
      : [];
    return { version: GemEventSchema.VERSION, automations };
  }

  static normalizeAutomation(raw) {
    const data = raw && typeof raw === "object" ? raw : {};
    const event = GemEventSchema.#text(data.event);
    return {
      id: GemEventSchema.#text(data.id),
      event,
      enabled: data.enabled !== false,
      condition: GemEventSchema.#normalizeCondition(data.condition),
      // Only hit point events take a limit.
      limit: GemEventCatalog.isHitPoints(event) && GemEventSchema.LIMITS.includes(data.limit) ? data.limit : "every",
      consequences: Array.isArray(data.consequences) ? data.consequences.map((entry) => GemConsequenceModel.normalize(entry)) : []
    };
  }

  /**
   * The gem's permanent grant decision, or null:
   * `{ stepId, pool, granted, names, mode, userId, at, reserve }`
   * (`stepId` is the grant consequence's id).
   */
  static readFixed(gem) {
    const raw = GemEventSchema.#sourceOf(gem)?.flags?.[Constants.MODULE_ID]?.[GemEventSchema.FIXED_FLAG];
    if (!raw || typeof raw !== "object") return null;
    const granted = GemEventSchema.#refs(raw.granted);
    if (!granted.length) return null;
    return {
      stepId: GemEventSchema.#text(raw.stepId),
      pool: GemEventSchema.#refs(raw.pool),
      granted,
      names: (Array.isArray(raw.names) ? raw.names : []).map((name) => GemEventSchema.#text(name)),
      mode: raw.mode === GemEventSchema.MODE_RANDOM ? GemEventSchema.MODE_RANDOM : GemEventSchema.MODE_PLAYER,
      userId: GemEventSchema.#text(raw.userId) || null,
      at: Number(raw.at) || 0,
      reserve: {
        effects: Array.isArray(raw.reserve?.effects) ? raw.reserve.effects : [],
        activities: raw.reserve?.activities && typeof raw.reserve.activities === "object" ? raw.reserve.activities : {}
      }
    };
  }

  /**
   * The slot marker of a socketed gem with this config: its enabled
   * automations of events that happen while it stays socketed,
   * `[{ event, automationId, limit, rounds? }]`, in list order. `rounds:
   * true` when a temporary grant of it lasts rounds: with its limit, it tells
   * a hook whether the automation needs the combat, without decoding the gem.
   */
  static automationMarker(config) {
    return GemEventSchema.normalize(config).automations
      .filter((automation) => automation.enabled && automation.consequences.length
        && GemEventCatalog.isAvailable(automation.event) && GemEventCatalog.isWhileSocketed(automation.event))
      .map((automation) => ({
        event: automation.event,
        automationId: automation.id,
        limit: automation.limit,
        ...(automation.consequences.some((consequence) => consequence.type === GemEventSchema.TYPE_TEMP_GRANT && consequence.duration?.type === "rounds")
          ? { rounds: true }
          : {})
      }));
  }

  /** Whether any automation has a consequence. A gem without one behaves as one without events. */
  static hasConsequences(config) {
    return (config?.automations ?? []).some((automation) => (automation?.consequences?.length ?? 0) > 0);
  }

  /**
   * A stable text for the gem's automations, or "" when it has none, so
   * copies of one gem stack only when their automations match.
   */
  static fingerprint(gem) {
    const flags = GemEventSchema.#sourceOf(gem)?.flags?.[Constants.MODULE_ID];
    // O(1) for every item without gem events: nothing to normalize.
    if (!flags || (flags[GemEventSchema.FLAG] === undefined && flags[GemEventSchema.FIXED_FLAG] === undefined)) return "";
    const config = GemEventSchema.read(gem);
    const fixed = GemEventSchema.readFixed(gem);
    if (!GemEventSchema.hasConsequences(config) && !fixed) return "";
    return JSON.stringify(GemEventSchema.#sorted({ config, fixed }));
  }

  /** The gem's grant in a normalized config: the first `grant` of an Inserted automation, or null. */
  static grantConsequence(config) {
    return GemEventSchema.#grantOf(config)?.consequence ?? null;
  }

  /** The automation that holds the gem's grant in a normalized config, or null. */
  static grantAutomation(config) {
    return GemEventSchema.#grantOf(config)?.automation ?? null;
  }

  /** The automation `automationId` of a normalized config, or null. */
  static automation(config, automationId) {
    return (config?.automations ?? []).find((automation) => automation.id === automationId) ?? null;
  }

  /**
   * Every problem of the configuration:
   * `[{ automationId, consequenceId, field, code, params, severity }]`; a
   * problem of the automation itself has `consequenceId: null`. `caps` are SC
   * Resources' capabilities (ScResourcesBridge.capabilities) and
   * `scriptState(script)` says whether a macro's own script may run
   * (GemEventScriptTrust.state): only warnings depend on them, never what runs.
   */
  static validate(config, gem = null, { caps = null, scriptState = null } = {}) {
    return GemEventSchema.validateNormalized(GemEventSchema.normalize(config), gem, { caps, scriptState });
  }

  /**
   * `validate` for a config `read` or `normalize` already returned: nothing
   * is normalized again, and what the checks read from the gem and the world
   * is read once for the whole config.
   */
  static validateNormalized(config, gem = null, { caps = null, scriptState = null } = {}) {
    const context = GemEventSchema.#context(config, gem, caps, scriptState);
    return config.automations.flatMap((automation) => GemEventSchema.#automationProblems(automation, context));
  }

  /**
   * The problems of one automation and its consequences, placed as `validate`
   * places them. With `normalized: true`, `automation` and `config` are taken
   * as `read` returned them (the runtime checks one automation this way).
   */
  static validateAutomation(automation, { config = null, gem = null, caps = null, scriptState = null, normalized = false } = {}) {
    const target = normalized ? automation : GemEventSchema.normalizeAutomation(automation);
    const whole = normalized ? config : (config ? GemEventSchema.normalize(config) : { version: GemEventSchema.VERSION, automations: [target] });
    return GemEventSchema.#automationProblems(target, GemEventSchema.#context(whole, gem, caps, scriptState));
  }

  /** Only errors skip an automation; warnings are shown in the editor. */
  static errors(problems) {
    return (problems ?? []).filter((problem) => problem.severity !== GemEventSchema.SEVERITY_WARNING);
  }

  /** The errors of one automation in `problems`. */
  static automationErrors(problems, automationId) {
    return GemEventSchema.errors(problems).filter((problem) => problem.automationId === automationId);
  }

  /**
   * Problems of one consequence in its automation, `[{ field, code, params,
   * severity }]`. A consequence not in `automation` yet (a new one) is
   * checked as if it were added last. The grant dialog uses this.
   */
  static validateConsequence(consequence, { automation = null, config = null, gem = null, caps = null, scriptState = null } = {}) {
    const whole = config ? GemEventSchema.normalize(config) : (gem ? GemEventSchema.read(gem) : GemEventSchema.normalize(null));
    const host = automation ? GemEventSchema.normalizeAutomation(automation) : { id: "", event: "", consequences: [] };
    return GemEventSchema.#consequenceProblems(GemConsequenceModel.normalize(consequence), host, GemEventSchema.#context(whole, gem, caps, scriptState));
  }

  static #automationProblems(automation, context) {
    const problems = [];
    const add = (problem, consequenceId = null) => problems.push({
      severity: GemEventSchema.SEVERITY_ERROR,
      automationId: automation.id,
      consequenceId,
      ...problem
    });
    if (automation.event && !GemEventCatalog.isKnown(automation.event)) {
      add({ field: "event", code: "event-unknown", params: { event: automation.event } });
    } else if (automation.event && !GemEventCatalog.isAvailable(automation.event)) {
      add({ field: "event", code: "event-unavailable", params: { event: automation.event } });
    }
    if (automation.condition && !GemEventSchema.CONDITION_TYPES.includes(automation.condition.type)) {
      // Kept from the stored data: running without the condition the author set would be wrong.
      add({ field: "condition", code: "condition-unknown", params: { type: automation.condition.type } });
    }
    if (automation.consequences.length > GemConsequenceModel.MAX) {
      add({ field: "consequences", code: "consequence-limit", params: { max: GemConsequenceModel.MAX, count: automation.consequences.length } });
    }
    for (const consequence of automation.consequences) {
      for (const problem of GemEventSchema.#consequenceProblems(consequence, automation, context)) add(problem, consequence.id);
    }
    return problems;
  }

  /**
   * What the checks read, once per validation and only when a check needs
   * it: the gem's grant, its documents (with a decision's reserve), the
   * system's damage types and the world's conditions.
   */
  static #context(config, gem, caps, scriptState) {
    const memo = new Map();
    const once = (key, read) => {
      if (!memo.has(key)) memo.set(key, read());
      return memo.get(key);
    };
    return {
      config,
      gem,
      caps,
      scriptState: typeof scriptState === "function" ? scriptState : null,
      grant: () => once("grant", () => GemEventSchema.#grantOf(config)),
      reserve: () => once("reserve", () => GemEventSchema.readFixed(gem)?.reserve ?? null),
      activityIds: () => once("activities", () => new Set(GemEventSchema.gemActivities(gem).map((activity) => activity.id))),
      effectIds: () => once("effects", () => new Set((GemEventSchema.#sourceOf(gem)?.effects ?? []).map((effect) => effect?._id).filter(Boolean))),
      passiveIds: () => once("passive", () => new Set(GemEventSchema.passiveEffects(gem).map((effect) => effect.id))),
      damageTypeIds: () => once("damage", () => GemEventSchema.damageTypeIds()),
      statusIds: () => once("statuses", () => new Set(Compatibility.statusEffects().map((status) => status?.id).filter(Boolean)))
    };
  }

  static #consequenceProblems(normalized, host, context) {
    const { caps } = context;
    const event = host.event;
    const index = host.consequences.findIndex((entry) => entry.id && entry.id === normalized.id);
    const before = host.consequences.slice(0, index >= 0 ? index : host.consequences.length);
    const error = (field, code, params = {}) => ({ field, code, params, severity: GemEventSchema.SEVERITY_ERROR });
    const warning = (field, code, params = {}) => ({ field, code, params, severity: GemEventSchema.SEVERITY_WARNING });

    switch (normalized.type) {
      case GemConsequenceModel.GRANT: {
        const problems = [];
        if (event !== GemEventSchema.EVENT_INSERTED) {
          problems.push(error("type", "grant-only-inserted"));
        } else {
          const main = context.grant();
          // The gem's grant is the first one of an Inserted automation; any other is a second grant.
          if (main && (main.automation.id !== host.id || main.consequence.id !== normalized.id)) problems.push(error("type", "grant-duplicate"));
        }
        // A permanent decision moved the rejected options to its reserve: they still count as present.
        problems.push(...GemEventSchema.#validatePool(normalized, context, { prefix: "grant", reserve: context.reserve() }));
        return problems;
      }
      case GemConsequenceModel.REGRANT: {
        if (!GemEventCatalog.isWhileSocketed(event)) return [error("type", "regrant-socketed-only")];
        if (before.some((entry) => entry.type === GemConsequenceModel.REGRANT)) return [error("type", "regrant-duplicate")];
        const grant = context.grant()?.consequence;
        if (!grant) return [error("type", "regrant-needs-grant")];
        return grant.permanence === GemEventSchema.PERMANENCE_PERMANENT ? [warning("type", "regrant-permanent")] : [];
      }
      case GemConsequenceModel.TEMP_GRANT: {
        const problems = [];
        if (event === GemEventSchema.EVENT_EXTRACTED) problems.push(error("type", "temp-not-extracted"));
        if (before.some((entry) => entry.type === GemConsequenceModel.TEMP_GRANT)) problems.push(error("type", "temp-duplicate"));
        problems.push(...GemEventSchema.#validatePool(normalized, context, {
          prefix: "temp",
          overlaps: context.grant()?.consequence.options.map((option) => option.ref) ?? []
        }));
        if (normalized.duration.type === "rounds" && !(Number.isInteger(normalized.duration.rounds) && normalized.duration.rounds >= 1)) {
          problems.push(error("duration.rounds", "temp-rounds-invalid", { rounds: normalized.duration.rounds }));
        }
        return problems;
      }
      case GemConsequenceModel.EFFECT: {
        const problems = [];
        if (!normalized.effect) problems.push(error("effect", "effect-missing"));
        // On the host item, an effect leaves with the gem: once it is extracted there is no socket to hold it.
        if (normalized.target === GemConsequenceModel.TARGET_GEM && event === GemEventSchema.EVENT_EXTRACTED) {
          problems.push(error("target", "effect-gem-on-extracted"));
        }
        // An enchantment means nothing on the host, and a condition with levels loses them there: only on the character.
        const offGem = normalized.target === GemConsequenceModel.TARGET_GEM ? GemConsequenceModel.gemTargetReason(normalized.effect) : null;
        if (offGem === "type") problems.push(error("target", "effect-gem-type", { type: normalized.effect.type }));
        if (offGem === "levels") problems.push(error("target", "effect-gem-type", { type: "condition", reason: "levels" }));
        return problems;
      }
      case GemConsequenceModel.STATUS:
      case GemConsequenceModel.REMOVE_STATUS: {
        const statuses = context.statusIds();
        // A warning only: the world may register the status later.
        if (!normalized.value || (statuses.size && !statuses.has(normalized.value))) {
          return [warning("value", "status-unknown", { status: normalized.value })];
        }
        return [];
      }
      case GemConsequenceModel.REMOVE_EFFECT:
        return [];
      case GemConsequenceModel.ACTIVITY: {
        if (!normalized.value) return [error("value", "activity-missing", { value: "" })];
        if (GemConsequenceModel.isUuid(normalized.value)) return [];
        if (!context.activityIds().has(normalized.value)) return [error("value", "activity-missing", { value: normalized.value })];
        // The gem's own activity leaves the host with the gem.
        return event === GemEventSchema.EVENT_EXTRACTED ? [warning("value", "activity-gone-on-extract", { value: normalized.value })] : [];
      }
      case GemConsequenceModel.EVENT: {
        if (!GemConsequenceModel.EVENT_ID_PATTERN.test(normalized.value)) return [error("value", "event-id-invalid", { value: normalized.value })];
        if (caps && !caps.active) return [warning("type", "needs-sc-resources")];
        if (caps && !caps.emit) return [warning("type", "sc-resources-api-missing")];
        return [];
      }
      case GemConsequenceModel.MESSAGE: {
        if (!normalized.value.trim()) return [error("value", "message-empty")];
        return unknownTokens(normalized.value, GemEventSchema.tokensFor(event)).map(({ token, suggestion }) => (
          warning("value", "token-unknown", { token, suggestion })
        ));
      }
      case GemConsequenceModel.MACRO: {
        const problems = [];
        // Not offered on hit point events in this release (§17): one stored there is skipped.
        if (GemEventCatalog.isHitPoints(event)) problems.push(error("type", "macro-not-on-hp"));
        if (!normalized.value && !normalized.script) {
          problems.push(error("value", "macro-missing"));
        } else if (normalized.script) {
          problems.push(...GemEventSchema.#scriptProblems(normalized.script, context.scriptState, warning));
        } else {
          const macro = GemEventSchema.#macroAuthorOf(normalized.value);
          if (macro && macro.isGM !== true) problems.push(warning("value", "macro-not-gm"));
        }
        return problems;
      }
      case GemConsequenceModel.DAMAGE: {
        const problems = [];
        if (!normalized.value) problems.push(error("value", "damage-formula-empty"));
        const types = context.damageTypeIds();
        if (types && !types.includes(normalized.damageType)) problems.push(warning("damageType", "damage-type-unknown", { type: normalized.damageType }));
        return problems;
      }
      case GemConsequenceModel.RESOURCE: {
        if (!GemConsequenceModel.RESOURCE_ID_PATTERN.test(normalized.resourceId)) {
          return [error("resourceId", "resource-id-invalid", { value: normalized.resourceId })];
        }
        if (caps && !caps.active) return [warning("type", "needs-sc-resources")];
        if (caps && !(caps.resourceOps ?? []).includes(normalized.operation)) {
          return [warning("operation", "sc-resources-api-missing", { operation: normalized.operation })];
        }
        return [];
      }
      default:
        return [error("type", "consequence-unknown", { type: normalized.type })];
    }
  }

  /**
   * The chat tokens of an event: `{amount}` on hit point events, and
   * `{duration}` wherever a temporary grant may be (not on Extracted).
   */
  static tokensFor(event) {
    const tokens = [...GEM_EVENT_TOKENS];
    if (event !== GemEventSchema.EVENT_EXTRACTED) tokens.push("duration");
    if (GemEventCatalog.isHitPoints(event)) tokens.push("amount");
    return tokens;
  }

  /**
   * The system's damage types, then healing and temporary hit points:
   * `[{ id, label, healing }]` (dnd5e `applyDamage` takes each of them).
   */
  static damageTypes() {
    const config = globalThis.CONFIG?.DND5E ?? {};
    const entries = (source, healing) => Object.entries(source ?? {})
      .filter(([id]) => !healing || id === "healing" || id === "temphp")
      .map(([id, type]) => {
        const label = String(type?.label || id);
        return { id, label: Constants.localize(label, label), healing };
      });
    return [...entries(config.damageTypes, false), ...entries(config.healingTypes, true)];
  }

  /** The system's damage and healing type ids, or null when the system has none. */
  static damageTypeIds() {
    const config = globalThis.CONFIG?.DND5E;
    if (!config?.damageTypes && !config?.healingTypes) return null;
    return GemEventSchema.damageTypes().map((entry) => entry.id);
  }

  /** The gem's activities, `[{ id, name, type, img }]`. */
  static gemActivities(gem) {
    const activities = GemEventSchema.#sourceOf(gem)?.system?.activities;
    if (!activities || typeof activities !== "object") return [];
    return Object.entries(activities)
      .filter(([, activity]) => activity && typeof activity === "object")
      .map(([id, activity]) => ({ id: activity._id ?? id, name: activity.name ?? "", type: activity.type ?? "", img: GemEventSchema.activityImg(activity) }));
  }

  /**
   * An activity's image as dnd5e shows it: its own, else its type's icon
   * (dnd5e leaves `img` blank and fills it in only on the prepared activity).
   * "" when neither is known.
   */
  static activityImg(activity) {
    if (!activity || typeof activity !== "object") return "";
    return activity.img || globalThis.CONFIG?.DND5E?.activityTypes?.[activity.type]?.documentClass?.metadata?.img || "";
  }

  /**
   * The gem's passive effects, `[{ id, name, img }]`: the ones the module
   * transfers to the host on its own. Effects an activity uses (riders,
   * enchantment profiles) and enchantments stay with their activity.
   * `gem` is the gem Item, whose `uuid` tells its own UUID references from
   * other items', or its source data, where any UUID reference counts.
   */
  static passiveEffects(gem) {
    const source = GemEventSchema.#sourceOf(gem);
    const effects = Array.isArray(source?.effects) ? source.effects : [];
    const used = GemEventSchema.#activityEffectIds(source, gem?.uuid ?? null);
    return effects
      .filter((effect) => effect?._id && !used.has(effect._id) && !GemEventSchema.#isEnchantment(effect))
      .map((effect) => ({ id: effect._id, name: effect.name ?? "", img: effect.img ?? "" }));
  }

  static #scriptProblems(script, scriptState, warning) {
    const state = scriptState?.(script);
    if (state === "unapproved") return [warning("script", "script-unapproved")];
    if (state === "script-disabled") return [warning("script", "script-disabled")];
    return [];
  }

  /** The author of a macro known in this world now (`{ isGM }`), or null when it cannot be read synchronously. */
  static #macroAuthorOf(uuid) {
    try {
      const macro = globalThis.fromUuidSync?.(uuid, { strict: false }) ?? null;
      if (!macro || macro.documentName !== "Macro") return null;
      return { isGM: macro.author?.isGM === true };
    } catch {
      return null;
    }
  }

  static #grantOf(config) {
    for (const automation of config?.automations ?? []) {
      if (automation?.event !== GemEventSchema.EVENT_INSERTED) continue;
      const consequence = (automation.consequences ?? []).find((entry) => entry.type === GemConsequenceModel.GRANT);
      if (consequence) return { automation, consequence };
    }
    return null;
  }

  /** grant and tempGrant: their pool, N and options. */
  static #validatePool(consequence, context, { prefix, overlaps = [], reserve = null }) {
    const problems = [];
    const error = (field, code, params = {}) => problems.push({ field, code, params, severity: GemEventSchema.SEVERITY_ERROR });
    if (!consequence.options.length) {
      error("options", `${prefix}-pool-empty`);
    } else if (!Number.isInteger(consequence.count) || consequence.count < 1 || consequence.count > consequence.options.length) {
      error("count", `${prefix}-count-invalid`, { count: consequence.count, max: consequence.options.length });
    }

    const activities = new Set(context.activityIds());
    const effects = new Set(context.effectIds());
    const passive = new Set(context.passiveIds());
    // Reserved documents were valid pool options when the decision was made.
    for (const effect of Array.isArray(reserve?.effects) ? reserve.effects : []) {
      if (effect?._id) {
        effects.add(effect._id);
        passive.add(effect._id);
      }
    }
    for (const id of Object.keys(reserve?.activities ?? {})) activities.add(id);
    const overlapping = new Set(overlaps.map((ref) => `${ref.type}:${ref.id}`));
    const seen = new Set();
    const ids = new Set();
    consequence.options.forEach((option, index) => {
      // Option ids are the prompt's keys: present and unique, apart from the refs.
      if (!option.id) {
        error(`options.${index}.id`, `${prefix}-option-id-empty`);
      } else if (ids.has(option.id)) {
        error(`options.${index}.id`, `${prefix}-option-id-duplicate`, { id: option.id });
      }
      ids.add(option.id);
      const field = `options.${index}.ref`;
      const key = `${option.ref.type}:${option.ref.id}`;
      const exists = option.ref.type === "activity" ? activities.has(option.ref.id) : effects.has(option.ref.id);
      if (!exists) {
        error(field, `${prefix}-option-missing`, { ref: option.ref });
      } else if (option.ref.type === "effect" && !passive.has(option.ref.id)) {
        error(field, `${prefix}-option-not-passive`, { ref: option.ref });
      } else if (seen.has(key)) {
        error(field, `${prefix}-option-duplicate`, { ref: option.ref });
      } else if (overlapping.has(key)) {
        problems.push({ field, code: "temp-overlaps-grant", params: { ref: option.ref }, severity: GemEventSchema.SEVERITY_WARNING });
      }
      seen.add(key);
    });
    return problems;
  }

  /**
   * `null` only when there is no condition: absent, or cleared (the editor
   * writes `null`). Anything else keeps a type, an empty one when the data is
   * malformed, so validation reports it and the automation is skipped instead
   * of running unconditionally.
   */
  static #normalizeCondition(raw) {
    if (raw === null || raw === undefined) return null;
    const type = raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.type === "string"
      ? raw.type.trim()
      : "";
    return { type };
  }

  static #refs(value) {
    return (Array.isArray(value) ? value : [])
      .map((ref) => ({ type: GemEventSchema.#text(ref?.type), id: GemEventSchema.#text(ref?.id) }))
      .filter((ref) => GemEventSchema.REF_TYPES.includes(ref.type) && ref.id);
  }

  /**
   * Ids of the gem's effects its activities use. dnd5e 6 may reference an
   * effect by UUID; with the gem's UUID known only a reference to this gem
   * counts. Without it (plain source, snapshot) any UUID reference to an
   * effect of that id counts: a profile is never taken for a passive effect
   * because the gem's identity is missing.
   */
  /** Effects an activity applies, the decided gem's reserved activities included. */
  static #activityEffectIds(source, uuid) {
    const ids = new Set();
    const activities = source?.system?.activities;
    const reserved = GemEventSchema.readFixed(source)?.reserve.activities ?? {};
    for (const activity of [
      ...Object.values(activities && typeof activities === "object" ? activities : {}),
      ...Object.values(reserved)
    ]) {
      for (const reference of Array.isArray(activity?.effects) ? activity.effects : []) {
        const id = uuid
          ? Dnd5eActivityCompatibility.getLocalEffectId(reference, { uuid })
          : GemEventSchema.#referencedEffectId(reference);
        if (id) ids.add(id);
      }
    }
    return ids;
  }

  static #referencedEffectId(reference) {
    const uuid = String(reference?.uuid ?? "").trim();
    if (!uuid) return String(reference?._id ?? "").trim();
    const marker = ".ActiveEffect.";
    const at = uuid.lastIndexOf(marker);
    const id = at >= 0 ? uuid.slice(at + marker.length) : "";
    return id && !id.includes(".") ? id : "";
  }

  static #isEnchantment(effect) {
    return effect?.type === "enchantment" || effect?.flags?.dnd5e?.type === "enchantment";
  }

  static #sourceOf(gem) {
    return gem?._source ?? gem?.toObject?.() ?? gem ?? null;
  }

  static #text(value) {
    return String(value ?? "").trim();
  }

  static #sorted(value) {
    if (Array.isArray(value)) return value.map((entry) => GemEventSchema.#sorted(entry));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, GemEventSchema.#sorted(value[key])]));
  }
}
