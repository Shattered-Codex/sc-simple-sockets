import { Constants } from "../Constants.js";
import { Dnd5eCombatLifecycle } from "../support/Dnd5eCombatLifecycle.js";
import { GemEventLimiter } from "../support/GemEventLimiter.js";
import { GemEventSequencer } from "../support/GemEventSequencer.js";
import { GemEventCoordinator } from "./GemEventCoordinator.js";
import { GemEventIndex } from "./GemEventIndex.js";
import { GemAutomationRunner } from "./GemAutomationRunner.js";
import { GemRecoveryService } from "./GemRecoveryService.js";
import { restCounts } from "../../domain/gems/events/gemEventRests.js";
import { turnKey } from "../../domain/gems/events/gemEventKeys.js";

/**
 * The gem charges and automations of an actor with turn automations share its
 * queue, in combat phase order. Every other actor recovers its charges straight
 * from dnd5e's hook.
 */
export class GemEventTurnSource {
  static register() {
    Hooks.once("init", () => {
      if (game.system.id !== "dnd5e") return;
      Dnd5eCombatLifecycle.install(CONFIG.Combat?.documentClass, GemEventTurnSource.preparePhase);
    });
  }

  /**
   * Capture the targets and turn position before waiting for any recovery.
   * @returns {{ordered: Set<string>, run: Function}} The combatants whose recovery `run` takes over, and the work.
   */
  static preparePhase(combat, phase, combatant, state, ready) {
    const byActor = new Map();
    const ordered = new Set();
    const participants = phase === "turnEnd" ? [combatant] : combat.combatants;
    for (const participant of participants) {
      const actor = participant?.actor;
      if (!GemEventTurnSource.#hasTurnEvents(actor)) continue;
      ordered.add(participant.id);
      const entry = byActor.get(actor.uuid) ?? { actor, combatantIds: [] };
      entry.combatantIds.push(participant.id);
      byActor.set(actor.uuid, entry);
    }

    const bearer = combatant?.actor;
    const position = { combatId: combat.id, round: state?.round, turn: state?.turn };
    const occurrence = bearer && state && !state.skipped ? turnKey(position, combatant, phase) : null;
    const work = occurrence ? GemEventTurnSource.#targets(bearer, phase, occurrence) : [];
    // The last turn of a round ends with the combat already in the next one: a grant for rounds counts from there.
    const moment = phase === "turnEnd" ? { ...position, currentRound: combat.round } : position;
    const context = work.length ? { event: phase, occurrence, combat: moment, rests: restCounts(bearer) } : null;

    return { ordered, run: () => GemEventTurnSource.#queuePhase(byActor, bearer?.uuid, work, context, ready) };
  }

  static #queuePhase(byActor, bearerUuid, work, context, ready) {
    const runs = [];
    for (const { actor, combatantIds } of byActor.values()) {
      const targets = actor.uuid === bearerUuid ? work : [];
      runs.push(GemEventSequencer.run(`gem-events:${actor.uuid}`, async () => {
        const completed = await ready;
        for (const id of combatantIds) {
          const periods = completed.get(id);
          if (!periods) continue;
          try {
            await GemRecoveryService.recoverCombatCharges(actor, periods);
          } catch (error) {
            console.error(`[${Constants.MODULE_ID}] gem combat recovery failed:`, error);
          }
        }
        for (const target of targets) {
          try {
            await GemAutomationRunner.run({ ...target, ...context });
          } catch (error) {
            console.error(`[${Constants.MODULE_ID}] gem turn event failed:`, error);
          }
        }
      }));
    }
    return Promise.all(runs);
  }

  static #hasTurnEvents(actor) {
    if (!actor?.uuid) return false;
    GemEventIndex.ensureActor(actor);
    return GemEventIndex.has(actor, "turnStart") || GemEventIndex.has(actor, "turnEnd");
  }

  static #targets(actor, event, occurrence) {
    if (!GemEventIndex.has(actor, event) || !GemEventCoordinator.isExecutor(actor)) return [];
    // A GM who goes back a turn and forward again right away does not run it twice.
    if (!GemEventLimiter.firstTime(occurrence)) return [];
    return GemAutomationRunner.targets(actor, event);
  }
}
