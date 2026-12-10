import { Constants } from "../Constants.js";
import { ModuleSettings } from "./ModuleSettings.js";
import { saveQueue, saveSelectSetting } from "./selectSettingSave.js";
import { GemCheckService } from "../services/GemCheckService.js";
import { SocketLimitService } from "../services/SocketLimitService.js";
import { socketLimitFieldSource } from "../helpers/socketLimitValue.js";
import { GemLootTypeExtension } from "../../domain/gems/GemLootTypeExtension.js";
import { DamageRollLayoutAdapterRegistry } from "../ui/damage-roll-layout/DamageRollLayoutAdapterRegistry.js";

const api = foundry?.applications?.api ?? {};
const BaseV2 = api.FormApplicationV2 ?? api.ApplicationV2;
const HandlebarsMixin = api.HandlebarsApplicationMixin;
if (!BaseV2 || typeof HandlebarsMixin !== "function") {
  throw new Error(`${Constants.MODULE_ID}: HandlebarsApplicationMixin + ApplicationV2 are required to render SocketsConfigApp.`);
}

const BaseApplication = HandlebarsMixin(BaseV2);
const TEMPLATE_PATH = `modules/${Constants.MODULE_ID}/templates/settings/sockets-config.hbs`;

const TAB_RULES = "rules";
const TAB_PERMISSIONS = "permissions";
const TAB_CHECKS = "checks";
const TAB_DISPLAY = "display";
const TAB_SUBTYPES = "subtypes";
const TAB_ADVANCED = "advanced";
const TAB_IDS = [TAB_RULES, TAB_PERMISSIONS, TAB_CHECKS, TAB_DISPLAY, TAB_SUBTYPES, TAB_ADVANCED];
/** Tabs made only of plain setting rows, which share one panel layout. */
const FIELD_TAB_IDS = [TAB_RULES, TAB_PERMISSIONS, TAB_CHECKS];

function handleFormSubmit(event, form, formData) {
  return this._processSubmitData(event, form, formData);
}

/**
 * Unified configuration window for the module, following the Shattered Codex
 * design guide "Sidebar Tabs" archetype: an icon+label rail on the left, one
 * scrollable panel per tab, and a fixed footer with an unsaved-changes status
 * pill next to the actions.
 *
 * The Gem subtypes tab hosts both the subtype selection grid and the custom
 * subtype manager because the former depends on the latter: editing custom
 * subtype rows rebuilds the selection grid live, so new keys can be selected
 * before anything is saved.
 */
export class SocketsConfigApp extends BaseApplication {
  #inputListener;
  #keydownListener;
  #invalidListener;
  #revealingInvalid = false;
  #root = null;
  #activeTab = TAB_RULES;
  #baselines = {};
  #saved = false;
  #savedSelection = new Set();
  #systemSubtypes = [];
  /** The Saves of this window, one after another. */
  #saves = Promise.resolve();
  /**
   * The limits the last Save read (still waiting or writing), with each
   * field's text: the next Save compares with and builds on them, not on the
   * stored settings and `savedValue`, which that Save has not updated yet.
   */
  #pendingLimits = null;
  /** The theme the last Save read, while it waits or writes (`{ value }`), as for the limits. */
  #pendingTheme = null;

