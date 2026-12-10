import { Constants } from "../Constants.js";
import { ItemResolver } from "../ItemResolver.js";
import { SocketStore } from "../SocketStore.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { isInstanceHiddenFor } from "../../domain/gems/events/gemEventText.js";
import { noteRest, REST_COUNT_FLAG } from "../../domain/gems/events/gemEventRests.js";
import { GemEventSequencer } from "../support/GemEventSequencer.js";
import { GemEventCoordinator } from "./GemEventCoordinator.js";
import { GemEventIndex } from "./GemEventIndex.js";
import { SocketService } from "./SocketService.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * The end of temporary grants (architecture.md §17.3, §18.3, §19.3), by
 * events, never timers:
 * - a rest ends them on the client that rested, before its automations are
 *   planned (GemEventRestService);
 * - a new round of a combat, or its deletion, ends that combat's, on each
 *   actor's executor, through the index (O(1) for combats without any);
 * - every newly indexed batch is reconciled after the hook that brought it:
 *   grants of a combat that is gone or past their round end.
 * Extraction ends them with the rest of the socket. Writes are grouped by
 * host item and run on the actor's automation sequencer.
 */
export class GemEventTemporaryService {
  static #registered = false;

  static register() {
    if (GemEventTemporaryService.#registered) return;
    GemEventTemporaryService.#registered = true;
    Hooks.on("updateCombat", (combat, changes) => {
      GemEventTemporaryService.onUpdateCombat(combat, changes);
    });
    Hooks.on("deleteCombat", (combat) => {
      GemEventTemporaryService.onDeleteCombat(combat);
    });
    GemEventIndex.onBatchIndexed((actors) => {
      // Out of the hook that indexed them.
      setTimeout(() => GemEventTemporaryService.reconcile(actors), 0);
    });
  }

  /**
   * The client that rested counts the rest on an indexed actor (§19.4), even
   * when the rest itself changed no document. A pick open meanwhile, on any
   * client, then grants nothing that a rest ends: the host's queue compares
   * the count it was picked with (SocketService.commitGemGrants).
   */
  static async markRest(actor, restType) {
    // Noted here at once, for this client's commits; stored for the others.
    const next = noteRest(actor, restType);
    await GemEventTemporaryService.storeRest(actor, next);
    return next;
  }

  /**
   * Stores the tokens `noteRest` gave for a rest. A new token for each
   * generation this rest advances, written by field: a short rest from a
   * client with an older copy never touches `long`, and its `any` still
   * differs from every earlier one. No sheet renders for it.
   */
  static async storeRest(actor, next) {
    const path = `flags.${Constants.MODULE_ID}.${REST_COUNT_FLAG}`;
    // The updated actor, or undefined when a hook cancelled the update (it does not throw).
    return actor.update(
      { [`${path}.any`]: next.any, ...(next.long ? { [`${path}.long`]: next.long } : {}) },
      { render: false, [Constants.MODULE_ID]: { gemEventDepth: 1 } }
    );
  }

  /** Hot: every combat update. O(1) unless this combat has temporary grants and its round changed. */
  static onUpdateCombat(combat, changes) {
    if (!GemEventIndex.hasCombat(combat?.id) || changes?.round === undefined) return null;
    return GemEventTemporaryService.#expireByActor(GemEventIndex.expiringIn(combat.id, Number(combat.round)));
  }

  static onDeleteCombat(combat) {
    if (!GemEventIndex.hasCombat(combat?.id)) return null;
    return GemEventTemporaryService.#expireByActor(GemEventIndex.expiringIn(combat.id, Infinity));
  }

  /** Ends the grants of each actor in `actors` whose combat is gone or past their round. */
  static reconcile(actors) {
    const due = [];
    for (const actor of actors ?? []) {
      if (!GemEventCoordinator.isExecutor(actor)) continue;
      for (const entry of GemEventIndex.temporaries(actor)) {
        if (!entry.combatId) continue;
        const combat = globalThis.game?.combats?.get?.(entry.combatId);
        if (!combat || Number(combat.round) >= entry.round) due.push(entry);
      }
    }
    return GemEventTemporaryService.#expireByActor(due);
  }

  /**
   * Ends `entries` (index entries: `{ actorUuid, itemId, slotIndex, gemInstanceId, tempId }`)
   * of `actor`, one write per host item, and tells this client what wore off.
   * @returns {Promise<Set<string>>} The host items whose grants did not end
   *   (the write was refused or rolled back), for a rest to leave alone.
   */
  static async expire(actor, entries) {
    const failed = new Set();
    const byItem = new Map();
    for (const entry of entries ?? []) {
      const list = byItem.get(entry.itemId) ?? [];
      list.push(entry);
      byItem.set(entry.itemId, list);
    }
    for (const [itemId, list] of byItem) {
      const hostItem = actor?.items?.get?.(itemId);
      if (!hostItem) continue;
      const bySlot = new Map();
      for (const entry of list) {
        const target = bySlot.get(entry.slotIndex) ?? { slotIndex: entry.slotIndex, gemInstanceId: entry.gemInstanceId, tempIds: [] };
        target.tempIds.push(entry.tempId);
        bySlot.set(entry.slotIndex, target);
      }
      try {
        const result = await SocketService.expireTemporaryGrants(hostItem, [...bySlot.values()]);
        if (!result.success) failed.add(itemId);
        for (const expired of result.data?.expired ?? []) GemEventTemporaryService.#notify(hostItem, expired);
      } catch (error) {
        failed.add(itemId);
        console.error(`[${Constants.MODULE_ID}] temporary grants did not expire`, error);
      }
    }
    return failed;
  }

  /** Groups by actor; each actor's executor ends its own, on its sequencer. */
  static #expireByActor(entries) {
    if (!entries.length) return null;
    const byActor = new Map();
    for (const entry of entries) {
      const list = byActor.get(entry.actorUuid) ?? [];
      list.push(entry);
      byActor.set(entry.actorUuid, list);
    }
    const runs = [];
    for (const [actorUuid, list] of byActor) {
      const actor = globalThis.fromUuidSync?.(actorUuid, { strict: false }) ?? null;
      if (!actor || !GemEventCoordinator.isExecutor(actor)) continue;
      runs.push(GemEventSequencer.run(`gem-events:${actorUuid}`, () => GemEventTemporaryService.expire(actor, list)));
    }
    return runs.length ? Promise.all(runs) : null;
  }

  /** "{granted} from {gem} wore off", worded for this client. */
  static #notify(hostItem, { slotIndex, names, gemName }) {
    if (!names.length) return;
    const slot = SocketStore.peekSlots(hostItem)[slotIndex];
    const hidden = slot ? isInstanceHiddenFor(hostItem, slot, game.user) : false;
    ui.notifications?.info?.(runtimeLabel("Toast.Expired", {
      granted: hidden ? runtimeLabel("Granted.Hidden") : names.join(", "),
      gem: hidden ? GemConcealmentService.placeholderName() : (gemName || ItemResolver.getSlotGemMeta(slot ?? {}).name || "")
    }));
  }
}
