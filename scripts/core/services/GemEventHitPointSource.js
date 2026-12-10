import { Constants } from "../Constants.js";
import { ScResourcesBridge } from "../integrations/sc-resources/ScResourcesBridge.js";
import { GemEventChain } from "../support/GemEventChain.js";
import { GemEventLimiter } from "../support/GemEventLimiter.js";
import { GemEventSequencer } from "../support/GemEventSequencer.js";
import { GemEventCoordinator } from "./GemEventCoordinator.js";
import { GemEventIndex } from "./GemEventIndex.js";
import { GemAutomationRunner } from "./GemAutomationRunner.js";
import { restCounts } from "../../domain/gems/events/gemEventRests.js";
import { hitPointOccurrence } from "../../domain/gems/events/gemEventKeys.js";

const HP_EVENTS = Object.freeze(["damageTaken", "healed", "droppedToZero"]);

/**
 * Hit point automations (architecture.md §17.2, §18.1, §18.5, §19.1;
 * architecture-cr6.md §15.1, §17). `preUpdateActor`, on the client that
 * updates, stamps a root update that touches the hit points of an actor with
 * hit point automations; every client gets `updateActor`, and only the
 * actor's executor runs the automations, once per stamp, after the update.
 * An update a consequence caused (ours, SC Resources', or the system's for
 * one of ours, announced through GemEventChain) is never stamped. Both hooks
 * leave in O(1), with no await and no item read, for anything else: a cold
 * or empty index, an update without hit points, an actor without these
 * automations, another client.
 */
export class GemEventHitPointSource {
  /** Update option, in the module's namespace: `{ [actorUuid]: { key, hp: { value, temp } } }`. */
  static STAMPS = "hpEvents";
  static #registered = false;

