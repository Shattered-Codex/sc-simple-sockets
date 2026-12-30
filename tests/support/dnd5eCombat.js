/**
 * dnd5e's combat, as far as turns go: Foundry awaits each phase, dnd5e starts
 * that phase's recovery without awaiting it and reports it for each combatant.
 *
 * - `onStartTurn` / `onEndTurn`: what another module does inside the phase.
 * - `recoverNative`: one combatant's recovery; answering false cancels it.
 * - `notify`: dnd5e's `dnd5e.postCombatRecovery` hook.
 */
export function createCombatClass({
  onStartTurn = async () => {}, onEndTurn = async () => {}, recoverNative = async () => {}, notify = () => {}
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
        const periods = Object.keys(types).filter((period) => types[period] === true || types[period] === combatant);
        if (!periods.length || await recoverNative(combatant, periods) === false) continue;
        notify(combatant, periods);
      }
    }
  };
}