  static DEFAULT_OPTIONS = foundry.utils.mergeObject(
    foundry.utils.deepClone(super.DEFAULT_OPTIONS ?? {}),
    {
      id: `${Constants.MODULE_ID}-config`,
      tag: "form",
      classes: ["sc-sockets", "sc-config-theme"],
      position: { width: 900, height: 640 },
      window: {
        title: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Title",
          "Simple Sockets — Configuration"
        ),
        icon: "fas fa-gears",
        contentClasses: ["sc-config-theme"],
        resizable: true
      },
      form: {
        handler: handleFormSubmit,
        closeOnSubmit: false,
        submitOnChange: false
      },
      actions: {
        switchTab(event, target) {
          event.preventDefault();
          this.selectTab(target?.dataset?.tabTarget);
        },
        addCustomSubtype(event) {
          event.preventDefault();
          this.addCustomSubtypeRow();
        },
        removeCustomSubtype(event, target) {
          event.preventDefault();
          this.removeCustomSubtypeRow(target);
        },
        toggleTypeSubtypes(event, target) {
          event.preventDefault();
          this.toggleTypeSubtypes(target);
        },
        resetActiveTab(event) {
          event.preventDefault();
          this.resetActiveTab();
        },
        close(event) {
          event.preventDefault();
          void this.close();
        }
      }
    },
    { inplace: false }
  );

  static PARTS = {
    form: {
      template: TEMPLATE_PATH
    }
  };

  constructor(options = {}) {
    super(options);
    this.#inputListener = (event) => this.#handleInput(event);
    this.#keydownListener = (event) => this.#handleTabKeydown(event);
    this.#invalidListener = (event) => this.#revealInvalidField(event);
  }

  async _preparePartContext(partId, context = {}, options) {
    const base = await super._preparePartContext?.(partId, context, options) ?? context;
    if (partId !== "form") {
      return base;
    }
    return foundry.utils.mergeObject(base ?? {}, this.#buildContext(), { inplace: false });
  }

  async _processSubmitData(_event, _form, _formData) {
    // The form is read now, when the GM clicks Save; the writes wait for the
    // previous Save of this window (Foundry sends a second submit without
    // waiting for the first). The last click is written last, and closing
    // the window while a Save waits loses nothing: its values were read.
    const values = this.#readSave();
    this.#pendingLimits = { typeLimits: values.typeLimits, subtypeLimits: values.subtypeLimits, texts: new Map(values.limitFields) };
    const pending = this.#pendingLimits;
    this.#pendingTheme = { value: values.behavior.uiTheme };
    const pendingTheme = this.#pendingTheme;
    const save = this.#saves.then(() => this.#writeSave(values)).finally(() => {
      if (this.#pendingLimits === pending) this.#pendingLimits = null;
      if (this.#pendingTheme === pendingTheme) this.#pendingTheme = null;
    });
    this.#saves = save.catch(() => {});
    await save;
    return {};
  }

  async _updateObject(event, formData) {
    await this._processSubmitData(event, this.form, formData);
  }

  async _onRender(context, options) {
    await super._onRender(context, options);

    const root = this.form ?? this.element;
    if (!root) return;

    this.#unbindRoot();
    root.addEventListener("input", this.#inputListener);
    root.addEventListener("change", this.#inputListener);
    root.addEventListener("keydown", this.#keydownListener);
    // `invalid` does not bubble: listen in the capture phase.
    root.addEventListener("invalid", this.#invalidListener, true);
    this.#root = root;

    root
      .querySelectorAll("select[data-dynamic-description]")
      .forEach((field) => this.#updateSelectDescription(field));
    this.#refreshConditionalRows(root);
    this.#refreshTypeLimits(root);

    // Remember each custom row's current key so edits can be recognized as
    // renames and carry the checked state over to the new key.
    root
      .querySelectorAll('[data-custom-subtypes] input[data-custom-field="key"]')
      .forEach((input) => {
        input.dataset.prevKey = input.value;
      });

    this.#captureBaselines();
    this.#saved = false;
    this.#refreshDirtyUI();
  }

  _onClose(options) {
    this.#unbindRoot();
    this.#root = null;
    super._onClose?.(options);
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  selectTab(tabId) {
    if (!TAB_IDS.includes(tabId)) return;
    this.#activeTab = tabId;

    const root = this.#root;
    if (!root) return;

    for (const button of root.querySelectorAll("[data-tab-target]")) {
      const active = button.dataset.tabTarget === tabId;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.setAttribute("tabindex", active ? "0" : "-1");
    }
    for (const panel of root.querySelectorAll("[data-tab-panel]")) {
      panel.hidden = panel.dataset.tabPanel !== tabId;
    }
  }

  // ---------------------------------------------------------------------------
  // Custom subtype rows (live dependency: rows feed the selection grid)
  // ---------------------------------------------------------------------------

  addCustomSubtypeRow({ key = "", label = "" } = {}) {
    const root = this.#root;
    const container = root?.querySelector?.("[data-custom-subtypes]");
    if (!container) return;

    const index = container.querySelectorAll("[data-subtype-row]").length;
    const keyPlaceholder = container.dataset.placeholderKey ?? "";
    const labelPlaceholder = container.dataset.placeholderLabel ?? "";
    const removeLabel = container.dataset.removeLabel ?? "";
    const keyAriaLabel = container.dataset.keyLabel ?? keyPlaceholder;
    const labelAriaLabel = container.dataset.labelLabel ?? labelPlaceholder;

    const row = document.createElement("li");
    row.className = "sc-config-custom__row";
    row.dataset.subtypeRow = "";
    row.dataset.index = String(index);
    row.innerHTML = `
      <input type="text"
             class="sc-input"
             name="customSubtypes.${index}.key"
             value="${foundry.utils.escapeHTML(key)}"
             placeholder="${foundry.utils.escapeHTML(keyPlaceholder)}"
             aria-label="${foundry.utils.escapeHTML(keyAriaLabel)}"
             data-custom-field="key"
             autocomplete="off" />
      <input type="text"
             class="sc-input"
             name="customSubtypes.${index}.label"
             value="${foundry.utils.escapeHTML(label)}"
             placeholder="${foundry.utils.escapeHTML(labelPlaceholder)}"
             aria-label="${foundry.utils.escapeHTML(labelAriaLabel)}"
             data-custom-field="label"
             autocomplete="off" />
      <button type="button"
              class="sc-icon-btn sc-icon-btn--danger"
              data-action="removeCustomSubtype"
              aria-label="${foundry.utils.escapeHTML(removeLabel)}"
              data-tooltip="${foundry.utils.escapeHTML(removeLabel)}">
        <i class="fas fa-trash-can" aria-hidden="true"></i>
      </button>
    `;

    container.append(row);
    this.#reindexCustomSubtypeRows();
    const keyInput = row.querySelector('input[data-custom-field="key"]');
    if (keyInput) {
      keyInput.dataset.prevKey = keyInput.value;
      keyInput.focus?.();
    }
    this.#syncSubtypeGrid();
    this.#refreshDirtyUI();
  }

  removeCustomSubtypeRow(target) {
    const row = target?.closest?.("[data-subtype-row]");
    if (!row) return;
    const removedKey = String(row.querySelector('input[data-custom-field="key"]')?.value ?? "")
      .trim()
      .toLowerCase();
    row.remove();
    this.#reindexCustomSubtypeRows();
    // Removing a custom-only subtype also drops its selection; otherwise the
    // still-checked key would be resurrected as an orphan option and saved
    // again as a gem subtype without a definition. System subtypes only lose
    // the custom label override and keep their checked state.
    const isSystemSubtype = this.#systemSubtypes.some(
      (entry) => String(entry.value ?? "").toLowerCase() === removedKey
    );
    this.#syncSubtypeGrid({
      dropKeys: removedKey.length && !isSystemSubtype ? new Set([removedKey]) : null
    });
    this.#refreshDirtyUI();
  }

  resetActiveTab() {
    const root = this.#root;
    const panel = root?.querySelector?.(`[data-tab-panel="${this.#activeTab}"]`);
    if (!panel) return;

    if (
      FIELD_TAB_IDS.includes(this.#activeTab)
      || this.#activeTab === TAB_DISPLAY
      || this.#activeTab === TAB_ADVANCED
    ) {
      for (const select of panel.querySelectorAll("select[data-default-value]")) {
        select.value = select.dataset.defaultValue;
        if (select.matches("[data-dynamic-description]")) this.#updateSelectDescription(select);
      }
      for (const input of panel.querySelectorAll(
        "input[type='number'][data-default-value], input[type='text'][data-default-value]"
      )) {
        input.value = input.dataset.defaultValue;
      }
      for (const input of panel.querySelectorAll("input[type='checkbox'][data-default-checked]")) {
        input.checked = input.dataset.defaultChecked === "true";
      }
      // Socket rules shows the item types table too: its Reset covers it.
      if (this.#activeTab === TAB_RULES) SocketsConfigApp.#resetItemTypes(panel);
    } else if (this.#activeTab === TAB_SUBTYPES) {
      const defaults = new Set([String(Constants.ITEM_SUBTYPE_GEM ?? "gem").toLowerCase()]);
      for (const input of panel.querySelectorAll("input[data-subtype-value]")) {
        input.checked = defaults.has(String(input.dataset.subtypeValue ?? "").toLowerCase());
      }
      // The defaults have no custom subtypes: clear the rows too, otherwise
      // they would be saved again on the next Save.
      for (const row of panel.querySelectorAll("[data-subtype-row]")) {
        row.remove();
      }
      this.#reindexCustomSubtypeRows();
      this.#syncSubtypeGrid();
    }

    this.#refreshConditionalRows();
    // Resetting the default limit changes what the types inherit.
    this.#refreshTypeLimits();
    this.#refreshDirtyUI();
  }

  /** The default item types checked, and no type or subtype limit: every one inherits the default limit. */
  static #resetItemTypes(panel) {
    const defaults = new Set(ModuleSettings.getDefaultSocketableItemTypes());
    for (const input of panel.querySelectorAll("input[data-type-value]")) {
      input.checked = defaults.has(String(input.dataset.typeValue ?? "").toLowerCase());
    }
    for (const input of panel.querySelectorAll("input[data-limit-level]")) {
      input.value = "";
    }
  }

  _onClickAction(event, target) {
    const action = target?.dataset?.action;
    switch (action) {
      case "switchTab":
        event.preventDefault();
        this.selectTab(target?.dataset?.tabTarget);
        return;
      case "addCustomSubtype":
        event.preventDefault();
        this.addCustomSubtypeRow();
        return;
      case "removeCustomSubtype":
        event.preventDefault();
        this.removeCustomSubtypeRow(target);
        return;
      case "toggleTypeSubtypes":
        event.preventDefault();
        this.toggleTypeSubtypes(target);
        return;
      case "resetActiveTab":
        event.preventDefault();
        this.resetActiveTab();
        return;
      case "close":
        event.preventDefault();
        void this.close();
        return;
      default:
        return super._onClickAction?.(event, target);
    }
  }

  // ---------------------------------------------------------------------------
  // Context
  // ---------------------------------------------------------------------------

  #buildContext() {
    GemLootTypeExtension.ensure();

    const formId = this.id ?? `${Constants.MODULE_ID}-config`;
    const strings = this.#buildStrings();

    const savedSelection = ModuleSettings.getGemLootSubtypes();
    this.#savedSelection = new Set(savedSelection.map((value) => String(value ?? "").toLowerCase()));

    const available = GemLootTypeExtension.getAvailableLootSubtypes();
    this.#systemSubtypes = available
      .filter((entry) => !entry.isCustom)
      .map((entry) => ({ value: entry.value, label: entry.label }));

    const customSubtypes = ModuleSettings.getCustomLootSubtypes();
    const subtypeOptions = this.#composeSubtypeOptions({
      customEntries: customSubtypes,
      checkedKeys: this.#savedSelection,
      checkedLabels: new Map()
    });

    return {
      formId,
      tabs: [
        { id: TAB_RULES, icon: "fas fa-gears", label: strings.tabs.rules, active: this.#activeTab === TAB_RULES },
        { id: TAB_PERMISSIONS, icon: "fas fa-user-shield", label: strings.tabs.permissions, active: this.#activeTab === TAB_PERMISSIONS },
        { id: TAB_CHECKS, icon: "fas fa-dice-d20", label: strings.tabs.checks, active: this.#activeTab === TAB_CHECKS },
        { id: TAB_DISPLAY, icon: "fas fa-palette", label: strings.tabs.display, active: this.#activeTab === TAB_DISPLAY },
        { id: TAB_SUBTYPES, icon: "fas fa-gem", label: strings.tabs.subtypes, active: this.#activeTab === TAB_SUBTYPES },
        { id: TAB_ADVANCED, icon: "fas fa-screwdriver-wrench", label: strings.tabs.advanced, active: this.#activeTab === TAB_ADVANCED }
      ],
      fieldPanels: [
        {
          id: TAB_RULES,
          active: this.#activeTab === TAB_RULES,
          title: strings.tabs.rules,
          hint: strings.tabs.rulesHint,
          fields: this.#buildRuleFields(),
          // The item types table (`types` below) follows the default limit.
          hasTypeTable: true
        },
        {
          id: TAB_PERMISSIONS,
          active: this.#activeTab === TAB_PERMISSIONS,
          title: strings.tabs.permissions,
          hint: strings.tabs.permissionsHint,
          fields: [...this.#buildPermissionFields(), ...this.#buildGemEventsFields()]
        },
        {
          id: TAB_CHECKS,
          active: this.#activeTab === TAB_CHECKS,
          title: strings.tabs.checks,
          hint: strings.tabs.checksHint,
          fields: [...this.#buildInsertionCheckFields(), ...this.#buildRemovalCheckFields()]
        }
      ],
      display: {
        active: this.#activeTab === TAB_DISPLAY,
        title: strings.tabs.display,
        hint: strings.tabs.displayHint,
        fields: this.#buildDisplayFields()
      },
      // The item types table of the Socket rules tab.
      types: {
        selectLabel: Constants.localize(
          "SCSockets.Settings.SocketableItemTypes.SelectLabel",
          "Item types that can receive sockets"
        ),
        selectHint: Constants.localize(
          "SCSockets.Settings.SocketableItemTypes.SelectHint",
          "Choose one or more item types."
        ),
        limitHint: Constants.localize(
          "SCSockets.Settings.SocketableItemTypes.LimitHint",
          "Max sockets: leave it empty to inherit. A subtype inherits from its item type, and an item type from the default limit above. Use -1 for unlimited. A GM can also set a limit on a single item from its Sockets tab."
        ),
        strings: {
          typeColumn: Constants.localize("SCSockets.Settings.SocketableItemTypes.ColumnType", "Item type"),
          maxColumn: Constants.localize("SCSockets.Settings.SocketableItemTypes.ColumnMax", "Max sockets"),
          invalid: Constants.localize(
            "SCSockets.Settings.SocketableItemTypes.Invalid",
            "Enter a whole number of -1 or more, or leave it empty to inherit."
          )
        },
        options: this.#buildItemTypeOptions()
      },
      subtypes: {
        active: this.#activeTab === TAB_SUBTYPES,
        title: strings.tabs.subtypes,
        hint: strings.tabs.subtypesHint,
        selectLabel: Constants.localize(
          "SCSockets.Settings.GemLootSubtypes.SelectLabel",
          "Loot subtypes considered gems"
        ),
        selectHint: Constants.localize(
          "SCSockets.Settings.GemLootSubtypes.SelectHint",
          "Items with these loot subtypes will be treated as gems."
        ),
        options: subtypeOptions,
        customSubtypes: customSubtypes.map((entry) => ({ key: entry.key, label: entry.label })),
        custom: {
          heading: Constants.localize(
            "SCSockets.Settings.GemLootSubtypes.Custom.Heading",
            "Custom loot subtypes"
          ),
          hint: Constants.localize(
            "SCSockets.Settings.GemLootSubtypes.Custom.Hint",
            "Add new loot subtype keys and labels that will be available for gems."
          ),
          keyLabel: Constants.localize("SCSockets.Settings.GemLootSubtypes.Custom.Key", "Subtype key"),
          keyPlaceholder: Constants.localize(
            "SCSockets.Settings.GemLootSubtypes.Custom.KeyPlaceholder",
            "e.g. extra"
          ),
          labelLabel: Constants.localize("SCSockets.Settings.GemLootSubtypes.Custom.Label", "Display label"),
          labelPlaceholder: Constants.localize(
            "SCSockets.Settings.GemLootSubtypes.Custom.LabelPlaceholder",
            "Extra"
          ),
          add: Constants.localize("SCSockets.Settings.GemLootSubtypes.Custom.Add", "Add subtype"),
          remove: Constants.localize("SCSockets.Settings.GemLootSubtypes.Custom.Remove", "Remove")
        }
      },
      advanced: {
        active: this.#activeTab === TAB_ADVANCED,
        title: strings.tabs.advanced,
        hint: strings.tabs.advancedHint,
        fields: this.#buildAdvancedFields()
      },
      strings
    };
  }

  #buildStrings() {
    return {
      tabsAria: Constants.localize("SCSockets.Settings.ConfigMenu.Name", "Module configuration"),
      customBadge: Constants.localize("SCSockets.Settings.ConfigMenu.CustomBadge", "custom"),
      save: Constants.localize("SCSockets.Settings.ConfigMenu.Save", "Save Changes"),
      close: Constants.localize("SCSockets.Settings.ConfigMenu.Close", "Close"),
      reset: Constants.localize("SCSockets.Settings.ConfigMenu.Reset", "Reset defaults"),
      unsaved: Constants.localize("SCSockets.Settings.ConfigMenu.Unsaved", "Unsaved changes"),
      savedPill: Constants.localize("SCSockets.Settings.ConfigMenu.SavedPill", "Saved"),
      tabs: {
        rules: Constants.localize("SCSockets.Settings.ConfigMenu.Tabs.Rules", "Socket rules"),
        rulesHint: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Tabs.RulesHint",
          "Set how many sockets an item can have and what happens to gems in them."
        ),
        permissions: Constants.localize("SCSockets.Settings.ConfigMenu.Tabs.Permissions", "Permissions"),
        permissionsHint: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Tabs.PermissionsHint",
          "Choose the minimum role needed to change the sockets of an item."
        ),
        checks: Constants.localize("SCSockets.Settings.ConfigMenu.Tabs.Checks", "Gem checks"),
        checksHint: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Tabs.ChecksHint",
          "Optionally require a roll to socket a gem or to take one out, and decide what a failure does."
        ),
        display: Constants.localize("SCSockets.Settings.ConfigMenu.Tabs.Display", "Display"),
        displayHint: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Tabs.DisplayHint",
          "Adjust how gem damage and the socket tab are presented in the UI."
        ),
        subtypes: Constants.localize("SCSockets.Settings.ConfigMenu.Tabs.Subtypes", "Gem subtypes"),
        subtypesHint: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Tabs.SubtypesHint",
          "Select which loot subtypes count as gems and manage custom subtypes. New custom subtypes appear in the selection above as soon as they are added."
        ),
        advanced: Constants.localize("SCSockets.Settings.ConfigMenu.Tabs.Advanced", "Advanced"),
        advancedHint: Constants.localize(
          "SCSockets.Settings.ConfigMenu.Tabs.AdvancedHint",
          "Personal options for this browser: the What's New popup and troubleshooting logs."
        )
      }
    };
  }

  #buildPermissionFields() {
    const roleChoices = Object.entries(ModuleSettings.getSocketPermissionChoices());
    const permissionField = (action, langKey, name, hint) => {
      const storedRole = ModuleSettings.getSocketPermissionRole(action);
      return {
        key: ModuleSettings.SOCKET_PERMISSION_SETTINGS[action],
        name: Constants.localize(`SCSockets.Settings.Permissions.${langKey}.Name`, name),
        hint: Constants.localize(`SCSockets.Settings.Permissions.${langKey}.Hint`, hint),
        isSelect: true,
        defaultValue: String(ModuleSettings.getDefaultSocketPermissionRole(action)),
        choices: roleChoices.map(([value, label]) => ({
          value,
          label,
          selected: Number(value) === storedRole
        }))
      };
    };

    return [
      permissionField(
        ModuleSettings.SOCKET_ACTION_ADD_SLOT,
        "AddSlot",
        "Add Slots",
        "The minimum role required to add new socket slots to items."
      ),
      permissionField(
        ModuleSettings.SOCKET_ACTION_REMOVE_SLOT,
        "RemoveSlot",
        "Remove Slots",
        "The minimum role required to remove socket slots from items."
      ),
      permissionField(
        ModuleSettings.SOCKET_ACTION_ADD_GEM,
        "AddGem",
        "Add Gems to Slots",
        "The minimum role required to socket gems into slots."
      ),
      permissionField(
        ModuleSettings.SOCKET_ACTION_REMOVE_GEM,
        "RemoveGem",
        "Remove Gems from Slots",
        "The minimum role required to remove gems from slots."
      )
    ];
  }

  // ---------------------------------------------------------------------------
  // Gem events (#67): who besides the GM sees a gem's Events pane
  // ---------------------------------------------------------------------------

  /** The setting key, once the gem events setting is registered. */
  static #gemEventsVisibilityKey() {
    const key = ModuleSettings.SETTING_GEM_EVENTS_PLAYER_VISIBILITY;
    return key && game.settings?.settings?.has?.(`${Constants.MODULE_ID}.${key}`) ? key : null;
  }

  #buildGemEventsFields() {
    const key = SocketsConfigApp.#gemEventsVisibilityKey();
    if (!key) return [];
    const hidden = ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN ?? "hidden";
    const readonly = ModuleSettings.GEM_EVENTS_PLAYER_READONLY ?? "readonly";
    const stored = ModuleSettings.getGemEventsPlayerVisibility?.() ?? hidden;
    const option = (value, labelKey, label, hintKey, hint) => ({
      value,
      label: Constants.localize(`SCSockets.GemEvents.Setting.${labelKey}`, label),
      description: Constants.localize(`SCSockets.GemEvents.Setting.${hintKey}`, hint),
      selected: stored === value
    });
    return [{
      sectionTitle: Constants.localize("SCSockets.GemEvents.Setting.Section", "Gem events"),
      key,
      name: Constants.localize("SCSockets.GemEvents.Setting.Name", "Gem events for players"),
      hint: Constants.localize(
        "SCSockets.GemEvents.Setting.Hint",
        "Whether players see the Events pane in a gem's +Details. Only the GM edits gem events."
      ),
      isSelect: true,
      isDynamicDescription: true,
      defaultValue: hidden,
      choices: [
        option(hidden, "Hidden", "Hidden from players", "HiddenHint", "Players don't see the Events pane. Default."),
        option(readonly, "ReadOnly", "Read-only for players", "ReadOnlyHint",
          "Players see the events and the choice they made, without editing.")
      ]
    }, ...this.#buildGemEventScriptFields()];
  }

  /** The script mode's setting key, once it is registered. */
  static #gemEventScriptModeKey() {
    const key = ModuleSettings.SETTING_GEM_EVENT_SCRIPT_MODE;
    return key && game.settings?.settings?.has?.(`${Constants.MODULE_ID}.${key}`) ? key : null;
  }

  /**
   * Which macros of their own run in gem automations: only approved ones
   * (default), all, or none. Only a GM sees it: the logic trusts the mode only
   * when a GM wrote it last, and the settings menu is open to anyone with
   * SETTINGS_MODIFY.
   */
  #buildGemEventScriptFields() {
    const key = SocketsConfigApp.#gemEventScriptModeKey();
    if (!key || game.user?.isGM !== true) return [];
    const modes = ModuleSettings.GEM_EVENT_SCRIPT_MODES ?? ["approved", "all", "off"];
    const fallback = ModuleSettings.DEFAULT_GEM_EVENT_SCRIPT_MODE ?? "approved";
    const stored = ModuleSettings.getGemEventScriptMode?.() ?? fallback;
    const texts = {
      approved: ["Only macros a GM saved or approved", "A macro a GM wrote, saved or approved runs; any other text waits for a GM. Default."],
      all: ["Always approve: every macro runs", "Any macro written in a gem automation runs, with no approval."],
      off: ["None", "No macro of its own runs. Macros named by UUID, made by a GM, still run."]
    };
    return [{
      key,
      name: Constants.localize("SCSockets.GemEvents.Setting.ScriptName", "Macros of their own in gem automations"),
      hint: Constants.localize("SCSockets.GemEvents.Setting.ScriptHint",
        "A Run macro consequence can keep JavaScript of its own. It runs with full access to the game, so by default only a text a GM saved or approved runs."),
      isSelect: true,
      isDynamicDescription: true,
      defaultValue: fallback,
      choices: modes.map((value) => ({
        value,
        label: Constants.localize(`SCSockets.GemEvents.Setting.Script.${value}`, texts[value]?.[0] ?? value),
        description: Constants.localize(`SCSockets.GemEvents.Setting.Script.${value}Hint`, texts[value]?.[1] ?? ""),
        selected: stored === value
      }))
    }];
  }

  /** The script mode in the form, or null when the field is not there (not registered, or not a GM). */
  #collectGemEventScriptMode(root = this.#root) {
    const key = SocketsConfigApp.#gemEventScriptModeKey();
    const select = key ? root?.querySelector?.(`[name="${key}"]`) : null;
    if (!select) return null;
    const modes = ModuleSettings.GEM_EVENT_SCRIPT_MODES ?? ["approved", "all", "off"];
    const value = String(select.value ?? "");
    return modes.includes(value) ? value : (ModuleSettings.DEFAULT_GEM_EVENT_SCRIPT_MODE ?? "approved");
  }

  /** The mode the logic runs with: the validated one (written last by a GM), not the raw setting. */
  static #trustedScriptMode(key) {
    return ModuleSettings.getGemEventScriptMode?.() ?? game.settings.get(Constants.MODULE_ID, key);
  }

  /** The value in the form, or null when the setting is not registered. */
  #collectGemEventsVisibility(root = this.#root) {
    const key = SocketsConfigApp.#gemEventsVisibilityKey();
    if (!key) return null;
    const hidden = ModuleSettings.GEM_EVENTS_PLAYER_HIDDEN ?? "hidden";
    const readonly = ModuleSettings.GEM_EVENTS_PLAYER_READONLY ?? "readonly";
    const value = String(root?.querySelector?.(`[name="${key}"]`)?.value ?? "");
    return value === readonly ? readonly : hidden;
  }

  /**
   * Writes the setting and reads it back: a world setting the user may not
   * change is not stored, and the window must then not report "Saved" (the
   * error stops the save before the baselines move).
   */
  async #saveGemEventsVisibility(value, scriptMode, scriptModeSelect) {
    const key = SocketsConfigApp.#gemEventsVisibilityKey();
    if (!key || value === null) return;
    await game.settings.set(Constants.MODULE_ID, key, value);
    if (game.settings.get(Constants.MODULE_ID, key) !== value) {
      const message = Constants.localize(
        "SCSockets.GemEvents.Setting.NotSaved",
        "“Gem events for players” was not saved. Only a GM can change it."
      );
      ui.notifications?.error?.(message);
      throw new Error(message);
    }
    await this.#saveGemEventScriptMode(scriptMode, scriptModeSelect);
  }

  #scriptModeSaves = saveQueue();

  /**
   * Saves run one after another: a second Save sent while the first is still
   * writing compares against what the first left, so the window never shows a
   * mode the world does not have.
   */
  #saveGemEventScriptMode(value, select) {
    return this.#scriptModeSaves(() => this.#writeGemEventScriptMode(value, select));
  }

  /**
   * Writes the script mode when this window changed it, and reads it back.
   * A select left as it was shown writes nothing, so saving other settings
   * never brings back a mode another GM changed meanwhile.
   */
  async #writeGemEventScriptMode(value, select) {
    const key = SocketsConfigApp.#gemEventScriptModeKey();
    if (!key || value === null) return;
    await saveSelectSetting({
      // The select read with the value (the window may have closed since).
      select,
      value,
      trusted: () => SocketsConfigApp.#trustedScriptMode(key),
      // The setter makes this GM the last writer even when the raw value is the same (a value a
      // non-GM wrote reads as "off" until a GM writes it again).
      write: (mode) => (typeof ModuleSettings.setGemEventScriptMode === "function"
        ? ModuleSettings.setGemEventScriptMode(mode)
        : game.settings.set(Constants.MODULE_ID, key, mode)),
      notSaved: () => {
        const message = Constants.localize("SCSockets.GemEvents.Setting.ScriptNotSaved",
          "“Macros of their own in gem automations” was not saved. Only a GM can change it.");
        ui.notifications?.error?.(message);
        return new Error(message);
      }
    });
  }

  #buildRuleFields() {
    return [
      {
        key: ModuleSettings.SETTING_DELETE_ON_REMOVE,
        sectionTitle: Constants.localize("SCSockets.Settings.ConfigMenu.Sections.Gems", "Gems"),
        name: Constants.localize("SCSockets.Settings.DeleteOnRemoval.Name", "Delete Gem on Removal"),
        hint: Constants.localize(
          "SCSockets.Settings.DeleteOnRemoval.Hint",
          "If enabled, a gem is destroyed when removed from a socket; otherwise it's returned to the player's inventory."
        ),
        isCheckbox: true,
        defaultChecked: "false",
        checked: ModuleSettings.shouldDeleteGemOnRemoval()
      },
      {
        key: ModuleSettings.SETTING_CONCEAL_UNIDENTIFIED,
        name: Constants.localize(
          "SCSockets.Settings.ConcealUnidentified.Name",
          "Hide gems of unidentified items"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.ConcealUnidentified.Hint",
          "Players see gems socketed into an unidentified item, and gems that are themselves unidentified, without their name, image, or description. GMs always see the real gem."
        ),
        isCheckbox: true,
        defaultChecked: "true",
        checked: ModuleSettings.shouldConcealUnidentifiedGems()
      },
      {
        key: ModuleSettings.SETTING_MAX_SOCKETS,
        sectionTitle: Constants.localize("SCSockets.Settings.ConfigMenu.Sections.Limits", "Item types and limits"),
        name: Constants.localize("SCSockets.Settings.MaxSockets.Name", "Default limit"),
        hint: Constants.localize(
          "SCSockets.Settings.MaxSockets.Hint",
          "How many sockets an item can have when its subtype, its item type and the item itself have no limit of their own. Use -1 for unlimited."
        ),
        isNumber: true,
        defaultValue: "6",
        value: Number(game.settings.get(Constants.MODULE_ID, ModuleSettings.SETTING_MAX_SOCKETS) ?? 6)
      }
    ];
  }

  /** Opt-in gem insertion check, the mirror of the removal check below. */
  #buildInsertionCheckFields() {
    return this.#buildGemCheckFields({
      keys: ModuleSettings.INSERTION_CHECK_SETTINGS,
      i18n: "SCSockets.Settings.InsertionCheck",
      enabled: ModuleSettings.isGemInsertionCheckEnabled(),
      type: ModuleSettings.getGemInsertionCheckType(),
      defaultType: ModuleSettings.DEFAULT_INSERTION_CHECK_TYPE,
      dc: ModuleSettings.getGemInsertionCheckDcConfig(),
      failure: ModuleSettings.getGemInsertionFailureOutcome(),
      defaultFailure: ModuleSettings.INSERTION_FAILURE_KEEP,
      failureChoices: ModuleSettings.getInsertionFailureChoices(),
      appliesToGm: ModuleSettings.doesGemInsertionCheckApplyToGm(),
      text: {
        section: "Gem insertion check",
        enabledName: "Require a check to socket gems",
        enabledHint: "When enabled, a player dropping a gem on a socket must pass a check against a DC. A failed check can break or lose the gem.",
        rarityHint: "The DC used for each rarity of the gem being socketed.",
        failureHint: "The gem can stay in the inventory untouched, break (it must be repaired before it can be socketed) or be destroyed.",
        gmHint: "By default a GM sockets gems without rolling."
      }
    });
  }

  #buildRemovalCheckFields() {
    return this.#buildGemCheckFields({
      keys: ModuleSettings.REMOVAL_CHECK_SETTINGS,
      i18n: "SCSockets.Settings.RemovalCheck",
      enabled: ModuleSettings.isGemRemovalCheckEnabled(),
      type: ModuleSettings.getGemRemovalCheckType(),
      defaultType: ModuleSettings.DEFAULT_REMOVAL_CHECK_TYPE,
      dc: ModuleSettings.getGemRemovalCheckDcConfig(),
      failure: ModuleSettings.getGemRemovalFailureOutcome(),
      defaultFailure: ModuleSettings.REMOVAL_FAILURE_BREAK,
      failureChoices: ModuleSettings.getRemovalFailureChoices(),
      appliesToGm: ModuleSettings.doesGemRemovalCheckApplyToGm(),
      text: {
        section: "Gem removal check",
        enabledName: "Require a check to remove gems",
        enabledHint: "When enabled, a player removing a gem from a socket must pass a check against a DC. A failed check can lose or break the gem.",
        rarityHint: "The DC used for each rarity of the gem being removed.",
        failureHint: "A broken gem returns to the inventory but cannot be socketed until it is repaired. A lost gem is destroyed.",
        gmHint: "By default a GM removes gems without rolling."
      }
    });
  }

  /**
   * The rows of an opt-in gem check. Every row but the toggle is shown only
   * while the check is enabled, and the DC rows follow the selected DC mode.
   */
  #buildGemCheckFields({
    keys, i18n, enabled, type, defaultType, dc, failure, defaultFailure, failureChoices, appliesToGm, text
  }) {
    const whenEnabled = `${keys.enabled}=true`;
    const whenDcMode = (mode) => `${whenEnabled};${keys.dcMode}=${mode}`;

    const storedCheck = GemCheckService.formatCheckId(GemCheckService.parseCheckId(type));
    const checkChoices = GemCheckService.listCheckChoices();
    if (!checkChoices.some((choice) => choice.value === storedCheck)) {
      checkChoices.push({ value: storedCheck, label: storedCheck });
    }

    return [
      {
        key: keys.enabled,
        sectionTitle: Constants.localize(`${i18n}.Section`, text.section),
        name: Constants.localize(`${i18n}.Enabled.Name`, text.enabledName),
        hint: Constants.localize(`${i18n}.Enabled.Hint`, text.enabledHint),
        isCheckbox: true,
        defaultChecked: "false",
        checked: enabled
      },
      {
        key: keys.type,
        requires: whenEnabled,
        name: Constants.localize(`${i18n}.Type.Name`, "Check"),
        hint: Constants.localize(
          `${i18n}.Type.Hint`,
          "The roll made by the actor that owns the item: a tool, skill or ability check, or a flat d20."
        ),
        isSelect: true,
        defaultValue: defaultType,
        choices: checkChoices.map((choice) => ({ ...choice, selected: choice.value === storedCheck }))
      },
      {
        key: keys.dcMode,
        requires: whenEnabled,
        name: Constants.localize(`${i18n}.DcMode.Name`, "DC"),
        hint: Constants.localize(
          `${i18n}.DcMode.Hint`,
          "How the DC is calculated. Each socket can override it in its own settings; a DC of 0 means no check."
        ),
        isSelect: true,
        defaultValue: GemCheckService.DC_MODE_FIXED,
        choices: ModuleSettings.getGemRemovalDcModeChoices().map((choice) => ({
          ...choice,
          selected: choice.value === dc.mode
        }))
      },
      {
        key: keys.dc,
        requires: whenDcMode(GemCheckService.DC_MODE_FIXED),
        name: Constants.localize(`${i18n}.Dc.Name`, "Fixed DC"),
        hint: Constants.localize(`${i18n}.Dc.Hint`, "The DC used for every gem."),
        isNumber: true,
        defaultValue: String(GemCheckService.DEFAULT_DC),
        value: Number.isFinite(dc.value) ? dc.value : GemCheckService.DEFAULT_DC
      },
      {
        key: keys.dcFormula,
        requires: whenDcMode(GemCheckService.DC_MODE_FORMULA),
        name: Constants.localize(`${i18n}.DcFormula.Name`, "DC formula"),
        hint: Constants.localize(
          `${i18n}.DcFormula.Hint`,
          "A formula without dice. It can use the roll data of the item that holds the socket, plus @gem.rarity (0 for no rarity, 1 common … 6 artifact)."
        ),
        isText: true,
        defaultValue: GemCheckService.DEFAULT_DC_FORMULA,
        placeholder: GemCheckService.DEFAULT_DC_FORMULA,
        value: dc.formula
      },
      {
        key: keys.rarityDcs,
        requires: whenDcMode(GemCheckService.DC_MODE_RARITY),
        name: Constants.localize(`${i18n}.RarityDcs.Name`, "DC by gem rarity"),
        hint: Constants.localize(`${i18n}.RarityDcs.Hint`, text.rarityHint),
        isRarityTable: true,
        rarities: GemCheckService.listRarityOptions().map((option) => ({
          ...option,
          dc: dc.rarity[option.value],
          defaultValue: String(GemCheckService.DEFAULT_RARITY_DCS[option.value])
        }))
      },
      {
        key: keys.failure,
        requires: whenEnabled,
        name: Constants.localize(`${i18n}.Failure.Name`, "On a failed check"),
        hint: Constants.localize(`${i18n}.Failure.Hint`, text.failureHint),
        isSelect: true,
        defaultValue: defaultFailure,
        choices: failureChoices.map((choice) => ({ ...choice, selected: choice.value === failure }))
      },
      {
        key: keys.appliesToGm,
        requires: whenEnabled,
        name: Constants.localize(`${i18n}.Gm.Name`, "GMs also roll"),
        hint: Constants.localize(`${i18n}.Gm.Hint`, text.gmHint),
        isCheckbox: true,
        defaultChecked: "false",
        checked: appliesToGm
      }
    ];
  }

  #themeOptions() {
    return Array.from(this.#root?.querySelector?.(`select[name="${ModuleSettings.SETTING_UI_THEME}"]`)?.options ?? []);
  }

  /**
   * Whether the selected theme is another than the one the window showed as
   * saved (`defaultSelected`), or than the one a Save on its way read: that
   * Save may write another theme, or fail (as for the limits).
   */
  #themeChanged() {
    const options = this.#themeOptions();
    if (options.some((option) => option.selected !== option.defaultSelected)) return true;
    const selected = options.find((option) => option.selected);
    return Boolean(this.#pendingTheme && selected && selected.value !== this.#pendingTheme.value);
  }

  /** The theme picker (one select with option groups; the template draws it, the CSS previews the selected option). */
  static #buildThemePicker(uiTheme) {
    const labels = new Map(ModuleSettings.getUiThemeChoices().map((choice) => [choice.value, choice.label]));
    const groupLabels = { foundry: "Foundry", dark: "Dark", light: "Light", contrast: "High contrast" };
    return {
      key: ModuleSettings.SETTING_UI_THEME,
      name: ModuleSettings.SETTING_UI_THEME,
      isThemePicker: true,
      value: uiTheme,
      defaultValue: ModuleSettings.UI_THEME_DEFAULT,
      label: Constants.localize("SCSockets.Settings.UiTheme.Name", "Window theme"),
      hint: Constants.localize(
        "SCSockets.Settings.UiTheme.Hint",
        "The look of this module's windows, for everyone in the world. The choice is previewed here; Save applies it."
      ),
      groups: ModuleSettings.UI_THEME_GROUPS.map((group) => ({
        id: group.id,
        label: Constants.localize(`SCSockets.Settings.UiTheme.Groups.${group.id}`, groupLabels[group.id] ?? group.id),
        options: group.themes.map((value) => ({ value, label: labels.get(value) ?? value, checked: value === uiTheme }))
      }))
    };
  }

  #buildDisplayFields() {
    const gemRollLayoutMode = ModuleSettings.getGemRollLayoutMode();
    const gemRollLayoutChoices = ModuleSettings.getGemRollLayoutChoices().map((choice) => ({
      ...choice,
      selected: choice.value === gemRollLayoutMode
    }));
    const gemRollLayoutChoice = DamageRollLayoutAdapterRegistry.getSettingsChoice(gemRollLayoutMode);

    const gemFormulaLayoutMode = ModuleSettings.getGemFormulaLayoutMode();
    const gemFormulaLayoutChoices = ModuleSettings.getGemFormulaLayoutChoices().map((choice) => ({
      ...choice,
      selected: choice.value === gemFormulaLayoutMode
    }));
    const gemFormulaLayoutChoice = gemFormulaLayoutChoices.find((choice) => choice.selected)
      ?? gemFormulaLayoutChoices[0];

    const uiTheme = ModuleSettings.getUiTheme();
    return [
      // The world's theme is the GM's choice only (a user with delegated settings permission does not get it).
      ...(game.user?.isGM ? [SocketsConfigApp.#buildThemePicker(uiTheme)] : []),
      {
        key: ModuleSettings.SETTING_ENABLE_SOCKET_TAB_FOR_ALL_ITEMS,
        name: Constants.localize(
          "SCSockets.Settings.EnableSocketTabForAllItems.Name",
          "Enable Socket Tab on all items"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.EnableSocketTabForAllItems.Hint",
          "If enabled, the Sockets tab appears on every socketable item. If disabled, it must be enabled per item in Details."
        ),
        isCheckbox: true,
        defaultChecked: "true",
        checked: ModuleSettings.shouldEnableSocketTabForAllItems()
      },
      {
        key: ModuleSettings.SETTING_SOCKET_TAB_LAYOUT,
        name: Constants.localize("SCSockets.Settings.SocketTabLayout.Name", "Socket tab layout"),
        hint: Constants.localize(
          "SCSockets.Settings.SocketTabLayout.Hint",
          "Choose how the sockets tab is displayed."
        ),
        isSelect: true,
        defaultValue: ModuleSettings.SOCKET_TAB_LAYOUT_LIST,
        choices: [
          {
            value: ModuleSettings.SOCKET_TAB_LAYOUT_LIST,
            label: Constants.localize("SCSockets.Settings.SocketTabLayout.Options.List", "Default list"),
            selected: ModuleSettings.getSocketTabLayout() === ModuleSettings.SOCKET_TAB_LAYOUT_LIST
          },
          {
            value: ModuleSettings.SOCKET_TAB_LAYOUT_GRID,
            label: Constants.localize("SCSockets.Settings.SocketTabLayout.Options.Grid", "Grid"),
            selected: ModuleSettings.getSocketTabLayout() === ModuleSettings.SOCKET_TAB_LAYOUT_GRID
          }
        ]
      },
      {
        key: ModuleSettings.SETTING_GEM_ROLL_LAYOUT,
        name: Constants.localize(
          "SCSockets.Settings.GemRollLayout.Name",
          "Gem damage layout in roll dialog"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.GemRollLayout.Hint",
          "Choose how gem damage is organized in the damage roll configuration dialog."
        ),
        isSelect: true,
        isDynamicDescription: true,
        defaultValue: DamageRollLayoutAdapterRegistry.getDefaultMode(),
        selectedDescription: gemRollLayoutChoice?.description ?? "",
        choices: gemRollLayoutChoices
      },
      {
        key: ModuleSettings.SETTING_GEM_FORMULA_LAYOUT,
        name: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Name",
          "Gem damage in the sheet Formula column"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.GemFormulaLayout.Hint",
          "Choose how the extra damage from socketed gems appears in the Formula column of the character sheet."
        ),
        isSelect: true,
        isDynamicDescription: true,
        defaultValue: ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT,
        selectedDescription: gemFormulaLayoutChoice?.description ?? "",
        choices: gemFormulaLayoutChoices
      },
      {
        key: ModuleSettings.SETTING_GEM_FORMULA_SHOW_IMAGE,
        name: Constants.localize(
          "SCSockets.Settings.GemFormulaShowImage.Name",
          "Show gem image in the Formula breakdown"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.GemFormulaShowImage.Hint",
          "If enabled, gems in the Formula breakdown are identified by a small image; otherwise the gem name is used. The tooltip breakdown always shows the image and this option only hides the gem name there."
        ),
        isCheckbox: true,
        defaultChecked: "true",
        checked: ModuleSettings.shouldShowGemFormulaImages()
      },
      {
        key: ModuleSettings.SETTING_GEM_BADGES_FAVORITES,
        name: Constants.localize(
          "SCSockets.Settings.GemBadgesFavorites.Name",
          "Show gem badges in Favorites"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.GemBadgesFavorites.Hint",
          "If enabled, items with socketed gems also show their gem badges in the Favorites section of the character sheet."
        ),
        isCheckbox: true,
        defaultChecked: "true",
        checked: ModuleSettings.shouldShowGemBadgesInFavorites()
      }
    ];
  }

  /**
   * Client-scoped options that used to sit loose in Foundry's module list.
   * They only affect the user configuring them, never the world.
   */
  #buildAdvancedFields() {
    return [
      {
        key: ModuleSettings.SETTING_HIDE_SUPPORT_CARD,
        name: Constants.localize(
          "SCSockets.Settings.HideSupportCard.Name",
          "Hide automatic What's New popup until next update"
        ),
        hint: Constants.localize(
          "SCSockets.Settings.HideSupportCard.Hint",
          "After the What's New popup appears for the current version, this option can keep it hidden until the next update. Uncheck it if you want the popup to appear whenever the world loads."
        ),
        isCheckbox: true,
        defaultChecked: "true",
        checked: ModuleSettings.shouldHideSupportCard()
      },
      {
        key: ModuleSettings.SETTING_DEBUG_TRACE,
        name: Constants.localize("SCSockets.Settings.DebugTrace.Name", "Debug trace logging"),
        hint: Constants.localize(
          "SCSockets.Settings.DebugTrace.Hint",
          "Logs item updates, sheet renders, and focus changes to the browser console to diagnose socket UI issues."
        ),
        isCheckbox: true,
        defaultChecked: "false",
        checked: ModuleSettings.isDebugTraceEnabled()
      }
    ];
  }

  #buildItemTypeOptions() {
    const selected = ModuleSettings.getSocketableItemTypes();
    const selectedSet = new Set(selected.map((value) => String(value ?? "").toLowerCase()));
    const typeLimits = ModuleSettings.getItemTypeMaxSockets();
    const subtypeLimits = ModuleSettings.getItemSubtypeMaxSockets();
    const globalMax = ModuleSettings.getMaxSockets();

    return ModuleSettings.getAvailableSocketableItemTypes().map((entry) => {
      const type = String(entry.value ?? "").toLowerCase();
      const typeLimit = typeLimits[type] ?? null;
      const typeInherited = this.#describeInherited(globalMax, SocketLimitService.SOURCE_GLOBAL);
      const subtypeInherited = typeLimit === null
        ? typeInherited
        : this.#describeInherited(typeLimit, SocketLimitService.SOURCE_TYPE);

      const subtypes = ModuleSettings.getAvailableItemSubtypes(type).map((subtype) => {
        const limit = subtypeLimits[type]?.[subtype.value] ?? null;
        return {
          value: subtype.value,
          label: subtype.label,
          maxValue: limit === null ? "" : String(limit),
          maxAriaLabel: this.#formatMaxAriaLabel(`${entry.label} · ${subtype.label}`),
          limitSource: socketLimitFieldSource(limit, typeLimit === null ? "default" : "type"),
          ...subtypeInherited
        };
      });
      const subtypeOverrideCount = subtypes.filter((subtype) => subtype.maxValue !== "").length;

      return {
        value: entry.value,
        label: entry.label,
        selected: selectedSet.has(type),
        maxValue: typeLimit === null ? "" : String(typeLimit),
        maxAriaLabel: this.#formatMaxAriaLabel(entry.label),
        limitSource: socketLimitFieldSource(typeLimit),
        ...typeInherited,
        subtypes,
        subtypeOverrideCount,
        subtypesLabel: Constants.formatCount("SCSockets.Settings.SocketableItemTypes.SubtypeCount", {
          count: subtypes.length
        }),
        ownLabel: SocketsConfigApp.#formatOwnCount(subtypeOverrideCount),
        // Open the subtypes that already carry a limit, so it is never hidden.
        expanded: subtypeOverrideCount > 0,
        subtypesToggleLabel: Constants.localize(
          "SCSockets.Settings.SocketableItemTypes.ToggleSubtypes",
          "Subtype limits"
        )
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Item type socket limits
  // ---------------------------------------------------------------------------

  toggleTypeSubtypes(target) {
    const group = target?.closest?.("[data-type-group]");
    const list = group?.querySelector?.("[data-subtype-limits]");
    if (!list) return;
    list.hidden = !list.hidden;
    target.setAttribute("aria-expanded", list.hidden ? "false" : "true");
  }

  /** Placeholder text and tooltip for a limit field that inherits `max` from `source`. */
  #describeInherited(max, source) {
    const value = SocketLimitService.formatLimit(max);
    const template = Constants.localize(
      "SCSockets.Settings.SocketableItemTypes.InheritedTooltip",
      "Empty inherits {value} from {source}."
    );
    return {
      inheritedLabel: value,
      inheritedTooltip: template
        .replace("{value}", value)
        .replace("{source}", SocketLimitService.getSourceLabel(source))
    };
  }

  #formatMaxAriaLabel(label) {
    const template = Constants.localize(
      "SCSockets.Settings.SocketableItemTypes.MaxAriaLabel",
      "Max sockets for {label}"
    );
    return template.replace("{label}", label);
  }

  /**
   * Keeps the limit fields in step with the unsaved form: each empty field
   * shows the value it would inherit (from the type field or from the default
   * limit), each row names where its value comes from, the fields of an
   * unchecked type are disabled without losing their value, and invalid
   * entries are flagged.
   */
  #refreshTypeLimits(root = this.#root) {
    const container = root?.querySelector?.("[data-type-limits]");
    if (!container) return;

    const globalLimit = SocketsConfigApp.#parseMaxSockets(
      root.querySelector(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`)?.value
    );
    const globalMax = globalLimit < 0 ? Infinity : globalLimit;
    const typeInherited = this.#describeInherited(globalMax, SocketLimitService.SOURCE_GLOBAL);
    const invalidMessage = container.dataset.invalidMessage ?? "";

    for (const group of container.querySelectorAll("[data-type-group]")) {
      const enabled = group.querySelector("input[data-type-value]")?.checked === true;
      group.classList.toggle("is-disabled", !enabled);

      const typeInput = group.querySelector('input[data-limit-level="type"]');
      const typeLimit = SocketLimitService.normalizeLimit(typeInput?.value);
      const subtypeInherited = typeLimit === null
        ? typeInherited
        : this.#describeInherited(typeLimit, SocketLimitService.SOURCE_TYPE);
      const subtypeInheritedSource = typeLimit === null ? "default" : "type";

      for (const input of group.querySelectorAll("input[data-limit-level]")) {
        const isType = input.dataset.limitLevel === "type";
        const inherited = isType ? typeInherited : subtypeInherited;
        input.disabled = !enabled;
        input.placeholder = inherited.inheritedLabel;
        input.dataset.tooltip = inherited.inheritedTooltip;
        const row = input.closest("[data-limit-source]");
        if (row) {
          row.dataset.limitSource = socketLimitFieldSource(input.value, isType ? "default" : subtypeInheritedSource);
        }

        const raw = String(input.value ?? "").trim();
        // A number field reports "" for text it cannot parse: badInput catches that.
        const invalid = input.validity?.badInput === true
          || (raw !== "" && SocketLimitService.normalizeLimit(raw) === null);
        input.setCustomValidity(invalid ? invalidMessage : "");
        input.setAttribute("aria-invalid", invalid ? "true" : "false");
      }

      const count = group.querySelector("[data-own-count]");
      const overrides = Array.from(group.querySelectorAll('input[data-limit-level="subtype"]'))
        .filter((input) => SocketLimitService.normalizeLimit(input.value) !== null).length;
      if (count) {
        count.textContent = SocketsConfigApp.#formatOwnCount(overrides);
        count.hidden = overrides === 0;
      }
    }
  }

  /** "2 own": how many subtypes of a type set a limit of their own. */
  static #formatOwnCount(count) {
    return Constants.formatCount("SCSockets.Settings.SocketableItemTypes.OwnCount", { count });
  }

  /**
   * Applies the limit fields this window changed over the limits stored now
   * (or over those of a Save of this window still on its way).
   * A field still holding the value it was rendered with is skipped, so a
   * limit another GM saved meanwhile survives a save of unrelated settings,
   * and types or subtypes this system no longer lists keep their limit.
   */
  #collectTypeLimits() {
    // A Save still on its way: its limits are the base (see #pendingLimits).
    const pending = this.#pendingLimits;
    const typeLimits = { ...(pending?.typeLimits ?? ModuleSettings.getItemTypeMaxSockets()) };
    const subtypeLimits = foundry.utils.deepClone(pending?.subtypeLimits ?? ModuleSettings.getItemSubtypeMaxSockets());
    SocketsConfigApp.#applyLimitEdits(typeLimits, subtypeLimits, this.#collectLimitEdits());
    return { typeLimits, subtypeLimits };
  }

  /**
   * The limits this window changed: `[{ level, type, subtype?, limit }]`,
   * `limit` null to inherit again. A field is an edit when its text differs
   * from the one it was saved with or from the one a Save on its way read:
   * that Save may still fail, and its edit is then this one's to write (an
   * edit applied again over the stored value changes nothing). An invalid
   * entry is not an edit (native validation blocks Save on enabled fields;
   * this covers a disabled, unchecked type).
   */
  #collectLimitEdits() {
    const pending = this.#pendingLimits;
    const container = this.#root?.querySelector?.("[data-type-limits]");
    const edits = [];
    for (const input of container?.querySelectorAll?.("input[data-limit-level]") ?? []) {
      const type = String(input.dataset.limitType ?? "").toLowerCase();
      if (!type) continue;
      const raw = String(input.value ?? "").trim();
      const limit = SocketLimitService.normalizeLimit(raw);
      const saved = String(input.dataset.savedValue ?? "").trim();
      const read = pending?.texts.has(input) ? pending.texts.get(input) : saved;
      if (input.validity?.badInput !== true && raw === saved && raw === read) continue;
      if (limit === null && (raw !== "" || input.validity?.badInput === true)) continue;
      if (input.dataset.limitLevel === "type") {
        edits.push({ level: "type", type, limit });
        continue;
      }
      const subtype = String(input.dataset.limitSubtype ?? "");
      if (subtype) edits.push({ level: "subtype", type, subtype, limit });
    }
    return edits;
  }

  /** Applies `edits` to the two limit maps, in place. */
  static #applyLimitEdits(typeLimits, subtypeLimits, edits) {
    for (const { level, type, subtype, limit } of edits) {
      if (level === "type") {
        if (limit === null) delete typeLimits[type];
        else typeLimits[type] = limit;
        continue;
      }
      subtypeLimits[type] ??= {};
      if (limit === null) delete subtypeLimits[type][subtype];
      else subtypeLimits[type][subtype] = limit;
      if (!Object.keys(subtypeLimits[type]).length) delete subtypeLimits[type];
    }
  }

  /** Each limit field with the text Save reads from it. */
  #readLimitFields() {
    return Array.from(this.#root?.querySelectorAll?.("[data-type-limits] input[data-limit-level]") ?? [])
      .map((input) => [input, String(input.value ?? "").trim()]);
  }

  /**
   * After a save, compare later edits with the values just stored: the text
   * each field held when Save read it, not what it holds now (a number typed
   * while Save awaited is a newer edit, still unsaved).
   */
  static #markTypeLimitsSaved(fields) {
    for (const [input, raw] of fields) {
      // An invalid entry was not stored: keep comparing it with the old value.
      if (raw === "" || SocketLimitService.normalizeLimit(raw) !== null) input.dataset.savedValue = raw;
    }
  }

  /** Order-independent snapshot of the limits, for dirty tracking. */
  #snapshotTypeLimits() {
    const { typeLimits, subtypeLimits } = this.#collectTypeLimits();
    const sorted = (map) => Object.keys(map).sort().map((key) => [key, map[key]]);
    return {
      types: sorted(typeLimits),
      subtypes: Object.keys(subtypeLimits).sort().map((type) => [type, sorted(subtypeLimits[type])])
    };
  }

  /**
   * A field that fails validation may sit on a hidden tab, where the browser
   * cannot show its message. Open that tab (and the subtype list) first.
   */
  #revealInvalidField(event) {
    const field = event?.target;
    if (!(field instanceof HTMLElement)) return;
    // One submit fires `invalid` for every failing field; the browser reports
    // the first one, so only that one may switch tabs.
    if (this.#revealingInvalid) return;
    this.#revealingInvalid = true;
    // A task, not a microtask: microtasks run between the `invalid` listeners.
    setTimeout(() => {
      this.#revealingInvalid = false;
    }, 0);
    const panel = field.closest("[data-tab-panel]");
    if (panel?.hidden) this.selectTab(panel.dataset.tabPanel);
    const list = field.closest("[data-subtype-limits]");
    if (list?.hidden) {
      list.hidden = false;
      list.closest("[data-type-group]")
        ?.querySelector?.('[data-action="toggleTypeSubtypes"]')
        ?.setAttribute("aria-expanded", "true");
    }
  }

  /**
   * Merges system loot subtypes, custom subtype entries, and previously-saved
   * selections whose key no longer exists into one sorted option list. Used
   * both for the initial render and for the live rebuild when custom rows
   * change.
   */
  #composeSubtypeOptions({ customEntries, checkedKeys, checkedLabels }) {
    const options = new Map();

    for (const entry of this.#systemSubtypes) {
      const lower = String(entry.value ?? "").toLowerCase();
      if (!lower.length) continue;
      options.set(lower, { value: entry.value, label: entry.label, isCustom: false });
    }

    for (const entry of customEntries) {
      const key = String(entry?.key ?? "").trim();
      if (!key.length) continue;
      const lower = key.toLowerCase();
      const label = String(entry?.label ?? "").trim().length
        ? entry.label.trim()
        : ModuleSettings.formatSubtypeLabel(key);
      const existing = options.get(lower);
      options.set(lower, {
        value: existing?.value ?? key,
        label,
        isCustom: true
      });
    }

    for (const lower of checkedKeys) {
      if (options.has(lower) || !this.#savedSelection.has(lower)) continue;
      options.set(lower, {
        value: lower,
        label: checkedLabels.get(lower) ?? ModuleSettings.formatSubtypeLabel(lower),
        isCustom: true
      });
    }

    return Array.from(options.values())
      .map((option) => ({
        ...option,
        selected: checkedKeys.has(String(option.value ?? "").toLowerCase())
      }))
      .sort((a, b) => a.label.localeCompare(b.label, game?.i18n?.lang ?? undefined));
  }

  /**
   * Rebuilds the subtype selection grid from the current custom rows.
   * @param {Object} [options]
   * @param {Set<string>|null} [options.dropKeys] Lowercased keys whose checked
   *   state must be discarded (e.g. a custom subtype row that was just removed).
   * @param {{from: string, to: string}|null} [options.rename] Lowercased key
   *   rename from a custom row edit; the checked state follows the new key.
   */
  #syncSubtypeGrid({ dropKeys = null, rename = null } = {}) {
    const root = this.#root;
    const grid = root?.querySelector?.("[data-subtype-grid]");
    if (!grid) return;

    const checkedKeys = new Set();
    const checkedLabels = new Map();
    for (const input of grid.querySelectorAll("input[data-subtype-value]")) {
      if (!input.checked) continue;
      const lower = String(input.dataset.subtypeValue ?? "").toLowerCase();
      if (!lower.length) continue;
      checkedKeys.add(lower);
      const label = input.closest("label")?.querySelector(".sc-config-choice__label")?.textContent ?? "";
      if (label.trim().length) checkedLabels.set(lower, label.trim());
    }

    for (const lower of dropKeys ?? []) {
      checkedKeys.delete(lower);
      checkedLabels.delete(lower);
    }

    if (rename?.from && checkedKeys.has(rename.from)) {
      const isSystemSubtype = this.#systemSubtypes.some(
        (entry) => String(entry.value ?? "").toLowerCase() === rename.from
      );
      const stillDefined = this.#collectCustomSubtypeEntries().some(
        (entry) => entry.key === rename.from
      );
      if (!isSystemSubtype && !stillDefined) {
        checkedKeys.delete(rename.from);
        checkedLabels.delete(rename.from);
        if (rename.to.length) {
          checkedKeys.add(rename.to);
        }
      }
    }

    const options = this.#composeSubtypeOptions({
      customEntries: this.#collectCustomSubtypeEntries(),
      checkedKeys,
      checkedLabels
    });

    const badgeLabel = grid.dataset.customBadge ?? "custom";
    grid.replaceChildren(
      ...options.map((option) => {
        const label = document.createElement("label");
        label.className = "sc-config-choice";
        label.innerHTML = `
          <input type="checkbox"
                 name="subtypes.${foundry.utils.escapeHTML(option.value)}"
                 data-subtype-value="${foundry.utils.escapeHTML(option.value)}" />
          <span class="sc-check__box"><i class="fas fa-check" aria-hidden="true"></i></span>
          <span class="sc-config-choice__label">${foundry.utils.escapeHTML(option.label)}</span>
          ${option.isCustom ? `<span class="sc-config-badge">${foundry.utils.escapeHTML(badgeLabel)}</span>` : ""}
        `;
        label.querySelector("input").checked = option.selected;
        return label;
      })
    );
  }

  // ---------------------------------------------------------------------------
  // Collection
  // ---------------------------------------------------------------------------

  #collectCustomSubtypeEntries(root = this.#root) {
    if (!root) return [];
    const rows = root.querySelectorAll("[data-subtype-row]");
    const seen = new Set();
    const entries = [];

    for (const row of rows) {
      const key = String(row.querySelector('input[data-custom-field="key"]')?.value ?? "").trim();
      if (!key.length) continue;
      const lower = key.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);

      const labelValue = String(row.querySelector('input[data-custom-field="label"]')?.value ?? "").trim();
      const label = labelValue.length ? labelValue : ModuleSettings.formatSubtypeLabel(key);
      entries.push({ key: lower, label });
    }

    entries.sort((a, b) => a.key.localeCompare(b.key, game?.i18n?.lang ?? undefined));
    return entries;
  }

  #collectSelectedSubtypes(root = this.#root) {
    if (!root) return [];
    const checked = root.querySelectorAll("input[data-subtype-value]:checked");
    const seen = new Set();
    const values = [];
    for (const input of checked) {
      const value = String(input.dataset.subtypeValue ?? input.value ?? "").trim();
      if (!value.length) continue;
      const lower = value.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      values.push(value);
    }
    return values;
  }

  #collectSelectedTypes(root = this.#root) {
    if (!root) return [];
    return Array.from(root.querySelectorAll("input[data-type-value]:checked"))
      .map((input) => String(input.dataset.typeValue ?? "").trim().toLowerCase())
      .filter((value) => value.length);
  }

  /**
   * Reads the global limit field the way Save stores it: an empty or unreadable
   * field saves the setting's default. The Item types preview reads it through
   * here too, so the inherited value it shows is the one Save will write.
   */
  static #parseMaxSockets(value) {
    const parsed = Number.parseInt(String(value ?? ""), 10);
    return Number.isInteger(parsed) ? parsed : ModuleSettings.DEFAULT_MAX_SOCKETS;
  }

  #collectBehaviorValues(root = this.#root) {
    const form = root instanceof HTMLFormElement ? root : this.form;
    const field = (name) => form?.elements?.namedItem?.(name) ?? root?.querySelector?.(`[name="${name}"]`);

    const roleChoices = ModuleSettings.getSocketPermissionChoices();
    const permissions = Object.fromEntries(
      Object.entries(ModuleSettings.SOCKET_PERMISSION_SETTINGS).map(([action, key]) => {
        const value = String(field(key)?.value ?? "");
        return [
          key,
          Object.hasOwn(roleChoices, value) ? Number(value) : ModuleSettings.getDefaultSocketPermissionRole(action)
        ];
      })
    );

    const maxSockets = SocketsConfigApp.#parseMaxSockets(field(ModuleSettings.SETTING_MAX_SOCKETS)?.value);

    const checkboxValue = (name, fallback) => {
      const input = field(name);
      return input instanceof HTMLInputElement ? input.checked : fallback;
    };

    const gemFormulaLayoutValue = String(field(ModuleSettings.SETTING_GEM_FORMULA_LAYOUT)?.value ?? "")
      .trim()
      .toLowerCase();
    const gemFormulaLayout = ModuleSettings.getGemFormulaLayoutModes().includes(gemFormulaLayoutValue)
      ? gemFormulaLayoutValue
      : ModuleSettings.GEM_FORMULA_LAYOUT_CURRENT;

    const socketTabLayoutValue = String(field(ModuleSettings.SETTING_SOCKET_TAB_LAYOUT)?.value ?? "")
      .trim()
      .toLowerCase();
    const socketTabLayout = [
      ModuleSettings.SOCKET_TAB_LAYOUT_LIST,
      ModuleSettings.SOCKET_TAB_LAYOUT_GRID
    ].includes(socketTabLayoutValue)
      ? socketTabLayoutValue
      : ModuleSettings.SOCKET_TAB_LAYOUT_LIST;

    const readGemCheck = (keys, defaultType, normalizeFailure, defaultFailure) => {
      const parsedDc = Number.parseInt(String(field(keys.dc)?.value ?? ""), 10);
      return {
        enabled: checkboxValue(keys.enabled, false),
        type: GemCheckService.formatCheckId(
          GemCheckService.parseCheckId(field(keys.type)?.value ?? defaultType)
        ),
        dcMode: GemCheckService.normalizeDcMode(field(keys.dcMode)?.value),
        dc: Number.isInteger(parsedDc) ? Math.max(parsedDc, 0) : GemCheckService.DEFAULT_DC,
        dcFormula: String(field(keys.dcFormula)?.value ?? "").trim(),
        rarityDcs: GemCheckService.normalizeRarityDcs(
          Object.fromEntries(GemCheckService.RARITY_KEYS.map((key) => [
            key,
            Number.parseInt(String(field(`${keys.rarityDcs}.${key}`)?.value ?? ""), 10)
          ]))
        ),
        failure: normalizeFailure(field(keys.failure)?.value) || defaultFailure,
        appliesToGm: checkboxValue(keys.appliesToGm, false)
      };
    };
    const removalCheck = readGemCheck(
      ModuleSettings.REMOVAL_CHECK_SETTINGS,
      ModuleSettings.DEFAULT_REMOVAL_CHECK_TYPE,
      ModuleSettings.normalizeRemovalFailureOutcome,
      ModuleSettings.REMOVAL_FAILURE_BREAK
    );
    const insertionCheck = readGemCheck(
      ModuleSettings.INSERTION_CHECK_SETTINGS,
      ModuleSettings.DEFAULT_INSERTION_CHECK_TYPE,
      Constants.normalizeInsertionFailureOutcome,
      ModuleSettings.INSERTION_FAILURE_KEEP
    );

    // The theme select: the world's theme while the window has none.
    const uiThemeField = field(ModuleSettings.SETTING_UI_THEME);
    const uiTheme = uiThemeField ? ModuleSettings.normalizeUiTheme(uiThemeField.value) : ModuleSettings.getUiTheme();

    return {
      permissions,
      maxSockets,
      uiTheme,
      deleteOnRemoval: checkboxValue(ModuleSettings.SETTING_DELETE_ON_REMOVE, false),
      concealUnidentified: checkboxValue(ModuleSettings.SETTING_CONCEAL_UNIDENTIFIED, true),
      removalCheck,
      insertionCheck,
      gemRollLayout: DamageRollLayoutAdapterRegistry.normalizeMode(
        field(ModuleSettings.SETTING_GEM_ROLL_LAYOUT)?.value
      ),
      gemFormulaLayout,
      gemFormulaShowImage: checkboxValue(ModuleSettings.SETTING_GEM_FORMULA_SHOW_IMAGE, true),
      gemBadgesFavorites: checkboxValue(ModuleSettings.SETTING_GEM_BADGES_FAVORITES, true),
      socketTabLayout,
      enableSocketTabForAllItems: checkboxValue(ModuleSettings.SETTING_ENABLE_SOCKET_TAB_FOR_ALL_ITEMS, true),
      hideSupportCard: checkboxValue(ModuleSettings.SETTING_HIDE_SUPPORT_CARD, true),
      debugTrace: checkboxValue(ModuleSettings.SETTING_DEBUG_TRACE, false)
    };
  }

  // ---------------------------------------------------------------------------
  // Save
  // ---------------------------------------------------------------------------

  /**
   * Everything a Save writes, read at once from the form, and the snapshot
   * of each tab that becomes the new baseline: a field edited later stays
   * marked as unsaved, and the next Save writes it.
   */
  #readSave() {
    const scriptModeKey = SocketsConfigApp.#gemEventScriptModeKey();
    return {
      root: this.#root,
      written: Object.fromEntries(TAB_IDS.map((tabId) => [tabId, this.#snapshotTab(tabId)])),
      custom: this.#collectCustomSubtypeEntries(),
      selectedSubtypes: this.#collectSelectedSubtypes(),
      selectedTypes: this.#collectSelectedTypes(),
      ...this.#collectTypeLimits(),
      limitEdits: this.#collectLimitEdits(),
      themeOptions: this.#themeOptions(),
      themeChanged: this.#themeChanged(),
      limitFields: this.#readLimitFields(),
      behavior: this.#collectBehaviorValues(),
      maxSocketsText: this.#maxSocketsField()?.value ?? "",
      gemEventsVisibility: this.#collectGemEventsVisibility(),
      gemEventScriptMode: this.#collectGemEventScriptMode(),
      scriptModeSelect: scriptModeKey ? this.#root?.querySelector?.(`[name="${scriptModeKey}"]`) ?? null : null
    };
  }

  /**
   * Writes what `#readSave` read. The form is touched afterwards only while
   * this window still shows the form that was read (not closed, not rendered again).
   */
  async #writeSave({
    root, written, custom, selectedSubtypes, selectedTypes, limitEdits, limitFields, themeOptions, themeChanged,
    behavior, maxSocketsText, gemEventsVisibility, gemEventScriptMode, scriptModeSelect
  }) {
    const shown = () => Boolean(root) && this.#root === root;

    // Custom subtypes must land first: the selection below may reference keys
    // that only exist once GemLootTypeExtension re-registers them in CONFIG.
    await ModuleSettings.setCustomLootSubtypes(custom);
    GemLootTypeExtension.ensure();

    const selection = await ModuleSettings.setGemLootSubtypes(selectedSubtypes);
    this.#savedSelection = new Set(selection.map((value) => String(value ?? "").toLowerCase()));

    await ModuleSettings.setSocketableItemTypes(selectedTypes);
    // Only this window's edits, over the limits stored when each map is written:
    // a limit another GM saved meanwhile (on another type or subtype) stays.
    const typeLimits = { ...ModuleSettings.getItemTypeMaxSockets() };
    SocketsConfigApp.#applyLimitEdits(typeLimits, {}, limitEdits.filter((edit) => edit.level === "type"));
    await ModuleSettings.setItemTypeMaxSockets(typeLimits);
    const subtypeLimits = foundry.utils.deepClone(ModuleSettings.getItemSubtypeMaxSockets());
    SocketsConfigApp.#applyLimitEdits({}, subtypeLimits, limitEdits.filter((edit) => edit.level === "subtype"));
    await ModuleSettings.setItemSubtypeMaxSockets(subtypeLimits);
    if (shown()) SocketsConfigApp.#markTypeLimitsSaved(limitFields);

    for (const [key, role] of Object.entries(behavior.permissions)) {
      await game.settings.set(Constants.MODULE_ID, key, role);
    }
    await this.#saveGemEventsVisibility(gemEventsVisibility, gemEventScriptMode, scriptModeSelect);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_MAX_SOCKETS, behavior.maxSockets);
    if (shown()) this.#showSavedMaxSockets(behavior.maxSockets, maxSocketsText);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_DELETE_ON_REMOVE, behavior.deleteOnRemoval);
    await game.settings.set(
      Constants.MODULE_ID,
      ModuleSettings.SETTING_CONCEAL_UNIDENTIFIED,
      behavior.concealUnidentified
    );
    await this.#saveGemCheck(ModuleSettings.REMOVAL_CHECK_SETTINGS, behavior.removalCheck);
    await this.#saveGemCheck(ModuleSettings.INSERTION_CHECK_SETTINGS, behavior.insertionCheck);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_ROLL_LAYOUT, behavior.gemRollLayout);
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_GEM_FORMULA_LAYOUT, behavior.gemFormulaLayout);
    await game.settings.set(
      Constants.MODULE_ID,
      ModuleSettings.SETTING_GEM_FORMULA_SHOW_IMAGE,
      behavior.gemFormulaShowImage
    );
    await game.settings.set(
      Constants.MODULE_ID,
      ModuleSettings.SETTING_GEM_BADGES_FAVORITES,
      behavior.gemBadgesFavorites
    );
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_SOCKET_TAB_LAYOUT, behavior.socketTabLayout);
    // The theme only when this window changed it (saving other settings never
    // brings back a theme another GM chose meanwhile), and only by a GM.
    // Read back: a hook may cancel the write without an error.
    let themeNotSaved = false;
    if (themeChanged && game.user?.isGM) {
      await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_UI_THEME, behavior.uiTheme);
      themeNotSaved = ModuleSettings.getUiTheme() !== behavior.uiTheme;
      if (themeNotSaved) {
        ui.notifications?.warn?.(Constants.localize("SCSockets.Settings.UiTheme.NotSaved", "The window theme was not saved."));
      } else if (shown()) {
        for (const option of themeOptions) option.defaultSelected = option.value === behavior.uiTheme;
      }
    }
    await game.settings.set(
      Constants.MODULE_ID,
      ModuleSettings.SETTING_ENABLE_SOCKET_TAB_FOR_ALL_ITEMS,
      behavior.enableSocketTabForAllItems
    );
    await game.settings.set(
      Constants.MODULE_ID,
      ModuleSettings.SETTING_HIDE_SUPPORT_CARD,
      behavior.hideSupportCard
    );
    await game.settings.set(Constants.MODULE_ID, ModuleSettings.SETTING_DEBUG_TRACE, behavior.debugTrace);

    if (shown()) {
      // A theme that was not stored keeps Display marked as unsaved.
      this.#baselines = themeNotSaved ? { ...written, [TAB_DISPLAY]: null } : written;
      this.#saved = true;
      this.#refreshDirtyUI();
    }

    // Not "saved" when the theme was not: its warning stands alone.
    if (!themeNotSaved) {
      ui.notifications.info(
        Constants.localize("SCSockets.Settings.ConfigMenu.SavedNotification", "Simple Sockets settings saved.")
      );
    }
  }

  /**
   * The window stays open after Save, so a field that Save read blank or
   * unreadable would keep showing that while the setting now holds the
   * default. Fill in the stored value only then, and only while the field
   * still holds the text Save read: Save awaits, and anything typed or
   * cleared in the meantime is a newer edit to keep.
   */
  #showSavedMaxSockets(value, readText) {
    const input = this.#maxSocketsField();
    if (!input || Number.isInteger(Number.parseInt(String(readText ?? ""), 10))) return;
    if (String(input.value ?? "") !== String(readText ?? "")) return;
    input.value = String(value);
    this.#refreshTypeLimits();
  }

  #maxSocketsField() {
    return this.#root?.querySelector?.(`[name="${ModuleSettings.SETTING_MAX_SOCKETS}"]`) ?? null;
  }

  async #saveGemCheck(keys, check) {
    for (const [name, key] of Object.entries(keys)) {
      await game.settings.set(Constants.MODULE_ID, key, check[name]);
    }
  }

  /**
   * Shows a row only while every `name=value` pair of its `data-requires`
   * matches the form (checkboxes compare as "true"/"false").
   */
  #refreshConditionalRows(root = this.#root) {
    if (!root) return;
    const form = root instanceof HTMLFormElement ? root : this.form;
    const read = (name) => {
      const field = form?.elements?.namedItem?.(name) ?? root.querySelector?.(`[name="${name}"]`);
      if (field instanceof HTMLInputElement && field.type === "checkbox") {
        return String(field.checked);
      }
      return String(field?.value ?? "");
    };

    for (const row of root.querySelectorAll("[data-requires]")) {
      const conditions = String(row.dataset.requires ?? "").split(";").filter(Boolean);
      row.hidden = !conditions.every((condition) => {
        const separator = condition.indexOf("=");
        return read(condition.slice(0, separator)) === condition.slice(separator + 1);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Dirty tracking + status pill
  // ---------------------------------------------------------------------------

  #handleInput(event) {
    const target = event?.target;
    if (target instanceof HTMLSelectElement && target.matches("[data-dynamic-description]")) {
      this.#updateSelectDescription(target);
    }
    if (target instanceof HTMLElement && target.closest("[data-custom-subtypes]")) {
      this.#syncSubtypeGrid({ rename: this.#detectKeyRename(target) });
    }
    this.#refreshConditionalRows();
    this.#refreshTypeLimits();
    this.#refreshDirtyUI();
  }

  /**
   * Recognizes an edit of a custom row's key input as a rename, so the grid
   * sync can carry the checked state from the old key to the new one instead
   * of leaving the old key behind as a checked orphan option.
   */
  #detectKeyRename(target) {
    if (!(target instanceof HTMLInputElement) || target.dataset.customField !== "key") {
      return null;
    }
    const from = String(target.dataset.prevKey ?? "").trim().toLowerCase();
    const to = String(target.value ?? "").trim().toLowerCase();
    target.dataset.prevKey = target.value ?? "";
    if (!from.length || from === to) {
      return null;
    }
    return { from, to };
  }

  #snapshotTab(tabId) {
    switch (tabId) {
      case TAB_RULES: {
        const behavior = this.#collectBehaviorValues();
        return JSON.stringify([
          behavior.maxSockets,
          behavior.deleteOnRemoval,
          behavior.concealUnidentified,
          // The item types table is part of this tab.
          this.#collectSelectedTypes().sort(),
          this.#snapshotTypeLimits()
        ]);
      }
      case TAB_PERMISSIONS:
        return JSON.stringify([this.#collectBehaviorValues().permissions, this.#collectGemEventsVisibility(), this.#collectGemEventScriptMode()]);
      case TAB_CHECKS: {
        const behavior = this.#collectBehaviorValues();
        return JSON.stringify([behavior.insertionCheck, behavior.removalCheck]);
      }
      case TAB_DISPLAY: {
        const behavior = this.#collectBehaviorValues();
        return JSON.stringify([
          behavior.uiTheme,
          behavior.enableSocketTabForAllItems,
          behavior.socketTabLayout,
          behavior.gemRollLayout,
          behavior.gemFormulaLayout,
          behavior.gemFormulaShowImage,
          behavior.gemBadgesFavorites
        ]);
      }
      case TAB_ADVANCED: {
        const behavior = this.#collectBehaviorValues();
        return JSON.stringify([behavior.hideSupportCard, behavior.debugTrace]);
      }
      case TAB_SUBTYPES:
        return JSON.stringify({
          selected: this.#collectSelectedSubtypes()
            .map((value) => value.toLowerCase())
            .sort(),
          custom: this.#collectCustomSubtypeEntries()
        });
      default:
        return "";
    }
  }

  #captureBaselines() {
    this.#baselines = {};
    for (const tabId of TAB_IDS) {
      this.#baselines[tabId] = this.#snapshotTab(tabId);
    }
  }

  #refreshDirtyUI() {
    const root = this.#root;
    if (!root) return;

    let anyDirty = false;
    for (const tabId of TAB_IDS) {
      const dirty = this.#snapshotTab(tabId) !== this.#baselines[tabId];
      anyDirty ||= dirty;
      const dot = root.querySelector(`[data-tab-dot="${tabId}"]`);
      if (dot) dot.hidden = !dirty;
    }
    if (anyDirty) this.#saved = false;

    const pill = root.querySelector("[data-status-pill]");
    const label = root.querySelector("[data-status-pill-label]");
    if (!pill || !label) return;

    pill.classList.remove("sc-config-pill--unsaved", "sc-config-pill--saved");
    if (anyDirty) {
      pill.hidden = false;
      pill.classList.add("sc-config-pill--unsaved");
      label.textContent = Constants.localize("SCSockets.Settings.ConfigMenu.Unsaved", "Unsaved changes");
    } else if (this.#saved) {
      pill.hidden = false;
      pill.classList.add("sc-config-pill--saved");
      label.textContent = Constants.localize("SCSockets.Settings.ConfigMenu.SavedPill", "Saved");
    } else {
      pill.hidden = true;
      label.textContent = "";
    }

    const saveButton = root.querySelector("[data-save-button]");
    if (saveButton) saveButton.classList.toggle("is-dirty", anyDirty);
  }

  // ---------------------------------------------------------------------------
  // Misc helpers
  // ---------------------------------------------------------------------------

  #reindexCustomSubtypeRows() {
    const container = this.#root?.querySelector?.("[data-custom-subtypes]");
    if (!container) return;
    container.querySelectorAll("[data-subtype-row]").forEach((row, index) => {
      row.dataset.index = String(index);
      const keyInput = row.querySelector('input[data-custom-field="key"]');
      const labelInput = row.querySelector('input[data-custom-field="label"]');
      if (keyInput) keyInput.name = `customSubtypes.${index}.key`;
      if (labelInput) labelInput.name = `customSubtypes.${index}.label`;
    });
  }

  #updateSelectDescription(field) {
    if (!(field instanceof HTMLSelectElement)) return;
    const row = field.closest(".sc-config-row");
    const target = row?.querySelector?.("[data-select-description]");
    if (!(target instanceof HTMLElement)) return;
    target.textContent = field.selectedOptions?.[0]?.dataset?.description ?? "";
  }

  #unbindRoot() {
    const root = this.#root;
    if (!root) return;
    root.removeEventListener("input", this.#inputListener);
    root.removeEventListener("change", this.#inputListener);
    root.removeEventListener("keydown", this.#keydownListener);
    root.removeEventListener("invalid", this.#invalidListener, true);
  }

  /** Roving arrow-key navigation for the sidebar tabs, per the WAI-ARIA tabs pattern. */
  #handleTabKeydown(event) {
    const tab = event.target instanceof HTMLElement ? event.target.closest('[role="tab"]') : null;
    const tablist = tab?.closest?.('[role="tablist"]');
    if (!tab || !tablist) return;

    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]:not([disabled])'));
    const index = tabs.indexOf(tab);
    if (index < 0) return;

    let nextIndex = null;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        nextIndex = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        nextIndex = (index - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const next = tabs[nextIndex];
    next?.focus?.();
    next?.click?.();
  }
}

/**
 * Thin launcher registered as the settings menu `type`: Foundry instantiates
 * it and calls `render`, which forwards to a shared SocketsConfigApp instance.
 */
export class SocketsConfigLauncher extends foundry.applications.api.ApplicationV2 {
  static #instance = null;

  render(_force = false, options = {}) {
    SocketsConfigLauncher.#instance ??= new SocketsConfigApp();
    SocketsConfigLauncher.#instance.render(true, options);
    return this;
  }
}
