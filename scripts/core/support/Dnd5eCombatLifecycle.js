import { Constants } from "../Constants.js";

/**
 * Foundry supplies the original turn context to its combat lifecycle methods.
 * dnd5e starts native use recovery there without awaiting it. Capture that
 * specific recovery so work for the same turn can wait for its results.
 */
export class Dnd5eCombatLifecycle {
  static #installed = new WeakSet();
  /** Combat → phases whose callback or native recovery is still running. */
  static #phases = new WeakMap();
  /** The phase whose types dnd5e read last, with them: it may be starting a combatant's recovery. */
  static #starting = null;
  /** Periods list of one combatant's recovery, the same in all of dnd5e's hooks → its phase. */
  static #phaseOf = new WeakMap();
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
    Hooks.on("dnd5e.preCombatRecovery", (combatant, periods) => {
      const { phase, types } = this.#starting ?? {};
      this.#starting = null;
      // The types are also read for a combatant with nothing to recover: what
      // starts next may be another recovery, such as initiative.
      const own = Object.keys(types ?? {}).filter((period) => types[period] === true || types[period] === combatant);
      if (phase && own.join() === periods.join()) this.#phaseOf.set(periods, phase);
    });
    this.#installed.add(prototype);
  }

  /**
   * Take successful native recovery notifications of the combatants a tracked
   * phase orders, one for each. Every other recovery stays with the caller.
   */
  static collectRecovery(combatant, periods) {
    const recovery = this.#phaseOf.get(periods)?.recoveries.get(combatant?.id);
    if (!recovery || recovery.settled) return false;
    recovery.settled = true;
    recovery.resolve(periods);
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
    const phase = { kind, combatant, recoveries: new Map(), native: null };
    const phases = this.#phases.get(combat) ?? new Set();
    this.#phases.set(combat, phases.add(phase));
    // Never queue these calls: another module may await a companion's turn from
    // inside this one, and would wait for itself.
    const calling = (async () => wrapped.apply(combat, args))();
    // Defeated combatants and cancelled recoveries do not emit a hook.
    void calling.then(() => phase.native, () => phase.native).then(() => {
      phases.delete(phase);
      for (const recovery of phase.recoveries.values()) {
        recovery.settled = true;
        recovery.resolve(null);
      }
    });
    try {
      const recoveryFor = (id) => phase.recoveries.get(id)?.promise;
      const { ordered, run } = preparePhase(combat, kind, combatant, state, recoveryFor);
      for (const id of ordered) phase.recoveries.set(id, Promise.withResolvers());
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

  /** dnd5e's recovery always runs as it starts it; a phase that orders gem work only learns which ones are its own. */
  static #recoverUses(combat, wrapped, args) {
    this.#starting = null;
    const [types, ...rest] = args;
    const phase = Array.from(this.#phases.get(combat) ?? []).find((candidate) => (
      !candidate.native && types?.[candidate.kind] === (candidate.kind === "round" ? true : candidate.combatant)
    ));
    if (!phase) return wrapped.apply(combat, args);

    const native = wrapped.apply(combat, phase.recoveries.size ? [this.#marked(types, phase), ...rest] : args);
    phase.native = Promise.resolve(native).catch((error) => {
      console.error(`[${Constants.MODULE_ID}] dnd5e combat recovery failed:`, error);
    });
    return native;
  }

  /**
   * dnd5e reads the types for each combatant and starts that combatant's
   * recovery in the same step. Reading them says which phase it is for.
   */
  static #marked(types, phase) {
    const value = types[phase.kind];
    return Object.defineProperty({ ...types }, phase.kind, {
      enumerable: true,
      get: () => {
        const mark = { phase, types };
        this.#starting = mark;
        // Good for this step only: a recovery someone starts later is not the phase's.
        queueMicrotask(() => { if (this.#starting === mark) this.#starting = null; });
        return value;
      }
    });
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
