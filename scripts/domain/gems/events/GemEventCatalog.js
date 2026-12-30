import { runtimeLabel } from "../../../core/services/gemEventRuntimeText.js";
import { GemConsequenceModel } from "./GemConsequenceModel.js";

/**
 * The events a gem automation reacts to and the consequences each one may
 * hold (architecture-cr6.md §2.1, §2.2, §15.7, §17). The editor builds its
 * event select and its "Add consequence" menu from here; a stored automation
 * of an event that is not available here is a configuration problem.
 */
export class GemEventCatalog {
  static GROUP_SOCKET = "socket";
  static GROUP_REST = "rest";
  static GROUP_HP = "hp";
  static GROUP_TURN = "turn";

  static INSERTED = "inserted";
  static EXTRACTED = "extracted";
  static SHORT_REST = "shortRest";
  static LONG_REST = "longRest";
  static DAMAGE_TAKEN = "damageTaken";
  static HEALED = "healed";
  static DROPPED_TO_ZERO = "droppedToZero";

  /** The most automations a gem holds, and consequences an automation holds (SC Resources' MAX). */
  static LIMITS = Object.freeze({ automations: 20, consequences: GemConsequenceModel.MAX });

  /** Menu reasons (§2.2, §15.7, §17). */
  static REASON_CHOOSE_EVENT = "choose-event-first";
  static REASON_GRANT_ONLY_INSERTED = "grant-only-inserted";
  static REASON_GRANT_EXISTS = "grant-exists";
  static REASON_REGRANT_SOCKETED_ONLY = "regrant-socketed-only";
  static REASON_REGRANT_NEEDS_GRANT = "regrant-needs-grant";
  static REASON_TEMP_NOT_EXTRACTED = "temp-not-extracted";
  static REASON_TEMP_EXISTS = "temp-exists";
  static REASON_NEEDS_SC_RESOURCES = "needs-sc-resources";
  static REASON_SC_RESOURCES_API_MISSING = "sc-resources-api-missing";
  static REASON_MACRO_NOT_ON_HP = "macro-not-on-hp";

  static #ENTRIES = Object.freeze([
    { group: "socket", id: "inserted", available: true },
    { group: "socket", id: "extracted", available: true },
    { group: "rest", id: "shortRest", available: true },
    { group: "rest", id: "longRest", available: true },
    { group: "hp", id: "damageTaken", available: true },
    { group: "hp", id: "healed", available: true },
    { group: "hp", id: "droppedToZero", available: true },
    { group: "turn", id: "turnStart", available: true },
    { group: "turn", id: "turnEnd", available: true }
  ].map((entry) => Object.freeze(entry)));

  static #KNOWN = new Set(GemEventCatalog.#ENTRIES.map((entry) => entry.id));
  static #AVAILABLE = new Set(GemEventCatalog.#ENTRIES.filter((entry) => entry.available).map((entry) => entry.id));
  static #HP = new Set(GemEventCatalog.#ENTRIES.filter((entry) => entry.group === "hp").map((entry) => entry.id));
  static #REST = new Set(GemEventCatalog.#ENTRIES.filter((entry) => entry.group === "rest").map((entry) => entry.id));
  static #WHILE_SOCKETED = new Set(GemEventCatalog.#ENTRIES.filter((entry) => entry.group !== "socket").map((entry) => entry.id));

  /** `[{ id, group, label, hint, available, reason? }]`, in display order. */
  static list() {
    return GemEventCatalog.#ENTRIES.map((entry) => ({
      id: entry.id,
      group: entry.group,
      label: runtimeLabel(`Catalog.${entry.id}`),
      hint: runtimeLabel(`Catalog.${entry.id}Hint`),
      available: entry.available,
      ...(entry.reason ? { reason: entry.reason } : {})
    }));
  }

  static group(id) {
    return GemEventCatalog.#ENTRIES.find((entry) => entry.id === id)?.group ?? "";
  }

  static isKnown(id) {
    return GemEventCatalog.#KNOWN.has(id);
  }

  /** Whether an automation of this event can be configured and run. */
  static isAvailable(id) {
    return GemEventCatalog.#AVAILABLE.has(id);
  }

  /** Hit point events: they take `limit` and the `{amount}` token. */
  static isHitPoints(id) {
    return GemEventCatalog.#HP.has(id);
  }

  static isRest(id) {
    return GemEventCatalog.#REST.has(id);
  }

  /** Events that happen while the gem stays socketed (rests, hit points, turns): the slot marker lists them. */
  static isWhileSocketed(id) {
    return GemEventCatalog.#WHILE_SOCKETED.has(id);
  }

  /**
   * The "Add consequence" menu of `automation` in the gem `config`:
   * `[{ type, available, reason? }]`, in menu order. `caps` are SC
   * Resources' capabilities (ScResourcesBridge.capabilities); without them
   * it counts as inactive.
   */
  static consequenceTypes(automation, config, caps = null) {
    const event = automation?.event ?? "";
    const own = automation?.consequences ?? [];
    const automations = config?.automations ?? [];
    const gemHasGrant = automations.some((entry) => (entry.consequences ?? []).some((consequence) => consequence.type === "grant"));
    const reasonFor = (type) => {
      if (!GemEventCatalog.isAvailable(event)) return GemEventCatalog.REASON_CHOOSE_EVENT;
      switch (type) {
        case "grant":
          if (event !== GemEventCatalog.INSERTED) return GemEventCatalog.REASON_GRANT_ONLY_INSERTED;
          return gemHasGrant ? GemEventCatalog.REASON_GRANT_EXISTS : null;
        case "regrant":
          if (!GemEventCatalog.isWhileSocketed(event)) return GemEventCatalog.REASON_REGRANT_SOCKETED_ONLY;
          return gemHasGrant ? null : GemEventCatalog.REASON_REGRANT_NEEDS_GRANT;
        case "tempGrant":
          if (event === GemEventCatalog.EXTRACTED) return GemEventCatalog.REASON_TEMP_NOT_EXTRACTED;
          return own.some((consequence) => consequence.type === "tempGrant") ? GemEventCatalog.REASON_TEMP_EXISTS : null;
        case "event":
          if (!caps?.active) return GemEventCatalog.REASON_NEEDS_SC_RESOURCES;
          return caps.emit ? null : GemEventCatalog.REASON_SC_RESOURCES_API_MISSING;
        case "resource":
          if (!caps?.active) return GemEventCatalog.REASON_NEEDS_SC_RESOURCES;
          return caps.resourceOps?.length ? null : GemEventCatalog.REASON_SC_RESOURCES_API_MISSING;
        case "macro":
          return GemEventCatalog.isHitPoints(event) ? GemEventCatalog.REASON_MACRO_NOT_ON_HP : null;
        default:
          return null;
      }
    };
    return GemConsequenceModel.TYPES.map((type) => {
      const reason = reasonFor(type);
      return reason ? { type, available: false, reason } : { type, available: true };
    });
  }
}
