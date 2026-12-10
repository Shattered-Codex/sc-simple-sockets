import { ItemResolver } from "../ItemResolver.js";
import { Dnd5eActivityCompatibility } from "../support/Dnd5eActivityCompatibility.js";
import { Dnd5eEffectCompatibility } from "../support/Dnd5eEffectCompatibility.js";
import { Constants } from "../Constants.js";

export class EffectService {
  
  static async applyGemEffects(hostItem, slotIndex, gemItem, options = {}) {
    const src = gemItem.effects?.contents ?? [];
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
        type: data.type ?? "base"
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

  static #getActivityEffectIds(item) {
    const ids = new Set();
    for (const activity of item?.system?.activities?.contents ?? []) {
      const effects = activity?.toObject?.()?.effects;
      if (!Array.isArray(effects)) continue;
      for (const effect of effects) {
        const id = Dnd5eActivityCompatibility.getLocalEffectId(effect, item);
        if (id) ids.add(id);
      }
    }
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
