import { Constants } from "../Constants.js";
import { SocketService } from "./SocketService.js";
import { GemEventSequencer } from "../support/GemEventSequencer.js";
import { GemEventIndex } from "./GemEventIndex.js";
import { GemAutomationRunner } from "./GemAutomationRunner.js";
import { GemEventTemporaryService } from "./GemEventTemporaryService.js";
import { noteRest, restCounts, REST_COUNT_FLAG } from "../../domain/gems/events/gemEventRests.js";
import { restOccurrence } from "../../domain/gems/events/gemEventKeys.js";

const REST_EVENTS = Object.freeze({ short: "shortRest", long: "longRest" });

/**
 * Rests (architecture.md §14, §15.5, §19.4). `dnd5e.restCompleted` fires
 * only on the client that ran the rest, which is the single executor when
 * it may write to the actor. On the actor's automation sequencer, in a fixed
 * order: first the temporary grants this rest ends expire (a short rest
 * ends `untilShortRest`, a long rest both), then the rest automations run,
 * one gem at a time, in item then slot order, from the updated state, so a
 * grant "until the next short rest" can be renewed by that same rest.
 */
export class GemEventRestService {
  static register() {
    Hooks.on("dnd5e.restCompleted", (actor, result, config) => {
      GemEventRestService.onRestCompleted(actor, result, config);
    });
  }

  /**
   * Synchronous up to the sequencer. The index answers in O(1) whether this
   * actor has anything for this rest: an actor without, or a cold index,
   * leaves before any item is read (§17.5, §18.1), unless the index has not
   * read it yet (`ensureActor`).
   */
  static onRestCompleted(actor, result, config) {
    const type = config?.type ?? (result?.longRest ? "long" : "short");
    const event = REST_EVENTS[type] ?? null;
    if (!event) return null;
    if (!actor?.isOwner) return null;
    // A token of a scene this client never loaded is read here once, and one
    // its base actor changed is read again (O(1) for an actor read already).
    GemEventIndex.ensureActor(actor);
    // A pick of an Inserted temporary grant until a rest is indexed too (the
    // slot's pending mark): its rest counts on every client (§19.4).
    if (!GemEventIndex.isIndexed(actor)) return null;
    // Counted at once, outside the sequencer: a pick open now, here or on the
    // executor, must see this rest before it commits. Its new `any` token is
    // also this rest's identity (CR-6 §16.5), generated once, here.
    const tokens = noteRest(actor, type);
    const occurrence = restOccurrence(tokens.any, type);
    // This rest's generations, as of now: its automations may wait in the
    // actor's queue (another gem's prompt) past a later rest, and a grant they
    // make must still end with that later rest.
    const rests = restCounts(actor);
    // The picks this rest ends are the ones pending now: one opened after it
    // already holds the new generation, and keeps its mark.
    const ending = GemEventIndex.pendingExpiring(actor, type);
    // Whether the new generation was stored (other clients compare it): a
    // hook may cancel the update without an error (it resolves undefined),
    // so the result and the stored token are both checked. Never restCounts:
    // it holds this client's own note of the rest.
    const marked = GemEventTemporaryService.storeRest(actor, tokens).then((updated) => {
      const stored = actor.flags?.[Constants.MODULE_ID]?.[REST_COUNT_FLAG];
      // A long rest stores both tokens: each must be there (a hook may drop one).
      return updated !== undefined && stored?.any === tokens.any && (!tokens.long || stored?.long === tokens.long);
    }, (error) => {
      console.error(`[${Constants.MODULE_ID}] gem rest count not written`, error);
      return false;
    });
    if (!GemEventIndex.has(actor, event) && !GemEventIndex.restExpiring(actor, type).length && !ending.length) return marked;
    return GemEventSequencer.run(`gem-events:${actor.uuid}`, async () => {
      const stored = await marked;
      // Picks this rest ends: a late answer is refused by the generation just
      // stored; the mark goes now, so a pick whose client went away (a reload
      // with the prompt open) does not stay pending forever. Unstored, the
      // marks stay: the next rest counts and clears them.
      for (const entry of stored ? ending : []) {
        const hostItem = actor.items?.get?.(entry.itemId);
        if (!hostItem) continue;
        try {
          await SocketService.clearPendingTemporary(hostItem, entry.gemInstanceId, entry.automationId);
        } catch (error) {
          console.error(`[${Constants.MODULE_ID}] pending temporary grant mark not cleared`, error);
        }
      }
      // Read after the earlier work of this actor on this client, so a grant it just made ends too.
      const expiring = GemEventIndex.restExpiring(actor, type);
      const failed = expiring.length ? await GemEventTemporaryService.expire(actor, expiring) : new Set();
      for (const target of GemAutomationRunner.targets(actor, event)) {
        // A host whose grants did not end runs nothing more in this rest (§19.4).
        if (failed.has(target.itemId)) continue;
        try {
          await GemAutomationRunner.run({ ...target, event, occurrence, rests });
        } catch (error) {
          // One gem failing does not stop the others.
          console.error(`[${Constants.MODULE_ID}] gem rest event failed`, error);
        }
      }
    });
  }
}
