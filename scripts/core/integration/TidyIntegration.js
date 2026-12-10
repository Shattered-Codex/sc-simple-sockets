import { Constants } from "../Constants.js";
import { GemTargetFilterBuilder } from "../../domain/gems/GemTargetFilterBuilder.js";
import { GemCriteria } from "../../domain/gems/GemCriteria.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { GemDetailsBuilder } from "../../domain/gems/GemDetailsBuilder.js";
import { TransferFilterUI } from "../ui/TransferFilterUI.js";
import { GemDetailsUI } from "../ui/GemDetailsUI.js";
import { GemEventsPane } from "../ui/GemEventsPane.js";
import { TidySocketDescriptionsUI } from "../ui/TidySocketDescriptionsUI.js";
import { ActorGemBadges } from "../ui/ActorGemBadges.js";
import { BrokenGemUI } from "../ui/BrokenGemUI.js";
import { ActorGemFormulaUI } from "../ui/ActorGemFormulaUI.js";
import { ItemActivityBadges } from "../ui/ItemActivityBadges.js";
import { GemPoolMarksUI } from "../ui/GemPoolMarksUI.js";
import { ModuleSettings } from "../settings/ModuleSettings.js";
import { SocketService } from "../services/SocketService.js";
import { buildSocketLayoutContext } from "../helpers/socketLayout.js";
import { TidySocketTabHandler } from "./TidySocketTabHandler.js";
import { Compatibility } from "../support/Compatibility.js";

/**
 * Handles registering integrations with the Tidy5e sheet module when available.
 */
