import { Constants } from "../Constants.js";
import { DamageRollLayoutAdapterRegistry } from "../ui/damage-roll-layout/DamageRollLayoutAdapterRegistry.js";
import { GemCheckService } from "../services/GemCheckService.js";
import { normalizeSocketLimit } from "../helpers/socketLimitValue.js";

/**
 * Runtime API for reading and writing module settings.
 * All methods are static — call them directly: `ModuleSettings.getMaxSockets()`.
 *
 * Registration of settings is handled separately by `ModuleSettingsRegistrar`.
 */
export class ModuleSettings {
  static #DISALLOWED_SOCKETABLE_TYPES = new Set(["container"]);

  // Setting keys ---------------------------------------------------------------
  static SOCKET_TAB_LAYOUT_LIST = "list";
  static SOCKET_TAB_LAYOUT_GRID = "grid";
  static SETTING_GEM_BADGES = "gemBadgesEnabled";
  static SETTING_GEM_BADGES_FAVORITES = "gemBadgesFavoritesEnabled";
  /** Legacy single permission. It is only read as the starting value of the slot permissions. */
  static SETTING_EDIT_SOCKET = "editSocketPermission";
  static SETTING_ADD_SLOT_PERMISSION = "addSlotPermission";
  static SETTING_REMOVE_SLOT_PERMISSION = "removeSlotPermission";
  static SETTING_ADD_GEM_PERMISSION = "addGemPermission";
  static SETTING_REMOVE_GEM_PERMISSION = "removeGemPermission";
  static SOCKET_ACTION_ADD_SLOT = "addSlot";
  static SOCKET_ACTION_REMOVE_SLOT = "removeSlot";
  static SOCKET_ACTION_ADD_GEM = "addGem";
  static SOCKET_ACTION_REMOVE_GEM = "removeGem";
  /** Socket action -> the setting holding the minimum role allowed to perform it. */
  static SOCKET_PERMISSION_SETTINGS = Object.freeze({
    addSlot: "addSlotPermission",
    removeSlot: "removeSlotPermission",
    addGem: "addGemPermission",
    removeGem: "removeGemPermission"
  });
  static SETTING_MAX_SOCKETS = "maxSockets";
  static DEFAULT_MAX_SOCKETS = 6;
  /** `{ [type]: limit }` overrides of the global limit. A missing type inherits it. */
  static SETTING_ITEM_TYPE_MAX_SOCKETS = "itemTypeMaxSockets";
  /** `{ [type]: { [subtype]: limit } }` overrides of the type limit. */
  static SETTING_ITEM_SUBTYPE_MAX_SOCKETS = "itemSubtypeMaxSockets";
  static SETTING_DELETE_ON_REMOVE = "deleteGemOnRemoval";
  static SETTING_CONCEAL_UNIDENTIFIED = "concealUnidentifiedGems";
  static SETTING_GEM_EVENTS_PLAYER_VISIBILITY = "gemEventsPlayerVisibility";
  static GEM_EVENTS_PLAYER_HIDDEN = "hidden";
  static GEM_EVENTS_PLAYER_READONLY = "readonly";
  /** Which of a gem automation's own macro scripts run: only approved texts (default), all, or none. */
  static SETTING_GEM_EVENT_SCRIPT_MODE = "gemEventScriptMode";
  static GEM_EVENT_SCRIPT_MODES = Object.freeze(["approved", "all", "off"]);
  static DEFAULT_GEM_EVENT_SCRIPT_MODE = "approved";
  /** The exact script texts a GM approved in this world (GemEventScriptTrust writes it). */
  static SETTING_GEM_EVENT_APPROVED_SCRIPTS = "gemEventApprovedScripts";
  static SETTING_REMOVAL_CHECK_ENABLED = "gemRemovalCheckEnabled";
  static SETTING_REMOVAL_CHECK_TYPE = "gemRemovalCheckType";
  static SETTING_REMOVAL_CHECK_DC_MODE = "gemRemovalCheckDcMode";
  static SETTING_REMOVAL_CHECK_DC = "gemRemovalCheckDc";
  static SETTING_REMOVAL_CHECK_DC_FORMULA = "gemRemovalCheckDcFormula";
  static SETTING_REMOVAL_CHECK_RARITY_DCS = "gemRemovalCheckRarityDcs";
  static SETTING_REMOVAL_CHECK_FAILURE = "gemRemovalCheckFailure";
  static SETTING_REMOVAL_CHECK_GM = "gemRemovalCheckAppliesToGm";
  static REMOVAL_FAILURE_STAY = "stay";
  static REMOVAL_FAILURE_LOSE = "lose";
  static REMOVAL_FAILURE_BREAK = "break";
  static REMOVAL_FAILURE_OUTCOMES = Constants.REMOVAL_FAILURE_OUTCOMES;
  static DEFAULT_REMOVAL_CHECK_TYPE = "tool:jeweler";
  static SETTING_INSERTION_CHECK_ENABLED = "gemInsertionCheckEnabled";
  static SETTING_INSERTION_CHECK_TYPE = "gemInsertionCheckType";
  static SETTING_INSERTION_CHECK_DC_MODE = "gemInsertionCheckDcMode";
  static SETTING_INSERTION_CHECK_DC = "gemInsertionCheckDc";
  static SETTING_INSERTION_CHECK_DC_FORMULA = "gemInsertionCheckDcFormula";
  static SETTING_INSERTION_CHECK_RARITY_DCS = "gemInsertionCheckRarityDcs";
  static SETTING_INSERTION_CHECK_FAILURE = "gemInsertionCheckFailure";
  static SETTING_INSERTION_CHECK_GM = "gemInsertionCheckAppliesToGm";
  static INSERTION_FAILURE_KEEP = "keep";
  static INSERTION_FAILURE_LOSE = "lose";
  static INSERTION_FAILURE_BREAK = "break";
  static DEFAULT_INSERTION_CHECK_TYPE = "tool:jeweler";
  /** The settings behind each gem check, keyed the same way for both checks. */
  static REMOVAL_CHECK_SETTINGS = Object.freeze({
    enabled: "gemRemovalCheckEnabled",
    type: "gemRemovalCheckType",
    dcMode: "gemRemovalCheckDcMode",
    dc: "gemRemovalCheckDc",
    dcFormula: "gemRemovalCheckDcFormula",
    rarityDcs: "gemRemovalCheckRarityDcs",
    failure: "gemRemovalCheckFailure",
    appliesToGm: "gemRemovalCheckAppliesToGm"
  });
  static INSERTION_CHECK_SETTINGS = Object.freeze({
    enabled: "gemInsertionCheckEnabled",
    type: "gemInsertionCheckType",
    dcMode: "gemInsertionCheckDcMode",
    dc: "gemInsertionCheckDc",
    dcFormula: "gemInsertionCheckDcFormula",
    rarityDcs: "gemInsertionCheckRarityDcs",
    failure: "gemInsertionCheckFailure",
    appliesToGm: "gemInsertionCheckAppliesToGm"
  });
  static SETTING_GEM_ROLL_LAYOUT = "gemRollLayout";
  static SETTING_GEM_FORMULA_LAYOUT = "gemFormulaLayout";
  static SETTING_GEM_FORMULA_SHOW_IMAGE = "gemFormulaShowImage";
  static SETTING_SOCKET_TAB_LAYOUT = "socketTabLayout";
  /** The module windows' theme (UiThemeService). The default is the look the windows had before themes. */
  static SETTING_UI_THEME = "uiTheme";
  static UI_THEME_DEFAULT = "verdant";
  /** No theme attribute: Foundry's own look. */
  static UI_THEME_FOUNDRY = "foundry";
  static UI_THEMES = Object.freeze(["verdant", "obsidian", "ruby", "sapphire", "amethyst", "amber", "aquamarine", "forge", "penumbra", "fey", "parchment", "moonstone", "rosequartz", "celestial", "jade", "hc-dark", "hc-light"]);
  static GEM_FORMULA_LAYOUT_CURRENT = "current";
  static GEM_FORMULA_LAYOUT_INLINE = "inline";
  static GEM_FORMULA_LAYOUT_TOOLTIP = "tooltip";
  static SETTING_ENABLE_SOCKET_TAB_FOR_ALL_ITEMS = "enableSocketTabForAllItems";
  static SETTING_SOCKETABLE_ITEM_TYPES = "socketableItemTypes";
  static SETTING_SOCKETABLE_ITEM_TYPES_MENU = "socketableItemTypesSettings";
  static SETTING_SOCKET_BEHAVIOR_MENU = "socketBehaviorSettings";
  static SETTING_HIDE_SUPPORT_CARD = "hideSupportCardUntilNextUpdate";
  static SETTING_SUPPORT_CARD_VERSION = "supportCardAcknowledgedVersion";
  static SETTING_DEBUG_TRACE = "debugTrace";
  static SETTING_GEM_LOOT_SUBTYPES = Constants.SETTING_GEM_LOOT_SUBTYPES;
  static SETTING_LOOT_SUBTYPE_MENU = Constants.SETTING_LOOT_SUBTYPE_MENU;
  static SETTING_CUSTOM_LOOT_SUBTYPES = Constants.SETTING_CUSTOM_LOOT_SUBTYPES;
  static SETTING_CUSTOM_LOOT_SUBTYPE_MENU = "customLootSubtypeMenu";
  static SETTING_CONFIG_MENU = "socketsConfigMenu";

