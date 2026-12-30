import { Constants } from "../Constants.js";
import { ItemResolver } from "../ItemResolver.js";
import { SocketStore } from "../SocketStore.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { GemEventCatalog } from "../../domain/gems/events/GemEventCatalog.js";
import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { drawKeys, eligibility, selectionStep, UNAVAILABLE_TEMPORARY } from "../../domain/gems/events/gemEventGrants.js";
import { extractionOccurrence, insertionOccurrence } from "../../domain/gems/events/gemEventKeys.js";
import { isInstanceHiddenFor } from "../../domain/gems/events/gemEventText.js";
import { restCounts, restGeneration } from "../../domain/gems/events/gemEventRests.js";
import { ItemSheetSync } from "../support/ItemSheetSync.js";
import { GemConsequenceRunner } from "./GemConsequenceRunner.js";
import { GemEventIndex } from "./GemEventIndex.js";
import { GemEventInstanceService } from "./GemEventInstanceService.js";
import { GemEventPlanner } from "./GemEventPlanner.js";
import { GemEventPromptService } from "./GemEventPromptService.js";
import { GemEventTemporaryService } from "./GemEventTemporaryService.js";
import { SocketService } from "./SocketService.js";
import { durationText, runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * Runs gem automations (architecture-cr6.md §4.2, §15.6, §16.3): one
 * automation's consequences in list order, one failing never stopping the
 * next, as SC Resources runs its own.
 *
 * - Inserted: after the insertion is committed, exactly the automations the
 *   plan fired; the grant came in with the insertion and counts as done.
 * - Extracted: after the removal is committed, from the plan's snapshot; the
 *   instance's "until extracted" effects leave first.
 * - While socketed (rests, hit points, turns): on the actor's sequencer, read from
 *   the slot as it is, with the automation's own checks.
 *
 * Grants (`regrant`, `tempGrant`) are each one verified commit of the host,
 * at their place in the list; `{granted}` names what the last one granted.
 * While the gem is meant to be socketed, each consequence first checks that
 * the socket still holds the instance, by identity (`gem-gone`).
 */
export class GemAutomationRunner {
  static DEPTH = 1;

  /**
   * The index's sockets with an automation of `event` on `actor`, in item
   * then slot then list order, each with its host item (looked up by id).
   */
  static targets(actor, event) {
    const position = (item) => [Number(item?.sort) || 0, String(item?.id ?? "")];
    return GemEventIndex.entries(actor, event)
      .map((entry) => ({ ...entry, hostItem: actor.items?.get?.(entry.itemId) ?? null }))
      .filter((entry) => entry.hostItem)
      .sort((left, right) => {
        const [leftSort, leftId] = position(left.hostItem);
        const [rightSort, rightId] = position(right.hostItem);
        return leftSort - rightSort || leftId.localeCompare(rightId) || left.slotIndex - right.slotIndex;
      });
  }

  /** The actor's combat right now, `{ combatId, round, turn }`, or null. Read synchronously. */
  static combatOf(actor) {
    if (!actor) return null;
    const inCombat = (combat) => Boolean(combat?.started !== false && (
      combat?.getCombatantsByActor?.(actor)?.length
      ?? Array.from(combat?.combatants ?? []).some((combatant) => combatant?.actor?.uuid === actor.uuid)
    ));
    const viewed = globalThis.game?.combat;
    const combat = inCombat(viewed) ? viewed : Array.from(globalThis.game?.combats ?? []).find(inCombat);
    return combat ? { combatId: combat.id, round: Number(combat.round) || 0, turn: Number(combat.turn) || 0 } : null;
  }

  /**
   * One occurrence of a rest, hit point or turn event on one socket.
   * @param {object} occurrence
   * @param {Item} occurrence.hostItem
   * @param {number} occurrence.slotIndex
   * @param {string} occurrence.gemInstanceId
   * @param {string} occurrence.automationId
   * @param {string} occurrence.event  The catalog id ("damageTaken", "shortRest"...).
   * @param {string} [occurrence.occurrence]  Its identity (gemEventKeys.js), for SC Resources' keys.
   * @param {number|null} [occurrence.amount]  Hit points lost, regained, or held before dropping to 0.
   * @param {{ combatId, round, turn }|null} [occurrence.combat]  The actor's combat when it happened,
   *   null if out of combat then; left out, it is read when needed.
   * @param {{ any: string, long: string }} [occurrence.rests]  The actor's rest generations when it
   *   happened (gemEventRests.js); now when left out.
   * @param {Function} [occurrence.onAccepted]  Called once the automation is accepted (enabled,
   *   condition true, valid), before it runs: a limit is used only then.
   * @returns {Promise<boolean>} Whether it ran.
   */
  static async run({ hostItem: queuedHost, slotIndex: queuedIndex, gemInstanceId, automationId, event, occurrence = null, amount = null, combat = undefined, rests = undefined, onAccepted = null }) {
    const hostItem = GemAutomationRunner.#currentHost(queuedHost);
    if (!hostItem) return false;
    const restsAtOccurrence = rests ?? restCounts(hostItem.actor);
    // The run may have waited in the actor's queue: an earlier socket removed
    // meanwhile moves the gem down. It is found by its instance, now.
    const slots = SocketStore.peekSlots(hostItem);
    const slotIndex = slots[queuedIndex]?._gemInstanceId === gemInstanceId
      ? queuedIndex
      : slots.findIndex((entry) => entry?._gemInstanceId === gemInstanceId);
    const slot = slots[slotIndex];
    if (!gemInstanceId || !slot?._gemData) return false;
    const source = ItemResolver.expandSnapshot(slot._gemData);
    const config = GemEventSchema.read(source);
    const automation = config.automations.find((entry) => entry.id === automationId && entry.event === event);
    if (!automation?.enabled || !GemEventPlanner.conditionHolds(automation, hostItem)) return false;
    // Only this automation is checked, against the config read once.
    if (GemEventSchema.errors(GemEventSchema.validateAutomation(automation, { config, gem: source, normalized: true })).length) return false;
    onAccepted?.();
    await GemAutomationRunner.#runAutomation(automation, {
      hostItem,
      slotIndex,
      gemInstanceId,
      source,
      event,
      occurrence: occurrence ?? `${event}${foundry.utils.randomID()}`,
      amount,
      combat,
      rests: restsAtOccurrence,
      extracted: false
    });
    return true;
  }

  /**
   * After an insertion was committed: the automations `run` (ids the plan
   * fired, in order) of the gem instance `gemInstanceId`. Nothing is
   * evaluated again: the plan and the commit already agreed on them.
   * @param {{ any: string, long: string }} [rests]  The actor's rest generations when the insertion
   *   happened, captured once by the caller before its own awaits; now when left out. Every
   *   automation of the insertion uses them: a rest while one prompts ends the later ones' grants too.
   */
  static async runInserted({ hostItem, slotIndex: insertedIndex, gemInstanceId, run = [], rests = undefined }) {
    if (!run?.length || !gemInstanceId) return;
    const restsAtInsertion = rests ?? restCounts(hostItem?.actor);
    const current = GemAutomationRunner.#currentHost(hostItem);
    // An earlier socket removed meanwhile (the replaced gem's Extracted) moves the gem down: found by its instance.
    const slots = SocketStore.peekSlots(current);
    const slotIndex = slots[insertedIndex]?._gemInstanceId === gemInstanceId
      ? insertedIndex
      : slots.findIndex((entry) => entry?._gemInstanceId === gemInstanceId);
    const slot = slots[slotIndex];
    if (!slot?._gemData) return;
    const source = ItemResolver.expandSnapshot(slot._gemData);
    const config = GemEventSchema.read(source);
    for (const id of run) {
      const automation = config.automations.find((entry) => entry.id === id && entry.event === GemEventSchema.EVENT_INSERTED);
      if (!automation) continue;
      try {
        await GemAutomationRunner.#runAutomation(automation, {
          hostItem: current,
          slotIndex,
          gemInstanceId,
          source,
          event: GemEventSchema.EVENT_INSERTED,
          occurrence: insertionOccurrence(gemInstanceId),
          amount: null,
          combat: undefined,
          rests: restsAtInsertion,
          extracted: false
        });
      } catch (error) {
        console.error(`[${Constants.MODULE_ID}] gem Inserted automation failed`, error);
      }
    }
  }

  /**
   * After a removal was committed (`extraction` from GemEventPlanner.planExtraction):
   * its Extracted automations run, from the snapshot the plan captured. Its
   * inline effects on the host item already left with the gem's copies.
   */
  static async runExtracted(extraction) {
    if (!extraction) return;
    const { hostItem, slot, source, gemInstanceId, fired = [] } = extraction;
    const config = GemEventSchema.read(source);
    for (const id of fired) {
      const automation = config.automations.find((entry) => entry.id === id && entry.event === GemEventSchema.EVENT_EXTRACTED);
      if (!automation) continue;
      try {
        await GemAutomationRunner.#runAutomation(automation, {
          hostItem,
          slotIndex: null,
          gemInstanceId,
          source,
          event: GemEventSchema.EVENT_EXTRACTED,
          occurrence: extractionOccurrence(gemInstanceId),
          amount: null,
          combat: undefined,
          rests: null,
          extracted: true,
          messageSlot: slot,
          granted: slot?._gemEvents?.inserted?.grant?.names ?? []
        });
      } catch (error) {
        console.error(`[${Constants.MODULE_ID}] gem Extracted automation failed`, error);
      }
    }
  }

  static async #runAutomation(automation, run) {
    const { hostItem: originalHost, gemInstanceId, source, event, extracted } = run;
    // `{granted}`: what the socket holds, until a grant of this automation names what it granted.
    let granted = run.granted ?? null;
    const tempGrant = automation.consequences.find((consequence) => consequence.type === GemConsequenceModel.TEMP_GRANT) ?? null;
    const extra = {
      ...(run.amount === null || run.amount === undefined ? {} : { amount: String(run.amount) }),
      ...(tempGrant ? { duration: durationText(tempGrant.duration) } : {})
    };
    const flavor = GemAutomationRunner.#flavor(event);
    for (const consequence of automation.consequences) {
      try {
        // A socketed gem's automation acts only while the socket holds that instance (§15.3, §16.3).
        const located = extracted ? null : GemAutomationRunner.#locate(originalHost, gemInstanceId);
        if (!extracted && !located) {
          console.warn(`[${Constants.MODULE_ID}] gem consequence skipped (gem-gone)`, { gemInstanceId, automationId: automation.id, consequenceId: consequence.id });
          continue;
        }
        const hostItem = located?.hostItem ?? originalHost;
        const slotIndex = located?.slotIndex ?? run.slotIndex;
        switch (consequence.type) {
          case GemConsequenceModel.GRANT:
            // It came in with the insertion (the plan applied it in that commit).
            break;
          case GemConsequenceModel.REGRANT: {
            const names = await GemAutomationRunner.#regrant({ hostItem, slotIndex, automation, event, gemInstanceId, source });
            if (names) granted = names;
            break;
          }
          case GemConsequenceModel.TEMP_GRANT:
            granted = await GemAutomationRunner.#tempGrant({ hostItem, slotIndex, automation, consequence, event, gemInstanceId, run });
            break;
          default: {
            const slot = extracted ? run.messageSlot : SocketStore.peekSlots(hostItem)[slotIndex];
            await GemConsequenceRunner.run(consequence, {
              actor: hostItem?.actor ?? null,
              hostItem,
              gemInstanceId,
              automation,
              event,
              amount: run.amount,
              depth: GemAutomationRunner.DEPTH,
              occurrence: run.occurrence,
              gemName: ItemResolver.getSlotGemMeta(slot ?? {}).name ?? source?.name ?? "",
              flavor,
              extracted,
              renderMessage: (message) => GemEventPlanner.renderMessages([{
                step: message,
                gemSource: source,
                granted: granted ?? GemAutomationRunner.#grantNames(slot),
                flavor,
                fromSlot: true,
                extra
              }], { hostItem, slot })[0]
            });
          }
        }
      } catch (error) {
        console.error(`[${Constants.MODULE_ID}] gem consequence failed`, { automationId: automation.id, consequenceId: consequence.id, error });
      }
    }
  }

  /**
   * A new pick for the gem's grant, committed as a diff. A permanent grant is
   * changed only by the GM's "Ask again". The names granted after it, or null.
   */
  static async #regrant({ hostItem, slotIndex, automation, event, gemInstanceId, source }) {
    const slot = SocketStore.peekSlots(hostItem)[slotIndex];
    const state = GemEventSchema.normalizeInstanceState(slot?._gemEvents);
    const grant = state?.inserted?.grant ?? null;
    const fixed = GemEventSchema.readFixed(source);
    if (!grant || grant.permanent || fixed) return null;
    const pick = await GemEventInstanceService.newSelection({ hostItem, slotIndex, slot, mode: "rest", subEvent: event });
    if (pick.status !== "picked") return null;
    if (pick.same) return grant.names;
    const result = await SocketService.commitGemGrants(hostItem, slotIndex, {
      gemInstanceId,
      expectedKeys: pick.current,
      keys: pick.keys,
      userId: pick.userId,
      rolled: pick.rolled,
      automationId: automation.id,
      ...(GemEventCatalog.isRest(event) ? { rest: { event, automationId: automation.id } } : {})
    });
    if (!result.success) return null;
    return result.data.names ?? [];
  }

  /** A temporary grant, committed on its own. The names it granted (none when it granted nothing). */
  static async #tempGrant({ hostItem, slotIndex, automation, consequence, event, gemInstanceId, run }) {
    const slot = SocketStore.peekSlots(hostItem)[slotIndex];
    const source = ItemResolver.expandSnapshot(slot._gemData);
    const state = GemEventSchema.normalizeInstanceState(slot._gemEvents);
    try {
      return await GemAutomationRunner.#commitTemporary({ hostItem, slotIndex, slot, source, state, automation, consequence, event, gemInstanceId, run });
    } finally {
      // An Inserted pick ended: still marked pending (cancelled, refused, nothing granted), it is no longer.
      // A written pick already took the mark out in its own commit.
      if (event === GemEventSchema.EVENT_INSERTED) await GemAutomationRunner.#endPending(hostItem, gemInstanceId, automation.id);
    }
  }

  static async #endPending(hostItem, gemInstanceId, automationId) {
    const slot = SocketStore.peekSlots(GemAutomationRunner.#currentHost(hostItem)).find((entry) => entry?._gemInstanceId === gemInstanceId);
    if (!slot?._gemEvents?.pendingTemporary?.some((entry) => entry?.automationId === automationId)) return;
    try {
      await SocketService.clearPendingTemporary(hostItem, gemInstanceId, automationId);
    } catch (error) {
      console.error(`[${Constants.MODULE_ID}] pending temporary grant mark not cleared`, error);
    }
  }

  static async #commitTemporary({ hostItem, slotIndex, slot, source, state, automation, consequence, event, gemInstanceId, run }) {
    const temporary = await GemAutomationRunner.#pickTemporary({
      hostItem, slotIndex, slot, source, state, step: consequence, automationId: automation.id, event, amount: run.amount, combat: run.combat
    });
    if (!temporary) return [];
    // A grant until the next rest carries the generation it was picked with:
    // the host's queue drops it after a rest that ends it.
    const change = {
      gemInstanceId,
      expectedKeys: state?.inserted?.grant?.keys ?? [],
      automationId: automation.id,
      temporary: temporary.expires.type === "rounds"
        ? temporary
        : { ...temporary, restCount: restGeneration(run.rests ?? restCounts(hostItem.actor), temporary.expires.type) }
    };
    const result = await SocketService.commitGemGrants(hostItem, slotIndex, change);
    if (!result.success) return [];
    // Its last round may have passed while it was being written: that round's hook could not find it yet.
    if (temporary.expires.type === "rounds") {
      const combat = game.combats?.get?.(temporary.expires.combatId);
      if (!combat || Number(combat.round) >= temporary.expires.round) {
        await GemEventTemporaryService.expire(hostItem.actor, [{ itemId: hostItem.id, slotIndex, gemInstanceId, tempId: temporary.tempId }]);
      }
    }
    return result.data.temporaryNames ?? [];
  }

  /**
   * A temporary grant's pick (§17.3), or null: never a ref the socket holds
   * (its grant, another temporary grant), N preserved, all when N covers
   * them, a draw, or the owner's prompt. One that lasts rounds needs the
   * actor in a combat.
   */
  static async #pickTemporary({ hostItem, slotIndex, slot, source, state, step, automationId, event, amount, combat }) {
    // Only a grant for rounds reads the combat, and only when the occurrence did not capture it:
    // out of combat when it happened (null) stays out of combat.
    if (step.duration?.type === "rounds") {
      if (combat === undefined) combat = GemAutomationRunner.combatOf(hostItem.actor);
      if (!combat) {
        // Shown on this client only: nothing is written to say so.
        GemAutomationRunner.#notifyOutOfCombat(hostItem, slot, event);
        return null;
      }
    }
    const exclude = [
      ...(state?.inserted?.grant?.refs ?? []),
      ...(state?.temporary ?? []).flatMap((entry) => entry.refs.map((ref) => ({ ref, reason: UNAVAILABLE_TEMPORARY })))
    ];
    const checked = eligibility(source, hostItem, step, { exclude });
    const eligible = checked.filter((entry) => entry.eligible);
    if (eligible.length < step.count) return null;

    let keys;
    if (step.count === step.options.length) {
      keys = eligible.map((entry) => entry.key);
    } else if (step.mode === GemEventSchema.MODE_RANDOM) {
      keys = drawKeys(eligible.map((entry) => entry.key), step.count);
    } else {
      const answer = await GemEventPromptService.requestSelection({
        hostItem,
        slotIndex,
        gemRef: { instanceId: slot._gemInstanceId },
        event: GemEventPromptService.TARGET_TEMPORARY,
        step,
        count: step.count,
        unavailable: Object.fromEntries(checked.filter((entry) => !entry.eligible).map((entry) => [entry.key, entry.reason])),
        mode: "temp",
        subEvent: event,
        amount,
        gemName: isInstanceHiddenFor(hostItem, slot, game.user) ? "" : (ItemResolver.getSlotGemMeta(slot).name ?? "")
      });
      if (answer.status !== "answered" || answer.kept) return null;
      keys = answer.keys;
    }
    const duration = step.duration ?? { type: "untilShortRest" };
    return {
      tempId: foundry.utils.randomID(),
      stepId: step.id,
      automationId,
      keys,
      expires: duration.type === "rounds"
        ? { type: "rounds", combatId: combat.combatId, round: (combat.currentRound ?? combat.round) + Number(duration.rounds) }
        : { type: duration.type }
    };
  }

  /** The host item as it is now, and the index of the socket holding `gemInstanceId` there; null when none does. */
  static #locate(hostItem, gemInstanceId) {
    if (!gemInstanceId) return null;
    const current = GemAutomationRunner.#currentHost(hostItem);
    const slotIndex = SocketStore.peekSlots(current).findIndex((slot) => slot?._gemInstanceId === gemInstanceId);
    return slotIndex >= 0 ? { hostItem: current, slotIndex } : null;
  }

  static #currentHost(hostItem) {
    return ItemSheetSync.resolve(hostItem, { requireExistingEmbedded: true });
  }

  static #grantNames(slot) {
    return GemEventSchema.normalizeInstanceState(slot?._gemEvents)?.inserted?.grant?.names ?? [];
  }

  static #notifyOutOfCombat(hostItem, slot, event) {
    const hidden = isInstanceHiddenFor(hostItem, slot, game.user);
    ui.notifications?.info?.(runtimeLabel("Toast.SkippedOutOfCombat", {
      gem: hidden ? GemConcealmentService.placeholderName() : (ItemResolver.getSlotGemMeta(slot).name ?? ""),
      event: runtimeLabel(`Catalog.${event}`)
    }));
  }

  static #flavor(event) {
    if (event === GemEventSchema.EVENT_INSERTED) return runtimeLabel("Chat.Inserted");
    if (event === GemEventSchema.EVENT_EXTRACTED) return runtimeLabel("Chat.Extracted");
    if (event === "shortRest") return runtimeLabel("Chat.ShortRest");
    if (event === "longRest") return runtimeLabel("Chat.LongRest");
    return runtimeLabel("Chat.SubEvent", { event: runtimeLabel(`Catalog.${event}`) });
  }
}
