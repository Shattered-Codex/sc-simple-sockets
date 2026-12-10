export class Constants {
  static MODULE_ID = "sc-simple-sockets";
  /** Added to every DialogV2 the module opens (confirm, prompt, wait) so the SC theme can style it. */
  static DIALOG_THEME_CLASS = "sc-sockets-dialog";
  static HOOK_TIDY_SOCKET_DESCRIPTIONS_RENDERED = "sc-simple-sockets.tidySocketDescriptionsRendered";
  static HOOK_SOCKET_ADDED = "sc-simple-sockets.socketAdded";
  static HOOK_SOCKET_REMOVED = "sc-simple-sockets.socketRemoved";
  static ITEM_TYPE_LOOT = "loot";
  static ITEM_SUBTYPE_GEM = "gem";
  static FLAG_STASH = "stashedEffects";
  static FLAG_SOURCE_GEM = "sourceGem";
  static FLAG_ACTIVITY_STASH = "stashedActivities";
  static FLAG_SOCKET_ACTIVITIES = "socketActivities";
  static FLAG_GEM_SUBTYPE = "gemSubtype";
  static FLAG_GEM_ALLOWED_TYPES = "gemAllowedTypes";
  static FLAG_GEM_DETAIL_TYPE = "gemDetailType";
  static FLAG_GEM_DAMAGE = "gemDamage";
  static FLAG_GEM_TAGS = "gemTags";
  static GEM_DAMAGE_INHERIT_TYPE = "__inherit__";
  static FLAG_GEM_CRIT_THRESHOLD = "gemCritThreshold";
  static FLAG_GEM_CRIT_MULTIPLIER = "gemCritMultiplier";
  static FLAG_GEM_ATTACK_BONUS = "gemAttackBonus";
  static FLAG_SOCKET_DESCRIPTION = "socketDescription";
  static FLAG_SOCKET_TAB_ENABLED = "socketTabEnabled";
  static FLAG_GEM_RESOURCE = "gemResource";
  static FLAG_GEM_BROKEN = "gemBroken";
  static FLAG_GEM_EVENTS = "gemEvents";
  /** CONFIG.queries handler that asks a user for a gem event choice. */
  static QUERY_GEM_EVENT_CHOICE = "sc-simple-sockets.gemEventChoice";
  static FLAGS = {
    sockets: "sockets",
    gemAllowedTypes: "gemAllowedTypes",
    gemDetailType: "gemDetailType",
    gemDamage: "gemDamage",
    gemTags: "gemTags",
    gemCritThreshold: "gemCritThreshold",
    gemCritMultiplier: "gemCritMultiplier",
    gemAttackBonus: "gemAttackBonus",
    socketDescription: "socketDescription",
    socketTabEnabled: "socketTabEnabled",
    maxSockets: "maxSockets"
  };
  static GEM_ALLOWED_TYPES_ALL = "*";
  static SOCKET_SLOT_IMG = `modules/${this.MODULE_ID}/assets/imgs/socket-slot.webp`;
  // Foundry core icon; the file name really ends in "-.webp".
  static UNIDENTIFIED_GEM_IMG = "icons/commodities/gems/gem-faceted-diamond-silver-.webp";
  /** What a failed gem removal check can do, shared by the settings and the slot overrides. */
  static REMOVAL_FAILURE_OUTCOMES = Object.freeze(["stay", "lose", "break"]);
  /** What a failed gem insertion check can do to the gem that was not socketed. */
  static INSERTION_FAILURE_OUTCOMES = Object.freeze(["keep", "lose", "break"]);
  static BROKEN_GEM_OVERLAY_IMG = `modules/${this.MODULE_ID}/assets/imgs/broke.webp`;
  static MODULE_WIKI_URL = "https://wiki.shattered-codex.com/modules/sc-simple-sockets";
  static DISCORD_URL = "https://discord.gg/6mWCQEJEwG";
  static PATREON_URL = "https://www.patreon.com/c/shatteredcodex?utm_source=sc-simple-sockets&utm_medium=foundry_module&utm_campaign=support_popup";
  static SETTING_GEM_LOOT_SUBTYPES = "gemLootSubtypes";
  static SETTING_LOOT_SUBTYPE_MENU = "gemLootSubtypeSettings";
  static SETTING_CUSTOM_LOOT_SUBTYPES = "customLootSubtypes";
  static UPDATE_OPTION_SKIP_ITEM_SHEET_SYNC = "skipItemSheetSync";
  /**
   * Instance property attached to temporary gem documents built from a slot
   * snapshot, pointing back to `{ hostItem, slotIndex }` so actions taken on
   * the inspected sheet can persist into the real socket.
   */
  static PROP_SOCKET_SOURCE = "scSocketsSocketSource";

  static getTextEditor() {
    return foundry?.applications?.ux?.TextEditor?.implementation
      ?? foundry?.applications?.ux?.TextEditor
      ?? null;
  }

  /** Returns a valid removal failure outcome, or "" when the value is not one. */
  static normalizeRemovalFailureOutcome(value) {
    const normalized = String(value ?? "").trim().toLowerCase();
    return Constants.REMOVAL_FAILURE_OUTCOMES.includes(normalized) ? normalized : "";
  }

  /** Returns a valid insertion failure outcome, or "" when the value is not one. */
  static normalizeInsertionFailureOutcome(value) {
    const normalized = String(value ?? "").trim().toLowerCase();
    return Constants.INSERTION_FAILURE_OUTCOMES.includes(normalized) ? normalized : "";
  }

  static localize(key, fallback = key) {
    const i18n = game?.i18n;
    const localized = typeof i18n?.localize === "function" ? i18n.localize(key) : undefined;
    const hasTranslation = typeof i18n?.has === "function" ? i18n.has(key, { strict: true }) : false;

    if (hasTranslation && localized && localized !== key) {
      return localized;
    }

    // If the translation is missing, fall back to the provided default instead of showing the raw key.
    if (localized && localized !== key) {
      return localized;
    }

    return fallback ?? key;
  }

  /**
   * `game.i18n.format` for a text with `{count}`: a count of 1 uses the
   * sibling key `<key>One` ("1 gem", "1 selecionada"), taken from wherever
   * the plural would come from. A language that translates the plural but
   * not the singular keeps its own plural rather than English's singular; a
   * language that translates neither reads both from the English fallback
   * (Foundry keeps the two apart). Undefined without `game.i18n`, so callers
   * keep their fallback.
   */
  static formatCount(key, data = {}) {
    const i18n = game?.i18n;
    const singular = `${key}One`;
    const translated = Boolean(i18n?.has?.(key, false));
    const hasSingular = data.count === 1 && Boolean(i18n?.has?.(singular, !translated));
    return i18n?.format?.(hasSingular ? singular : key, data);
  }

  static isDebugEnabled() {
    try {
      return Boolean(
        game?.modules?.get?.("_dev-mode")?.api?.getPackageDebugValue?.(Constants.MODULE_ID)
      );
    } catch {
      return false;
    }
  }
}
