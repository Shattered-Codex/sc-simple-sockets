import { ItemResolver } from "../ItemResolver.js";
import { SocketStore } from "../SocketStore.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { drawKeys, eligibility, selectionStep, UNAVAILABLE_TEMPORARY, withReserve } from "../../domain/gems/events/gemEventGrants.js";
import { isInstanceHiddenFor } from "../../domain/gems/events/gemEventText.js";
import { GemEventPromptService } from "./GemEventPromptService.js";
import { SocketService } from "./SocketService.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * A new pick for the grant of a socketed gem: "Ask again" by the GM
 * (architecture.md §13.7) and a rest's swap (§14.3), both written as a diff
 * by `SocketService.commitGemGrants` (§15.2). N is kept (§16.1).
 */
export class GemEventInstanceService {
  static REASON_UNAVAILABLE = "grant-unavailable";
  static REASON_NO_GRANT = "no-grant";

  /**
   * @param {{ hostUuid: string, slotIndex: number, gemInstanceId: string }} socketRef
   * @returns {Promise<object>} `{ success, changed, reason, message? }`
   */
  static async askAgain({ hostUuid, slotIndex, gemInstanceId } = {}) {
    if (!game.user?.isGM) {
      return GemEventInstanceService.#refuse("permission-denied", runtimeLabel("Refusal.PermissionDenied"));
    }
    const hostItem = typeof hostUuid === "string" && hostUuid ? await fromUuid(hostUuid).catch(() => null) : null;
    const slot = hostItem ? SocketStore.peekSlots(hostItem)[slotIndex] : null;
    if (!slot?._gemData || !gemInstanceId || slot._gemInstanceId !== gemInstanceId) {
      return GemEventInstanceService.#refuse("slot-changed", runtimeLabel("Refusal.SlotChanged"));
    }

    const pick = await GemEventInstanceService.newSelection({ hostItem, slotIndex, slot, mode: "askAgain" });
    if (pick.status === "none") {
      return GemEventInstanceService.#refuse(GemEventInstanceService.REASON_NO_GRANT);
    }
    if (pick.status === "unavailable") {
      const message = runtimeLabel("Refusal.GrantUnavailable", { item: hostItem.name });
      ui.notifications?.warn?.(message);
      return GemEventInstanceService.#refuse(GemEventInstanceService.REASON_UNAVAILABLE, message);
    }
    if (pick.status !== "picked") {
      const timedOut = pick.status === "timeout";
      ui.notifications?.info?.(runtimeLabel(timedOut ? "Toast.AskAgainTimeout" : "Toast.AskAgainCancelled", { user: pick.user?.name ?? "" }));
      return GemEventInstanceService.#refuse(timedOut ? "gem-event-timeout" : "gem-event-cancelled");
    }
    if (pick.same) {
      return { success: true, changed: false, reason: "unchanged" };
    }
    const result = await SocketService.commitGemGrants(hostItem, slotIndex, {
      gemInstanceId,
      expectedKeys: pick.current,
      keys: pick.keys,
      userId: pick.userId,
      rolled: pick.rolled
    });
    if (!result.success && result.reason === "slot-changed") {
      ui.notifications?.warn?.(runtimeLabel("Refusal.SlotChanged"));
    }
    return result;
  }

  /**
   * A new pick for the grant socketed in `slot`, without writing anything:
   * the Inserted grant step, or a decided gem's pool (with its reserve).
   * All the options when N covers them, a draw in random mode, else the
   * owner's prompt with the current pick checked ("Keep" is the default).
   * @param {{ hostItem, slotIndex, slot, mode: "askAgain"|"rest", subEvent? }} request
   *   `subEvent`: the catalog id of the sub-event asking (a rest), for the prompt's title.
   * @returns {Promise<
   *   { status: "picked", keys, current, same, userId, rolled }
   *   | { status: "none"|"unavailable", current? }
   *   | { status: "cancelled"|"timeout"|"failed", user? }>}
   *   `same`: the pick is the current one (kept), so there is nothing to write.
   */
  static async newSelection({ hostItem, slotIndex, slot, mode, subEvent = null }) {
    const state = GemEventSchema.normalizeInstanceState(slot?._gemEvents);
    const grant = state?.inserted?.grant ?? null;
    const source = ItemResolver.expandSnapshot(slot?._gemData ?? null);
    const fixed = GemEventSchema.readFixed(source);
    const step = source ? selectionStep(GemEventSchema.read(source), fixed) : null;
    if (!step || (!grant && !fixed)) return { status: "none" };

    const current = grant?.keys ?? [];
    // A ref granted for a while by a temporary grant is not offered (§18.4).
    const exclude = (state?.temporary ?? []).flatMap((entry) => entry.refs.map((ref) => ({ ref, reason: UNAVAILABLE_TEMPORARY })));
    const checked = eligibility(withReserve(source), hostItem, step, { exclude });
    const eligible = checked.filter((entry) => entry.eligible);
    if (eligible.length < step.count) return { status: "unavailable", current };

    let keys;
    let userId = null;
    let rolled = false;
    let kept = false;
    if (step.count === step.options.length) {
      keys = eligible.map((entry) => entry.key);
    } else if (step.mode === GemEventSchema.MODE_RANDOM) {
      keys = drawKeys(eligible.map((entry) => entry.key), step.count);
      rolled = true;
    } else {
      const answer = await GemEventPromptService.requestSelection({
        hostItem,
        slotIndex,
        gemRef: { instanceId: slot._gemInstanceId },
        event: GemEventSchema.EVENT_INSERTED,
        step,
        count: step.count,
        unavailable: Object.fromEntries(checked.filter((entry) => !entry.eligible).map((entry) => [entry.key, entry.reason])),
        mode,
        current,
        subEvent,
        gemName: GemEventInstanceService.#gemName(hostItem, slot)
      });
      if (answer.status !== "answered") return answer;
      keys = answer.keys;
      userId = answer.userId ?? null;
      kept = answer.kept === true;
    }
    const same = kept || (keys.length === current.length && keys.every((key) => current.includes(key)));
    return { status: "picked", keys: same ? current : keys, current, same, userId, rolled };
  }

  /** The gem's name for the asker's toasts, unless the socket hides it from them. */
  static #gemName(hostItem, slot) {
    return isInstanceHiddenFor(hostItem, slot, game.user) ? "" : (ItemResolver.getSlotGemMeta(slot).name ?? "");
  }

  static #refuse(reason, message = undefined) {
    return { success: false, changed: false, reason, ...(message ? { message } : {}) };
  }
}
