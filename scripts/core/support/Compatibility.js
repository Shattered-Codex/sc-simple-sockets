import { Constants } from "../Constants.js";

export class Compatibility {
  /** Adds a document field deletion using the supported Foundry syntax. */
  static addDeletion(updateData, path) {
    if (!updateData || !path) return updateData;

    if (Number(globalThis.game?.release?.generation) >= 14 && globalThis._del !== undefined) {
      updateData[path] = globalThis._del;
    } else {
      const separator = path.lastIndexOf(".") + 1;
      updateData[`${path.slice(0, separator)}-=${path.slice(separator)}`] = null;
    }
    return updateData;
  }

  /**
   * The world's status effects as a list, `[{ id, ... }]`: Foundry v13 keeps
   * `CONFIG.statusEffects` as an array, dnd5e 6 on v14 as an object keyed by id.
   */
  static statusEffects() {
    const config = globalThis.CONFIG?.statusEffects;
    if (Array.isArray(config)) return config;
    if (!config || typeof config !== "object") return [];
    return Object.entries(config).map(([id, status]) => (status && typeof status === "object" && typeof status.id !== "string"
      ? { ...status, id }
      : status));
  }

  static getDnd5eItemSheetClass() {
    return globalThis.dnd5e?.applications?.item?.ItemSheet5e ?? null;
  }

  static requireDnd5eItemSheetClass() {
    const SheetClass = Compatibility.getDnd5eItemSheetClass();
    if (typeof SheetClass === "function") {
      return SheetClass;
    }

    throw new Error(
      `${Constants.MODULE_ID}: dnd5e.applications.item.ItemSheet5e is required. `
      + `Use a compatible dnd5e release on Foundry VTT v13/v14.`
    );
  }

  static isDnd5eItemSheet(sheet) {
    const SheetClass = Compatibility.getDnd5eItemSheetClass();
    return typeof SheetClass === "function" && sheet instanceof SheetClass;
  }

  static getDnd5eItemSheetPrototypePath(method) {
    const suffix = typeof method === "string" ? method.trim() : "";
    if (!suffix.length) return null;
    return `dnd5e.applications.item.ItemSheet5e.prototype.${suffix}`;
  }

  static getDnd5eItemSheetStaticPath(method) {
    const suffix = typeof method === "string" ? method.trim() : "";
    if (!suffix.length) return null;
    return `dnd5e.applications.item.ItemSheet5e.${suffix}`;
  }

  static bringWindowToFront(app) {
    if (!app) return;

    // ApplicationV2 (v12+) uses bringToFront; ApplicationV1 uses bringToTop.
    // Calling bringToTop on an AppV2 instance hits a deprecation shim removed in v14.
    if (typeof app.bringToFront === "function") {
      app.bringToFront();
      return;
    }

    app.bringToTop?.();
  }

  static getPreRollHookName(kind) {
    switch (String(kind ?? "").trim().toLowerCase()) {
      case "damage":
        return "dnd5e.preRollDamage";
      case "attack":
        return "dnd5e.preRollAttack";
      default:
        return "";
    }
  }
}
