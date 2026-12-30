import { Constants } from "../Constants.js";
import { SocketStore } from "../SocketStore.js";
import { EffectService } from "./EffectService.js";
import { ActivityTransferService } from "./ActivityTransferService.js";
import { InventoryService } from "./InventoryService.js";
import { ItemResolver } from "../ItemResolver.js";
import { SocketSlot } from "../model/SocketSlot.js";
import { ModuleSettings } from "../settings/ModuleSettings.js";
import { SocketLimitService } from "./SocketLimitService.js";
import { SocketSlotConfigService } from "./SocketSlotConfigService.js";
import { ItemSheetSync } from "../support/ItemSheetSync.js";
import { DebugTrace } from "../support/DebugTrace.js";
import { HostItemUpdateService } from "../support/HostItemUpdateService.js";
import { HostOperationQueue } from "../support/HostOperationQueue.js";
import { GemRemovalCheckService } from "./GemRemovalCheckService.js";
import { GemInsertionCheckService } from "./GemInsertionCheckService.js";
import { GemBreakService } from "../../domain/gems/GemBreakService.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { GemEventPlanner } from "./GemEventPlanner.js";
import { GemEventChatService } from "./GemEventChatService.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";
import { GemEventPromptService } from "./GemEventPromptService.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { eligibility, refKey, refName, selectionStep, withReserve } from "../../domain/gems/events/gemEventGrants.js";
import { restCounts, restGeneration } from "../../domain/gems/events/gemEventRests.js";
import { GemEventIndex } from "./GemEventIndex.js";
import { GemAutomationRunner } from "./GemAutomationRunner.js";
import { Compatibility } from "../support/Compatibility.js";

export class SocketService {
  static REMOVE_GEM_MODE_DEFAULT = "default";
  static REMOVE_GEM_MODE_KEEP = "keep";
  static REMOVE_GEM_MODE_DELETE = "delete";

