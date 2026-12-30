/**
 * dnd5e's combat, as far as turns go: Foundry awaits each phase, dnd5e starts
 * that phase's recovery without awaiting it and reports it for each combatant.
 *
 * - `onStartTurn` / `onEndTurn`: what another module does inside the phase.
 * - `recoverNative`: one combatant's recovery; answering false cancels it.
 * - `call`: dnd5e's hooks. One combatant's recovery passes the same periods
 *   list to all of them, and its first one fires as the types are read.
 */
export function createCombatClass({
  onStartTurn = async () => {}, onEndTurn = async () => {}, recoverNative = async () => {}, call = () => {}
} = {}) {
  return class Combat {
    async _manageTurnEvents() {
      const { previous, current } = this;
      await this._onEndTurn(previous.combatant, previous);
      await this._onStartTurn(current.combatant, current);
    }

    async _onStartRound() {
      await Promise.resolve();
      this._recoverUses({ round: true });
    }

    async _onStartTurn(combatant, state) {
      await Promise.resolve();
      this._recoverUses({ turn: true, turnStart: combatant });
      await onStartTurn.call(this, combatant, state);
    }

    async _onEndTurn(combatant, state) {
      await Promise.resolve();
      this._recoverUses({ turnEnd: combatant });
      await onEndTurn.call(this, combatant, state);
    }

    async _recoverUses(types) {
      for (const combatant of this.combatants) {
        if (combatant.isDefeated) continue;
        const periods = Object.entries(types).filter(([, value]) => value === true || value === combatant).map(([period]) => period);
        if (periods.length) await this.recoverCombatUses(combatant, periods);
      }
    }

    /** `Combatant#recoverCombatUses`, which a macro may also call on its own. */
    async recoverCombatUses(combatant, periods) {
      call("dnd5e.preCombatRecovery", combatant, periods);
      if (await recoverNative(combatant, periods) === false) return;
      call("dnd5e.postCombatRecovery", combatant, periods);
    }
  };
}
