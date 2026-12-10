import { Constants } from "../Constants.js";
import { Compatibility } from "../support/Compatibility.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { reserveToRestore } from "../../domain/gems/events/gemEventGrants.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * Undoes a loose gem's permanent grant choice (§16.2): its reserve goes back
 * on the gem and the decision is cleared, so the next socketing asks again.
 * The caller decides who may: the GM's "Undo choice" on the gem's sheet
 * (GemEventEditorService) or the owner's Gem Reset activity (SC More
 * Activities). A socketed copy is never undone: its socket has "Ask again".
 * Resolves `{ success: true, changed: true, reason }` or a refusal
 * `{ success: false, changed: false, reason, message }`.
 */
export class GemEventDecisionService {
  /** Whether `item` is a loose gem with a permanent choice to undo. */
  static isUndoable(item) {
    if (!item || item[Constants.PROP_SOCKET_SOURCE]) return false;
    return Boolean(GemEventSchema.readFixed(GemEventDecisionService.#source(item)));
  }

  /**
   * One update: Foundry creates the restored effects from the parent update,
   * keeping their ids, and the sheet renders in full (its documents change).
   */
  static async undo(item) {
    if (item?.[Constants.PROP_SOCKET_SOURCE]) return GemEventDecisionService.#refusal("socketed-copy", "Refusal.SocketedCopy");
    const source = GemEventDecisionService.#source(item);
    if (!GemEventSchema.readFixed(source)) return GemEventDecisionService.#refusal("not-decided", "Refusal.NotDecided");
    const { effects, activities } = reserveToRestore(source);
    const update = {};
    if (effects.length) update.effects = effects;
    for (const [id, activity] of Object.entries(activities)) update[`system.activities.${id}`] = activity;
    Compatibility.addDeletion(update, `flags.${Constants.MODULE_ID}.${GemEventSchema.FIXED_FLAG}`);
    // A hook that cancels the save resolves without a document: nothing changed.
    if (!await item.update(update)) return GemEventDecisionService.#refusal("not-saved", "Refusal.NotSaved");
    return { success: true, changed: true, reason: "decision-undone" };
  }

  static #source(item) {
    return item?._source ?? item?.toObject?.() ?? {};
  }

  static #refusal(reason, messageKey) {
    return { success: false, changed: false, reason, message: runtimeLabel(messageKey) };
  }
}