  /** Slots with a removal check in flight, as `<host uuid>:<slot index>`. */
  static #GM_SLOT_CONFIG_KEYS = Object.freeze([
    "hidden",
    "removalCheckType", "removalCheckDc", "removalCheckDcMode", "removalCheckRarityDcs", "removalCheckFailure",
    "insertionCheckType", "insertionCheckDc", "insertionCheckDcMode", "insertionCheckRarityDcs", "insertionCheckFailure"
  ]);
  static #pendingRemovalChecks = new Set();
  /** Slots with an insertion check in flight, keyed the same way. */
  static #pendingInsertionChecks = new Set();
  /** Sockets with a gem event choice open, `${hostUuid}:${slotIndex}`. */
  static #pendingGemEventPlans = new Set();
  /**
   * Carries a gem event plan from planning into the queued insertion. A
   * private symbol: callers of the public API cannot hand in a plan.
   */
  static #GEM_EVENT_PLAN = Symbol("gemEventPlan");
  /** Internal: the queued insertion found events nobody planned (a gem resolved only in the queue). */
  static #GEM_EVENT_PLAN_REQUIRED = "gem-event-plan-required";
  /** Internal: a hook cancelled the final socket write of an operation with gem events. */
  static #SOCKET_WRITE_CANCELLED = Object.freeze({ reason: "socket-write-cancelled" });
  /** Internal: a grant the plan expects was not created on the host (architecture.md §15.3). */
  static #GRANT_NOT_APPLIED = Object.freeze({ reason: "grant-not-applied" });

  static async addGem(hostItem, idx, source, options = {}) {
    // Gem events plan the insertion first: a choice may be asked, and a
    // cancelled choice leaves everything as it was. Like the insertion
    // check, this happens before the operation is queued. The check is
    // synchronous so gems without events are queued exactly as before.
    // true: plan first; false: no gem events, nothing more to ask; null: the
    // gem is only resolved in the queue, which may still ask for a plan.
    const gemEvents = options?.[SocketService.#GEM_EVENT_PLAN]
      ? false
      : SocketService.#gemEventsOf(SocketService.#resolveHostItem(hostItem), idx, source);
    if (gemEvents === true) {
      const result = await SocketService.#addGemWithGemEvents(hostItem, idx, source, options);
      if (result) {
        return result;
      }
    }

    // Without an insertion check the operation is queued right away, in the
    // order it was asked for.
    if (
      options?.insertionCheck !== true
      || options?.skipInsertionCheck === true
      || !GemInsertionCheckService.applies({ hostItem: SocketService.#resolveHostItem(hostItem) })
    ) {
      // A gem known here to have no events takes the traditional path as it is.
      const knownPlain = gemEvents === false;
      const queued = SocketService.#enqueueHostOperation(
        hostItem,
        (currentHostItem) => SocketService.#addGem(currentHostItem, idx, source, options, { knownPlain })
      );
      return knownPlain ? queued : SocketService.#planIfRequired(queued, hostItem, idx, source, options);
    }

    // Like the removal check, the insertion check may open a roll dialog, so
    // it runs before the operation is queued.
    const check = await SocketService.#runInsertionCheck(hostItem, idx, source, options);
    if (check.result) {
      return check.result;
    }
    if (check.gemEvents) {
      return await SocketService.#addGemWithGemEvents(hostItem, check.gemEvents.idx, check.gemEvents.gemItem, options)
        ?? SocketService.#buildResult({ success: false, changed: false, reason: "slot-changed" });
    }

    try {
      // The check resolved the gem and found no events: the traditional path, as above.
      return await SocketService.#enqueueHostOperation(
        hostItem,
        (currentHostItem) => SocketService.#addGem(currentHostItem, check.idx ?? idx, check.source ?? source, options, { knownPlain: true })
      );
    } finally {
      check.release?.();
    }
  }

  /**
   * Commits an automation's or "Ask again"'s picks for the gem socketed at
   * `idx`, in one verified write (architecture.md §15.2, §17.3, §18.4):
   * - `keys`: a new pick for the Inserted grant, by a diff. The copies of the
   *   refs leaving are removed, those entering created, and every other copy
   *   is left as it is (same ids, `disabled`, spent uses). A decided gem is
   *   projected again; only the GM's "Ask again" may change a decision, never
   *   a rest or another sub-event (§15.1, §14.3).
   * - `temporary = { tempId, stepId, automationId, keys, expires }`: a temporary
   *   grant, its copies marked with `tempId`, never a ref the socket already
   *   holds. One that lasts rounds needs its combat, before the round it ends.
   * In the host's queue the slot must still hold `gemInstanceId` with the
   * grant `expectedKeys`, and each pick is checked again on the host.
   * @param {object} change  `{ gemInstanceId, expectedKeys, keys?, userId?, rolled?, rest?, temporary?, automationId? }`;
   *   `rest = { event, automationId }` records a new grant pick as that rest's result;
   *   `automationId` records what this commit did as that automation's last result (the card's "Last").
   * @returns {Promise<object>} The usual result; `data.keys`, `data.names`
   *   (the grant now) and `data.temporaryNames` on success.
   */
  static async commitGemGrants(hostItem, idx, change, options = {}) {
    const current = ItemSheetSync.resolve(hostItem, { requireExistingEmbedded: true });
    if (!current) return SocketService.#buildResult({ success: false, changed: false, reason: "slot-changed" });
    if (!GemEventPromptService.canRequest(current, game.user)) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "permission-denied" });
    }
    return HostOperationQueue.enqueue(current, () => (
      SocketService.#commitGemGrants(ItemSheetSync.resolve(current, { requireExistingEmbedded: true }), idx, change ?? {}, options)
    ));
  }

  /**
   * An Inserted automation's temporary grant pick that ended without being
   * written (cancelled, refused, nothing to grant): it is no longer pending.
   * In the host's queue; writes only when the slot still records it.
   */
  static async clearPendingTemporary(hostItem, gemInstanceId, automationId, options = {}) {
    return SocketService.#enqueueHostOperation(hostItem, async (currentHostItem) => {
      const slots = foundry.utils.deepClone(SocketStore.peekSlots(currentHostItem));
      const idx = SocketService.#slotOfInstance(slots, gemInstanceId, -1);
      const state = idx < 0 ? null : GemEventSchema.normalizeInstanceState(slots[idx]._gemEvents);
      if (!state?.pendingTemporary?.some((entry) => entry.automationId === automationId)) return false;
      const pending = state.pendingTemporary.filter((entry) => entry.automationId !== automationId);
      const nextState = { ...state };
      if (pending.length) nextState.pendingTemporary = pending;
      else delete nextState.pendingTemporary;
      slots[idx] = { ...slots[idx], _gemEvents: nextState };
      await HostItemUpdateService.update(currentHostItem, {
        [`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`]: slots,
        ...GemEventIndex.itemFlagUpdate(currentHostItem, slots)
      }, SocketService.#gemEventWriteOptions({ ...options, render: false }));
      return true;
    });
  }

  /**
   * Ends temporary grants of one host (§17.3, §18.3): `targets` =
   * `[{ slotIndex, gemInstanceId, tempIds }]`. In the host's queue, for the
   * slots that still hold their instance: the marked copies go (their spent
   * uses back to the socket's copy, #63) and the grants leave the state, in
   * one effect deletion and one item update for all the slots. Verified,
   * rolled back otherwise.
   * @returns {Promise<object>} `data.expired = [{ slotIndex, gemInstanceId, names, gemName }]`.
   */
  static async expireTemporaryGrants(hostItem, targets, options = {}) {
    if (!GemEventPromptService.canRequest(SocketService.#resolveHostItem(hostItem), game.user)) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "permission-denied", expired: [] });
    }
    return SocketService.#enqueueHostOperation(hostItem, (currentHostItem) => (
      SocketService.#expireTemporaryGrants(currentHostItem, Array.isArray(targets) ? targets : [], options)
    ));
  }

  /**
   * In the host's queue, whether socket `idx` still holds `gemInstanceId`
   * with the grant `keys`. Writes nothing: a kept rest pick is confirmed
   * this way before its message is posted (architecture.md §15.5).
   */
  static async confirmGemGrant(hostItem, idx, gemInstanceId, keys = []) {
    return SocketService.#enqueueHostOperation(hostItem, (currentHostItem) => {
      const slot = SocketStore.peekSlots(currentHostItem)[idx];
      const stored = GemEventSchema.normalizeInstanceState(slot?._gemEvents)?.inserted?.grant?.keys ?? [];
      return Boolean(gemInstanceId) && slot?._gemInstanceId === gemInstanceId
        && stored.length === keys.length && stored.every((key) => keys.includes(key));
    });
  }

  static async removeGem(hostItem, idx, options = {}) {
    // The check may open a roll dialog, so it runs before the operation is
    // queued: a pending dialog must not hold up other writes to the host item.
    const check = await SocketService.#runRemovalCheck(hostItem, idx, options);
    if (check.result) {
      return check.result;
    }

    try {
      const result = await SocketService.#enqueueHostOperation(
        hostItem,
        (currentHostItem) => SocketService.#removeGem(currentHostItem, idx, options, check.removal)
      );
      return await SocketService.#publishRemovalGemEvents(result, options);
    } finally {
      check.release?.();
    }
  }

  static async removeSlotWithContents(hostItem, idx, options = {}) {
    const check = await SocketService.#runRemovalCheck(hostItem, idx, options, [
      ModuleSettings.SOCKET_ACTION_REMOVE_SLOT,
      ModuleSettings.SOCKET_ACTION_REMOVE_GEM
    ]);
    if (check.result) {
      return check.result;
    }
    // Filled only once the whole removal is through, so a rolled back
    // removal never runs an Extracted automation.
    const gemEvents = { extractions: [] };
    try {
      const result = await SocketService.#enqueueHostOperation(
        hostItem,
        (currentHostItem) => SocketService.#removeSlotWithContents(currentHostItem, idx, options, check.removal, gemEvents)
      );
      for (const extraction of gemEvents.extractions) await GemAutomationRunner.runExtracted(extraction);
      return result;
    } finally {
      check.release?.();
    }
  }

  static async addSlot(hostItem, options = {}) {
    return SocketService.#enqueueHostOperation(
      hostItem,
      (currentHostItem) => SocketService.#addSlot(currentHostItem, options)
    );
  }

  static async removeSlot(hostItem, idx, options = {}) {
    return SocketService.#enqueueHostOperation(
      hostItem,
      (currentHostItem) => SocketService.#removeSlot(currentHostItem, idx, options)
    );
  }

  static async mutateSockets(hostItem, operation, options = {}) {
    return SocketService.#enqueueHostOperation(
      hostItem,
      async (currentHostItem) => {
        if (!SocketService.#canUseSocketsOnHost(currentHostItem)) {
          return SocketService.#warnAndReturnResult(
            "warn",
            "host-not-socketable",
            Constants.localize(
              "SCSockets.Notifications.HostNotSocketable",
              "This item type cannot receive sockets."
            )
          );
        }

        // `options.permission` names the socket action the operation amounts to.
        const action = options?.permission ?? ModuleSettings.SOCKET_ACTION_ADD_GEM;
        if (!SocketService.#canMutateSockets(options, action)) {
          return SocketService.#warnAndReturnResult(
            "warn",
            "permission-denied",
            Constants.localize(
              "SCSockets.Notifications.EditPermissionDenied",
              "You do not have permission to modify sockets on this item."
            )
          );
        }

        return operation(SocketService.#resolveHostItem(currentHostItem));
      }
    );
  }

  static getSlots(hostItem) {
    return SocketStore.peekSlots(SocketService.#resolveHostItem(hostItem));
  }

  static async updateSlotConfig(hostItem, idx, config, options = {}) {
    return SocketService.#enqueueHostOperation(
      hostItem,
      (currentHostItem) => SocketService.#updateSlotConfig(currentHostItem, idx, config, options)
    );
  }

  /**
   * Everything that can refuse a gem before anything is written: the host,
   * the permissions, the slot, the gem and the slot's condition.
   * Returns `{ result }` with the refusal, or `{ idx, gemItem, slots }`.
   */
  static async #validateAddGem(hostItem, idx, source, options = {}) {
    const invalid = (result) => ({ result });

    if (!SocketService.#canUseSocketsOnHost(hostItem)) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "host-not-socketable",
        Constants.localize(
          "SCSockets.Notifications.HostNotSocketable",
          "This item type cannot receive sockets."
        )
      ));
    }

    if (!SocketService.#canMutateSockets(options, ModuleSettings.SOCKET_ACTION_ADD_GEM)) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "permission-denied",
        Constants.localize(
          "SCSockets.Notifications.EditPermissionDenied",
          "You do not have permission to modify sockets on this item."
        )
      ));
    }

    const slots = SocketStore.getSlots(hostItem);

    if (idx == null) {
      idx = slots.findIndex((slot) => !slot?.gem && !slot?._gemData);
      if (idx < 0) {
        return invalid(SocketService.#buildResult({
          success: false,
          changed: false,
          reason: "no-available-slot"
        }));
      }
    }

    if (!Number.isInteger(idx) || idx < 0 || idx >= slots.length) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "invalid-slot-index",
        Constants.localize("SCSockets.Notifications.InvalidSocketIndex", "Invalid socket index.")
      ));
    }

    let gemItem = null;
    if (typeof source === "string") {
      try {
        gemItem = await fromUuid(source);
      } catch (error) {
        if (Constants.isDebugEnabled()) {
          console.debug(`[${Constants.MODULE_ID}] Could not resolve gem UUID "${source}":`, error);
        }
      }
    } else if (source?.documentName === "Item") {
      gemItem = source;
    } else {
      gemItem = await ItemResolver.resolveDraggedItem(source);
    }

    if (!gemItem) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "cannot-resolve-item",
        Constants.localize("SCSockets.Notifications.CannotResolveItem", "Cannot resolve dropped item.")
      ));
    }

    if (!ItemResolver.isGem(gemItem)) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "not-a-gem",
        Constants.localize(
          "SCSockets.Notifications.OnlyGems",
          "Only socket-compatible items can be inserted."
        )
      ));
    }

    if (GemBreakService.isBroken(gemItem)) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "gem-broken",
        Constants.localize(
          "SCSockets.Notifications.GemBroken",
          "This gem is broken and must be repaired before it can be socketed."
        )
      ));
    }

    if (!SocketService.#gemMatchesHostType(gemItem, hostItem)) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "gem-incompatible",
        Constants.localize(
          "SCSockets.Notifications.GemIncompatible",
          "That item is not compatible with this socket."
        )
      ));
    }

    const conditionResult = await SocketSlotConfigService.evaluateCondition({
      hostItem,
      slot: slots[idx],
      slotIndex: idx,
      gemItem,
      source
    });
    if (!conditionResult.allowed) {
      const key = conditionResult.error
        ? "SCSockets.Notifications.SocketConditionError"
        : "SCSockets.Notifications.SocketConditionFailed";
      const fallback = conditionResult.error
        ? "This socket condition could not be evaluated."
        : "That gem does not meet this socket's requirements.";
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        conditionResult.error ? "socket-condition-error" : "socket-condition-failed",
        Constants.localize(key, fallback)
      ));
    }

    // Dropping a gem onto a filled socket takes the old gem out, which needs
    // the permission to remove gems as well.
    if (
      (slots[idx]?.gem || slots[idx]?._gemData)
      && !SocketService.#canMutateSockets(options, ModuleSettings.SOCKET_ACTION_REMOVE_GEM)
    ) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "permission-denied",
        Constants.localize(
          "SCSockets.Notifications.RemoveGemPermissionDenied",
          "You do not have permission to remove the gem already in this socket."
        )
      ));
    }

    // Dropping a gem onto a filled socket would swap the old gem out without
    // the removal check, so the old gem has to be removed first.
    if (
      options?.skipRemovalCheck !== true
      && GemRemovalCheckService.plan({ hostItem, slot: slots[idx] }).required
    ) {
      return invalid(SocketService.#warnAndReturnResult(
        "warn",
        "removal-check-required",
        Constants.localize(
          "SCSockets.RemovalCheck.Notifications.ReplaceBlocked",
          "Remove the gem in this socket first: taking it out requires a check."
        )
      ));
    }

    return { result: null, idx, gemItem, slots };
  }

  /**
   * `knownPlain`: the caller resolved the gem without events and will not
   * plan; if it has events by the time the queue runs, they were added
   * meanwhile and the insertion stops (no half-planned socketing).
   */
  static async #addGem(hostItem, idx, source, options = {}, { knownPlain = false } = {}) {
    DebugTrace.log("socket-service.addGem.start", {
      hostItem: DebugTrace.describeItem(hostItem),
      actor: DebugTrace.describeActor(hostItem?.actor ?? hostItem?.parent),
      slotIndex: idx,
      sourceUuid: typeof source === "string" ? source : source?.uuid ?? null,
      options: DebugTrace.describeOptions(options)
    });
    const validated = await SocketService.#validateAddGem(hostItem, idx, source, options);
    if (validated.result) {
      return validated.result;
    }
    const { gemItem, slots } = validated;
    const gemEventPlan = options?.[SocketService.#GEM_EVENT_PLAN] ?? null;
    // The plan was made before the operation was queued: it must still be
    // about this gem and the socket's current contents.
    if (gemEventPlan && !SocketService.#gemEventPlanMatches(gemEventPlan, gemItem, slots, validated.idx)) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "slot-changed" });
    }
    if (gemEventPlan && !GemEventPlanner.planStillHolds(gemEventPlan, gemItem, hostItem)) {
      // The gem's automations were edited, or other Inserted automations hold on the host now
      // (CR-6 §16.4), while the pick was open: nothing of the old plan is applied; a new try plans again.
      if (options?.notify !== false) ui.notifications?.warn?.(runtimeLabel("Toast.Changed"));
      return SocketService.#buildResult({ success: false, changed: false, reason: GemEventPlanner.REASON_CHANGED });
    }
    if (gemEventPlan) {
      // Read from the replaced gem's slot as it is before it goes; run once the whole insertion is through.
      gemEventPlan.extraction = GemEventPlanner.planExtraction({ hostItem, slot: slots[validated.idx] });
    } else if (GemEventPlanner.concernsInsertion(gemItem, slots[validated.idx])) {
      if (knownPlain) {
        if (options?.notify !== false) ui.notifications?.warn?.(runtimeLabel("Toast.Changed"));
        return SocketService.#buildResult({ success: false, changed: false, reason: GemEventPlanner.REASON_CHANGED });
      }
      // Resolved only here (e.g. a compendium gem): plan outside the queue, then retry.
      return SocketService.#buildResult({ success: false, changed: false, reason: SocketService.#GEM_EVENT_PLAN_REQUIRED });
    }
    idx = validated.idx;

    const previousSlot = slots[idx] ?? {};
    const shouldDeleteReplacedGem = SocketService.#shouldDeleteGemOnRemoval(previousSlot);
    const shouldReturnReplacedGem = Boolean(previousSlot?.gem || previousSlot?._gemData) && !shouldDeleteReplacedGem;
    const replacedGemSnapshot = shouldReturnReplacedGem
      ? ActivityTransferService.copySpentUsesToGem(
        hostItem,
        idx,
        ItemResolver.expandSnapshot(previousSlot?._gemData ?? null)
      )
      : null;
    SocketService.#keepGemUnidentified(hostItem, replacedGemSnapshot);

    const noRender = SocketService.#buildInternalUpdateOptions({ render: false }, options);
    DebugTrace.log("socket-service.addGem.noRender", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: idx,
      options: DebugTrace.describeOptions(noRender)
    });

    const hostState = SocketService.#captureHostState(hostItem);
    const incomingGemSnapshot = ItemResolver.snapshotOne(gemItem);
    let consumedIncomingGem = false;
    const incomingSourceActor = gemItem?.actor ?? null;

    try {
      // The gem may have been spent or broken by another operation on the
      // same stack since it was validated; then there is nothing to socket.
      consumedIncomingGem = await InventoryService.consumeOne(gemItem, {}, { requireIntact: true });
      if (gemItem?.actor && !consumedIncomingGem) {
        return SocketService.#warnAndReturnResult(
          "warn",
          "gem-unavailable",
          Constants.localize("SCSockets.Notifications.GemUnavailable", "That gem is no longer available.")
        );
      }

      try {
        await EffectService.removeGemEffects(hostItem, idx, noRender);
      } catch (e) {
        // With gem events the operation must not finish half done: roll back.
        if (gemEventPlan) throw e;
        console.error(`[${Constants.MODULE_ID}] removeGemEffects failed:`, e);
      }
      if (gemEventPlan && SocketService.#slotHasEffects(hostItem, idx)) {
        throw SocketService.#SOCKET_WRITE_CANCELLED;
      }

      await ActivityTransferService.removeForSlot(hostItem, idx, noRender);

      // A permanent decision is recorded in the slot's copy, projected (§16.2);
      // the gem given back on a rollback stays the one that was consumed.
      const slotGemSnapshot = gemEventPlan?.projection
        ? GemEventPlanner.projectSnapshot(incomingGemSnapshot, gemEventPlan.projection, { gemUuid: gemItem?.uuid ?? null })
        : incomingGemSnapshot;
      slots[idx] = SocketSlot.fillFromGem(
        slots[idx],
        gemItem,
        slotGemSnapshot,
        idx,
        gemEventPlan?.state ?? null,
        gemEventPlan?.marker ?? null
      );
      ItemResolver.normalizeSocketSlots(slots);

      const effectIdMap = await EffectService.applyGemEffects(hostItem, idx, gemItem, noRender, gemEventPlan?.effects ?? null);
      await ActivityTransferService.applyFromGem(hostItem, idx, gemItem, {
        ...noRender,
        // Publish the completed state to actor sheets on every client. The
        // effect writes above stay silent, but their bonuses must now appear.
        render: true,
        [Constants.MODULE_ID]: {
          ...(noRender?.[Constants.MODULE_ID] ?? {}),
          [ActivityTransferService.UPDATE_OPTION_SKIP_REMOVE_EXISTING]: true,
          [ActivityTransferService.UPDATE_OPTION_EFFECT_ID_MAP]: effectIdMap,
          [ActivityTransferService.UPDATE_OPTION_ACTIVITY_SELECTION]: gemEventPlan?.activities ?? null,
          [ActivityTransferService.UPDATE_OPTION_EXTRA_UPDATE_DATA]: {
            [`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`]: slots,
            ...(gemEventPlan ? GemEventIndex.itemFlagUpdate(hostItem, slots) : {})
          }
        }
      });

      // With gem events, a write a hook cancelled (no error, nothing stored)
      // must not count as an insertion: undo the rest instead.
      if (gemEventPlan && (!SocketService.#slotHoldsInstance(hostItem, idx, slots[idx]?._gemInstanceId)
        || !GemEventIndex.itemFlagStored(SocketService.#resolveHostItem(hostItem)))) {
        throw SocketService.#SOCKET_WRITE_CANCELLED;
      }
      if (gemEventPlan?.expected?.length && !SocketService.#grantsMaterialized(hostItem, idx, gemEventPlan.expected)) {
        throw SocketService.#GRANT_NOT_APPLIED;
      }
      // The insertion's rest generations, once, right after the write that stored its pending picks,
      // before any other await: a rest before it is kept by the picks, one after it (the old gem's
      // return, the extraction, the whispers) clears their marks and ends their grants.
      if (gemEventPlan) gemEventPlan.rests = restCounts(hostItem?.actor);

      if (shouldReturnReplacedGem) {
        await InventoryService.returnOne(hostItem, replacedGemSnapshot);
      }
      if (gemEventPlan) gemEventPlan.gemInstanceId = slots[idx]?._gemInstanceId ?? null;
    } catch (error) {
      if (gemEventPlan || error === SocketService.#SOCKET_WRITE_CANCELLED || error === SocketService.#GRANT_NOT_APPLIED) {
        // With gem events, the consumed gem goes back to the inventory it came
        // from (captured before it was consumed), which need not be the host's.
        await SocketService.#rollbackHostOperation(hostItem, hostState, noRender);
        if (consumedIncomingGem && incomingSourceActor) {
          await InventoryService.returnOne({ actor: incomingSourceActor }, incomingGemSnapshot);
        }
        if (error === SocketService.#SOCKET_WRITE_CANCELLED || error === SocketService.#GRANT_NOT_APPLIED) {
          return SocketService.#buildResult({ success: false, changed: false, reason: error.reason });
        }
        throw error;
      }
      await SocketService.#rollbackHostOperation(hostItem, hostState, noRender, {
        consumedIncomingGem,
        consumedIncomingSnapshot: incomingGemSnapshot
      });
      throw error;
    }

    DebugTrace.log("socket-service.addGem.done", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: idx
    });
    return SocketService.#buildResult({
      success: true,
      changed: true,
      reason: "gem-added",
      slotIndex: idx
    });
  }

  /**
   * Rolls the optional insertion check, once `addGem` decided it may apply.
   * Only callers acting for a player dropping a gem ask for it
   * (`insertionCheck: true`); activities, macros and other automation decide
   * the outcome themselves.
   * Returns `{ result }` when the gem must not be socketed (invalid request,
   * cancelled roll or failed check) and `{ idx, source }` with the resolved
   * slot and gem otherwise. `release` must be called once the gem is in.
   */
  static async #runInsertionCheck(hostItem, idx, source, options = {}) {
    const currentHostItem = SocketService.#resolveHostItem(hostItem);

    // The request is validated first, so nobody rolls for a gem the socket
    // would refuse anyway.
    const validated = await SocketService.#validateAddGem(currentHostItem, idx, source, options);
    if (validated.result) {
      return { result: validated.result };
    }
    const { gemItem } = validated;
    // A gem resolved only now that turns out to have events: its choice comes
    // before any roll, so the caller plans first (the check runs after).
    if (!options?.[SocketService.#GEM_EVENT_PLAN]
      && GemEventPlanner.concernsInsertion(gemItem, validated.slots[validated.idx])) {
      return { gemEvents: { idx: validated.idx, gemItem } };
    }
    const resolved = { result: null, idx: validated.idx, source: gemItem };
    const plan = GemInsertionCheckService.plan({
      hostItem: currentHostItem,
      slot: validated.slots[validated.idx],
      gemItem
    });
    if (!plan.required) {
      return resolved;
    }

    const hostKey = currentHostItem?.uuid ?? currentHostItem?.id ?? null;
    const pendingKey = hostKey ? `${hostKey}:${validated.idx}` : null;
    if (pendingKey && SocketService.#pendingInsertionChecks.has(pendingKey)) {
      return {
        result: SocketService.#buildResult({ success: false, changed: false, reason: "insertion-check-pending" })
      };
    }
    if (pendingKey) {
      SocketService.#pendingInsertionChecks.add(pendingKey);
    }
    const release = () => SocketService.#pendingInsertionChecks.delete(pendingKey);
    const notify = (key, fallback) => {
      if (options?.notify !== false) {
        ui.notifications?.warn?.(Constants.localize(`SCSockets.InsertionCheck.Notifications.${key}`, fallback));
      }
    };

    try {
      const outcome = await GemInsertionCheckService.roll(plan);
      if (!outcome.ok) {
        const cancelled = outcome.reason === "roll-cancelled";
        if (!cancelled) {
          notify("RollFailed", "The insertion check could not be rolled, so the gem was not socketed.");
        }
        release();
        return {
          result: SocketService.#buildResult({
            success: false,
            changed: false,
            reason: cancelled ? "insertion-check-cancelled" : "insertion-check-error"
          })
        };
      }
      if (outcome.success) {
        return { ...resolved, release };
      }

      const failure = await SocketService.#applyInsertionFailure(gemItem, outcome.failure);
      notify(...{
        [ModuleSettings.INSERTION_FAILURE_BREAK]: ["Broke", "The check failed: the gem broke while being socketed."],
        [ModuleSettings.INSERTION_FAILURE_LOSE]: ["Lost", "The check failed: the gem was destroyed while being socketed."],
        [ModuleSettings.INSERTION_FAILURE_KEEP]: ["Keep", "The check failed: the gem was not socketed."]
      }[failure]);
      release();
      return {
        result: SocketService.#buildResult({
          success: false,
          changed: failure !== ModuleSettings.INSERTION_FAILURE_KEEP,
          reason: "insertion-check-failed",
          insertionCheck: { success: false, total: outcome.total, dc: outcome.dc },
          failure
        })
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Applies a failed insertion check to one unit of the gem and returns the
   * outcome that took effect. A gem that is not in an inventory (dragged from
   * the sidebar or a compendium) is never changed.
   *
   * It runs in the actor's queue and reads the gem again inside it, so
   * failures on the same stack (two sockets, a repair activity) cannot each
   * act on the quantity the other one saw.
   */
  static async #applyInsertionFailure(gemItem, failure) {
    const actor = gemItem?.actor;
    const keep = ModuleSettings.INSERTION_FAILURE_KEEP;
    if (!actor || failure === keep) {
      return keep;
    }

    return HostOperationQueue.enqueue(actor, async () => {
      const current = actor.items?.get?.(gemItem.id) ?? null;
      const quantity = Number(current?.system?.quantity ?? 1);
      // The gem was spent or broken while the roll was open: nothing is left to lose.
      if (!current || !(quantity > 0) || GemBreakService.isBroken(current)) {
        return keep;
      }

      if (failure === ModuleSettings.INSERTION_FAILURE_LOSE) {
        await InventoryService.consumeOneLocked(current);
        return failure;
      }
      if (quantity <= 1) {
        await GemBreakService.break(current);
        return failure;
      }

      const broken = current.toObject();
      delete broken._id;
      GemBreakService.markDataBroken(broken);
      await current.update({ "system.quantity": quantity - 1 });
      try {
        if (!(await InventoryService.returnOneLocked(current, broken))) {
          throw new Error("The broken gem could not be returned to the inventory.");
        }
      } catch (error) {
        await current.update({ "system.quantity": quantity });
        throw error;
      }
      return failure;
    });
  }

  /**
   * Rolls the optional removal check for a default-mode removal.
   * Returns `{ result }` when the removal must stop here (cancelled roll, or a
   * failure that leaves the gem in place) and `{ removal }` otherwise, where
   * `removal` carries the outcome for `#removeGem` — null when no check applied.
   * When a check was rolled, `release` must be called once the removal is done:
   * until then the same slot cannot start a second check.
   */
  static async #runRemovalCheck(
    hostItem,
    idx,
    options = {},
    actions = [ModuleSettings.SOCKET_ACTION_REMOVE_GEM]
  ) {
    const proceed = { removal: null, result: null };

    // An explicit keep/delete mode is a caller-decided outcome (gem
    // consumption, extraction activities), not a player pulling a gem out.
    // Callers that do act for a player (the Extract Gem macro) opt back in
    // with `enforceRemovalCheck`.
    if (
      options?.skipRemovalCheck === true
      || (
        options?.enforceRemovalCheck !== true
        && SocketService.#normalizeRemoveGemMode(options?.mode) !== SocketService.REMOVE_GEM_MODE_DEFAULT
      )
      || !SocketService.#canMutateSockets(options, ...actions)
    ) {
      return proceed;
    }

    const currentHostItem = SocketService.#resolveHostItem(hostItem);
    if (!SocketService.#canUseSocketsOnHost(currentHostItem) || !Number.isInteger(idx) || idx < 0) {
      return proceed;
    }
    const slot = SocketStore.getSlots(currentHostItem)?.[idx] ?? null;
    const plan = GemRemovalCheckService.plan({ hostItem: currentHostItem, slot });
    // The slot is identified even when it needs no check: the removal runs
    // later, from the queue, and must not land on a gem that replaced this one.
    const removal = {
      gemInstanceId: slot?._gemInstanceId ?? null,
      legacyGemIdentity: JSON.stringify([slot?.gem, slot?._srcGemId, slot?._gemData]),
      removalCheck: null,
      failure: null
    };
    if (!plan.required) {
      return { removal, result: null };
    }

    // The roll dialog stays open for as long as the player wants, so a second
    // click on the same slot must not start another check.
    const hostKey = currentHostItem?.uuid ?? currentHostItem?.id ?? null;
    const pendingKey = hostKey ? `${hostKey}:${idx}` : null;
    if (pendingKey && SocketService.#pendingRemovalChecks.has(pendingKey)) {
      return {
        removal: null,
        result: SocketService.#buildResult({ success: false, changed: false, reason: "removal-check-pending" })
      };
    }
    if (pendingKey) {
      SocketService.#pendingRemovalChecks.add(pendingKey);
    }
    const release = () => SocketService.#pendingRemovalChecks.delete(pendingKey);

    let outcome;
    try {
      outcome = await GemRemovalCheckService.roll(plan);
    } catch (error) {
      release();
      throw error;
    }
    if (!outcome.ok) {
      release();
      const cancelled = outcome.reason === "roll-cancelled";
      if (!cancelled && options?.notify !== false) {
        ui.notifications?.warn?.(
          Constants.localize(
            "SCSockets.RemovalCheck.Notifications.RollFailed",
            "The removal check could not be rolled, so the gem was not removed."
          )
        );
      }
      return {
        removal: null,
        result: SocketService.#buildResult({
          success: false,
          changed: false,
          reason: cancelled ? "removal-check-cancelled" : "removal-check-error"
        })
      };
    }

    const removalCheck = { success: outcome.success, total: outcome.total, dc: outcome.dc };
    removal.removalCheck = removalCheck;
    if (outcome.success) {
      return { removal, result: null, release };
    }

    if (outcome.failure === ModuleSettings.REMOVAL_FAILURE_STAY) {
      release();
      if (options?.notify !== false) {
        ui.notifications?.warn?.(
          Constants.localize(
            "SCSockets.RemovalCheck.Notifications.Stay",
            "The check failed: the gem stays in the socket."
          )
        );
      }
      return {
        removal: null,
        result: SocketService.#buildResult({
          success: false,
          changed: false,
          reason: "removal-check-failed",
          removalCheck
        })
      };
    }

    removal.failure = outcome.failure;
    return { removal, result: null, release };
  }

  static async #removeGem(hostItem, idx, options = {}, removal = null) {
    DebugTrace.log("socket-service.removeGem.start", {
      hostItem: DebugTrace.describeItem(hostItem),
      actor: DebugTrace.describeActor(hostItem?.actor ?? hostItem?.parent),
      slotIndex: idx,
      options: DebugTrace.describeOptions(options)
    });
    const slots = SocketStore.getSlots(hostItem);

    if (!SocketService.#canMutateSockets(options, ModuleSettings.SOCKET_ACTION_REMOVE_GEM)) {
      return SocketService.#warnAndReturnResult(
        "warn",
        "permission-denied",
        Constants.localize(
          "SCSockets.Notifications.EditPermissionDenied",
          "You do not have permission to modify sockets on this item."
        )
      );
    }

    if (!Number.isInteger(idx) || idx < 0 || idx >= slots.length) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "invalid-slot-index" });
    }

    const slot = slots[idx] ?? {};
    if (!slot?.gem && !slot?._gemData) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "empty-slot" });
    }
    // The check was planned before this operation was queued: make sure it
    // still refers to the gem that is in the slot now.
    if (removal && (
      (slot?._gemInstanceId ?? null) !== removal.gemInstanceId
      || (!removal.gemInstanceId
        && JSON.stringify([slot?.gem, slot?._srcGemId, slot?._gemData]) !== removal.legacyGemIdentity)
    )) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "slot-changed" });
    }

    const removalMode = SocketService.#normalizeRemoveGemMode(options?.mode);
    const shouldDeleteGem = removal?.failure === ModuleSettings.REMOVAL_FAILURE_LOSE
      || SocketService.#shouldDeleteGemOnRemoval(slot, { mode: removalMode });
    const shouldBreakGem = !shouldDeleteGem && removal?.failure === ModuleSettings.REMOVAL_FAILURE_BREAK;
    // The returned gem keeps the uses spent while it was socketed.
    const gemSnapshot = ActivityTransferService.copySpentUsesToGem(
      hostItem,
      idx,
      ItemResolver.expandSnapshot(slot?._gemData ?? null)
    );
    if (shouldBreakGem) {
      GemBreakService.markDataBroken(gemSnapshot);
    }
    SocketService.#keepGemUnidentified(hostItem, gemSnapshot);

    const noRender = SocketService.#buildInternalUpdateOptions({ render: false }, options);
    DebugTrace.log("socket-service.removeGem.noRender", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: idx,
      options: DebugTrace.describeOptions(noRender)
    });

    const hostState = SocketService.#captureHostState(hostItem);
    let returnedGemItem = null;
    // Read from the slot as it is before the removal. Run by the caller
    // that knows the whole operation succeeded, never from here.
    const gemEventExtraction = GemEventPlanner.planExtraction({ hostItem, slot });

    try {
      const strictGemEvents = GemEventPlanner.concernsRemoval(slot);
      try {
        await EffectService.removeGemEffects(hostItem, idx, noRender);
      } catch (e) {
        // With gem events the extraction must not finish half done: roll back.
        if (strictGemEvents) throw e;
        console.error(`[${Constants.MODULE_ID}] removeGemEffects failed:`, e);
      }
      if (strictGemEvents && SocketService.#slotHasEffects(hostItem, idx)) {
        throw SocketService.#SOCKET_WRITE_CANCELLED;
      }

      slots[idx] = SocketSlot.clearGem(slot, idx);
      ItemResolver.normalizeSocketSlots(slots);
      await ActivityTransferService.removeForSlot(hostItem, idx, {
        ...noRender,
        // Also refresh when the gem is deleted and no inventory update follows.
        render: true,
        [Constants.MODULE_ID]: {
          ...(noRender?.[Constants.MODULE_ID] ?? {}),
          [ActivityTransferService.UPDATE_OPTION_EXTRA_UPDATE_DATA]: {
            [`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`]: slots,
            ...(strictGemEvents ? GemEventIndex.itemFlagUpdate(hostItem, slots) : {})
          }
        }
      });

      // With gem events, a clear a hook cancelled must not hand the gem back
      // while it is still in the socket.
      if (GemEventPlanner.concernsRemoval(slot)
        && (SocketService.#slotHoldsInstance(hostItem, idx, slot?._gemInstanceId)
          || !GemEventIndex.itemFlagStored(SocketService.#resolveHostItem(hostItem)))) {
        throw SocketService.#SOCKET_WRITE_CANCELLED;
      }

      if (!shouldDeleteGem && gemSnapshot) {
        returnedGemItem = await InventoryService.returnOne(hostItem, gemSnapshot);
      }
    } catch (error) {
      await SocketService.#rollbackHostOperation(hostItem, hostState, noRender, {
        returnedGemItem
      });
      if (error === SocketService.#SOCKET_WRITE_CANCELLED) {
        return SocketService.#buildResult({ success: false, changed: false, reason: error.reason });
      }
      throw error;
    }

    if (options?.notify !== false) {
      if (shouldBreakGem) {
        ui.notifications?.warn?.(
          Constants.localize(
            "SCSockets.RemovalCheck.Notifications.Broke",
            "The check failed: the gem broke while being removed."
          )
        );
      } else if (removal?.failure) {
        ui.notifications?.warn?.(
          Constants.localize(
            "SCSockets.RemovalCheck.Notifications.Lost",
            "The check failed: the gem was destroyed while being removed."
          )
        );
      } else {
        ui.notifications?.info?.(
          Constants.localize("SCSockets.Notifications.GemUnsocketed", "Gem unsocketed.")
        );
      }
    }

    DebugTrace.log("socket-service.removeGem.done", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: idx
    });
    return SocketService.#buildResult({
      success: true,
      changed: true,
      reason: shouldBreakGem ? "gem-removed-broken" : removal?.failure ? "gem-lost" : "gem-removed",
      returnedGemItem,
      ...(removal?.removalCheck ? { removalCheck: removal.removalCheck } : {}),
      ...(gemEventExtraction ? { gemEventExtraction } : {})
    });
  }

  static async #addSlot(hostItem, options = {}) {
    DebugTrace.log("socket-service.addSlot.start", {
      hostItem: DebugTrace.describeItem(hostItem),
      actor: DebugTrace.describeActor(hostItem?.actor ?? hostItem?.parent),
      options: DebugTrace.describeOptions(options)
    });
    const {
      ignoreMaxSockets = false,
      bypassPermission = false,
      bypassWorldSocketLimit = false,
      slotConfig = {}
    } = options;
    const canBypassWorldSocketLimit = ignoreMaxSockets || bypassWorldSocketLimit;

    if (!SocketService.#isHostTypeSocketable(hostItem)) {
      if (options?.notify !== false) {
        ui.notifications?.warn?.(
          Constants.localize(
            "SCSockets.Notifications.HostNotSocketable",
            "This item type cannot receive sockets."
          )
        );
      }
      return SocketService.#buildResult({
        success: false,
        changed: false,
        reason: "host-not-socketable"
      });
    }

    if (!bypassPermission && !ModuleSettings.canAddSlot()) {
      return SocketService.#buildResult({
        success: false,
        changed: false,
        reason: "permission-denied"
      });
    }
    const currentSlots = SocketStore.peekSlots(hostItem);
    const maxSlots = SocketLimitService.getMaxSockets(hostItem);
    if (!canBypassWorldSocketLimit && currentSlots.length >= maxSlots) {
      if (options?.notify !== false) {
        const max = SocketLimitService.formatLimit(maxSlots);
        ui.notifications?.warn?.(
          game.i18n?.format?.("SCSockets.Notifications.MaxReachedLimit", { max })
            ?? `Maximum number of sockets reached (${max}).`
        );
      }
      return SocketService.#buildResult({
        success: false,
        changed: false,
        reason: "max-sockets-reached"
      });
    }
    const slot = SocketSlot.makeDefault(slotConfig);
    const createdIndex = currentSlots.length;
    const updateOptions = SocketService.#buildInternalUpdateOptions({ render: false }, options);
    DebugTrace.log("socket-service.addSlot.noRender", {
      hostItem: DebugTrace.describeItem(hostItem),
      options: DebugTrace.describeOptions(updateOptions)
    });
    await SocketStore.addSlot(hostItem, slot, updateOptions);
    SocketService.#emitSocketAdded(hostItem, {
      slotIndex: createdIndex,
      slot,
      totalSlots: createdIndex + 1
    });
    DebugTrace.log("socket-service.addSlot.done", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: createdIndex
    });
    return SocketService.#buildResult({
      success: true,
      changed: true,
      reason: "slot-added",
      slotIndex: createdIndex,
      totalSlots: createdIndex + 1
    });
  }

  static async #removeSlot(hostItem, idx, options = {}) {
    DebugTrace.log("socket-service.removeSlot.start", {
      hostItem: DebugTrace.describeItem(hostItem),
      actor: DebugTrace.describeActor(hostItem?.actor ?? hostItem?.parent),
      slotIndex: idx,
      options: DebugTrace.describeOptions(options)
    });
    if (!SocketService.#canMutateSockets(options, ModuleSettings.SOCKET_ACTION_REMOVE_SLOT)) {
      return;
    }
    const currentSlots = SocketStore.peekSlots(hostItem);
    if (!Number.isInteger(idx) || idx < 0 || idx >= currentSlots.length) {
      return;
    }

    // Only empty slots go this way: a filled one has a gem to hand back and
    // effects to clean up, which is `removeSlotWithContents`' job.
    if (currentSlots[idx]?.gem || currentSlots[idx]?._gemData) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "slot-not-empty" });
    }

    const removedSlot = foundry.utils.deepClone(currentSlots[idx] ?? null);
    const updateOptions = SocketService.#buildInternalUpdateOptions({ render: false }, options);
    DebugTrace.log("socket-service.removeSlot.noRender", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: idx,
      options: DebugTrace.describeOptions(updateOptions)
    });
    // Later sockets move down one index: their transferred activities and
    // effects must follow, or extracting from them would act on another gem.
    // Effects move first, as one write that keeps their ids. If they do not
    // all move, or the socket list write fails or is cancelled by a hook,
    // they are moved back and the socket stays.
    const effectHost = SocketService.#resolveHostItem(hostItem);
    const effectShift = await EffectService.shiftSlotsAfterRemoval(effectHost, idx, updateOptions);
    const keepSlot = () => SocketService.#restoreSlotEffects(effectHost, effectShift.restore, updateOptions);
    if (!effectShift.applied) {
      await keepSlot();
      return SocketService.#buildResult({ success: false, changed: false, reason: "slot-not-removed" });
    }
    let result;
    try {
      result = await SocketStore.removeSlot(
        hostItem,
        idx,
        updateOptions,
        ActivityTransferService.buildSlotRemovalUpdate(hostItem, idx)
      );
    } catch (error) {
      await keepSlot();
      throw error;
    }
    if (SocketStore.peekSlots(SocketService.#resolveHostItem(hostItem)).length >= currentSlots.length) {
      await keepSlot();
      return SocketService.#buildResult({ success: false, changed: false, reason: "slot-not-removed" });
    }
    SocketService.#emitSocketRemoved(hostItem, {
      slotIndex: idx,
      slot: removedSlot,
      totalSlots: Math.max(currentSlots.length - 1, 0)
    });
    DebugTrace.log("socket-service.removeSlot.done", {
      hostItem: DebugTrace.describeItem(hostItem),
      slotIndex: idx
    });
    return result;
  }

  static async #restoreSlotEffects(hostItem, restoreUpdates, options = {}) {
    try {
      await EffectService.restoreSlots(SocketService.#resolveHostItem(hostItem), restoreUpdates, options);
    } catch (error) {
      console.error(`[${Constants.MODULE_ID}] failed to restore socket effects after slot removal error:`, error);
    }
  }

  static async #removeSlotWithContents(hostItem, idx, options = {}, removal = null, gemEvents = null) {
    hostItem = SocketService.#resolveHostItem(hostItem);
    const currentSlots = SocketStore.peekSlots(hostItem);
    if (!Number.isInteger(idx) || idx < 0 || idx >= currentSlots.length) {
      return SocketService.#buildResult({ success: false, changed: false, reason: "invalid-slot-index" });
    }

    // Checked before the gem is touched: a slot that cannot be removed must
    // not lose its gem on the way.
    if (!SocketService.#canMutateSockets(options, ModuleSettings.SOCKET_ACTION_REMOVE_SLOT)) {
      return SocketService.#warnAndReturnResult(
        "warn",
        "permission-denied",
        Constants.localize(
          "SCSockets.Notifications.EditPermissionDenied",
          "You do not have permission to modify sockets on this item."
        )
      );
    }

    const hostState = SocketService.#captureHostState(hostItem);
    let removeGemResult = null;

    try {
      if (currentSlots[idx]?.gem || currentSlots[idx]?._gemData) {
        removeGemResult = await SocketService.#removeGem(hostItem, idx, options, removal);
        if (!removeGemResult?.success) {
          return removeGemResult;
        }
      } else {
        await SocketService.#removeDerivedSlotData(hostItem, idx, options);
      }

      hostItem = SocketService.#resolveHostItem(hostItem);
      const removeSlotResult = await SocketService.#removeSlot(hostItem, idx, options);
      // The gem is out even when the slot write was cancelled (slot-not-removed):
      // its extraction happened. A thrown error skips this.
      if (removeGemResult?.data?.gemEventExtraction) gemEvents?.extractions.push(removeGemResult.data.gemEventExtraction);
      return removeSlotResult;
    } catch (error) {
      await SocketService.#rollbackHostOperation(hostItem, hostState, options, {
        returnedGemItem: removeGemResult?.returnedGemItem ?? removeGemResult?.data?.returnedGemItem ?? null
      });
      throw error;
    }
  }

  static async #updateSlotConfig(hostItem, idx, config, options = {}) {
    if (!options?.bypassPermission && !ModuleSettings.canConfigureSlots()) {
      if (options?.notify !== false) {
        ui.notifications?.warn?.(
          Constants.localize(
            "SCSockets.Notifications.EditPermissionDenied",
            "You do not have permission to modify sockets on this item."
          )
        );
      }
      return false;
    }

    // Visibility and the check overrides are the GM's to set: anyone
    // else keeps what the slot already has, whatever the config asks for.
    if (!options?.bypassPermission && !game?.user?.isGM) {
      const current = SocketSlotConfigService.getConfig(SocketSlotConfigService.getSlot(hostItem, idx) ?? {});
      config = { ...config };
      for (const key of SocketService.#GM_SLOT_CONFIG_KEYS) {
        config[key] = current[key];
      }
    }

    return SocketSlotConfigService.updateConfig(hostItem, idx, config, options);
  }

  static async #removeDerivedSlotData(hostItem, idx, options = {}) {
    const noRender = SocketService.#buildInternalUpdateOptions({ render: false }, options);

    try {
      await EffectService.removeGemEffects(hostItem, idx, noRender);
    } catch (error) {
      console.error(`[${Constants.MODULE_ID}] removeGemEffects failed during slot cleanup:`, error);
    }

    await ActivityTransferService.removeForSlot(hostItem, idx, noRender);
  }

  /**
   * An insertion with gem events: plan (possibly asking for the choice), then
   * queue it with the plan and publish its messages once it succeeded.
   * Returns null when it turns out to involve no events after all.
   */
  static async #addGemWithGemEvents(hostItem, idx, source, options = {}) {
    const planned = await SocketService.#planGemEvents(hostItem, idx, source, options);
    if (planned.result) {
      return planned.result;
    }
    if (!planned.plan) {
      return null;
    }
    try {
      const result = await SocketService.addGem(hostItem, planned.plan.slotIndex, planned.gemItem, {
        ...options,
        [SocketService.#GEM_EVENT_PLAN]: planned.plan
      });
      if (result?.success) {
        await SocketService.#publishGemEvents(hostItem, planned.plan, options);
      }
      return result;
    } finally {
      planned.release();
    }
  }

  /**
   * The queued insertion asks for a plan when it finds events nobody planned
   * (a gem only resolved there). Other results pass through untouched.
   */
  static async #planIfRequired(operation, hostItem, idx, source, options = {}) {
    const result = await operation;
    if (result?.reason !== SocketService.#GEM_EVENT_PLAN_REQUIRED) {
      return result;
    }
    return await SocketService.#addGemWithGemEvents(hostItem, idx, source, options)
      ?? SocketService.#buildResult({ success: false, changed: false, reason: "slot-changed" });
  }

  /** Whether the host still has effects from socket `idx` (a hook may veto their deletion). */
  static #slotHasEffects(hostItem, idx) {
    return (SocketService.#resolveHostItem(hostItem)?.effects?.contents ?? [])
      .some((effect) => effect?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM]?.slot === idx);
  }

  /** Whether every expected grant has its copy on the host, for socket `idx`. */
  static #grantsMaterialized(hostItem, idx, expected) {
    const host = SocketService.#resolveHostItem(hostItem);
    const source = host?.toObject?.() ?? {};
    const fromSlot = (document) => {
      const origin = document?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
      return Number(origin?.slot) === Number(idx) ? origin?.sourceId : null;
    };
    const effects = new Set((host?.effects?.contents ?? []).map(fromSlot).filter(Boolean));
    const activities = new Set(Object.values(source.system?.activities ?? {}).map(fromSlot).filter(Boolean));
    return expected.every((ref) => (ref.type === "effect" ? effects : activities).has(ref.id));
  }

  static async #commitGemGrants(hostItem, idx, change, options) {
    const refused = (reason) => SocketService.#buildResult({ success: false, changed: false, reason });
    // The pick waited for an answer: an earlier socket removed meanwhile moves
    // the gem down. Its socket is found by instance, here in the host's queue.
    idx = SocketService.#slotOfInstance(SocketStore.peekSlots(hostItem), change.gemInstanceId, idx);
    const slots = foundry.utils.deepClone(SocketStore.peekSlots(hostItem));
    const slot = slots[idx];
    const state = GemEventSchema.normalizeInstanceState(slot?._gemEvents);
    const current = state?.inserted?.grant ?? null;
    const sameKeys = (left, right) => left.length === right.length && left.every((key) => right.includes(key));
    if (!slot?._gemData || !state || slot._gemInstanceId !== change.gemInstanceId
      || !sameKeys(current?.keys ?? [], Array.isArray(change.expectedKeys) ? change.expectedKeys : [])) {
      return refused("slot-changed");
    }

    // Each pick is checked again on the host as it is now.
    const source = ItemResolver.expandSnapshot(slot._gemData);
    const fixed = GemEventSchema.readFixed(source);
    const temporaryRefs = (state.temporary ?? []).flatMap((entry) => entry.refs);
    let main = null;
    if (Array.isArray(change.keys)) {
      if ((fixed || current?.permanent) && (change.rest || !game.user?.isGM)) return refused("grant-permanent");
      main = SocketService.#checkedPick(withReserve(source), hostItem, selectionStep(GemEventSchema.read(source), fixed), change.keys, temporaryRefs);
      if (!main) return refused("grant-unavailable");
    }
    let temp = null;
    // A grant until the next rest, picked across a rest that ends it, is not granted: that rest
    // would have ended it (§19.4). A short rest leaves a grant until the next long rest alone.
    const restedSincePick = change.temporary && change.temporary.expires?.type !== "rounds"
      && change.temporary.restCount !== undefined
      && restGeneration(restCounts(hostItem.actor), change.temporary.expires?.type) !== change.temporary.restCount;
    if (change.temporary && !restedSincePick) {
      const { tempId, stepId, automationId, expires } = change.temporary;
      const step = GemEventSchema.automation(GemEventSchema.read(source), automationId)?.consequences
        .find((entry) => entry.id === stepId && entry.type === GemEventSchema.TYPE_TEMP_GRANT) ?? null;
      // Never twice the same ref in a socket: not what the grant holds (after this commit), nor another temporary (§18.4).
      const exclude = [...(main?.refs ?? current?.refs ?? []), ...temporaryRefs];
      const picked = step && tempId ? SocketService.#checkedPick(source, hostItem, step, change.temporary.keys, exclude) : null;
      if (!picked) return refused("grant-unavailable");
      // A grant for some rounds needs its combat, not yet past the round it ends.
      if (expires?.type === "rounds") {
        const combat = globalThis.game?.combats?.get?.(expires.combatId);
        if (!combat || !(Number(combat.round) < Number(expires.round))) return refused("temporary-expired");
      }
      temp = {
        refs: picked.refs,
        entry: { tempId, stepId, automationId, refs: picked.refs, names: picked.names, expires, at: Date.now() }
      };
    }
    if (!main && !temp) return SocketService.#buildResult({ success: true, changed: false, reason: "unchanged" });

    const nextSet = new Set((main?.refs ?? current?.refs ?? []).map(refKey));
    const currentSet = new Set((current?.refs ?? []).map(refKey));
    const leaving = main ? (current?.refs ?? []).filter((ref) => !nextSet.has(refKey(ref))) : [];
    const entering = main ? main.refs.filter((ref) => !currentSet.has(refKey(ref))) : [];

    // The host's copies of the leaving refs; temporary copies are another grant's.
    const origin = (document) => document?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
    const slotActivityMeta = hostItem.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)?.[idx]?.activityMeta ?? {};
    const leavingEffects = new Set(leaving.filter((ref) => ref.type === "effect").map((ref) => ref.id));
    const leavingActivities = new Set(leaving.filter((ref) => ref.type === "activity").map((ref) => ref.id));
    const slotEffects = (hostItem.effects?.contents ?? []).filter((effect) => Number(origin(effect)?.slot) === idx && !origin(effect)?.temp);
    const removedEffectIds = slotEffects.filter((effect) => leavingEffects.has(origin(effect)?.sourceId)).map((effect) => effect.id);
    const removedActivityIds = Object.entries(hostItem.toObject().system?.activities ?? {}).filter(([id, activity]) => {
      const from = origin(activity);
      const inSlot = from?.slot != null ? Number(from.slot) === idx : Boolean(slotActivityMeta[id]);
      return inSlot && !from?.temp && !slotActivityMeta[id]?.temp && leavingActivities.has(from?.sourceId ?? slotActivityMeta[id]?.sourceId);
    }).map(([id]) => id);

    // The socket's copy keeps the uses spent on the host (#63); a decided gem
    // whose decision changes is projected again, its new rejects to the reserve.
    const reproject = Boolean(main && fixed);
    const data = reproject ? withReserve(source) : source;
    ActivityTransferService.copySpentUsesToGem(hostItem, idx, data);
    const snapshot = reproject
      ? GemEventPlanner.projectSnapshot(ItemResolver.compactSnapshot(data), {
        stepId: main.stepId, pool: fixed.pool, granted: main.refs, names: main.names, mode: fixed.mode, userId: change.userId ?? null
      }, { gemUuid: hostItem.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)?.[idx]?.gemUuid ?? null })
      : ItemResolver.compactSnapshot(data);
    const nextState = { ...state };
    if (main) {
      nextState.inserted = {
        ...state.inserted,
        grant: {
          stepId: main.stepId,
          keys: main.keys,
          refs: main.refs,
          names: main.names,
          mode: main.mode,
          userId: change.userId ?? null,
          rolled: change.rolled === true,
          permanent: Boolean(fixed),
          unavailable: []
        }
      };
      if (change.rest) {
        nextState.rest = { event: change.rest.event, automationId: change.rest.automationId, keys: main.keys, names: main.names, kept: false, at: Date.now() };
      }
    }
    if (temp) nextState.temporary = [...(state.temporary ?? []), temp.entry];
    // The automation's pick is written: it is no longer pending (same write).
    if (change.automationId && state.pendingTemporary?.length) {
      const pending = state.pendingTemporary.filter((entry) => entry.automationId !== change.automationId);
      if (pending.length) nextState.pendingTemporary = pending;
      else delete nextState.pendingTemporary;
    }
    if (change.automationId) {
      nextState.last = {
        ...(state.last ?? {}),
        [change.automationId]: { result: temp ? "granted" : "swapped", names: temp ? temp.entry.names : main.names, at: Date.now() }
      };
    }
    slots[idx] = { ...slot, _gemData: snapshot, _gemEvents: nextState };
    ItemResolver.normalizeSocketSlots(slots);

    // What is created: the grant's entering refs, and the temporary's refs marked as its own.
    const tempMark = (type) => Object.fromEntries((temp?.refs ?? []).filter((ref) => ref.type === type).map((ref) => [ref.id, temp.entry.tempId]));
    const createdEffects = [...entering, ...(temp?.refs ?? [])].filter((ref) => ref.type === "effect").map((ref) => ref.id);
    const createdActivities = [...entering, ...(temp?.refs ?? [])].filter((ref) => ref.type === "activity").map((ref) => ref.id);
    const gemDocument = SocketService.#gemFromSource(data, hostItem.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)?.[idx]?.gemUuid ?? null);
    const noRender = SocketService.#buildInternalUpdateOptions({ render: false }, SocketService.#gemEventWriteOptions(options));
    const hostState = SocketService.#captureHostState(hostItem);
    try {
      if (removedEffectIds.length) {
        await hostItem.deleteEmbeddedDocuments("ActiveEffect", removedEffectIds, noRender);
        const remaining = new Set((hostItem.effects?.contents ?? []).map((effect) => effect.id));
        if (removedEffectIds.some((id) => remaining.has(id))) throw SocketService.#SOCKET_WRITE_CANCELLED;
      }
      const created = createdEffects.length
        ? await EffectService.applyGemEffects(hostItem, idx, gemDocument, noRender, { onlyEffectIds: createdEffects, temp: tempMark("effect") })
        : new Map();
      // New activities point at the slot's effects, the kept copies and the new ones alike.
      const effectIdMap = new Map(slotEffects
        .filter((effect) => !removedEffectIds.includes(effect.id) && origin(effect)?.sourceId)
        .map((effect) => [String(origin(effect).sourceId), effect.id]));
      for (const [sourceId, createdId] of created) effectIdMap.set(sourceId, createdId);

      await ActivityTransferService.applyFromGem(hostItem, idx, gemDocument, {
        ...noRender,
        render: true,
        [Constants.MODULE_ID]: {
          ...(noRender?.[Constants.MODULE_ID] ?? {}),
          [ActivityTransferService.UPDATE_OPTION_EFFECT_ID_MAP]: effectIdMap,
          [ActivityTransferService.UPDATE_OPTION_ACTIVITY_SELECTION]: {
            controlled: GemEventSchema.gemActivities(data).map((activity) => activity.id),
            granted: createdActivities
          },
          [ActivityTransferService.UPDATE_OPTION_TEMP]: tempMark("activity"),
          [ActivityTransferService.UPDATE_OPTION_APPEND]: { remove: removedActivityIds },
          [ActivityTransferService.UPDATE_OPTION_EXTRA_UPDATE_DATA]: {
            [`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`]: slots,
            // A temporary grant puts the item in the index (its expiry), with or without automations.
            ...GemEventIndex.itemFlagUpdate(hostItem, slots)
          }
        }
      });

      // The whole commit must be stored: instance, state (grant, rest and
      // temporary grants), the socket's copy (a decided gem's projection,
      // record and reserve) and the copies.
      const stored = SocketStore.peekSlots(SocketService.#resolveHostItem(hostItem))[idx];
      const sameJson = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
      if (stored?._gemInstanceId !== change.gemInstanceId
        || !sameJson(GemEventSchema.normalizeInstanceState(stored?._gemEvents), GemEventSchema.normalizeInstanceState(slots[idx]._gemEvents))
        || !sameJson(stored?._gemData, slots[idx]._gemData)
        || !SocketService.#copiesStored(hostItem, idx, main?.refs ?? [], temp ? { refs: temp.refs, tempId: temp.entry.tempId } : null)
        || SocketService.#anyMaterialized(hostItem, idx, leaving)) {
        throw SocketService.#SOCKET_WRITE_CANCELLED;
      }
    } catch (error) {
      await SocketService.#rollbackHostOperation(hostItem, hostState, noRender);
      if (error === SocketService.#SOCKET_WRITE_CANCELLED) return refused(error.reason);
      throw error;
    }
    return SocketService.#buildResult({
      success: true,
      changed: true,
      reason: main ? "gem-grants-swapped" : "temporary-granted",
      keys: main?.keys ?? current?.keys ?? [],
      names: main?.names ?? current?.names ?? [],
      temporaryNames: temp?.entry.names ?? []
    });
  }

  /**
   * Whether socket `idx` holds a copy of each of the grant's `refs` (not a
   * temporary one), and of each of `temp.refs` marked with `temp.tempId`, on
   * the effect or activity and in the activity's socketActivities metadata.
   */
  static #copiesStored(hostItem, idx, refs, temp) {
    const host = SocketService.#resolveHostItem(hostItem);
    const meta = host?.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)?.[idx]?.activityMeta ?? {};
    const marks = new Map();
    const add = (type, from, metaTemp) => {
      if (Number(from?.slot) !== Number(idx) || !from?.sourceId) return;
      const mark = from.temp ?? null;
      // An activity's mark must agree with its metadata's.
      const agreed = metaTemp === undefined || (metaTemp ?? null) === mark ? mark : Symbol("mismatch");
      const key = refKey({ type, id: from.sourceId });
      marks.set(key, [...(marks.get(key) ?? []), agreed]);
    };
    for (const effect of host?.effects?.contents ?? []) add("effect", effect?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM]);
    for (const [id, activity] of Object.entries(host?.toObject?.()?.system?.activities ?? {})) {
      add("activity", activity?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM], meta[id] ? meta[id].temp : undefined);
    }
    return refs.every((ref) => (marks.get(refKey(ref)) ?? []).includes(null))
      && (temp?.refs ?? []).every((ref) => (marks.get(refKey(ref)) ?? []).includes(temp.tempId));
  }

  /**
   * `keys` checked against `step` on this host: N distinct option ids, each
   * able to take effect here and not in `exclude`. The pick's refs and
   * names, or null.
   */
  static #checkedPick(source, hostItem, step, keys, exclude) {
    if (!step || !Array.isArray(keys)) return null;
    const list = keys.map(String);
    const eligible = new Map(eligibility(source, hostItem, step, { exclude })
      .filter((entry) => entry.eligible)
      .map((entry) => [entry.key, entry]));
    if (list.length !== step.count || new Set(list).size !== list.length || !list.every((key) => eligible.has(key))) return null;
    return {
      stepId: step.id,
      mode: step.mode,
      keys: list,
      refs: list.map((key) => eligible.get(key).ref),
      names: list.map((key) => refName(source, eligible.get(key).ref, eligible.get(key).label))
    };
  }

  /** Gem event writes are marked, so hit point events of the same update chain are ignored (§17.4). */
  static #gemEventWriteOptions(options = {}) {
    return { ...options, [Constants.MODULE_ID]: { ...(options?.[Constants.MODULE_ID] ?? {}), gemEventDepth: 1 } };
  }

  /** The index of the socket holding `gemInstanceId` now, `hint` first; -1 when none does. */
  static #slotOfInstance(slots, gemInstanceId, hint) {
    if (!gemInstanceId) return -1;
    if (slots[hint]?._gemInstanceId === gemInstanceId) return hint;
    return slots.findIndex((slot) => slot?._gemInstanceId === gemInstanceId);
  }

  static async #expireTemporaryGrants(hostItem, targets, options) {
    const slots = foundry.utils.deepClone(SocketStore.peekSlots(hostItem));
    const origin = (document) => document?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
    const activitySource = hostItem.toObject().system?.activities ?? {};
    const socketActivities = hostItem.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES) ?? {};
    const effectIds = [];
    const removals = new Map();
    const expired = [];
    const ending = new Map();
    for (const target of targets) {
      // Found by its instance: a socket removed before it while this waited in the queue moved it.
      const slotIndex = SocketService.#slotOfInstance(slots, target.gemInstanceId, target.slotIndex);
      const { gemInstanceId, tempIds } = target;
      const slot = slots[slotIndex];
      const state = GemEventSchema.normalizeInstanceState(slot?._gemEvents);
      if (!slot?._gemData || !state?.temporary?.length) continue;
      const ids = new Set(tempIds);
      const ends = state.temporary.filter((entry) => ids.has(entry.tempId));
      if (!ends.length) continue;
      const meta = socketActivities[slotIndex]?.activityMeta ?? {};
      const isEnding = (document, id = null) => {
        const from = origin(document);
        return Number(from?.slot ?? meta[id]?.slot) === slotIndex && ids.has(from?.temp ?? meta[id]?.temp);
      };
      effectIds.push(...(hostItem.effects?.contents ?? []).filter((effect) => isEnding(effect)).map((effect) => effect.id));
      removals.set(slotIndex, Object.entries(activitySource).filter(([id, activity]) => isEnding(activity, id)).map(([id]) => id));
      // The uses spent on the ending copies go back to the socket's copy (#63).
      const source = ItemResolver.expandSnapshot(slot._gemData);
      ActivityTransferService.copySpentUsesToGem(hostItem, slotIndex, source);
      const remaining = state.temporary.filter((entry) => !ids.has(entry.tempId));
      const { temporary: _ended, ...rest } = state;
      slots[slotIndex] = {
        ...slot,
        _gemData: ItemResolver.compactSnapshot(source),
        _gemEvents: remaining.length ? { ...rest, temporary: remaining } : rest
      };
      ending.set(slotIndex, ids);
      expired.push({ slotIndex, gemInstanceId, names: ends.flatMap((entry) => entry.names), gemName: ItemResolver.getSlotGemMeta(slot).name ?? "" });
    }
    if (!expired.length) return SocketService.#buildResult({ success: true, changed: false, reason: "unchanged", expired });
    ItemResolver.normalizeSocketSlots(slots);

    const noRender = SocketService.#buildInternalUpdateOptions({ render: false }, SocketService.#gemEventWriteOptions(options));
    const hostState = SocketService.#captureHostState(hostItem);
    try {
      if (effectIds.length) {
        await hostItem.deleteEmbeddedDocuments("ActiveEffect", effectIds, noRender);
      }
      await ActivityTransferService.removeCopies(hostItem, removals, {
        ...noRender,
        render: true,
        [Constants.MODULE_ID]: {
          ...(noRender?.[Constants.MODULE_ID] ?? {}),
          [ActivityTransferService.UPDATE_OPTION_EXTRA_UPDATE_DATA]: {
            [`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`]: slots,
            ...GemEventIndex.itemFlagUpdate(hostItem, slots)
          }
        }
      });
      // Every ending copy is gone and no ending grant is left in the stored state.
      const host = SocketService.#resolveHostItem(hostItem);
      const storedSlots = SocketStore.peekSlots(host);
      const leftover = (document) => {
        const from = origin(document);
        return ending.get(Number(from?.slot))?.has(from?.temp) ?? false;
      };
      // Each slot stored as planned: its state and its copy of the gem (with the uses given back).
      const sameJson = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
      const stillStored = [...ending.keys()].some((slotIndex) => storedSlots[slotIndex]?._gemInstanceId !== slots[slotIndex]._gemInstanceId
        || !sameJson(GemEventSchema.normalizeInstanceState(storedSlots[slotIndex]?._gemEvents), GemEventSchema.normalizeInstanceState(slots[slotIndex]._gemEvents))
        || !sameJson(storedSlots[slotIndex]?._gemData, slots[slotIndex]._gemData));
      if (stillStored || (host?.effects?.contents ?? []).some(leftover)
        || Object.values(host?.toObject?.()?.system?.activities ?? {}).some(leftover)) {
        throw SocketService.#SOCKET_WRITE_CANCELLED;
      }
    } catch (error) {
      await SocketService.#rollbackHostOperation(hostItem, hostState, noRender);
      if (error === SocketService.#SOCKET_WRITE_CANCELLED) {
        return SocketService.#buildResult({ success: false, changed: false, reason: error.reason, expired: [] });
      }
      throw error;
    }
    return SocketService.#buildResult({ success: true, changed: true, reason: "temporary-expired", expired });
  }

  /**
   * A socketed gem's data as the copy services read a gem item: effects and
   * activities with ids and `toObject()`. `uuid` is the original gem's, so
   * its own references resolve like at insertion.
   */
  static #gemFromSource(source, uuid) {
    const effects = Array.isArray(source.effects) ? source.effects : [];
    const activities = Object.entries(source.system?.activities ?? {});
    return {
      uuid,
      name: source.name,
      img: source.img,
      _source: source,
      toObject: () => foundry.utils.deepClone(source),
      effects: { contents: effects.map((effect) => ({ id: effect._id, toObject: () => foundry.utils.deepClone(effect) })) },
      system: {
        activities: {
          contents: activities.map(([id, activity]) => ({
            id: activity._id ?? id,
            toObject: () => foundry.utils.deepClone({ ...activity, _id: activity._id ?? id })
          }))
        }
      }
    };
  }

  /** Whether any of `refs` still has a (non-temporary) copy on the host for socket `idx`. */
  static #anyMaterialized(hostItem, idx, refs) {
    if (!refs.length) return false;
    const host = SocketService.#resolveHostItem(hostItem);
    const fromSlot = (document) => {
      const from = document?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
      return Number(from?.slot) === Number(idx) && !from?.temp ? from?.sourceId : null;
    };
    const effects = new Set((host?.effects?.contents ?? []).map(fromSlot).filter(Boolean));
    const activities = new Set(Object.values(host?.toObject?.()?.system?.activities ?? {}).map(fromSlot).filter(Boolean));
    return refs.some((ref) => (ref.type === "effect" ? effects : activities).has(ref.id));
  }

  /** Whether the stored socket at `idx` holds the gem instance `instanceId`. */
  static #slotHoldsInstance(hostItem, idx, instanceId) {
    const stored = SocketStore.peekSlots(SocketService.#resolveHostItem(hostItem))[idx];
    return Boolean(instanceId) && stored?._gemInstanceId === instanceId;
  }

  /**
   * Plans the gem events of an insertion (architecture.md §4.1). Returns
   * `{}` when neither the gem nor the replaced one has events, `{ result }`
   * when the insertion must not happen, or `{ plan, gemItem, release }`.
   */
  static async #planGemEvents(hostItem, idx, source, options = {}) {
    const currentHostItem = SocketService.#resolveHostItem(hostItem);
    const validated = await SocketService.#validateAddGem(currentHostItem, idx, source, options);
    if (validated.result) {
      return { result: validated.result };
    }
    const slot = validated.slots[validated.idx];
    if (!GemEventPlanner.concernsInsertion(validated.gemItem, slot)) {
      return {};
    }

    const pendingKey = `${currentHostItem?.uuid ?? currentHostItem?.id}:${validated.idx}`;
    if (SocketService.#pendingGemEventPlans.has(pendingKey)) {
      return { result: SocketService.#buildResult({ success: false, changed: false, reason: "gem-event-pending" }) };
    }
    SocketService.#pendingGemEventPlans.add(pendingKey);
    const release = () => SocketService.#pendingGemEventPlans.delete(pendingKey);
    try {
      const planned = await GemEventPlanner.planInsertion({
        hostItem: currentHostItem,
        slotIndex: validated.idx,
        slot,
        gemItem: validated.gemItem,
        options
      });
      if (planned.reason) {
        release();
        if (planned.notice && options?.notify !== false) {
          ui.notifications?.warn?.(planned.notice);
        }
        return { result: SocketService.#buildResult({ success: false, changed: false, reason: planned.reason }) };
      }
      return { plan: planned.plan, gemItem: validated.gemItem, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * A cheap, synchronous check that keeps the common insertion, where
   * neither gem has events, on the traditional path with no new await:
   * true when gem events are involved, false when they are not, null when
   * the gem cannot be resolved here (only the queued insertion will know).
   */
  static #gemEventsOf(hostItem, idx, source) {
    const slot = Number.isInteger(idx) ? SocketStore.peekSlots(hostItem)[idx] : null;
    let gemItem = null;
    if (source?.documentName === "Item") {
      gemItem = source;
    } else {
      // A UUID, or drag data carrying one.
      const uuid = typeof source === "string" ? source : (source?.uuid ?? source?.data?.uuid ?? null);
      gemItem = typeof uuid === "string" ? (globalThis.fromUuidSync?.(uuid, { strict: false }) ?? null) : null;
    }
    if (!gemItem || typeof gemItem.toObject !== "function" && !gemItem._source) {
      // Not resolvable here: the traditional path runs, and the queued
      // insertion asks for a plan if the gem turns out to have events.
      return GemEventPlanner.concernsInsertion(null, slot) ? true : null;
    }
    return GemEventPlanner.concernsInsertion(gemItem, slot);
  }

  static #gemEventPlanMatches(plan, gemItem, slots, idx) {
    const replacedInstanceId = slots[idx]?.gem || slots[idx]?._gemData ? (slots[idx]?._gemInstanceId ?? null) : null;
    return plan.slotIndex === idx && plan.gemUuid === gemItem?.uuid && plan.replacedInstanceId === replacedInstanceId;
  }

  /** Runs a removal's Extracted automations once the removal succeeded, and keeps the plan out of the result. */
  static async #publishRemovalGemEvents(result, options = {}) {
    const extraction = result?.data?.gemEventExtraction;
    if (!extraction) {
      return result;
    }
    delete result.data.gemEventExtraction;
    if (result.success) {
      await GemAutomationRunner.runExtracted(extraction);
    }
    return result;
  }

  /**
   * Once an insertion with gem events succeeded: its notices, the replaced
   * gem's extraction, the GM whispers, then exactly the Inserted automations
   * the plan fired (CR-6 §15.6).
   */
  static async #publishGemEvents(hostItem, plan, options = {}) {
    // Captured by the commit, before it stored the pending picks.
    const rests = plan.rests ?? restCounts(hostItem?.actor);
    if (options?.notify !== false) {
      for (const notice of plan.notices ?? []) {
        ui.notifications?.warn?.(notice);
      }
    }
    await GemAutomationRunner.runExtracted(plan.extraction);
    await GemEventChatService.post(plan.messages ?? []);
    await GemAutomationRunner.runInserted({
      hostItem: SocketService.#resolveHostItem(hostItem),
      slotIndex: plan.slotIndex,
      gemInstanceId: plan.gemInstanceId,
      run: plan.run,
      rests
    });
  }

  static #gemMatchesHostType(gemItem, hostItem) {
    if (!gemItem || !hostItem) {
      return false;
    }

    const allowed = gemItem.getFlag(Constants.MODULE_ID, Constants.FLAG_GEM_ALLOWED_TYPES);
    if (!Array.isArray(allowed) || !allowed.length) {
      return true;
    }

    if (allowed.includes(Constants.GEM_ALLOWED_TYPES_ALL)) {
      return true;
    }

    const hostKeys = SocketService.#resolveHostTypeKeys(hostItem);
    return hostKeys.some((key) => allowed.includes(key));
  }

  static #resolveHostTypeKeys(hostItem) {
    const keys = new Set();
    if (!hostItem) {
      return Array.from(keys);
    }

    const type = typeof hostItem.type === "string"
      ? hostItem.type
      : String(hostItem.type ?? "");
    const getProperty = globalThis?.foundry?.utils?.getProperty;
    const subtypePaths = [
      "system.type.value",
      "system.type.subtype"
    ];

    for (const path of subtypePaths) {
      const value = typeof getProperty === "function" ? getProperty(hostItem, path) : undefined;
      if (value) {
        const normalized = typeof value === "string" ? value : String(value);
        keys.add(`${type}:${normalized}`);
      }
    }

    if (type) {
      keys.add(type);
    }

    return Array.from(keys);
  }

  static #canUseSocketsOnHost(hostItem) {
    return ModuleSettings.isItemSocketable(hostItem);
  }

  static #isHostTypeSocketable(hostItem) {
    return ModuleSettings.isItemSocketableByType(hostItem);
  }

  /**
   * A gem taken out of an unidentified item is still unknown, so it goes back
   * to the inventory unidentified instead of revealing what the item held.
   */
  static #keepGemUnidentified(hostItem, gemData) {
    if (
      gemData
      && GemConcealmentService.isEnabled()
      && GemConcealmentService.isUnidentified(hostItem)
    ) {
      GemConcealmentService.markDataUnidentified(gemData);
    }
  }

  static #normalizeRemoveGemMode(mode) {
    const normalized = String(mode ?? SocketService.REMOVE_GEM_MODE_DEFAULT).trim().toLowerCase();
    if (normalized === SocketService.REMOVE_GEM_MODE_KEEP || normalized === SocketService.REMOVE_GEM_MODE_DELETE) {
      return normalized;
    }
    return SocketService.REMOVE_GEM_MODE_DEFAULT;
  }

  static #shouldDeleteGemOnRemoval(slot, { mode = SocketService.REMOVE_GEM_MODE_DEFAULT } = {}) {
    if (mode === SocketService.REMOVE_GEM_MODE_KEEP) {
      return false;
    }

    if (mode === SocketService.REMOVE_GEM_MODE_DELETE) {
      return true;
    }

    const slotDeleteOverride = SocketSlotConfigService.getConfig(slot).deleteGemOnRemoval;
    return slotDeleteOverride || ModuleSettings.shouldDeleteGemOnRemoval();
  }

  static #buildInternalUpdateOptions(base = {}, options = {}) {
    return {
      ...base,
      [Constants.MODULE_ID]: {
        ...(base?.[Constants.MODULE_ID] ?? {}),
        ...(options?.[Constants.MODULE_ID] ?? {}),
        [ActivityTransferService.UPDATE_OPTION_SKIP_RECONCILE]: true
      }
    };
  }

  static async #enqueueHostOperation(hostItem, operation) {
    const currentHostItem = SocketService.#resolveHostItem(hostItem);
    return HostOperationQueue.enqueue(
      currentHostItem,
      () => operation(SocketService.#resolveHostItem(currentHostItem))
    );
  }

  static #resolveHostItem(hostItem) {
    return ItemSheetSync.resolve(hostItem);
  }

  /** Whether the current user may perform every one of the given socket actions. */
  static #canMutateSockets(options = {}, ...actions) {
    return Boolean(options?.bypassPermission)
      || actions.every((action) => ModuleSettings.canPerformSocketAction(action));
  }

  static #buildResult({ success = false, changed = false, reason = "unknown", ...data } = {}) {
    return {
      success,
      changed,
      reason,
      data
    };
  }

  static #warnAndReturnResult(level, reason, message) {
    ui.notifications?.[level]?.(message);
    return SocketService.#buildResult({
      success: false,
      changed: false,
      reason,
      message
    });
  }

  static #captureHostState(hostItem) {
    const currentHostItem = SocketService.#resolveHostItem(hostItem);
    const source = currentHostItem?.toObject?.() ?? {};

    return {
      sockets: foundry.utils.deepClone(SocketStore.peekSlots(currentHostItem)),
      socketActivities: foundry.utils.deepClone(
        currentHostItem?.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES) ?? null
      ),
      activities: foundry.utils.deepClone(source.system?.activities ?? {}),
      // Ids are kept: activities refer to the host's effects by id.
      effects: (currentHostItem?.effects?.contents ?? []).map((effect) => effect.toObject())
    };
  }

  static async #rollbackHostOperation(hostItem, hostState, options = {}, {
    consumedIncomingGem = false,
    consumedIncomingSnapshot = null,
    returnedGemItem = null
  } = {}) {
    // The failed operation may already have shown its half-done state, so
    // the writes that undo it are rendered even when the operation was silent.
    const publish = { ...options, render: true };

    try {
      await SocketService.#restoreHostState(hostItem, hostState, options);
    } catch (restoreError) {
      console.error(`[${Constants.MODULE_ID}] failed to restore host item after socket error:`, restoreError);
    }

    if (returnedGemItem) {
      try {
        await InventoryService.consumeOne(returnedGemItem, publish);
      } catch (inventoryError) {
        console.warn(`[${Constants.MODULE_ID}] failed to revert returned gem after socket error:`, inventoryError);
      }
    }

    if (consumedIncomingGem && consumedIncomingSnapshot) {
      try {
        await InventoryService.returnOne(SocketService.#resolveHostItem(hostItem), consumedIncomingSnapshot, publish);
      } catch (inventoryError) {
        console.warn(`[${Constants.MODULE_ID}] failed to restore consumed gem after socket error:`, inventoryError);
      }
    }
  }

  static async #restoreHostState(hostItem, hostState, options = {}) {
    let currentHostItem = SocketService.#resolveHostItem(hostItem);
    if (!currentHostItem || !hostState) {
      return currentHostItem ?? null;
    }

    // Effects are restored under their own ids, so activity references to
    // them stay valid: existing ones are updated, missing ones re-created.
    const savedEffects = Array.isArray(hostState.effects) ? hostState.effects : [];
    const savedIds = new Set(savedEffects.map((effect) => effect?._id).filter(Boolean));
    const currentEffects = new Map((currentHostItem?.effects?.contents ?? [])
      .filter((effect) => typeof effect?.id === "string" && effect.id.length)
      .map((effect) => [effect.id, effect]));
    const currentIds = new Set(currentEffects.keys());
    const extraIds = [...currentIds].filter((id) => !savedIds.has(id));
    if (extraIds.length) {
      await currentHostItem.deleteEmbeddedDocuments("ActiveEffect", extraIds, options);
    }
    // Unchanged effects are left alone, so a rollback never repeats a write
    // that just failed.
    const toUpdate = savedEffects.filter((effect) => currentIds.has(effect?._id)
      && JSON.stringify(currentEffects.get(effect._id).toObject()) !== JSON.stringify(effect));
    if (toUpdate.length) {
      await currentHostItem.updateEmbeddedDocuments(
        "ActiveEffect",
        toUpdate.map((effect) => foundry.utils.deepClone(effect)),
        options
      );
    }
    const toCreate = savedEffects.filter((effect) => !currentIds.has(effect?._id));
    if (toCreate.length) {
      await currentHostItem.createEmbeddedDocuments(
        "ActiveEffect",
        toCreate.map((effect) => foundry.utils.deepClone(effect)),
        { ...options, keepId: true }
      );
    }

    // Written last and rendered: sheets get the restored sockets together with
    // the effects put back above. The index's item flag follows the restored
    // sockets in the same write (nothing is added when it did not change).
    // Foundry merges an object written over a stored one, so the activities
    // and socket metadata the failed operation added are deleted explicitly.
    currentHostItem = await HostItemUpdateService.update(currentHostItem, {
      "system.activities": SocketService.#restoredObject(
        hostState.activities,
        currentHostItem?.toObject?.()?.system?.activities
      ),
      [`flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}`]: SocketService.#restoredObject(
        hostState.socketActivities,
        currentHostItem?.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)
      ),
      [`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`]:
        foundry.utils.deepClone(hostState.sockets ?? []),
      ...GemEventIndex.itemFlagUpdate(currentHostItem, hostState.sockets)
    }, { ...options, render: true });

    return SocketService.#resolveHostItem(currentHostItem);
  }


  /**
   * Update data that puts `current` back to `saved`: a copy of `saved`, plus
   * a deletion of each key `current` has and `saved` does not, at any depth
   * of plain objects (arrays are replaced whole).
   */
  static #restoredObject(saved, current) {
    const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const restored = foundry.utils.deepClone(isPlain(saved) ? saved : {});
    if (!isPlain(current)) return restored;
    for (const [key, value] of Object.entries(current)) {
      if (!Object.hasOwn(restored, key)) Compatibility.addDeletion(restored, key);
      else if (isPlain(value) && isPlain(restored[key])) restored[key] = SocketService.#restoredObject(restored[key], value);
    }
    return restored;
  }

  static #emitSocketAdded(hostItem, { slotIndex, slot, totalSlots }) {
    Hooks.callAll(Constants.HOOK_SOCKET_ADDED, {
      item: hostItem ?? null,
      itemId: hostItem?.id ?? null,
      itemUuid: hostItem?.uuid ?? null,
      actor: hostItem?.actor ?? null,
      actorId: hostItem?.actor?.id ?? null,
      slotIndex: Number.isInteger(slotIndex) ? slotIndex : null,
      slot: foundry.utils.deepClone(slot ?? null),
      totalSlots: Number.isInteger(totalSlots) ? totalSlots : null,
      userId: game.userId ?? game.user?.id ?? null
    });
  }

  static #emitSocketRemoved(hostItem, { slotIndex, slot, totalSlots }) {
    Hooks.callAll(Constants.HOOK_SOCKET_REMOVED, {
      item: hostItem ?? null,
      itemId: hostItem?.id ?? null,
      itemUuid: hostItem?.uuid ?? null,
      actor: hostItem?.actor ?? null,
      actorId: hostItem?.actor?.id ?? null,
      slotIndex: Number.isInteger(slotIndex) ? slotIndex : null,
      slot: foundry.utils.deepClone(slot ?? null),
      totalSlots: Number.isInteger(totalSlots) ? totalSlots : null,
      userId: game.userId ?? game.user?.id ?? null
    });
  }

}
