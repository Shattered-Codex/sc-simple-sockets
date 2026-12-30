import { Constants } from "../../Constants.js";

/**
 * The optional bridge to SC Resources' public API (architecture-cr6.md §6,
 * §15.1, §15.7). Gem automations fire its events and change its resources
 * only through it, and only while the
 * module is active and exposes the function a consequence needs: detection
 * is by function, never by version. Without it those consequences are
 * offered disabled and, when stored, skipped at run time without a write.
 * Every check is O(1) and only made when a consequence runs or the editor
 * renders.
 */
export class ScResourcesBridge {
  static MODULE_ID = "sc-resources";
  static REASON = `${Constants.MODULE_ID}:gem-event`;
  static OPERATIONS = Object.freeze(["add", "subtract", "set"]);

  static SKIP_INACTIVE = "needs-sc-resources";
  static SKIP_API_MISSING = "sc-resources-api-missing";
  static SKIP_NO_MAX = "resource-no-max";
  /** SC Resources' refusals of a write that requires a maximum: the resource has none, or the actor lacks it. */
  static #NO_MAX_REASONS = new Set(["no-maximum", "not-found"]);

  /** The public API while the module is active, or null. */
  static api() {
    const module = globalThis.game?.modules?.get?.(ScResourcesBridge.MODULE_ID);
    if (module?.active !== true) return null;
    return module.api ?? globalThis.SCResources ?? null;
  }

  static isActive() {
    return ScResourcesBridge.api() !== null;
  }

  /** What the editor may offer: `{ active, emit, resourceOps }`. */
  static capabilities() {
    const api = ScResourcesBridge.api();
    return {
      active: Boolean(api),
      emit: typeof api?.events?.emit === "function",
      resourceOps: ScResourcesBridge.OPERATIONS.filter((operation) => typeof api?.[operation] === "function")
    };
  }

  /** SC Resources' events, `[{ id, label }]`; empty without the API. */
  static events() {
    const api = ScResourcesBridge.api();
    if (typeof api?.events?.list !== "function") return [];
    return ScResourcesBridge.#entries(() => api.events.list());
  }

  /** The world's base resources, `[{ id, label }]`; empty without the API. */
  static resources() {
    const api = ScResourcesBridge.api();
    if (typeof api?.bases?.list !== "function") return [];
    return ScResourcesBridge.#entries(() => api.bases.list());
  }

  /** A reason to skip a consequence that requires a bounded resource. */
  static maximumSkipReason(actor, resourceId, api = ScResourcesBridge.api()) {
    if (!api) return ScResourcesBridge.SKIP_INACTIVE;
    if (typeof api.getMax !== "function") return ScResourcesBridge.SKIP_API_MISSING;
    return Number.isFinite(api.getMax(actor, resourceId)) ? null : ScResourcesBridge.SKIP_NO_MAX;
  }

  /**
   * Fires an SC Resources event on `actor` at `depth`, with a key unique to
   * this occurrence, so a delivery of the same occurrence is replayed, not
   * fired twice. `{ ok, skipped?, result? }`.
   */
  static async emit(eventId, actor, context, { eventKey, depth }) {
    const api = ScResourcesBridge.api();
    if (!api) return { ok: false, skipped: ScResourcesBridge.SKIP_INACTIVE };
    if (typeof api.events?.emit !== "function") return { ok: false, skipped: ScResourcesBridge.SKIP_API_MISSING };
    const result = await api.events.emit(eventId, actor, context ?? {}, { eventKey, depth });
    return { ok: result?.ok !== false, result };
  }

  /**
   * Changes a resource of `actor` by `operation` (`add | subtract | set`).
   * The change carries its cause depth, so SC Resources' own automations
   * treat it as a consequence, and an operation id unique to this
   * occurrence, so a delivery of the same occurrence changes nothing twice.
   * With `requireMax`, a resource without a maximum, or one the actor does
   * not have, is left alone. SC Resources decides it again as it writes, for a
   * maximum removed while the change waited; the check here covers versions
   * that ignore the option.
   */
  static async changeResource(actor, { resourceId, operation, amount, operationId, depth, requireMax = false }) {
    const api = ScResourcesBridge.api();
    if (!api) return { ok: false, skipped: ScResourcesBridge.SKIP_INACTIVE };
    if (typeof api[operation] !== "function") return { ok: false, skipped: ScResourcesBridge.SKIP_API_MISSING };
    const skipped = requireMax ? ScResourcesBridge.maximumSkipReason(actor, resourceId, api) : null;
    if (skipped) return { ok: false, skipped };
    const result = await api[operation](actor, resourceId, amount, {
      cause: { depth },
      reason: ScResourcesBridge.REASON,
      operationId,
      ...(requireMax ? { requireMax } : {})
    });
    if (requireMax && result?.ok === false && ScResourcesBridge.#NO_MAX_REASONS.has(result.reason)) return { ok: false, skipped: ScResourcesBridge.SKIP_NO_MAX };
    return { ok: result?.ok !== false, result };
  }

  /**
   * The options fragment that marks a write as a consequence for SC
   * Resources (`ConsequenceDepth.of`), only while it is active: `{}` otherwise.
   */
  static causeOptions(depth) {
    return ScResourcesBridge.isActive() ? { [ScResourcesBridge.MODULE_ID]: { cause: { depth } } } : {};
  }

  /** The cause depth a write carries from SC Resources, or 0. O(1). */
  static depthOf(options) {
    const depth = Number(options?.[ScResourcesBridge.MODULE_ID]?.cause?.depth);
    return Number.isFinite(depth) && depth > 0 ? depth : 0;
  }

  static #entries(read) {
    try {
      return Array.from(read() ?? [])
        .map((entry) => ({ id: String(entry?.id ?? ""), label: String(entry?.label || entry?.name || entry?.id || "") }))
        .filter((entry) => entry.id);
    } catch (error) {
      console.warn(`[${Constants.MODULE_ID}] SC Resources list could not be read`, error);
      return [];
    }
  }
}
