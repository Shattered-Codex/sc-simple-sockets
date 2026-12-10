import { Constants } from "../Constants.js";
import { ModuleSettings } from "./ModuleSettings.js";
import { CommunityLinks } from "./CommunityLinks.js";
import { DamageRollLayoutAdapterRegistry } from "../ui/damage-roll-layout/DamageRollLayoutAdapterRegistry.js";
import { TidyIntegration } from "../integration/TidyIntegration.js";
import { GemCheckService } from "../services/GemCheckService.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { UiThemeService } from "../ui/UiThemeService.js";

/**
 * Registers all game settings and menus for the module.
 * Instantiate once and call `register()` during the `init` hook.
 * Reading and writing settings at runtime is done via the static
 * methods on `ModuleSettings`.
 */
export class ModuleSettingsRegistrar {
  static #runtimeHooksRegistered = false;
  static #settingsConfigHookRegistered = false;
  #settingsRegistered = false;

  /**
   * Registers all `game.settings.register` calls synchronously.
   * Must be called before any `await` in the `init` hook so that settings are
   * available when later hooks (`setup`, `ready`) fire — Foundry does NOT await
   * async hook callbacks, so anything after an `await` may run too late.
   */
  registerSettings() {
    if (this.#settingsRegistered) return;
    this.#settingsRegistered = true;

    ModuleSettingsRegistrar.#registerRuntimeHooks();
    ModuleSettingsRegistrar.#registerSettingsConfigHook();
    this.#registerSocketPermissions();
    this.#registerSocketableItemTypeSetting();
    this.#registerMaxSockets();
    this.#registerDeleteOnRemoval();
    this.#registerConcealUnidentifiedGems();
    this.#registerGemEventsPlayerVisibility();
    this.#registerGemEventScriptSettings();
    this.#registerGemRemovalCheckSettings();
    this.#registerGemRollLayoutSetting();
    this.#registerGemFormulaLayoutSettings();
    this.#registerGemBadgesFavoritesSetting();
    this.#registerSocketTabLayoutSetting();
    this.#registerUiThemeSetting();
    this.#registerEnableSocketTabForAllItems();
    this.#registerLootSubtypeDataSettings();
    this.#registerSupportCardSettings();
    this.#registerDebugTraceSetting();
    this.#registerMigrationSettings();
  }

  /**
   * Registers menus that require dynamically-imported types, plus any remaining
   * synchronous menus. Call `registerSettings()` first (synchronously), then
   * await this method to finish the full registration.
   */
  async register() {
    this.registerSettings();
    await this.#registerConfigMenu();
  }

  // ---------------------------------------------------------------------------
  // Runtime hooks (registered once per session, not per world-load)
  // ---------------------------------------------------------------------------

  static #registerRuntimeHooks() {
    if (ModuleSettingsRegistrar.#runtimeHooksRegistered) return;
    ModuleSettingsRegistrar.#runtimeHooksRegistered = true;

    const syncItemSocketTabFlag = async (item) => {
      if (ModuleSettings.shouldEnableSocketTabForAllItems()) return;
      if (!ModuleSettings.itemHasSockets(item) || ModuleSettings.isItemSocketTabEnabledByFlag(item)) return;
      await ModuleSettings.ensureItemSocketTabEnabled(item);
    };

    Hooks.on("createItem", (item) => {
      void syncItemSocketTabFlag(item);
    });

    Hooks.on("updateItem", (item, changes) => {
      if (ModuleSettings.shouldEnableSocketTabForAllItems()) return;

      const socketsPath = `flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`;
      const socketTabPath = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_TAB_ENABLED}`;
      if (
        !foundry.utils.hasProperty(changes, socketsPath) &&
        !foundry.utils.hasProperty(changes, socketTabPath)
      ) return;

      void syncItemSocketTabFlag(item);
    });
  }

  static #registerSettingsConfigHook() {
    if (ModuleSettingsRegistrar.#settingsConfigHookRegistered) return;
    ModuleSettingsRegistrar.#settingsConfigHookRegistered = true;

    Hooks.on("renderSettingsConfig", (_app, html) => {
      CommunityLinks.inject(html);
    });
  }

  // ---------------------------------------------------------------------------
  // Menus
  // ---------------------------------------------------------------------------

  /**
   * Single configuration window (Shattered Codex "Sidebar Tabs" archetype)
   * covering socket rules, display options, socketable item types, and gem
   * loot subtypes — including the custom subtype manager the subtype
   * selection depends on.
   */
  async #registerConfigMenu() {
    const { SocketsConfigLauncher } = await import("./SocketsConfigApp.js");

    game.settings.registerMenu(Constants.MODULE_ID, ModuleSettings.SETTING_CONFIG_MENU, {
      name: Constants.localize("SCSockets.Settings.ConfigMenu.Name", "Module configuration"),
      label: Constants.localize("SCSockets.Settings.ConfigMenu.Label", "Open configuration"),
      hint: Constants.localize(
        "SCSockets.Settings.ConfigMenu.Hint",
        "All Simple Sockets settings in one window: socket rules, display, item types, and gem subtypes."
      ),
      icon: "fas fa-gears",
      type: SocketsConfigLauncher,
      restricted: true
    });
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  #registerSocketPermissions() {
    // The single permission older versions had. It is kept registered so a
    // world that customised it starts with the same role on the slot
    // permissions, which is what that setting was named after.
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_EDIT_SOCKET, {
      scope: "world",
      config: false,
      type: Number,
      default: ModuleSettings.getDefaultSocketPermissionRole(ModuleSettings.SOCKET_ACTION_ADD_SLOT)
    });
    const choices = ModuleSettings.getSocketPermissionChoices();
    let legacyRole = null;
    try {
      const stored = Number(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_EDIT_SOCKET));
      legacyRole = Object.hasOwn(choices, String(stored)) ? stored : null;
    } catch {
      legacyRole = null;
    }

    const permissions = [
      [ModuleSettings.SOCKET_ACTION_ADD_SLOT, "AddSlot", "Add Slots", "The minimum role required to add new socket slots to items.", legacyRole],
      [ModuleSettings.SOCKET_ACTION_REMOVE_SLOT, "RemoveSlot", "Remove Slots", "The minimum role required to remove socket slots from items.", legacyRole],
      [ModuleSettings.SOCKET_ACTION_ADD_GEM, "AddGem", "Add Gems to Slots", "The minimum role required to socket gems into slots.", null],
      [ModuleSettings.SOCKET_ACTION_REMOVE_GEM, "RemoveGem", "Remove Gems from Slots", "The minimum role required to remove gems from slots.", null]
    ];
    for (const [action, langKey, name, hint, inherited] of permissions) {
      const key = ModuleSettings.SOCKET_PERMISSION_SETTINGS[action];
      game.settings.register(Constants.MODULE_ID, key, {
        name: Constants.localize(`SCSockets.Settings.Permissions.${langKey}.Name`, name),
        hint: Constants.localize(`SCSockets.Settings.Permissions.${langKey}.Hint`, hint),
        scope: "world",
        config: false,
        type: Number,
        choices,
        default: inherited ?? ModuleSettings.getDefaultSocketPermissionRole(action),
        onChange: (value) => {
          if (Constants.isDebugEnabled()) {
            console.log(`${Constants.MODULE_ID} | ${key} changed to ${value}`);
          }
          ModuleSettings.refreshOpenSheets({ item: true, actor: true });
        }
      });
    }
  }

  #registerSocketableItemTypeSetting() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKETABLE_ITEM_TYPES, {
      scope: "world",
      config: false,
      type: Array,
      default: ModuleSettings.getDefaultSocketableItemTypes(),
      onChange: () => {
        ModuleSettings.refreshOpenSheets({ item: true, actor: true });
        void TidyIntegration.syncAllItemTabConfigurations();
      }
    });
  }

  #registerMaxSockets() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_MAX_SOCKETS, {
      name: Constants.localize(
        "SCSockets.Settings.MaxSockets.Name",
        "Maximum Number of Sockets per Item"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.MaxSockets.Hint",
        "Maximum number of sockets an item can have. Use -1 for unlimited."
      ),
      scope: "world",
      config: false,
      type: Number,
      default: ModuleSettings.DEFAULT_MAX_SOCKETS,
      // Sockets tabs show the inherited limit, so they follow the global too.
      onChange: () => ModuleSettings.refreshOpenSheets({ item: true, actor: false })
    });

    // Per type and per subtype limits. Empty by default, so every item keeps
    // the global limit until a GM sets a more specific one.
    for (const key of [
      ModuleSettings.SETTING_ITEM_TYPE_MAX_SOCKETS,
      ModuleSettings.SETTING_ITEM_SUBTYPE_MAX_SOCKETS
    ]) {
      game.settings.register(Constants.MODULE_ID, key, {
        scope: "world",
        config: false,
        type: Object,
        default: {},
        onChange: () => ModuleSettings.refreshOpenSheets({ item: true, actor: false })
      });
    }
  }

  #registerDeleteOnRemoval() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_DELETE_ON_REMOVE, {
      name: Constants.localize("SCSockets.Settings.DeleteOnRemoval.Name", "Delete Gem on Removal"),
      hint: Constants.localize(
        "SCSockets.Settings.DeleteOnRemoval.Hint",
        "If enabled, a gem is destroyed when removed from a socket; otherwise it's returned to the player's inventory."
      ),
      scope: "world",
      config: false,
      type: Boolean,
      default: false
    });
  }

  #registerConcealUnidentifiedGems() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_CONCEAL_UNIDENTIFIED, {
      scope: "world",
      config: false,
      type: Boolean,
      default: true,
      onChange: () => {
        GemConcealmentService.refreshPreparedContent();
        ModuleSettings.refreshOpenSheets({ item: true, actor: true });
      }
    });
  }

  /** Players do not see gem events by default, so existing worlds keep today's sheets. */
  #registerGemEventsPlayerVisibility() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_EVENTS_PLAYER_VISIBILITY, {
      scope: "world",
      config: false,
      type: String,
      choices: {
        [ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN]: ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN,
        [ModuleSettings.GEM_EVENTS_PLAYER_READONLY]: ModuleSettings.GEM_EVENTS_PLAYER_READONLY
      },
      default: ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN,
      onChange: () => ModuleSettings.refreshOpenSheets({ item: true, actor: false })
    });
  }

  /**
   * A gem automation's own macro runs only as a GM approved its exact text,
   * by default: a world that writes none sees no change. The approvals are
   * a world list only the GM writes (GemEventScriptTrust).
   */
  #registerGemEventScriptSettings() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE, {
      scope: "world",
      config: false,
      type: String,
      choices: Object.fromEntries(ModuleSettings.GEM_EVENT_SCRIPT_MODES.map((mode) => [mode, mode])),
      default: ModuleSettings.DEFAULT_GEM_EVENT_SCRIPT_MODE,
      onChange: () => ModuleSettings.refreshOpenSheets({ item: true, actor: false })
    });
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_EVENT_APPROVED_SCRIPTS, {
      scope: "world",
      config: false,
      type: Array,
      default: [],
      onChange: () => ModuleSettings.refreshOpenSheets({ item: true, actor: false })
    });
  }

  /**
   * Opt-in removal check. Everything stays inert while the first setting is
   * disabled (its default), so existing worlds keep removing gems as before.
   */
  #registerGemRemovalCheckSettings() {
    const register = (key, type, defaultValue) => {
      game.settings.register(Constants.MODULE_ID, key, {
        scope: "world",
        config: false,
        type,
        default: defaultValue,
        onChange: () => ModuleSettings.refreshOpenSheets({ item: true, actor: false })
      });
    };

    register(ModuleSettings.SETTING_REMOVAL_CHECK_ENABLED, Boolean, false);
    register(ModuleSettings.SETTING_REMOVAL_CHECK_TYPE, String, ModuleSettings.DEFAULT_REMOVAL_CHECK_TYPE);
    register(ModuleSettings.SETTING_REMOVAL_CHECK_DC_MODE, String, GemCheckService.DC_MODE_FIXED);
    register(ModuleSettings.SETTING_REMOVAL_CHECK_DC, Number, GemCheckService.DEFAULT_DC);
    register(ModuleSettings.SETTING_REMOVAL_CHECK_DC_FORMULA, String, GemCheckService.DEFAULT_DC_FORMULA);
    register(ModuleSettings.SETTING_REMOVAL_CHECK_RARITY_DCS, Object, { ...GemCheckService.DEFAULT_RARITY_DCS });
    register(ModuleSettings.SETTING_REMOVAL_CHECK_FAILURE, String, ModuleSettings.REMOVAL_FAILURE_BREAK);
    register(ModuleSettings.SETTING_REMOVAL_CHECK_GM, Boolean, false);

    // The insertion check is opt-in the same way.
    register(ModuleSettings.SETTING_INSERTION_CHECK_ENABLED, Boolean, false);
    register(ModuleSettings.SETTING_INSERTION_CHECK_TYPE, String, ModuleSettings.DEFAULT_INSERTION_CHECK_TYPE);
    register(ModuleSettings.SETTING_INSERTION_CHECK_DC_MODE, String, GemCheckService.DC_MODE_FIXED);
    register(ModuleSettings.SETTING_INSERTION_CHECK_DC, Number, GemCheckService.DEFAULT_DC);
    register(ModuleSettings.SETTING_INSERTION_CHECK_DC_FORMULA, String, GemCheckService.DEFAULT_DC_FORMULA);
    register(ModuleSettings.SETTING_INSERTION_CHECK_RARITY_DCS, Object, { ...GemCheckService.DEFAULT_RARITY_DCS });
    register(ModuleSettings.SETTING_INSERTION_CHECK_FAILURE, String, ModuleSettings.INSERTION_FAILURE_KEEP);
    register(ModuleSettings.SETTING_INSERTION_CHECK_GM, Boolean, false);
  }

  #registerGemRollLayoutSetting() {
    const choices = DamageRollLayoutAdapterRegistry.getSettingsChoices().reduce((accumulator, choice) => {
      accumulator[choice.value] = choice.label;
      return accumulator;
    }, {});

    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_ROLL_LAYOUT, {
      name: Constants.localize(
        "SCSockets.Settings.GemRollLayout.Name",
        "Gem damage layout in roll dialog"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.GemRollLayout.Hint",
        "Choose how gem damage is organized in the damage roll configuration dialog."
      ),
      scope: "client",
      config: false,
      type: String,
      choices,
      default: DamageRollLayoutAdapterRegistry.getDefaultMode(),
      onChange: async (value) => {
        const { DamageRollGemLayout } = await import("../ui/DamageRollGemLayout.js");
        DamageRollGemLayout.activate({ mode: value });
      }
    });
  }

  #registerGemFormulaLayoutSettings() {
    const choices = ModuleSettings.getGemFormulaLayoutChoices().reduce((accumulator, choice) => {
      accumulator[choice.value] = choice.label;
      return accumulator;
    }, {});

    const refreshActorSheets = foundry.utils.debounce(
      () => ModuleSettings.refreshOpenSheets({ item: false, actor: true }),
      150
    );

    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_FORMULA_LAYOUT, {
      name: Constants.localize(
        "SCSockets.Settings.GemFormulaLayout.Name",
        "Gem damage in the sheet Formula column"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.GemFormulaLayout.Hint",
        "Choose how the extra damage from socketed gems appears in the Formula column of the character sheet."
      ),
      scope: "client",
      config: false,
      type: String,
      choices,
      default: ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT,
      onChange: refreshActorSheets
    });

    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_FORMULA_SHOW_IMAGE, {
      name: Constants.localize(
        "SCSockets.Settings.GemFormulaShowImage.Name",
        "Show gem image in the Formula breakdown"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.GemFormulaShowImage.Hint",
        "If enabled, gems in the Formula breakdown are identified by a small image; otherwise the gem name is used. The tooltip breakdown always shows the image and this option only hides the gem name there."
      ),
      scope: "client",
      config: false,
      type: Boolean,
      default: true,
      onChange: refreshActorSheets
    });
  }

  #registerGemBadgesFavoritesSetting() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_BADGES_FAVORITES, {
      name: Constants.localize(
        "SCSockets.Settings.GemBadgesFavorites.Name",
        "Show gem badges in Favorites"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.GemBadgesFavorites.Hint",
        "If enabled, items with socketed gems also show their gem badges in the Favorites section of the character sheet."
      ),
      scope: "client",
      config: false,
      type: Boolean,
      default: true,
      onChange: foundry.utils.debounce(
        () => ModuleSettings.refreshOpenSheets({ item: false, actor: true }),
        150
      )
    });
  }

  #registerSocketTabLayoutSetting() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKET_TAB_LAYOUT, {
      name: Constants.localize("SCSockets.Settings.SocketTabLayout.Name", "Socket tab layout"),
      hint: Constants.localize(
        "SCSockets.Settings.SocketTabLayout.Hint",
        "Choose how the sockets tab is displayed."
      ),
      scope: "world",
      config: false,
      type: String,
      choices: {
        [ModuleSettings.SOCKET_TAB_LAYOUT_LIST]: Constants.localize(
          "SCSockets.Settings.SocketTabLayout.Options.List",
          "Default list"
        ),
        [ModuleSettings.SOCKET_TAB_LAYOUT_GRID]: Constants.localize(
          "SCSockets.Settings.SocketTabLayout.Options.Grid",
          "Grid"
        )
      },
      default: ModuleSettings.SOCKET_TAB_LAYOUT_LIST,
      onChange: foundry.utils.debounce(
        () => ModuleSettings.refreshOpenSheets({ item: true, actor: false }),
        150
      )
    });
  }

  #registerUiThemeSetting() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME, {
      name: Constants.localize("SCSockets.Settings.UiTheme.Name", "Window theme"),
      hint: Constants.localize("SCSockets.Settings.UiTheme.Hint", "The look of this module's windows, for everyone in the world."),
      scope: "world",
      config: false,
      type: String,
      choices: Object.fromEntries(ModuleSettings.getUiThemeChoices().map((choice) => [choice.value, choice.label])),
      default: ModuleSettings.UI_THEME_DEFAULT,
      onChange: (value) => UiThemeService.apply(value)
    });
  }

  #registerEnableSocketTabForAllItems() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_ENABLE_SOCKET_TAB_FOR_ALL_ITEMS, {
      name: Constants.localize(
        "SCSockets.Settings.EnableSocketTabForAllItems.Name",
        "Enable Socket Tab on all items"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.EnableSocketTabForAllItems.Hint",
        "If enabled, the Sockets tab appears on every socketable item. If disabled, it must be enabled per item in Details."
      ),
      scope: "world",
      config: false,
      type: Boolean,
      default: true,
      onChange: async (value) => {
        if (value === false) {
          await ModuleSettings.syncSocketTabFlagsForExistingItems();
        }
        ModuleSettings.refreshOpenSheets({ item: true, actor: true });
      }
    });
  }

  #registerLootSubtypeDataSettings() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_CUSTOM_LOOT_SUBTYPES, {
      scope: "world",
      config: false,
      type: Array,
      default: [],
      onChange: () => {
        ModuleSettings.refreshOpenSheets({ item: true, actor: true });
      }
    });

    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_LOOT_SUBTYPES, {
      scope: "world",
      config: false,
      type: Array,
      default: [Constants.ITEM_SUBTYPE_GEM],
      onChange: () => {
        ModuleSettings.refreshOpenSheets({ item: true, actor: true });
        void TidyIntegration.syncAllItemTabConfigurations();
      }
    });
  }

  #registerSupportCardSettings() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_HIDE_SUPPORT_CARD, {
      name: Constants.localize(
        "SCSockets.Settings.HideSupportCard.Name",
        "Hide automatic What's New popup until next update"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.HideSupportCard.Hint",
        "After the What's New popup appears for the current version, this option can keep it hidden until the next update. Uncheck it if you want the popup to appear whenever the world loads."
      ),
      scope: "client",
      config: false,
      type: Boolean,
      default: true
    });

    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_SUPPORT_CARD_VERSION, {
      scope: "client",
      config: false,
      type: String,
      default: ""
    });
  }

  #registerDebugTraceSetting() {
    game.settings.register(Constants.MODULE_ID, ModuleSettings.SETTING_DEBUG_TRACE, {
      name: Constants.localize(
        "SCSockets.Settings.DebugTrace.Name",
        "Debug trace logging"
      ),
      hint: Constants.localize(
        "SCSockets.Settings.DebugTrace.Hint",
        "Logs item updates, sheet renders, and focus changes to the browser console to diagnose socket UI issues."
      ),
      scope: "client",
      config: false,
      type: Boolean,
      default: false,
      onChange: (value) => {
        console.info(`[${Constants.MODULE_ID}] debug trace ${value ? "enabled" : "disabled"}`);
      }
    });
  }

  #registerMigrationSettings() {
    game.settings.register(Constants.MODULE_ID, "migrationVersion", {
      scope: "world",
      config: false,
      type: String,
      default: ""
    });
  }
}