export class TidyIntegration {
  static #api = null;
  static #gemExtension = null;
  static #socketExtension = null;
  static #gemFilterTabId = `${Constants.MODULE_ID}-tidy-gem-filter`;
  static #gemDetailsTabId = `${Constants.MODULE_ID}-tidy-gem-details`;
  static #socketTabId = `${Constants.MODULE_ID}-tidy-sockets`;
  static #managedModuleTabIds = new Set([
    `${Constants.MODULE_ID}-tidy-gem-filter`,
    `${Constants.MODULE_ID}-tidy-gem-details`,
    `${Constants.MODULE_ID}-tidy-sockets`
  ]);

  static #isTidyActive() {
    return Boolean(game?.modules?.get?.("tidy5e-sheet")?.active);
  }

  /**
   * Registers hooks to integrate with tidy5e sheet once its API is available.
   * @param {object} extensions
   * @param {GemSheetExtension} extensions.gemSheetExtension
   * @param {ItemSocketExtension} extensions.itemSocketExtension
   */
  static register({ gemSheetExtension, itemSocketExtension } = {}) {
    TidyIntegration.#gemExtension = gemSheetExtension ?? null;
    TidyIntegration.#socketExtension = itemSocketExtension ?? null;

    Hooks.once("tidy5e-sheet.ready", (api) => TidyIntegration.#onApiReady(api));

    // Handle the case where tidy fires before our module registers the hook.
    const existingApi = globalThis.tidy5eSheetApi ?? game?.modules?.get?.("tidy5e-sheet")?.api;
    if (existingApi) {
      TidyIntegration.#onApiReady(existingApi);
    }

    Hooks.on("updateItem", (item, changes) => {
      if (!TidyIntegration.#requiresTabConfigurationSync(changes)) {
        return;
      }
      void TidyIntegration.#syncTabConfiguration(item);
    });

    Hooks.on("createItem", (item) => {
      void TidyIntegration.#syncTabConfiguration(item);
    });

    Hooks.once("ready", () => {
      void TidyIntegration.syncAllItemTabConfigurations();
    });
  }

  static async syncAllItemTabConfigurations() {
    if (!TidyIntegration.#isTidyActive() || !game.user?.isGM) {
      return;
    }

    for (const item of TidyIntegration.#collectPersistedTabSyncCandidates()) {
      await TidyIntegration.#syncTabConfiguration(item);
    }
  }

  static #onApiReady(api) {
    if (!api || TidyIntegration.#api) {
      return;
    }
    TidyIntegration.#api = api;
    TidyIntegration.#registerGemFilterTab(api);
    TidyIntegration.#registerGemDetailsTab(api);
    TidyIntegration.#registerSocketTab(api);
    TidyIntegration.#registerSocketDetailsToggle(api);
    TidyIntegration.#registerActorBadges(api);
    TidyIntegration.#registerItemBadges(api);
    TidyIntegration.#registerSocketDescriptions(api);
    TidyIntegration.#registerSocketDescriptionContext();
    TidyIntegration.#associateExistingTabs(api);
  }

  static #registerGemFilterTab(api) {
    const HandlebarsTab = api.models?.HandlebarsTab;
    if (!HandlebarsTab) {
      return;
    }

    const tab = new HandlebarsTab({
      tabId: TidyIntegration.#gemFilterTabId,
      title: Constants.localize("SCSockets.GemTargetTypes.Label", "Allowed Item Types"),
      path: `modules/${Constants.MODULE_ID}/templates/tidy/gem-target-filter-tab.hbs`,
      getData: (context) => ({
        gemTargetFilter: TidyIntegration.#buildGemFilterData(context)
      }),
      enabled: (context) => {
        const item = TidyIntegration.#resolveItem(context);
        return GemCriteria.matches(item) && !GemConcealmentService.isGemConcealed(item);
      },
      onRender: (params) => {
        const container = params.tabContentsElement ?? params.element;
        container?.querySelectorAll?.("[data-tidy-section-key='sc-sockets-gem-target-filter']")
          ?.forEach((node, idx) => {
            if (idx > 0) node.remove();
          });
        TransferFilterUI.bindToSheet(params.app, container);
      }
    });

    tab.includeAsDefaultTab = true;
    tab.types = new Set([Constants.ITEM_TYPE_LOOT]);
    api.registerItemTab(tab);
    TidyIntegration.#forceDefaultLootTabs(api, tab.tabId);
  }

  static #registerGemDetailsTab(api) {
    const HandlebarsTab = api.models?.HandlebarsTab;
    if (!HandlebarsTab) {
      return;
    }

    const tab = new HandlebarsTab({
      tabId: TidyIntegration.#gemDetailsTabId,
      title: Constants.localize("SCSockets.GemDetails.TabLabel", "+Details"),
      path: `modules/${Constants.MODULE_ID}/templates/tidy/gem-details-tab.hbs`,
      getData: (context) => ({
        gemDetails: TidyIntegration.#buildGemDetailsData(context),
        gemEvents: GemEventsPane.buildContext(TidyIntegration.#resolveItem(context))
      }),
      enabled: (context) => {
        const item = TidyIntegration.#resolveItem(context);
        return GemCriteria.matches(item) && !GemConcealmentService.isGemConcealed(item);
      },
      onRender: (params) => {
        const container = params.tabContentsElement ?? params.element;
        GemDetailsUI.bindToSheet(params.app, container);
      }
    });

    tab.includeAsDefaultTab = true;
    tab.types = new Set([Constants.ITEM_TYPE_LOOT]);
    api.registerItemTab(tab);
    TidyIntegration.#forceDefaultLootTabs(api, tab.tabId);
  }

  static #registerActorBadges(api) {
    const HtmlContent = api.models?.HtmlContent;
    if (!HtmlContent) {
      return;
    }

    api.registerActorContent(
      new HtmlContent({
        html: "",
        renderScheme: "force",
        onRender: (params) => {
          ActorGemBadges.render(params.app, params.element);
          BrokenGemUI.render(params.app, params.element);
          ActorGemFormulaUI.render(params.app, params.element);
        }
      })
    );
  }

  static #registerItemBadges(api) {
    const HtmlContent = api.models?.HtmlContent;
    if (!HtmlContent) {
      return;
    }

    api.registerItemContent(
      new HtmlContent({
        html: '<div data-sc-sockets="tidy-item-badges-hook" hidden></div>',
        renderScheme: "force",
        injectParams: {
          selector: "main.item-content",
          position: "beforeend"
        },
        onRender: (params) => {
          ItemActivityBadges.render(params.app, params.element);
          GemPoolMarksUI.render(params.app, params.element);
        }
      })
    );
  }

  static #registerSocketDescriptions(api) {
    const HtmlContent = api.models?.HtmlContent;
    if (!HtmlContent) {
      return;
    }

    api.registerItemContent(
      new HtmlContent({
        html: `<div class="sc-sockets-tidy-socket-descriptions-slot" data-sc-sockets="tidy-socket-descriptions-slot"></div>`,
        renderScheme: "force",
        injectParams: {
          selector: ".tidy-tab.description .item-descriptions",
          position: "beforeend"
        },
        onContentReady: (params) => {
          const item = params.app?.item ?? params.app?.document ?? null;
          TidySocketDescriptionsUI.renderInto(params.element, item, params.app);
        }
      })
    );
  }

  static #registerSocketDescriptionContext() {
    Hooks.on("tidy5e-sheet.prepareSheetContext", (document, app, context) => {
      if (document?.documentName !== "Item") {
        return;
      }
      if (!context || !Array.isArray(context.itemDescriptions)) {
        return;
      }
      const item = document;
      if (!GemCriteria.matches(item)) {
        return;
      }

      const field = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_DESCRIPTION}`;
      if (GemConcealmentService.isGemConcealed(item)) {
        context.itemDescriptions = context.itemDescriptions.filter((entry) => entry.field !== field);
        return;
      }
      const raw = foundry?.utils?.getProperty?.(item, field) ?? "";
      const hasContent = String(raw ?? "").trim().length > 0;
      if (!item.isOwner && !hasContent) {
        return;
      }

      const entry = {
        enriched: raw ?? "",
        content: raw ?? "",
        field,
        label: Constants.localize("SCSockets.SocketDescription.Label", "Socket Description")
      };

      const existing = context.itemDescriptions.findIndex((desc) => desc?.field === field);
      if (existing >= 0) {
        context.itemDescriptions.splice(existing, 1, entry);
        return;
      }

      const insertIndex = context.itemDescriptions.length ? 1 : 0;
      context.itemDescriptions.splice(insertIndex, 0, entry);
    });
  }

  static #registerSocketTab(api) {
    if (!TidyIntegration.#socketExtension) {
      return;
    }

    const HtmlTab = api.models?.HtmlTab;
    if (!HtmlTab) {
      return;
    }

    const socketsTab = new HtmlTab({
      tabId: TidyIntegration.#socketTabId,
      title: Constants.localize("SCSockets.TabLabel", "Sockets"),
      html: (data) => data?.scSocketsRenderedTabHtml ?? "",
      getData: async (context) => {
        const socketTab = TidyIntegration.#buildSocketTabData(context);
        const scSocketsRenderedTabHtml = await foundry.applications.handlebars.renderTemplate(
          `modules/${Constants.MODULE_ID}/templates/tidy/item-socket-tab.hbs`,
          socketTab
        );

        return {
          ...context,
          ...socketTab,
          scSocketsRenderedTabHtml
        };
      },
      enabled: (context) => {
        const item = TidyIntegration.#resolveItem(context);
        return !!item && ModuleSettings.isItemSocketTabVisible(item);
      },
      onRender: (params) => TidyIntegration.#onSocketTabRender(params)
    });
    socketsTab.itemCount = (ctx) => {
      const item = ctx?.document ?? ctx?.item ?? null;
      if (!item) return 0;
      const slots = SocketService.getSlots(item);
      if (!Array.isArray(slots) || !slots.length) return 0;
      const filled = slots.filter((slot) => slot?.gem).length;
      return `${filled}/${slots.length}`;
    };

    api.registerItemTab(socketsTab);
  }

  static #registerSocketDetailsToggle(api) {
    const HtmlContent = api.models?.HtmlContent;
    if (!HtmlContent || !TidyIntegration.#socketExtension) {
      return;
    }

    api.registerItemContent(
      new HtmlContent({
        html: `<div class="sc-sockets-tidy-item-toggle-slot" data-sc-sockets="tidy-item-socket-toggle-slot"></div>`,
        renderScheme: "force",
        injectParams: {
          selector: '[data-tab-contents-for="details"]',
          position: "beforeend"
        },
        enabled: (params) => {
          const item = TidyIntegration.#resolveItem(params);
          return ModuleSettings.isItemSocketTabToggleVisible(item);
        },
        onRender: async (params) => {
          const slot = params.element?.querySelector?.('[data-sc-sockets="tidy-item-socket-toggle-slot"]');
          if (!(slot instanceof HTMLElement)) {
            return;
          }

          const toggle = TidyIntegration.#socketExtension.buildItemSocketTabToggleContext(params.app, {
            includePart: false
          });

          slot.innerHTML = await foundry.applications.handlebars.renderTemplate(
            `/modules/${Constants.MODULE_ID}/templates/item-socket-details-toggle.hbs`,
            { socketTabToggle: toggle }
          );

          params.element.querySelectorAll?.('[data-sc-sockets="tidy-item-socket-toggle-slot"] [data-sc-sockets-item-toggle-root]')
            ?.forEach((node, index) => {
              if (index > 0) {
                node.remove();
              }
            });
        }
      }),
      {
        layout: ["classic", "quadrone"]
      }
    );
  }

  static #associateExistingTabs(api) {
    if (typeof api?.associateExistingItemTab !== "function") {
      return;
    }

    const tabIds = [
      "activities",
      "effects",
      TidyIntegration.#gemFilterTabId,
      TidyIntegration.#gemDetailsTabId
    ];
    const buildOptions = () => ({
      includeAsDefault: true,
      tabCondition: {
        predicate: (context) => {
          const item = TidyIntegration.#resolveItem(context) ?? null;
          if (item) {
            return GemCriteria.matches(item) && !GemConcealmentService.isGemConcealed(item);
          }
          const subtype = foundry?.utils?.getProperty?.(context, "system.type.value")
            ?? foundry?.utils?.getProperty?.(context, "system.type.subtype");
          const data = {
            type: Constants.ITEM_TYPE_LOOT,
            system: { ...context?.system, type: { value: subtype, subtype } }
          };
          return GemCriteria.matches(data) && !GemConcealmentService.isGemConcealed(data);
        },
        mode: "overwrite"
      }
    });

    for (const tabId of tabIds) {
      api.associateExistingItemTab(Constants.ITEM_TYPE_LOOT, tabId, buildOptions());
      TidyIntegration.#forceDefaultLootTabs(api, tabId);
    }
  }

  static #forceDefaultLootTabs(api, tabId) {
    const runtime = api?.runtime?.ItemSheetQuadroneRuntime;
    const sheetMap = runtime?._sheetMap;
    if (!sheetMap?.get) return;

    const lootConfig = sheetMap.get(Constants.ITEM_TYPE_LOOT);
    if (!lootConfig?.defaultTabs) return;

    if (!lootConfig.defaultTabs.includes(tabId)) {
      lootConfig.defaultTabs.push(tabId);
    }

    const tab = runtime?._tabs?.find?.((t) => t.id === tabId);
    if (tab?.types instanceof Set && !tab.types.has(Constants.ITEM_TYPE_LOOT)) {
      tab.types.add(Constants.ITEM_TYPE_LOOT);
    }
  }

  static async #syncTabConfiguration(item) {
    if (!TidyIntegration.#isTidyActive() || !TidyIntegration.#shouldSyncItem(item)) {
      return;
    }

    const isGem = GemCriteria.matches(item);
    const shouldShowSocketTab = ModuleSettings.isItemSocketTabVisible(item);
    const shouldShowActivitiesTab = isGem || TidyIntegration.#itemHasActivities(item);
    const shouldShowEffectsTab = isGem || TidyIntegration.#itemHasEffects(item);

    const runtime = TidyIntegration.#api?.runtime?.ItemSheetQuadroneRuntime;
    const defaults = runtime?.getDefaultTabIds?.(item?.type) ?? [];
    const allTabs = runtime?.getAllRegisteredTabs?.(item?.type) ?? [];
    const allTabIds = allTabs
      .map((tab) => typeof tab === "string" ? tab : tab?.id)
      .filter((id) => typeof id === "string" && id.length);
    const current = item?.getFlag?.("tidy5e-sheet", "tab-configuration") ?? {};
    const selected = Array.isArray(current.selected) ? current.selected : [];

    if (!selected.length && !defaults.length && !allTabIds.length) {
      return;
    }

    const baseList = (() => {
      if (selected.length) {
        return selected;
      }
      if (defaults.length) {
        return defaults;
      }
      return allTabIds;
    })();

    const desired = [];
    const ensureIds = new Set([
      "description",
      "details",
      ...(shouldShowSocketTab ? [TidyIntegration.#socketTabId] : []),
      ...(shouldShowActivitiesTab ? ["activities"] : []),
      ...(shouldShowEffectsTab ? ["effects"] : []),
      ...(isGem ? [
        TidyIntegration.#gemFilterTabId,
        TidyIntegration.#gemDetailsTabId
      ] : [])
    ]);

    for (const id of baseList) {
      if (!desired.includes(id)) {
        desired.push(id);
      }
      ensureIds.delete(id);
    }

    if (ensureIds.size) {
      for (const id of ensureIds) {
        desired.push(id);
      }
    }

    const blockedIds = [
      ...(!shouldShowSocketTab ? [TidyIntegration.#socketTabId] : []),
      ...(!isGem ? [
        TidyIntegration.#gemFilterTabId,
        TidyIntegration.#gemDetailsTabId
      ] : [])
    ];
    if (blockedIds.length) {
      const filtered = desired.filter((id) => !blockedIds.includes(id));
      desired.length = 0;
      desired.push(...filtered);
    }

    const changed = desired.length !== selected.length ||
      desired.some((id) => !selected.includes(id));

    if (!changed) {
      return;
    }

    const nextConfig = {
      ...current,
      selected: desired
    };

    await item.setFlag("tidy5e-sheet", "tab-configuration", nextConfig);
  }

  static #itemHasActivities(item) {
    const SheetClass = Compatibility.getDnd5eItemSheetClass();
    const predicate = SheetClass?.itemHasActivities;
    if (typeof predicate === "function") {
      try {
        return Boolean(predicate.call(SheetClass, item));
      } catch {
        // Fall back to a direct data check below.
      }
    }

    const contents = item?.system?.activities?.contents;
    if (Array.isArray(contents)) {
      return contents.length > 0;
    }

    const raw = item?.toObject?.()?.system?.activities ?? item?.system?.activities;
    return Boolean(raw && typeof raw === "object" && Object.keys(raw).length);
  }

  static #itemHasEffects(item) {
    const SheetClass = Compatibility.getDnd5eItemSheetClass();
    const predicate = SheetClass?.itemHasEffects;
    if (typeof predicate === "function") {
      try {
        return Boolean(predicate.call(SheetClass, item));
      } catch {
        // Fall back to a direct data check below.
      }
    }

    return Number(item?.effects?.size ?? item?.effects?.length ?? 0) > 0;
  }

  static #buildGemFilterData(context) {
    const item = TidyIntegration.#resolveItem(context);
    const editable = Boolean(
      context?.editable ??
      context?.isEditable ??
      context?.sheet?.isEditable ??
      item?.sheet?.isEditable ??
      false
    );

    const baseId = context?.appId ?? context?.app?.appId ?? Constants.MODULE_ID;
    const partId = `${Constants.MODULE_ID}-sc-sockets-gem-target-filter`;

    return GemTargetFilterBuilder.buildContext(item, {
      editable,
      selectId: `${baseId}-gem-target-select`,
      part: {
        id: partId,
        tab: "details",
        group: "primary",
        cssClass: ""
      }
    });
  }

  static #buildGemDetailsData(context) {
    const item = TidyIntegration.#resolveItem(context);
    const editable = Boolean(
      (
        (context?.editable ?? context?.isEditable ?? context?.sheet?.isEditable ?? context?.app?.isEditable) ??
        true
      ) ||
      item?.sheet?.isEditable ||
      item?.isOwner ||
      item?.parent?.isOwner
    );

    const baseId = context?.appId ?? context?.app?.appId ?? Constants.MODULE_ID;
    const partId = `${Constants.MODULE_ID}-sc-sockets-gem-details`;

    return GemDetailsBuilder.buildContext(item, {
      editable,
      selectId: `${baseId}-gem-details-select`,
      part: {
        id: partId,
        tab: TidyIntegration.#gemDetailsTabId,
        group: "primary",
        cssClass: ""
      }
    });
  }

  static #buildSocketTabData(context) {
    const item = TidyIntegration.#resolveItem(context);
    const editable = Boolean(
      context?.editable ??
      context?.isEditable ??
      context?.sheet?.isEditable ??
      item?.sheet?.isEditable ??
      false
    );
    return buildSocketLayoutContext(item, {
      editable,
      sockets: SocketService.getSlots(item)
    });
  }

  static #onSocketTabRender(params) {
    const sheet = params.app;
    const tabContents = params.tabContentsElement ?? params.element;
    if (!sheet || !tabContents) return;
    if (!ModuleSettings.isItemSocketTabVisible(sheet.item)) return;

    TidySocketTabHandler.bind(tabContents, sheet);
  }

  static #resolveItem(context) {
    return context?.item ??
      context?.document ??
      context?.sheet?.item ??
      context?.app?.item ??
      null;
  }

  static #collectSyncCandidates() {
    const items = [
      ...(game.items ?? []),
      ...(Array.from(game.actors ?? []).flatMap((actor) => Array.from(actor?.items ?? [])))
    ];
    const seen = new Set();
    const candidates = [];

    for (const item of items) {
      const key = item?.uuid ?? item?.id;
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);

      if (!TidyIntegration.#shouldSyncItem(item)) {
        continue;
      }

      candidates.push(item);
    }

    return candidates;
  }

  static #collectPersistedTabSyncCandidates() {
    return TidyIntegration.#collectSyncCandidates().filter((item) => (
      TidyIntegration.#hasManagedModuleTabsConfigured(item)
      || ModuleSettings.isItemSocketTabVisible(item)
    ));
  }

  static #shouldSyncItem(item) {
    if (!item) {
      return false;
    }

    return GemCriteria.matches(item)
      || ModuleSettings.isItemSocketTabVisible(item)
      || TidyIntegration.#hasManagedModuleTabsConfigured(item);
  }

  static #hasManagedModuleTabsConfigured(item) {
    const selected = item?.getFlag?.("tidy5e-sheet", "tab-configuration")?.selected;
    if (!Array.isArray(selected) || !selected.length) {
      return false;
    }

    return selected.some((tabId) => TidyIntegration.#managedModuleTabIds.has(tabId));
  }

  static #requiresTabConfigurationSync(changes) {
    if (GemCriteria.hasTypeUpdate(changes)) {
      return true;
    }

    const paths = [
      `flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`,
      `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_TAB_ENABLED}`,
      "system.activities"
    ];

    return paths.some((path) => (
      foundry?.utils?.hasProperty?.(changes, path)
      || Object.keys(changes ?? {}).some((key) => key === path || key.startsWith(`${path}.`))
    ));
  }
}
