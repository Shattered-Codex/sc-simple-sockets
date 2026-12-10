import { ItemResolver } from "../ItemResolver.js";
import { Dnd5eActivityCompatibility } from "../support/Dnd5eActivityCompatibility.js";
import { Dnd5eEffectCompatibility } from "../support/Dnd5eEffectCompatibility.js";
import { Constants } from "../Constants.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";

export class EffectService {
  
  /**
   * `selection`, from gem events, leaves out the passive effects a step
   * controls unless it applies them now: `{ controlledEffectIds, appliedEffectIds }`.
   * `{ onlyEffectIds }` copies those effects and nothing else (a grant swap
   * that keeps the copies already on the host, architecture.md §15.2);
   * `{ temp: { [effectId]: tempId } }` marks those copies as a temporary
   * grant's (§17.3), so only its expiry removes them.
   * The returned id map only holds the effects actually copied.
   */
  static async applyGemEffects(hostItem, slotIndex, gemItem, options = {}, selection = null) {
    const src = EffectService.#selectEffects(gemItem.effects?.contents ?? [], selection);
    if (!src.length) {
      return new Map();
    }
    const identity = ItemResolver.getSourceMeta(gemItem);
    const activityEffectIds = EffectService.#getActivityEffectIds(gemItem);
    const sourceEffectIds = src.map(eff => eff.id);
    const toCreate = src.map(eff => {
      const data = eff.toObject();
      delete data._id;
      data.name ||= identity.name ??
        Constants.localize("SCSockets.Effects.DefaultName", "Gem Effect");
      data.img ||= identity.img;
      data.disabled = false;
      if (EffectService.#isEnchantmentEffect(data)) {
        // Enchant activity profiles must stay unapplied on the host item.
        data.transfer = Dnd5eEffectCompatibility.enchantmentAppliesViaTransfer()
          && !activityEffectIds.has(eff.id);
        data.origin = EffectService.#getAppliedEnchantmentOrigin(data, eff, gemItem, hostItem);
        data.flags ??= {};
        data.flags.dnd5e ??= {};
        data.flags.dnd5e.enchantmentProfile ??= eff.id;
      } else {
        data.transfer = !activityEffectIds.has(eff.id);
        data.origin = hostItem.uuid;
      }
      data.flags ??= {};
      data.flags[Constants.MODULE_ID] ??= {};
      data.flags[Constants.MODULE_ID][Constants.FLAG_SOURCE_GEM] = {
        slot: slotIndex,
        sourceId: eff.id,
        type: data.type ?? "base",
        ...(selection?.temp?.[eff.id] ? { temp: selection.temp[eff.id] } : {})
      };
      return data;
    });
    const createdEffects = await hostItem.createEmbeddedDocuments("ActiveEffect", toCreate, options);
    return EffectService.#buildCreatedEffectIdMap(sourceEffectIds, createdEffects);
  }

  /**
   * Moves the effects of every socket after `removedIndex` down by one, as
   * the socket list does when that socket is removed. Effects keep their ids.
   * @returns {Promise<{applied: boolean, restore: object[]}>} Whether every
   *   effect moved (a hook can cancel the write without an error), and the
   *   updates that move them back, for `restoreSlots`.
   */
  static async shiftSlotsAfterRemoval(hostItem, removedIndex, options = {}) {
    const slotPath = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOURCE_GEM}.slot`;
    const slotOf = (effect) => Number(effect?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM]?.slot);
    const shifted = (hostItem?.effects?.contents ?? []).flatMap((effect) => {
      const slot = slotOf(effect);
      return Number.isInteger(slot) && slot > removedIndex ? [{ id: effect.id, slot }] : [];
    });
    const restore = shifted.map(({ id, slot }) => ({ _id: id, [slotPath]: slot }));
    if (!shifted.length) return { applied: true, restore };

    await hostItem.updateEmbeddedDocuments(
      "ActiveEffect",
      shifted.map(({ id, slot }) => ({ _id: id, [slotPath]: slot - 1 })),
      options
    );
    const current = new Map((hostItem.effects?.contents ?? []).map((effect) => [effect.id, effect]));
    const applied = shifted.every(({ id, slot }) => slotOf(current.get(id)) === slot - 1);
    return { applied, restore };
  }

  /** Undoes `shiftSlotsAfterRemoval` with the updates it returned. */
  static async restoreSlots(hostItem, restoreUpdates, options = {}) {
    if (restoreUpdates?.length) {
      await hostItem.updateEmbeddedDocuments("ActiveEffect", restoreUpdates, options);
    }
  }

  static #selectEffects(effects, selection) {
    if (Array.isArray(selection?.onlyEffectIds)) {
      const only = new Set(selection.onlyEffectIds);
      return effects.filter((effect) => only.has(effect.id));
    }
    const controlled = new Set(selection?.controlledEffectIds ?? []);
    if (!controlled.size) return effects;
    const applied = new Set(selection?.appliedEffectIds ?? []);
    return effects.filter((effect) => !controlled.has(effect.id) || applied.has(effect.id));
  }

  static async removeGemEffects(hostItem, slotIndex, options = {}) {
    const list = hostItem.effects?.contents ?? [];
    const ids = list
      .filter(e => e?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM]?.slot === slotIndex)
      .map(e => e.id);
    if (ids.length) {
      await hostItem.deleteEmbeddedDocuments("ActiveEffect", ids, options);
    }
  }

  static #isEnchantmentEffect(effectData) {
    return effectData?.type === "enchantment" || effectData?.flags?.dnd5e?.type === "enchantment";
  }

  /**
   * The gem's effects an activity applies: they are copied unapplied, never
   * as passive bonuses. A decided gem keeps the activities it did not grant
   * in its reserve, and the effects they apply stay activity effects.
   */
  static #getActivityEffectIds(item) {
    const ids = new Set();
    const add = (effects) => {
      if (!Array.isArray(effects)) return;
      for (const effect of effects) {
        const id = Dnd5eActivityCompatibility.getLocalEffectId(effect, item);
        if (id) ids.add(id);
      }
    };
    for (const activity of item?.system?.activities?.contents ?? []) add(activity?.toObject?.()?.effects);
    for (const activity of Object.values(GemEventSchema.readFixed(item)?.reserve.activities ?? {})) add(activity?.effects);
    return ids;
  }

  static #buildCreatedEffectIdMap(sourceEffectIds, createdEffects) {
    const map = new Map();
    for (const [index, sourceId] of sourceEffectIds.entries()) {
      const createdId = createdEffects?.[index]?.id ?? createdEffects?.[index]?._id ?? null;
      if (sourceId && createdId) {
        map.set(sourceId, createdId);
      }
    }
    return map;
  }

  static #getAppliedEnchantmentOrigin(effectData, effect, gemItem, hostItem) {
    const origin = effectData?.origin;
    if (origin && origin !== hostItem?.uuid) {
      return origin;
    }
    return effect?.uuid ?? gemItem?.uuid ?? origin;
  }
}
