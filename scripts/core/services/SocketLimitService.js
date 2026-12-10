import { Constants } from "../Constants.js";
import { ModuleSettings } from "../settings/ModuleSettings.js";
import {
  formatSocketLimit,
  normalizeSocketLimit,
  socketLimitToMax
} from "../helpers/socketLimitValue.js";

/**
 * Resolves how many sockets an item may have. The most specific level that
 * is set wins: the item's own override, then its subtype, then its type, then
 * the global `maxSockets` setting. Worlds that set nothing below the global
 * level keep the global limit exactly as before.
 */
export class SocketLimitService {
  static SOURCE_ITEM = "item";
  static SOURCE_SUBTYPE = "subtype";
  static SOURCE_TYPE = "type";
  static SOURCE_GLOBAL = "global";

  static normalizeLimit = normalizeSocketLimit;
  static formatLimit = formatSocketLimit;

  /**
   * @param {Item} item
   * @returns {number} The maximum socket count, Infinity when unlimited.
   */
  static getMaxSockets(item) {
    return SocketLimitService.resolve(item).max;
  }

  /**
   * @param {Item} item
   * @returns {{ max: number, source: string }}
   */
  static resolve(item) {
    const override = SocketLimitService.getItemOverride(item);
    if (override !== null) {
      return { max: socketLimitToMax(override), source: SocketLimitService.SOURCE_ITEM };
    }
    return SocketLimitService.resolveFor(SocketLimitService.describeItem(item));
  }

  /**
   * Resolves the limit of a type and subtype without any item override.
   * @param {{ type?: string, subtype?: string }} [target]
   * @returns {{ max: number, source: string }}
   */
  static resolveFor({ type, subtype } = {}) {
    const typeKey = String(type ?? "").trim().toLowerCase();
    const subtypeKey = String(subtype ?? "").trim();

    if (typeKey && subtypeKey) {
      const limit = normalizeSocketLimit(ModuleSettings.getItemSubtypeMaxSockets()[typeKey]?.[subtypeKey]);
      if (limit !== null) return { max: socketLimitToMax(limit), source: SocketLimitService.SOURCE_SUBTYPE };
    }

    if (typeKey) {
      const limit = normalizeSocketLimit(ModuleSettings.getItemTypeMaxSockets()[typeKey]);
      if (limit !== null) return { max: socketLimitToMax(limit), source: SocketLimitService.SOURCE_TYPE };
    }

    return { max: ModuleSettings.getMaxSockets(), source: SocketLimitService.SOURCE_GLOBAL };
  }

  /**
   * @param {Item} item
   * @returns {{ type: string, subtype: string }}
   */
  static describeItem(item) {
    return {
      type: String(item?.type ?? "").trim().toLowerCase(),
      subtype: String(item?.system?.type?.value ?? "").trim()
    };
  }

  /**
   * @param {Item} item
   * @returns {number|null} The item's own limit, or null when it inherits.
   */
  static getItemOverride(item) {
    return normalizeSocketLimit(item?.getFlag?.(Constants.MODULE_ID, Constants.FLAGS.maxSockets));
  }

  /**
   * Stores or clears the item's own limit. Only a GM may change it.
   * @param {Item} item
   * @param {unknown} value A limit, or an empty value to inherit again.
   * @param {User} [user]
   * @returns {Promise<boolean>} Whether the item changed.
   */
  static async setItemOverride(item, value, user = globalThis.game?.user) {
    if (!item || !user?.isGM) return false;
    const limit = normalizeSocketLimit(value);
    const current = SocketLimitService.getItemOverride(item);
    if (limit === current) return false;
    if (limit === null) {
      await item.unsetFlag(Constants.MODULE_ID, Constants.FLAGS.maxSockets);
    } else {
      await item.setFlag(Constants.MODULE_ID, Constants.FLAGS.maxSockets, limit);
    }
    return true;
  }

  /**
   * @param {string} source One of the SOURCE_* values.
   * @returns {string}
   */
  static getSourceLabel(source) {
    switch (source) {
      case SocketLimitService.SOURCE_ITEM:
        return Constants.localize("SCSockets.SocketLimit.Source.Item", "This item");
      case SocketLimitService.SOURCE_SUBTYPE:
        return Constants.localize("SCSockets.SocketLimit.Source.Subtype", "Item subtype");
      case SocketLimitService.SOURCE_TYPE:
        return Constants.localize("SCSockets.SocketLimit.Source.Type", "Item type");
      default:
        return Constants.localize("SCSockets.SocketLimit.Source.Global", "Global limit");
    }
  }
}