  // Permission -----------------------------------------------------------------

  /**
   * Whether the user's role allows a socket action: adding or removing a slot,
   * or adding or removing a gem. A GM is always allowed.
   */
  static canPerformSocketAction(action, user = game.user) {
    if (!user) return false;
    if (user.isGM) return true;
    if (!ModuleSettings.SOCKET_PERMISSION_SETTINGS[action]) return false;
    return user.hasRole(ModuleSettings.getSocketPermissionRole(action));
  }

  /** The minimum role stored for a socket action, falling back to its default. */
  static getSocketPermissionRole(action) {
    const key = ModuleSettings.SOCKET_PERMISSION_SETTINGS[action];
    const stored = key ? game.settings.get(Constants.MODULE_ID, key) : null;
    return ModuleSettings.#resolveRoleLevel(stored, ModuleSettings.getDefaultSocketPermissionRole(action));
  }

  static canAddSlot(user = game.user) {
    return ModuleSettings.canPerformSocketAction(ModuleSettings.SOCKET_ACTION_ADD_SLOT, user);
  }

  static canRemoveSlot(user = game.user) {
    return ModuleSettings.canPerformSocketAction(ModuleSettings.SOCKET_ACTION_REMOVE_SLOT, user);
  }

  static canAddGem(user = game.user) {
    return ModuleSettings.canPerformSocketAction(ModuleSettings.SOCKET_ACTION_ADD_GEM, user);
  }

  static canRemoveGem(user = game.user) {
    return ModuleSettings.canPerformSocketAction(ModuleSettings.SOCKET_ACTION_REMOVE_GEM, user);
  }

  /** Whoever may create slots may also define them (name, rules, artwork). */
  static canConfigureSlots(user = game.user) {
    return ModuleSettings.canAddSlot(user);
  }