  static register() {
    if (GemEventHitPointSource.#registered) return;
    GemEventHitPointSource.#registered = true;
    Hooks.on("preUpdateActor", (actor, changes, options) => {
      GemEventHitPointSource.onPreUpdate(actor, changes, options);
    });
    Hooks.on("updateActor", (actor, changes, options) => {
      GemEventHitPointSource.onUpdate(actor, changes, options);
    });
    Hooks.on("deleteCombat", (combat) => GemEventLimiter.forgetCombat(combat?.id));
    GemEventIndex.onInstancesLeft((ids) => GemEventLimiter.forgetInstances(ids));
  }

  /**
   * Hot. Stamps the update, for this actor, with a key and its hit points
   * before the update when it may fire hit point automations. A batch update
   * (area damage, group healing) shares one options object between all its
   * actors, so each entry is keyed by the actor's UUID: the dnd5e copy in
   * `options.dnd5e.hp` holds only the last actor's.
   */
  static onPreUpdate(actor, changes, options) {
    // An update a consequence announced (dnd5e's applyDamage): marked as chained, for any actor. O(1) when none is.
    if (GemEventChain.consume(actor, options)) return;
    if (GemEventIndex.state !== GemEventIndex.READY) return;
    // A world without gem events: every actor read already (world actors at
    // ready, the scene's tokens at canvasReady) leaves here, nothing read.
    if (GemEventIndex.count === 0 && GemEventIndex.isRead(actor)) return;
    if (!GemEventHitPointSource.#touchesHitPoints(changes)) return;
    // A token of a scene this client has not loaded (a macro, say) is read
    // once, here: it may hold the world's only gem with automations.
    GemEventIndex.ensureActor(actor);
    if (GemEventIndex.count === 0 || !GemEventHitPointSource.#listens(actor)) return;
    // Updates the module's own gem events make do not chain (§17.4), nor SC Resources' consequences.
    if (!options || options[Constants.MODULE_ID]?.gemEventDepth) return;
    if (ScResourcesBridge.depthOf(options) > 0) return;
    const hp = actor.system?.attributes?.hp;
    if (!hp || !actor.uuid) return;
    // The module's options are copied once per operation, never edited in the caller's object.
    if (!options[Constants.MODULE_ID]?.[GemEventHitPointSource.STAMPS]) {
      options[Constants.MODULE_ID] = { ...(options[Constants.MODULE_ID] ?? {}), [GemEventHitPointSource.STAMPS]: {} };
    }
    options[Constants.MODULE_ID][GemEventHitPointSource.STAMPS][actor.uuid] = {
      key: foundry.utils.randomID(),
      hp: { value: Number(hp.value) || 0, temp: Number(hp.temp) || 0 },
      // The hit point events this client holds for the actor: another client missing one reads the actor again.
      events: HP_EVENTS.filter((event) => GemEventIndex.has(actor, event))
    };
  }

  /**
   * Hot. On the executor, the automations this update fires, queued on the
   * actor's sequencer after the dedupe and the limits (each automation its
   * own limit, in list order).
   * @returns {Promise|null} The queued run, for tests; null when nothing runs.
   */
  static onUpdate(actor, changes, options) {
    const stamp = options?.[Constants.MODULE_ID]?.[GemEventHitPointSource.STAMPS]?.[actor?.uuid];
    if (!stamp?.key || options.isRest || options.isAdvancement || options[Constants.MODULE_ID].gemEventDepth) return null;
    // The stamp was put on the update as sent (a sheet sends its whole form,
    // value and temp included); this is the confirmed diff. A change of
    // capacity alone (max, tempmax) is not an event.
    if (!GemEventHitPointSource.#touchesHitPoints(changes)) return null;
    // Only stamped updates get here: the client that stamped it found hit point automations.
    GemEventIndex.ensureActor(actor);
    // This client lacks an event the stamping client holds: its copy of the
    // actor differs (a token's base actor changed with no item hook of the
    // token's own). Read it again. Rare; reading is right then.
    const missing = Array.isArray(stamp.events)
      ? stamp.events.some((event) => HP_EVENTS.includes(event) && !GemEventIndex.has(actor, event))
      : !GemEventHitPointSource.#listens(actor);
    if (missing) GemEventIndex.rereadActor(actor);
    if (!GemEventHitPointSource.#listens(actor)) return null;
    if (!GemEventCoordinator.isExecutor(actor)) return null;

    const { key, hp: before } = stamp;
    const now = actor.system?.attributes?.hp;
    if (!before || !now) return null;
    const total = (hp) => (Number(hp.value) || 0) + (Number(hp.temp) || 0);
    // Damage: the hit points lost, temporary ones absorbed included. Healing:
    // only current hit points regained; gaining temporary hit points is not healing.
    const lost = total(before) - total(now);
    const regained = (Number(now.value) || 0) - (Number(before.value) || 0);
    const occurrences = [];
    if (lost > 0) occurrences.push({ event: "damageTaken", amount: lost, suffix: "d" });
    if (regained > 0) occurrences.push({ event: "healed", amount: regained, suffix: "h" });
    if (Number(before.value) > 0 && Number(now.value) <= 0) {
      occurrences.push({ event: "droppedToZero", amount: Number(before.value), suffix: "z" });
    }
    // Only new events this actor listens to go on, before anything else is read.
    const fresh = occurrences.filter(({ event, suffix }) => GemEventIndex.has(actor, event)
      && GemEventLimiter.firstTime(`${key}-${suffix}`));
    if (!fresh.length) return null;
    const targets = fresh.flatMap(({ event, amount, suffix }) => GemAutomationRunner.targets(actor, event)
      .map((target) => ({ ...target, event, amount, occurrence: hitPointOccurrence(key, suffix) })));

    // The combat is read now, while the update is current (§18.5), and only
    // when a limit or a grant for rounds needs it (the slot marker says so).
    const needsCombat = targets.some((target) => (target.limit && target.limit !== "every") || target.rounds);
    const combat = needsCombat ? GemAutomationRunner.combatOf(actor) : undefined;
    const rests = restCounts(actor);
    const work = targets
      .filter((target) => GemEventLimiter.allows(target, combat ?? null))
      .map((target) => ({ ...target, combat, rests }));
    if (!work.length) return null;
    return GemEventSequencer.run(`gem-events:${actor.uuid}`, async () => {
      for (const target of work) {
        try {
          // Checked again in the queue (an earlier run may have used the limit); used only once the runner accepts it.
          if (!GemEventLimiter.allows(target, target.combat ?? null)) continue;
          await GemAutomationRunner.run({ ...target, onAccepted: () => GemEventLimiter.record(target, target.combat ?? null) });
        } catch (error) {
          console.error(`[${Constants.MODULE_ID}] gem hit point event failed`, error);
        }
      }
    });
  }

  static #listens(actor) {
    return HP_EVENTS.some((event) => GemEventIndex.has(actor, event));
  }

  /** O(1): the update's own properties, expanded or flattened. */
  /**
   * O(1): whether the update sets current or temporary hit points. A change
   * of capacity alone (max, tempmax) is not an event: dnd5e derives the
   * current value from it, which no one lost or regained.
   */
  static #touchesHitPoints(changes) {
    if (!changes || typeof changes !== "object") return false;
    const hp = changes.system?.attributes?.hp;
    if (hp && typeof hp === "object" && (Object.hasOwn(hp, "value") || Object.hasOwn(hp, "temp"))) return true;
    return Object.hasOwn(changes, "system.attributes.hp.value") || Object.hasOwn(changes, "system.attributes.hp.temp");
  }
}
