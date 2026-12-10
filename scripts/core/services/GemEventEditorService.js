import { Constants } from "../Constants.js";
import { ScResourcesBridge } from "../integrations/sc-resources/ScResourcesBridge.js";
import { GemEventCatalog } from "../../domain/gems/events/GemEventCatalog.js";
import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { GemEventDecisionService } from "./GemEventDecisionService.js";
import { GemEventScriptTrust } from "./GemEventScriptTrust.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * The GM's edits to a gem's automations, written to the gem's flags
 * (architecture-cr6.md §11.3). Each action resolves
 * `{ success: true, changed, reason, ... }` or a refusal
 * `{ success: false, changed: false, reason, message? }`. A socketed copy is
 * read-only: extract the gem to edit its automations.
 *
 * Edits are not refused for the problems they leave: a consequence that no
 * longer fits its automation (its event changed, a field half typed) keeps
 * its data and shows its problem, and the runtime skips the automation, as
 * SC Resources keeps fields it does not use. Writes skip the full sheet
 * render; the UI re-renders only the Events pane.
 */
export class GemEventEditorService {
  /**
   * A new options object on every write: Foundry's `Document#update` assigns
   * `operation.parent` and `operation.pack` on the object it receives, so a
   * shared or frozen constant would throw "Cannot add property parent".
   */
  static writeOptions() {
    return { render: false, [Constants.MODULE_ID]: { gemEventsEdit: true } };
  }