  /** Slots are the GM's to shape by default; gems are the players' to move. */
  static getDefaultSocketPermissionRole(action) {
    const roles = CONST?.USER_ROLES ?? {};
    const isGemAction = action === ModuleSettings.SOCKET_ACTION_ADD_GEM
      || action === ModuleSettings.SOCKET_ACTION_REMOVE_GEM;
    if (isGemAction) {
      return Number.isFinite(roles.PLAYER) ? roles.PLAYER : 1;
    }
    if (Number.isFinite(roles.GAMEMASTER)) return roles.GAMEMASTER;
    if (Number.isFinite(roles.GM)) return roles.GM;
    return 4;
  }

  static getSocketPermissionChoices() {
    const roleEntries = Object.entries(CONST?.USER_ROLES ?? {})
      .filter(([, level]) => Number.isFinite(level))
      .sort((a, b) => a[1] - b[1]);

    return roleEntries.reduce((acc, [name, level]) => {
      acc[level] = ModuleSettings.#roleLabel(name);
      return acc;
    }, {});
  }

  // Sockets --------------------------------------------------------------------

  static getMaxSockets() {
    const val = game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_MAX_SOCKETS);
    if (typeof val !== "number") {
      console.warn(`${Constants.MODULE_ID} setting ${ModuleSettings.SETTING_MAX_SOCKETS} is not a number`);
      return Infinity;
    }
    return val < 0 ? Infinity : val;
  }

  /** @returns {Record<string, number>} Type limits that are set; -1 is unlimited. */
  static getItemTypeMaxSockets() {
    return ModuleSettings.#normalizeTypeLimits(
      ModuleSettings.#getRegistered(ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS, {})
    );
  }

  /** @returns {Record<string, Record<string, number>>} Subtype limits that are set, by type. */
  static getItemSubtypeMaxSockets() {
    return ModuleSettings.#normalizeSubtypeLimits(
      ModuleSettings.#getRegistered(ModuleSettings.SETTING_ITEM_SUBTYPE_MAX_SOCKETS, {})
    );
  }

  /**
   * Stores the type limits. Empty or invalid values are dropped, so the type inherits.
   * @param {Record<string, unknown>} limits
   */
  static async setItemTypeMaxSockets(limits = {}) {
    const cleaned = ModuleSettings.#normalizeTypeLimits(limits);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS, cleaned);
    return cleaned;
  }

  /**
   * Stores the subtype limits. Empty or invalid values are dropped, so the subtype inherits.
   * @param {Record<string, Record<string, unknown>>} limits
   */
  static async setItemSubtypeMaxSockets(limits = {}) {
    const cleaned = ModuleSettings.#normalizeSubtypeLimits(limits);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_ITEM_SUBTYPE_MAX_SOCKETS, cleaned);
    return cleaned;
  }

  static shouldDeleteGemOnRemoval() {
    return game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_DELETE_ON_REMOVE);
  }

  /** Whether players see socketed gems masked while their identity is unknown. */
  static shouldConcealUnidentifiedGems() {
    return ModuleSettings.#getRegistered(ModuleSettings.SETTING_CONCEAL_UNIDENTIFIED, true) !== false;
  }

  /** What players see of a gem's events: "hidden" (default) or "readonly". Only GMs edit them. */
  static getGemEventsPlayerVisibility() {
    const value = ModuleSettings.#getRegistered(
      ModuleSettings.SETTING_GEM_EVENTS_PLAYER_VISIBILITY,
      ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN
    );
    return value === ModuleSettings.GEM_EVENTS_PLAYER_READONLY
      ? ModuleSettings.GEM_EVENTS_PLAYER_READONLY
      : ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN;
  }

  /**
   * "approved" (default), "all" or "off"; anything else reads as the default.
   * A value a GM did not write reads as "off" (see #gmWritten). A GM's write
   * of either the mode or the approvals stores both, so a mode missing while
   * the approvals exist was deleted, which a non-GM may do too: "off".
   */
  static getGemEventScriptMode() {
    const deleted = !ModuleSettings.#worldSetting(ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE)
      && Boolean(ModuleSettings.#worldSetting(ModuleSettings.SETTING_GEM_EVENT_APPROVED_SCRIPTS));
    const value = ModuleSettings.#gmWritten(
      ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE,
      deleted ? "off" : ModuleSettings.DEFAULT_GEM_EVENT_SCRIPT_MODE,
      "off"
    );
    return ModuleSettings.GEM_EVENT_SCRIPT_MODES.includes(value) ? value : ModuleSettings.DEFAULT_GEM_EVENT_SCRIPT_MODE;
  }

  /** The approved script texts as stored now, strings only; none when a GM did not write the list (see #gmWritten). */
  static getGemEventApprovedScripts() {
    const list = ModuleSettings.#gmWritten(ModuleSettings.SETTING_GEM_EVENT_APPROVED_SCRIPTS, [], []);
    return Array.isArray(list) ? list.filter((entry) => typeof entry === "string") : [];
  }

  /**
   * Sets the gem script mode as this GM (see #setAsGm). Resolves to whether
   * the mode now reads as `value`.
   */
  static async setGemEventScriptMode(value) {
    if (!ModuleSettings.GEM_EVENT_SCRIPT_MODES.includes(value)) return false;
    // The list is stored with the mode, so deleting only the mode reads as "off" (getGemEventScriptMode).
    if (game.user?.isGM === true && !ModuleSettings.#worldSetting(ModuleSettings.SETTING_GEM_EVENT_APPROVED_SCRIPTS)) {
      await ModuleSettings.#setAsGm(ModuleSettings.SETTING_GEM_EVENT_APPROVED_SCRIPTS, [], []);
    }
    await ModuleSettings.#setAsGm(ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE, value, "off");
    return ModuleSettings.getGemEventScriptMode() === value;
  }

  /**
   * Stores the approved script texts as this GM (see #setAsGm);
   * GemEventScriptTrust is its only writer. The mode is stored first when it
   * never was, so the list never exists without it (getGemEventScriptMode).
   */
  static async setGemEventApprovedScripts(list) {
    if (game.user?.isGM !== true) return;
    if (!ModuleSettings.#worldSetting(ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE)) {
      await ModuleSettings.#setAsGm(ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE, ModuleSettings.getGemEventScriptMode(), "off");
    }
    await ModuleSettings.#setAsGm(ModuleSettings.SETTING_GEM_EVENT_APPROVED_SCRIPTS, list, []);
  }

  /**
   * Writes a setting read through #gmWritten so that it counts: by a GM, and
   * stamped as this GM's write. Foundry skips an update that changes nothing,
   * keeping the last writer, so a value a non-GM stored cannot be taken over
   * by writing it again: it is first set to `strictest` (no script runs),
   * then to `value`. Between the two writes the world is only ever stricter.
   */
  static async #setAsGm(key, value, strictest) {
    if (game.user?.isGM !== true) return;
    const sameAsStored = JSON.stringify(game.settings.get(Constants.MODULE_ID, key)) === JSON.stringify(value);
    const document = ModuleSettings.#worldSetting(key);
    if (sameAsStored && document && ModuleSettings.#writtenByGm(document)) return;
    if (sameAsStored && document && JSON.stringify(value) !== JSON.stringify(strictest)) {
      await game.settings.set(Constants.MODULE_ID, key, strictest);
    }
    await game.settings.set(Constants.MODULE_ID, key, value);
  }

  /**
   * A world setting that only counts when a GM wrote it. Foundry lets any
   * role with "Modify configuration settings" write world settings, and a
   * module cannot restrict that on the server; but the server stamps who
   * wrote a setting last (`_stats.lastModifiedBy`, which clients cannot set).
   * So: never written → `fallback`; last written by a GM → its value; by
   * anyone else, or by a user who no longer exists → `untrusted`.
   */
  static #gmWritten(key, fallback, untrusted) {
    if (!ModuleSettings.#isSettingRegistered(key)) return fallback;
    const document = ModuleSettings.#worldSetting(key);
    if (!document) return fallback;
    if (!ModuleSettings.#writtenByGm(document)) return untrusted;
    return game.settings.get(Constants.MODULE_ID, key) ?? fallback;
  }

  /**
   * The stored Setting document of one of this module's world settings, or
   * null before it is first written. Foundry finds it by key in the world's
   * settings (a scan); only the inline script checks read it.
   */
  static #worldSetting(key) {
    return game.settings.storage?.get?.("world")?.getSetting?.(`${Constants.MODULE_ID}.${key}`) ?? null;
  }

  /** Whether a GM wrote `document` last, by the server's stamp; a writer no longer in the world is not. */
  static #writtenByGm(document) {
    const authorId = document?._stats?.lastModifiedBy ?? null;
    const author = game.users?.get?.(authorId) ?? (authorId && game.user?.id === authorId ? game.user : null);
    return author?.isGM === true;
  }

  // Gem removal check ----------------------------------------------------------

  static isGemRemovalCheckEnabled() {
    return ModuleSettings.#getRegistered(ModuleSettings.SETTING_REMOVAL_CHECK_ENABLED, false) === true;
  }

  static doesGemRemovalCheckApplyToGm() {
    return ModuleSettings.#getRegistered(ModuleSettings.SETTING_REMOVAL_CHECK_GM, false) === true;
  }

  /** Compact check id, e.g. "flat", "skill:slt" or "tool:jeweler". */
  static getGemRemovalCheckType() {
    const value = String(
      ModuleSettings.#getRegistered(
        ModuleSettings.SETTING_REMOVAL_CHECK_TYPE,
        ModuleSettings.DEFAULT_REMOVAL_CHECK_TYPE
      ) ?? ""
    ).trim();
    return value.length ? value : ModuleSettings.DEFAULT_REMOVAL_CHECK_TYPE;
  }

  /** Raw global DC configuration: `{ mode, value, formula, rarity }`. */
  static getGemRemovalCheckDcConfig() {
    return {
      mode: GemCheckService.normalizeDcMode(
        ModuleSettings.#getRegistered(ModuleSettings.SETTING_REMOVAL_CHECK_DC_MODE, GemCheckService.DC_MODE_FIXED)
      ),
      value: Number(
        ModuleSettings.#getRegistered(ModuleSettings.SETTING_REMOVAL_CHECK_DC, GemCheckService.DEFAULT_DC)
      ),
      formula: String(
        ModuleSettings.#getRegistered(
          ModuleSettings.SETTING_REMOVAL_CHECK_DC_FORMULA,
          GemCheckService.DEFAULT_DC_FORMULA
        ) ?? ""
      ),
      rarity: GemCheckService.normalizeRarityDcs(
        ModuleSettings.#getRegistered(ModuleSettings.SETTING_REMOVAL_CHECK_RARITY_DCS, {})
      )
    };
  }

  static getGemRemovalFailureOutcome() {
    return ModuleSettings.normalizeRemovalFailureOutcome(
      ModuleSettings.#getRegistered(ModuleSettings.SETTING_REMOVAL_CHECK_FAILURE, ModuleSettings.REMOVAL_FAILURE_BREAK)
    ) || ModuleSettings.REMOVAL_FAILURE_BREAK;
  }

  /** Returns a valid failure outcome, or "" when the value is not one. */
  static normalizeRemovalFailureOutcome(value) {
    return Constants.normalizeRemovalFailureOutcome(value);
  }

  static getRemovalFailureChoices() {
    return [
      {
        value: ModuleSettings.REMOVAL_FAILURE_BREAK,
        label: Constants.localize("SCSockets.Settings.RemovalCheck.Failure.Choices.Break", "The gem breaks")
      },
      {
        value: ModuleSettings.REMOVAL_FAILURE_LOSE,
        label: Constants.localize("SCSockets.Settings.RemovalCheck.Failure.Choices.Lose", "The gem is lost")
      },
      {
        value: ModuleSettings.REMOVAL_FAILURE_STAY,
        label: Constants.localize("SCSockets.Settings.RemovalCheck.Failure.Choices.Stay", "The gem stays in the socket")
      }
    ];
  }

  // Gem insertion check --------------------------------------------------------

  static isGemInsertionCheckEnabled() {
    return ModuleSettings.#getRegistered(ModuleSettings.SETTING_INSERTION_CHECK_ENABLED, false) === true;
  }

  static doesGemInsertionCheckApplyToGm() {
    return ModuleSettings.#getRegistered(ModuleSettings.SETTING_INSERTION_CHECK_GM, false) === true;
  }

  /** Compact check id, e.g. "flat", "skill:slt" or "tool:jeweler". */
  static getGemInsertionCheckType() {
    const value = String(
      ModuleSettings.#getRegistered(
        ModuleSettings.SETTING_INSERTION_CHECK_TYPE,
        ModuleSettings.DEFAULT_INSERTION_CHECK_TYPE
      ) ?? ""
    ).trim();
    return value.length ? value : ModuleSettings.DEFAULT_INSERTION_CHECK_TYPE;
  }

  /** Raw global DC configuration: `{ mode, value, formula, rarity }`. */
  static getGemInsertionCheckDcConfig() {
    return {
      mode: GemCheckService.normalizeDcMode(
        ModuleSettings.#getRegistered(ModuleSettings.SETTING_INSERTION_CHECK_DC_MODE, GemCheckService.DC_MODE_FIXED)
      ),
      value: Number(
        ModuleSettings.#getRegistered(ModuleSettings.SETTING_INSERTION_CHECK_DC, GemCheckService.DEFAULT_DC)
      ),
      formula: String(
        ModuleSettings.#getRegistered(
          ModuleSettings.SETTING_INSERTION_CHECK_DC_FORMULA,
          GemCheckService.DEFAULT_DC_FORMULA
        ) ?? ""
      ),
      rarity: GemCheckService.normalizeRarityDcs(
        ModuleSettings.#getRegistered(ModuleSettings.SETTING_INSERTION_CHECK_RARITY_DCS, {})
      )
    };
  }

  static getGemInsertionFailureOutcome() {
    return Constants.normalizeInsertionFailureOutcome(
      ModuleSettings.#getRegistered(ModuleSettings.SETTING_INSERTION_CHECK_FAILURE, ModuleSettings.INSERTION_FAILURE_KEEP)
    ) || ModuleSettings.INSERTION_FAILURE_KEEP;
  }

  static getInsertionFailureChoices() {
    return [
      {
        value: ModuleSettings.INSERTION_FAILURE_KEEP,
        label: Constants.localize("SCSockets.Settings.InsertionCheck.Failure.Choices.Keep", "The gem stays in the inventory")
      },
      {
        value: ModuleSettings.INSERTION_FAILURE_BREAK,
        label: Constants.localize("SCSockets.Settings.InsertionCheck.Failure.Choices.Break", "The gem breaks")
      },
      {
        value: ModuleSettings.INSERTION_FAILURE_LOSE,
        label: Constants.localize("SCSockets.Settings.InsertionCheck.Failure.Choices.Lose", "The gem is lost")
      }
    ];
  }

  static getGemRemovalDcModeChoices() {
    return [
      {
        value: GemCheckService.DC_MODE_FIXED,
        label: Constants.localize("SCSockets.GemCheck.DcModes.Fixed", "Fixed DC")
      },
      {
        value: GemCheckService.DC_MODE_FORMULA,
        label: Constants.localize("SCSockets.GemCheck.DcModes.Formula", "Formula")
      },
      {
        value: GemCheckService.DC_MODE_RARITY,
        label: Constants.localize("SCSockets.GemCheck.DcModes.Rarity", "By gem rarity")
      }
    ];
  }

  // Socketable item types ------------------------------------------------------

  static getSocketableItemTypes() {
    const raw = game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKETABLE_ITEM_TYPES);
    const parsed = ModuleSettings.#parseSocketableTypes(raw);
    return parsed.length ? parsed : [...ModuleSettings.#defaultSocketableItemTypes()];
  }

  static getDefaultSocketableItemTypes() {
    return [...ModuleSettings.#defaultSocketableItemTypes()];
  }

  static async setSocketableItemTypes(types = []) {
    const cleaned = ModuleSettings.#parseSocketableTypes(types);
    if (!cleaned.length) cleaned.push(...ModuleSettings.#defaultSocketableItemTypes());
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKETABLE_ITEM_TYPES, cleaned);
    return cleaned;
  }

  static isItemSocketable(item) {
    return ModuleSettings.isItemSocketableByType(item) || ModuleSettings.itemHasSockets(item);
  }

  static isItemSocketableByType(item) {
    const type = String(item?.type ?? "").trim().toLowerCase();
    return type.length && ModuleSettings.getSocketableItemTypes().includes(type);
  }

  static itemHasSockets(item) {
    const sockets = item?.getFlag?.(Constants.MODULE_ID, Constants.FLAGS?.sockets ?? "sockets");
    return Array.isArray(sockets) && sockets.length > 0;
  }

  static getAvailableSocketableItemTypes() {
    const options = new Map();
    const dnd5eTypes = CONFIG?.DND5E?.itemTypes ?? {};
    const itemTypeLabels = CONFIG?.Item?.typeLabels ?? {};
    const itemDataModels = CONFIG?.Item?.dataModels ?? {};

    const pushOption = (typeKey, labelSource) => {
      const value = String(typeKey ?? "").trim().toLowerCase();
      if (!value.length || ModuleSettings.#isDisallowedSocketableType(value)) return;
      const label = ModuleSettings.#resolveItemTypeLabel(labelSource, value);
      options.set(value, { value, label });
    };

    for (const [key, value] of Object.entries(dnd5eTypes)) pushOption(key, value);
    for (const [key, value] of Object.entries(itemTypeLabels)) pushOption(key, value);
    for (const key of Object.keys(itemDataModels)) {
      pushOption(key, itemTypeLabels[key] ?? dnd5eTypes[key] ?? key);
    }

    return Array.from(options.values())
      .sort((a, b) => a.label.localeCompare(b.label, game?.i18n?.lang ?? undefined));
  }

  /**
   * Subtypes the system defines for an item type (dnd5e `system.type.value`).
   * @param {string} type
   * @returns {{ value: string, label: string }[]} Empty when the type has none.
   */
  static getAvailableItemSubtypes(type) {
    const typeKey = String(type ?? "").trim().toLowerCase();
    let categories = {};
    try {
      categories = CONFIG?.Item?.dataModels?.[typeKey]?.itemCategories ?? {};
    } catch (error) {
      console.warn(`${Constants.MODULE_ID} | Could not read the subtypes of item type "${typeKey}".`, error);
    }
    if (!categories || typeof categories !== "object") return [];

    return Object.entries(categories)
      .map(([key, source]) => {
        const value = String(key ?? "").trim();
        return value ? { value, label: ModuleSettings.#resolveItemTypeLabel(source, value) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.label.localeCompare(b.label, game?.i18n?.lang ?? undefined));
  }

  // Layout ---------------------------------------------------------------------

  static shouldUseGemRollLayout() {
    return ModuleSettings.getGemRollLayoutMode() === DamageRollLayoutAdapterRegistry.MODE_GEM;
  }

  static getGemRollLayoutMode() {
    const value = game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_ROLL_LAYOUT);
    return DamageRollLayoutAdapterRegistry.normalizeMode(value);
  }

  static getGemRollLayoutChoices() {
    return DamageRollLayoutAdapterRegistry.getSettingsChoices();
  }

  static getGemFormulaLayoutMode() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_GEM_FORMULA_LAYOUT)) {
      return ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT;
    }
    const value = String(
      game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_FORMULA_LAYOUT) ?? ""
    ).trim().toLowerCase();
    return ModuleSettings.getGemFormulaLayoutModes().includes(value)
      ? value
      : ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT;
  }

  static getGemFormulaLayoutModes() {
    return [
      ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT,
      ModuleSettings.GEM_FORMULA_LAYOUT_INLINE,
      ModuleSettings.GEM_FORMULA_LAYOUT_TOOLTIP
    ];
  }

  static shouldShowGemFormulaImages() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_GEM_FORMULA_SHOW_IMAGE)) {
      return true;
    }
    return game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_FORMULA_SHOW_IMAGE) !== false;
  }

  static shouldShowGemBadgesInFavorites() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_GEM_BADGES_FAVORITES)) {
      return true;
    }
    return game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_BADGES_FAVORITES) !== false;
  }

  static getGemFormulaLayoutChoices() {
    return [
      {
        value: ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT,
        label: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Options.Current.Label",
          "Hidden (current behavior)"
        ),
        description: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Options.Current.Description",
          "The Formula column only shows the item's own damage, exactly as before."
        )
      },
      {
        value: ModuleSettings.GEM_FORMULA_LAYOUT_INLINE,
        label: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Options.Inline.Label",
          "Inline"
        ),
        description: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Options.Inline.Description",
          "Every gem damage formula and its type are listed directly in the Formula column."
        )
      },
      {
        value: ModuleSettings.GEM_FORMULA_LAYOUT_TOOLTIP,
        label: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Options.Tooltip.Label",
          "Tooltip"
        ),
        description: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Options.Tooltip.Description",
          "The Formula column stays compact; hovering or focusing a small gem badge reveals the full breakdown."
        )
      }
    ];
  }

  static getSocketTabLayout() {
    const value = String(
      game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKET_TAB_LAYOUT)
      ?? ModuleSettings.SOCKET_TAB_LAYOUT_LIST
    ).trim().toLowerCase();

    return [ModuleSettings.SOCKET_TAB_LAYOUT_LIST, ModuleSettings.SOCKET_TAB_LAYOUT_GRID].includes(value)
      ? value
      : ModuleSettings.SOCKET_TAB_LAYOUT_LIST;
  }

  /** A known theme id, or the default one. */
  static normalizeUiTheme(value) {
    const id = String(value ?? "").trim().toLowerCase();
    return id === ModuleSettings.UI_THEME_FOUNDRY || ModuleSettings.UI_THEMES.includes(id) ? id : ModuleSettings.UI_THEME_DEFAULT;
  }

  static getUiTheme() {
    return ModuleSettings.normalizeUiTheme(ModuleSettings.#getRegistered(ModuleSettings.SETTING_UI_THEME, ModuleSettings.UI_THEME_DEFAULT));
  }

  /** The theme picker's groups, in order: Foundry's own look, then the themes by kind. */
  static UI_THEME_GROUPS = Object.freeze([
    Object.freeze({ id: "foundry", themes: Object.freeze(["foundry"]) }),
    Object.freeze({ id: "dark", themes: Object.freeze(["verdant", "obsidian", "ruby", "sapphire", "amethyst", "amber", "aquamarine", "forge", "penumbra", "fey"]) }),
    Object.freeze({ id: "light", themes: Object.freeze(["parchment", "moonstone", "rosequartz", "celestial", "jade"]) }),
    Object.freeze({ id: "contrast", themes: Object.freeze(["hc-dark", "hc-light"]) })
  ]);

  /** `[{ value, label }]`: the themes, then Foundry's own look. */
  static getUiThemeChoices() {
    return [...ModuleSettings.UI_THEMES, ModuleSettings.UI_THEME_FOUNDRY].map((value) => ({
      value,
      label: Constants.localize(`SCSockets.Settings.UiTheme.Choices.${value}`, ModuleSettings.#UI_THEME_LABELS[value] ?? value)
    }));
  }

  static #UI_THEME_LABELS = Object.freeze({
    "verdant": "SC Verdant",
    "obsidian": "Obsidian",
    "ruby": "Ruby",
    "sapphire": "Sapphire",
    "amethyst": "Amethyst",
    "amber": "Amber",
    "aquamarine": "Aquamarine",
    "forge": "Forge",
    "penumbra": "Penumbra",
    "fey": "Fey Twilight",
    "parchment": "Parchment",
    "moonstone": "Moonstone",
    "rosequartz": "Rose Quartz",
    "celestial": "Celestial",
    "jade": "Jade",
    "hc-dark": "High contrast dark",
    "hc-light": "High contrast light",
    foundry: "Foundry default"
  });

  static shouldUseSocketTabGridLayout() {
    return ModuleSettings.getSocketTabLayout() === ModuleSettings.SOCKET_TAB_LAYOUT_GRID;
  }

  static shouldHideSupportCard() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_HIDE_SUPPORT_CARD)) {
      return true;
    }

    return game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_HIDE_SUPPORT_CARD) === true;
  }

  static isDebugTraceEnabled() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_DEBUG_TRACE)) {
      return false;
    }

    return game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_DEBUG_TRACE) === true;
  }

  // Socket tab visibility ------------------------------------------------------

  static shouldEnableSocketTabForAllItems() {
    return game.settings.get(
      Constants.MODULE_ID,
      ModuleSettings.SETTING_ENABLE_SOCKET_TAB_FOR_ALL_ITEMS
    ) !== false;
  }

  static isItemSocketTabEnabledByFlag(item) {
    return item?.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_TAB_ENABLED) === true;
  }

  static isItemSocketTabToggleVisible(item) {
    if (ModuleSettings.shouldEnableSocketTabForAllItems()) return false;
    return ModuleSettings.isItemSocketableByType(item) || ModuleSettings.itemHasSockets(item);
  }

  static isItemSocketTabToggleLocked(item) {
    return !ModuleSettings.shouldEnableSocketTabForAllItems() && ModuleSettings.itemHasSockets(item);
  }

  static isItemSocketTabVisible(item) {
    if (!item) return false;
    if (ModuleSettings.shouldEnableSocketTabForAllItems()) {
      return ModuleSettings.isItemSocketable(item);
    }
    return ModuleSettings.itemHasSockets(item)
      || (ModuleSettings.isItemSocketableByType(item) && ModuleSettings.isItemSocketTabEnabledByFlag(item));
  }

  static getItemSocketTabFieldName() {
    return `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_TAB_ENABLED}`;
  }

  static async ensureItemSocketTabEnabled(item) {
    if (!item || !ModuleSettings.itemHasSockets(item) || ModuleSettings.isItemSocketTabEnabledByFlag(item)) {
      return false;
    }
    await item.setFlag(Constants.MODULE_ID, Constants.FLAG_SOCKET_TAB_ENABLED, true);
    return true;
  }

  static async syncSocketTabFlagsForExistingItems() {
    const items = [
      ...(game.items ?? []),
      ...(Array.from(game.actors ?? []).flatMap((actor) => Array.from(actor?.items ?? [])))
    ];
    for (const item of items) {
      if (ModuleSettings.itemHasSockets(item)) {
        await ModuleSettings.ensureItemSocketTabEnabled(item);
      }
    }
  }

  // UI -------------------------------------------------------------------------

  static refreshOpenSheets({ item = true, actor = true } = {}) {
    const windows = Object.values(ui?.windows ?? {});
    const applicationInstances = (() => {
      const instances = foundry?.applications?.instances;
      if (instances instanceof Map) return Array.from(instances.values());
      if (Array.isArray(instances)) return instances;
      if (instances && typeof instances === "object") return Object.values(instances);
      return [];
    })();

    const seen = new Set();
    for (const app of [...windows, ...applicationInstances]) {
      if (!app || seen.has(app)) continue;
      seen.add(app);
      if (!app?.rendered || typeof app.render !== "function") continue;
      const doc = app.document ?? app.object;
      const documentName = String(doc?.documentName ?? "").toLowerCase();
      if ((item && documentName === "item") || (actor && documentName === "actor")) {
        app.render(false);
      }
    }
  }

  // Gem loot subtypes ----------------------------------------------------------

  static getGemLootSubtypes() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_GEM_LOOT_SUBTYPES)) {
      return [Constants.ITEM_SUBTYPE_GEM];
    }

    const raw = game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_LOOT_SUBTYPES);
    if (!Array.isArray(raw)) return [Constants.ITEM_SUBTYPE_GEM];

    const cleaned = [];
    const seen = new Set();
    for (const value of raw) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed.length) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      cleaned.push(trimmed);
    }
    if (!cleaned.length) cleaned.push(Constants.ITEM_SUBTYPE_GEM);
    return cleaned;
  }

  static async setGemLootSubtypes(subtypes = []) {
    const normalized = Array.isArray(subtypes) ? subtypes : [subtypes];
    const cleaned = [];
    const seen = new Set();
    for (const value of normalized) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed.length) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      cleaned.push(trimmed);
    }
    if (!cleaned.length) cleaned.push(Constants.ITEM_SUBTYPE_GEM);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_LOOT_SUBTYPES, cleaned);
    return cleaned;
  }

  static getCustomLootSubtypes() {
    if (!ModuleSettings.#isSettingRegistered(ModuleSettings.SETTING_CUSTOM_LOOT_SUBTYPES)) {
      return [];
    }

    const raw = game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_CUSTOM_LOOT_SUBTYPES);
    const entries = Array.isArray(raw) ? raw : [];
    const sanitized = ModuleSettings.#sanitizeCustomSubtypeEntries(entries);
    if (!ModuleSettings.#areSubtypeEntriesEqual(entries, sanitized)) {
      game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_CUSTOM_LOOT_SUBTYPES, sanitized).catch(() => {});
    }
    return sanitized;
  }

  static async setCustomLootSubtypes(entries = []) {
    const sanitized = ModuleSettings.#sanitizeCustomSubtypeEntries(entries);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_CUSTOM_LOOT_SUBTYPES, sanitized);
    return sanitized;
  }

  static formatSubtypeLabel(key) {
    if (!key) return "Custom";
    const normalized = key.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    if (!normalized.length) return "Custom";
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }

  // Private helpers ------------------------------------------------------------

  static #defaultSocketableItemTypes() {
    return ["weapon", "equipment"];
  }

  static #getRegistered(key, fallback) {
    if (!ModuleSettings.#isSettingRegistered(key)) {
      return fallback;
    }
    return game.settings.get(Constants.MODULE_ID, key) ?? fallback;
  }

  static #isSettingRegistered(key) {
    const registered = game?.settings?.settings;
    if (!(registered instanceof Map)) return false;
    return registered.has(`${Constants.MODULE_ID}.${key}`);
  }

  static #parseSocketableTypes(value) {
    const source = Array.isArray(value) ? value : String(value ?? "").split(",");
    const cleaned = [];
    const seen = new Set();
    for (const entry of source) {
      const normalized = String(entry ?? "").trim().toLowerCase();
      if (!normalized.length) continue;
      if (ModuleSettings.#isDisallowedSocketableType(normalized)) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      cleaned.push(normalized);
    }
    return cleaned;
  }

  static #normalizeTypeLimits(value) {
    const limits = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return limits;
    for (const [type, raw] of Object.entries(value)) {
      const typeKey = String(type ?? "").trim().toLowerCase();
      const limit = normalizeSocketLimit(raw);
      if (typeKey && limit !== null) limits[typeKey] = limit;
    }
    return limits;
  }

  static #normalizeSubtypeLimits(value) {
    const limits = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return limits;
    for (const [type, subtypes] of Object.entries(value)) {
      const typeKey = String(type ?? "").trim().toLowerCase();
      if (!typeKey || !subtypes || typeof subtypes !== "object" || Array.isArray(subtypes)) continue;
      const typeLimits = {};
      for (const [subtype, raw] of Object.entries(subtypes)) {
        // Subtype keys keep their case: dnd5e uses keys such as "simpleM".
        const subtypeKey = String(subtype ?? "").trim();
        const limit = normalizeSocketLimit(raw);
        if (subtypeKey && limit !== null) typeLimits[subtypeKey] = limit;
      }
      if (Object.keys(typeLimits).length) limits[typeKey] = typeLimits;
    }
    return limits;
  }

  static #isDisallowedSocketableType(type) {
    return ModuleSettings.#DISALLOWED_SOCKETABLE_TYPES.has(String(type ?? "").trim().toLowerCase());
  }

  static #resolveItemTypeLabel(source, fallback) {
    if (typeof source === "string") {
      const localized = game?.i18n?.localize?.(source);
      if (localized && localized !== source) return localized;
      if (source.includes(".")) return ModuleSettings.formatSubtypeLabel(fallback);
      return source;
    }
    if (source && typeof source === "object") {
      return ModuleSettings.#resolveItemTypeLabel(source.label ?? source.name ?? fallback, fallback);
    }
    return ModuleSettings.formatSubtypeLabel(fallback);
  }

  static #resolveRoleLevel(value, fallback) {
    const numeric = value === null || value === undefined || value === "" ? NaN : Number(value);
    if (Number.isFinite(numeric)) return numeric;

    if (typeof value === "string" && value.trim().length) {
      const normalized = value.trim().toUpperCase().replace(/\s+/g, "_");
      const roles = CONST?.USER_ROLES ?? {};
      if (Number.isFinite(roles[normalized])) return roles[normalized];
      if (normalized === "GM" && Number.isFinite(roles.GAMEMASTER)) return roles.GAMEMASTER;
      if (normalized === "GAMEMASTER" && Number.isFinite(roles.GM)) return roles.GM;
    }

    return fallback;
  }

  static #roleLabel(roleKey) {
    const key = String(roleKey ?? "").toUpperCase();
    const i18nMap = {
      NONE: "USER.RoleNone",
      PLAYER: "USER.RolePlayer",
      TRUSTED: "USER.RoleTrusted",
      ASSISTANT: "USER.RoleAssistant",
      GAMEMASTER: "USER.RoleGamemaster",
      GM: "USER.RoleGamemaster"
    };
    const i18nKey = i18nMap[key];
    if (i18nKey) {
      const localized = game?.i18n?.localize?.(i18nKey);
      if (localized && localized !== i18nKey) return localized;
    }
    const normalized = key.toLowerCase().replace(/_/g, " ");
    return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }

  static #sanitizeCustomSubtypeEntries(entries) {
    if (!Array.isArray(entries)) return [];
    const cleaned = [];
    const seen = new Set();
    for (const entry of entries) {
      const key = typeof entry?.key === "string" ? entry.key.trim() : "";
      if (!key.length) continue;
      const lower = key.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      const label = (typeof entry?.label === "string" && entry.label.trim().length)
        ? entry.label.trim()
        : ModuleSettings.formatSubtypeLabel(key);
      cleaned.push({ key, label });
    }
    return cleaned;
  }

  static #areSubtypeEntriesEqual(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((entry, index) => entry?.key === b[index]?.key && entry?.label === b[index]?.label);
  }
}
