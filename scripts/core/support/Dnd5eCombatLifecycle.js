import { Constants } from "../Constants.js";
import { GemEventSequencer } from "./GemEventSequencer.js";

/**
 * Foundry supplies the original turn context to its combat lifecycle methods.
 * dnd5e starts native use recovery there without awaiting it. Capture that
 * specific recovery so work for the same turn can wait for its results.
 */
export class Dnd5eCombatLifecycle {
  static #installed = new WeakSet();
  /** Combat → phases whose Foundry callback is still running. */
  static #openPhases = new WeakMap();
  static #recovering = new WeakMap();
  static #transitions = new WeakMap();

  static install(CombatClass, preparePhase) {
    const prototype = CombatClass?.prototype;
    const phases = { _onEndTurn: "turnEnd", _onStartRound: "round", _onStartTurn: "turnStart" };
    if (!prototype || this.#installed.has(prototype)) return;
    if (["_manageTurnEvents", "_recoverUses", ...Object.keys(phases)].some((method) => typeof prototype[method] !== "function")) {
      console.warn(`[${Constants.MODULE_ID}] Combat lifecycle unavailable; gem turn events were not registered.`);
      return;
    }

    this.#wrap(prototype, "_manageTurnEvents", function (wrapped, ...args) {
      return Dnd5eCombatLifecycle.#manageTransitions(this, wrapped, args);
    });
    for (const [method, phase] of Object.entries(phases)) {
      this.#wrap(prototype, method, function (wrapped, ...args) {
        return Dnd5eCombatLifecycle.#onPhase(this, phase, wrapped, args, preparePhase);
      });
    }
    this.#wrap(prototype, "_recoverUses", function (wrapped, ...args) {
      return Dnd5eCombatLifecycle.#recoverUses(this, wrapped, args);
    });
    this.#installed.add(prototype);
  }

  /**
   * Take successful native recovery notifications of the combatants a tracked
   * phase orders. Every other recovery stays with the caller.
   */
  static collectRecovery(combatant, periods) {
    const phase = this.#recovering.get(combatant?.combat ?? combatant?.parent);
    if (!phase?.ordered.has(combatant?.id)) return false;
    const expected = phase.kind === "turnStart" && phase.combatant !== combatant ? "turn" : phase.kind;
    if (!periods?.includes?.(expected) || (periods.includes("turnStart") && periods.includes("turnEnd"))) return false;
    phase.completed.set(combatant.id, periods);
    return true;
  }

  static async #manageTransitions(combat, wrapped, args) {
    if (globalThis.game?.user?.isActiveGM === false) return wrapped.apply(combat, args);
    const batch = this.#transitions.get(combat) ?? { pending: 0, phases: [], order: new Map() };
    batch.pending += 1;
    this.#transitions.set(combat, batch);
    // The same initiative slot can pass from one combatant to another.
    // Record who entered or left it in the order the updates were received.
    for (const [kind, state] of [["turnEnd", combat.previous], ["turnStart", combat.current]]) {
      if (!state?.combatantId) continue;
      const key = this.#phaseKey(kind, state, state.combatantId);
      if (!batch.order.has(key)) batch.order.set(key, batch.order.size);
    }
    try {
      return await wrapped.apply(combat, args);
    } finally {
      batch.pending -= 1;
      if (!batch.pending) {
        this.#transitions.delete(combat);
        // A later update can enter Foundry's lifecycle between two awaited
        // callbacks of an earlier update. Queue gem work by its recorded turn.
        // Shared companions have no state of their own in combat history. At
        // their leader's position, their start still precedes their end.
        const order = ({ key, kind }) => batch.order.get(key) ?? (batch.order.size + Number(kind === "turnEnd"));
        batch.phases.sort((left, right) => left.round - right.round || left.turn - right.turn || order(left) - order(right));
        for (const { run } of batch.phases) this.#dispatch(run);
      }
    }
  }

  static #phaseKey(kind, state, id) {
    return `${state?.round}:${state?.turn}:${kind}:${id}`;
  }

  static #onPhase(combat, kind, wrapped, args, preparePhase) {
    const combatant = kind === "round" ? null : args[0];
    const state = kind === "round" ? args[0] : args[1];
    const phase = { kind, combatant, ordered: new Set(), completed: new Map(), native: null };
    // Never queue these calls: another module may await a companion's turn from
    // inside this one, and would wait for itself.
    const open = this.#openPhases.get(combat) ?? new Set();
    this.#openPhases.set(combat, open.add(phase));
    const calling = (async () => {
      try {
        return await wrapped.apply(combat, args);
      } finally {
        open.delete(phase);
      }
    })();
    const ready = calling.then(() => phase.native, () => phase.native).then(() => phase.completed);
    try {
      const { ordered, run } = preparePhase(combat, kind, combatant, state, ready);
      phase.ordered = ordered;
      const batch = this.#transitions.get(combat);
      if (batch) {
        batch.phases.push({
          round: state?.round ?? 0,
          turn: state?.turn ?? -1,
          key: this.#phaseKey(kind, state, combatant?.id),
          kind,
          run
        });
      } else this.#dispatch(run);
    } catch (error) {
      console.error(`[${Constants.MODULE_ID}] gem combat phase could not start:`, error);
    }
    return calling;
  }

  static #dispatch(run) {
    void run().catch((error) => {
      console.error(`[${Constants.MODULE_ID}] gem combat phase failed:`, error);
    });
  }

  static #recoverUses(combat, wrapped, args) {
    const [types] = args;
    const tracked = Array.from(this.#openPhases.get(combat) ?? []).find((phase) => (
      !phase.native && types?.[phase.kind] === (phase.kind === "round" ? true : phase.combatant)
    ));
    // The post-recovery hook does not identify its invocation. There can be
    // only one native recovery in flight per combat while we collect results.
    const native = GemEventSequencer.run(`sc-sockets-combat-recovery:${combat.id}`, async () => {
      if (tracked) this.#recovering.set(combat, tracked);
      try {
        return await wrapped.apply(combat, args);
      } finally {
        if (tracked) this.#recovering.delete(combat);
      }
    });
    if (tracked) {
      tracked.native = native.catch((error) => {
        console.error(`[${Constants.MODULE_ID}] dnd5e combat recovery failed:`, error);
      });
    }
    return native;
  }

  static #wrap(prototype, method, wrapper) {
    if (globalThis.libWrapper?.register) {
      try {
        libWrapper.register(Constants.MODULE_ID, `CONFIG.Combat.documentClass.prototype.${method}`, wrapper, "WRAPPER");
        return;
      } catch (error) {
        console.warn(`[${Constants.MODULE_ID}] Could not wrap Combat.${method} with libWrapper.`, error);
      }
    }
    const original = prototype[method];
    prototype[method] = function (...args) {
      return wrapper.call(this, original, ...args);
    };
  }
}