  /** A new automation, with no event yet. `{ success, automationId }`. */
  static async addAutomation(item) {
    const automationId = GemConsequenceModel.newId();
    const result = await GemEventEditorService.#edit(item, (config) => {
      if (config.automations.length >= GemEventCatalog.LIMITS.automations) {
        return GemEventEditorService.#refusal("limit", "Refusal.Limit", { max: GemEventCatalog.LIMITS.automations });
      }
      config.automations.push({ id: automationId, event: "", enabled: true, condition: null, limit: "every", consequences: [] });
      return { config };
    });
    return result.success ? { ...result, automationId } : result;
  }

  static async removeAutomation(item, automationId) {
    return GemEventEditorService.#edit(item, (config) => {
      if (!config.automations.some((automation) => automation.id === automationId)) return GemEventEditorService.#missingAutomation();
      config.automations = config.automations.filter((automation) => automation.id !== automationId);
      return { config };
    });
  }

  /**
   * `patch`: `{ event }` (an available catalog event), `{ enabled }`,
   * `{ condition }` (`null` or `{ type }`) or `{ limit }` (hit point events only).
   * Changing the event keeps consequences that no longer fit, with their problem.
   */
  static async setAutomation(item, automationId, patch = {}) {
    return GemEventEditorService.#edit(item, (config) => {
      const automation = config.automations.find((entry) => entry.id === automationId);
      if (!automation) return GemEventEditorService.#missingAutomation();
      const data = patch && typeof patch === "object" ? patch : {};
      if (Object.hasOwn(data, "event")) {
        if (!GemEventCatalog.isAvailable(data.event)) return GemEventEditorService.#refusal("invalid-automation", "Refusal.InvalidConsequence");
        automation.event = data.event;
      }
      if (Object.hasOwn(data, "enabled")) automation.enabled = Boolean(data.enabled);
      if (Object.hasOwn(data, "condition")) {
        automation.condition = data.condition ? { type: String(data.condition.type ?? "") } : null;
      }
      if (Object.hasOwn(data, "limit")) {
        if (!GemEventCatalog.isHitPoints(automation.event) || !GemEventSchema.LIMITS.includes(data.limit)) {
          return GemEventEditorService.#refusal("invalid-automation", "Refusal.InvalidConsequence");
        }
        automation.limit = data.limit;
      }
      return { config };
    });
  }

  /** Moves an automation to `toIndex`: the list order is the run order for one event. */
  static async moveAutomation(item, automationId, toIndex) {
    return GemEventEditorService.#edit(item, (config) => {
      const moved = GemEventEditorService.#move(config.automations, automationId, toIndex);
      if (!moved) return GemEventEditorService.#missingAutomation();
      config.automations = moved;
      return { config };
    });
  }

  /**
   * A new consequence of `type`, with its defaults, when the automation's
   * menu offers it. An effect added to an Extracted automation goes on the
   * actor (§18): there is no socket to hold it. `{ success, consequenceId }`.
   */
  static async addConsequence(item, automationId, type) {
    const consequenceId = GemConsequenceModel.newId();
    const result = await GemEventEditorService.#edit(item, (config) => {
      const automation = config.automations.find((entry) => entry.id === automationId);
      if (!automation) return GemEventEditorService.#missingAutomation();
      if (automation.consequences.length >= GemEventCatalog.LIMITS.consequences) {
        return GemEventEditorService.#refusal("limit", "Refusal.Limit", { max: GemEventCatalog.LIMITS.consequences });
      }
      const entry = GemEventCatalog.consequenceTypes(automation, config, ScResourcesBridge.capabilities())
        .find((candidate) => candidate.type === type);
      if (!entry) return GemEventEditorService.#refusal("invalid-consequence", "Refusal.InvalidConsequence");
      if (!entry.available) return GemEventEditorService.#refusal(entry.reason, "Refusal.InvalidConsequence");
      automation.consequences.push(GemEventEditorService.#defaults(type, consequenceId, automation));
      return { config };
    });
    return result.success ? { ...result, consequenceId } : result;
  }

  /**
   * Changes fields of a consequence; `id` and `type` stay. An inline effect
   * that is not plain JSON data within the limits is refused (`effect: null`
   * clears it). A GM saving a script of its own approves it, as SC
   * Resources' editor does; then the result says whether it may run
   * (`scriptApproved`).
   */
  static async updateConsequence(item, automationId, consequenceId, patch = {}) {
    const data = patch && typeof patch === "object" ? patch : {};
    if (data.effect !== undefined && data.effect !== null && !GemConsequenceModel.inlineEffect(data.effect)) {
      return GemEventEditorService.#refusal("effect-invalid", "Refusal.InvalidConsequence").refusal;
    }
    let script = null;
    const result = await GemEventEditorService.#edit(item, (config) => {
      const automation = config.automations.find((entry) => entry.id === automationId);
      if (!automation) return GemEventEditorService.#missingAutomation();
      const index = automation.consequences.findIndex((entry) => entry.id === consequenceId);
      if (index < 0) return GemEventEditorService.#missingConsequence();
      const current = automation.consequences[index];
      const { id: _id, type: _type, ...fields } = data;
      automation.consequences[index] = { ...current, ...fields, id: current.id, type: current.type };
      if (current.type === GemConsequenceModel.MACRO && typeof fields.script === "string") script = fields.script.trim();
      return { config };
    });
    if (!result.success || script === null) return result;
    return { ...result, scriptApproved: await GemEventEditorService.#approve(script) };
  }

  static async removeConsequence(item, automationId, consequenceId) {
    return GemEventEditorService.#edit(item, (config) => {
      const automation = config.automations.find((entry) => entry.id === automationId);
      if (!automation) return GemEventEditorService.#missingAutomation();
      if (!automation.consequences.some((entry) => entry.id === consequenceId)) return GemEventEditorService.#missingConsequence();
      automation.consequences = automation.consequences.filter((entry) => entry.id !== consequenceId);
      return { config };
    });
  }

  /** Moving a consequence may leave others with problems; the pane shows them. */
  static async moveConsequence(item, automationId, consequenceId, toIndex) {
    return GemEventEditorService.#edit(item, (config) => {
      const automation = config.automations.find((entry) => entry.id === automationId);
      if (!automation) return GemEventEditorService.#missingAutomation();
      const moved = GemEventEditorService.#move(automation.consequences, consequenceId, toIndex);
      if (!moved) return GemEventEditorService.#missingConsequence();
      automation.consequences = moved;
      return { config };
    });
  }

  /** A GM approves a macro's own script in the world's list of approvals. Writes nothing to the gem. */
  static async approveScript(item, automationId, consequenceId) {
    const allowed = GemEventEditorService.#editable(item);
    if (allowed) return allowed;
    const automation = GemEventSchema.automation(GemEventSchema.read(item), automationId);
    if (!automation) return GemEventEditorService.#missingAutomation().refusal;
    const consequence = automation.consequences.find((entry) => entry.id === consequenceId);
    if (!consequence) return GemEventEditorService.#missingConsequence().refusal;
    if (consequence.type !== GemConsequenceModel.MACRO || !consequence.script) {
      return GemEventEditorService.#refusal("invalid-consequence", "Refusal.InvalidConsequence").refusal;
    }
    if (GemEventScriptTrust.mode() === "off") return GemEventEditorService.#refusal("script-disabled", "Refusal.ScriptNotApproved").refusal;
    if (!(await GemEventEditorService.#approve(consequence.script))) {
      return GemEventEditorService.#refusal("script-not-approved", "Refusal.ScriptNotApproved").refusal;
    }
    return { success: true, changed: false, reason: "script-approved" };
  }

  /**
   * Undoes a loose gem's permanent choice, a GM's action on the gem's sheet
   * (GemEventDecisionService has the rest): never on a socketed copy, whose
   * socket has "Ask again".
   */
  static async undoDecision(item) {
    const refused = GemEventEditorService.#editable(item);
    if (refused) return refused;
    return GemEventDecisionService.undo(item);
  }

  /** `change(config)` returns `{ config }` with the edited copy, or `{ refusal }`. */
  static async #edit(item, change) {
    const refused = GemEventEditorService.#editable(item);
    if (refused) return refused;
    const before = GemEventSchema.read(item);
    const config = foundry.utils.deepClone(before);
    const outcome = change(config);
    if (outcome.refusal) return outcome.refusal;
    const next = GemEventSchema.normalize(outcome.config);
    if (JSON.stringify(next) === JSON.stringify(before)) {
      return { success: true, changed: false, reason: "unchanged" };
    }
    await item.update({ [`flags.${Constants.MODULE_ID}.${GemEventSchema.FLAG}`]: next }, GemEventEditorService.writeOptions());
    return { success: true, changed: true, reason: "gem-events-updated" };
  }

  /** A refusal when `item` cannot be edited here, else null: a GM, on a gem that is not a socketed copy. */
  static #editable(item) {
    if (!game.user?.isGM) return GemEventEditorService.#refusal("permission-denied", "Refusal.PermissionDenied").refusal;
    if (item?.[Constants.PROP_SOCKET_SOURCE]) return GemEventEditorService.#refusal("socketed-copy", "Refusal.SocketedCopy").refusal;
    if (typeof item?.update !== "function") return GemEventEditorService.#refusal("invalid-consequence").refusal;
    return null;
  }

  static #defaults(type, id, automation) {
    switch (type) {
      case GemConsequenceModel.GRANT:
        return { id, type, question: "", options: [], count: 1, mode: GemConsequenceModel.MODE_PLAYER, permanence: GemConsequenceModel.PERMANENCE_UNTIL_EXTRACTED };
      case GemConsequenceModel.TEMP_GRANT:
        return { id, type, question: "", options: [], count: 1, mode: GemConsequenceModel.MODE_PLAYER, duration: { type: "untilShortRest" } };
      case GemConsequenceModel.EFFECT:
        return {
          id,
          type,
          effect: null,
          target: automation.event === GemEventSchema.EVENT_EXTRACTED ? GemConsequenceModel.TARGET_ACTOR : GemConsequenceModel.TARGET_GEM
        };
      case GemConsequenceModel.MESSAGE:
        return { id, type, value: "", visibility: GemConsequenceModel.VISIBILITY_EVERYONE };
      case GemConsequenceModel.ACTIVITY:
        return { id, type, value: "", consume: true };
      case GemConsequenceModel.RESOURCE:
        return { id, type, resourceId: "", operation: ScResourcesBridge.capabilities().resourceOps[0] ?? "add", value: "" };
      default:
        return { id, type };
    }
  }

  /** Approves `script` where the world's mode asks for approvals; resolves to whether it may run now. */
  static async #approve(script) {
    const mode = GemEventScriptTrust.mode();
    if (!script || mode !== "approved") return Boolean(script) && mode === "all";
    try {
      return await GemEventScriptTrust.approve(script);
    } catch (error) {
      console.warn(`[${Constants.MODULE_ID}] gem script not approved`, error);
      return false;
    }
  }

  /** `list` with the entry `id` moved to `toIndex`, or null when it is not there. */
  static #move(list, id, toIndex) {
    const next = [...list];
    const from = next.findIndex((entry) => entry.id === id);
    if (from < 0) return null;
    const destination = Math.max(0, Math.min(next.length - 1, Math.trunc(Number(toIndex)) || 0));
    const [entry] = next.splice(from, 1);
    next.splice(destination, 0, entry);
    return next;
  }

  static #missingAutomation() {
    return GemEventEditorService.#refusal("automation-missing", "Refusal.AutomationMissing");
  }

  static #missingConsequence() {
    return GemEventEditorService.#refusal("consequence-missing", "Refusal.ConsequenceMissing");
  }

  static #refusal(reason, messageKey = null, data = {}) {
    return {
      refusal: {
        success: false,
        changed: false,
        reason,
        ...(messageKey ? { message: runtimeLabel(messageKey, data) } : {}),
        ...data
      }
    };
  }
}
