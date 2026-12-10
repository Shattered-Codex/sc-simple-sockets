import { Constants } from "./Constants.js";
import { SheetExtension } from "./SheetExtension.js";
import { GemCriteria } from "../domain/gems/GemCriteria.js";
import { GemTargetFilterBuilder } from "../domain/gems/GemTargetFilterBuilder.js";
import { GemDetailsBuilder } from "../domain/gems/GemDetailsBuilder.js";
import { Compatibility } from "./support/Compatibility.js";
import { GemConcealmentService } from "../domain/gems/GemConcealmentService.js";
import { GemEventsPane } from "./ui/GemEventsPane.js";

export class GemSheetExtension extends SheetExtension {

  static #activitiesPatched = false;
  static DETAILS_TAB_ID = "sc-sockets-gem-details";
  static DETAILS_PART_ID = "sc-sockets-gem-details-part";

  #criteria;
  #condition;

  constructor({
    sheetClass = Compatibility.requireDnd5eItemSheetClass(),
    criteria = GemCriteria
  } = {}) {
    super(sheetClass);
    this.#criteria = criteria;
    this.#condition = this.#resolveCondition(criteria);
  }

  /**
     * Returns the criteria collaborator used to determine gem eligibility.
     * @returns {{ definition: object }}
     */
  get criteria() {
    return this.#criteria;
  }

  /**
     * Returns the predicate used to determine if the effects tab should render.
     * @returns {(item: Item|object) => boolean}
     */
  get condition() {
    return this.#condition;
  }

  applyChanges() {
    this.updateTabCondition("effects", this.#condition, { mode: "or" });
    this.updateTabCondition("effects", (item) => !GemConcealmentService.isGemConcealed(item));
    this.#registerGemDetailsTab();
    this.#registerGemTargetFilter();
    const Sheet = this.sheetClass;
    const activityTab = Array.isArray(Sheet.TABS)
      ? Sheet.TABS.find((tab) => tab?.tab === "activities")
      : null;
    const previousCondition = (typeof activityTab?.condition === "function")
      ? activityTab.condition
      : () => true;
    this.updateTabCondition(
      "activities",
      (item) => {
        if (GemConcealmentService.isGemConcealed(item)) return false;
        if (item?.type === Constants.ITEM_TYPE_LOOT) {
          return this.#condition(item);
        }
        return previousCondition(item);
      },
      { mode: "replace" }
    );
    this.#ensureActivitiesWrapper();
  }

  /**
   * Determines whether the provided item qualifies as a gem according to the configured criteria.
   * @param {Item|object} item
   * @returns {boolean}
   */
  isGem(item) {
    return this.#condition(item);
  }

  /**
   * Produces the context consumed by the gem target filter template.
   * @param {ItemSheet} sheet
   * @param {Object} [options]
   * @param {string} [options.partId]
   * @param {string} [options.tab="details"]
   * @param {string} [options.group="primary"]
   * @param {boolean} [options.includeHints=true]
   * @returns {object}
   */
  buildGemTargetFilterContext(sheet, {
    partId,
    tab = "details",
    group = "primary",
    includeHints = true
  } = {}) {
    const item = sheet?.item ?? null;
    const isActive = partId ? this.#isPartActive(sheet, partId, tab) : false;

    return GemTargetFilterBuilder.buildContext(item, {
      editable: sheet?.isEditable,
      selectId: partId ? `${partId}-select` : undefined,
      part: partId ? {
        id: partId,
        tab,
        group,
        cssClass: isActive ? "active" : ""
      } : undefined,
      includeHints
    });
  }

  /**
   * Produces the context consumed by the gem details template.
   * @param {ItemSheet} sheet
   * @param {Object} [options]
   * @param {string} [options.partId]
   * @param {string} [options.tab=GemSheetExtension.DETAILS_TAB_ID]
   * @param {string} [options.group="primary"]
   * @returns {object}
   */
  buildGemDetailsContext(sheet, {
    partId,
    tab = GemSheetExtension.DETAILS_TAB_ID,
    group = "primary"
  } = {}) {
    const item = sheet?.item ?? null;
    const isActive = partId ? this.#isPartActive(sheet, partId, tab) : false;

    return GemDetailsBuilder.buildContext(item, {
      editable: sheet?.isEditable ?? undefined,
      selectId: partId ? `${partId}-select` : undefined,
      part: partId ? {
        id: partId,
        tab,
        group,
        cssClass: isActive ? "active" : ""
      } : undefined
    });
  }

  #registerGemTargetFilter() {
    const partId = "sc-sockets-gem-target-filter";
    this.addPart({
      id: partId,
      tab: "details",
      template: `modules/${this.moduleId}/templates/gem-target-filter.hbs`
    });

    this.addContext(partId, (sheet) => {
      const filter = this.buildGemTargetFilterContext(sheet, { partId });
      return {
        gemTargetFilter: filter
      };
    });
  }

  #registerGemDetailsTab() {
    const tabId = GemSheetExtension.DETAILS_TAB_ID;
    const partId = GemSheetExtension.DETAILS_PART_ID;

    this.addTab({
      tab: tabId,
      label: Constants.localize("SCSockets.GemDetails.TabLabel", "+Details"),
      condition: (item) => this.#condition(item) && !GemConcealmentService.isGemConcealed(item)
    });

    this.addPart({
      id: partId,
      tab: tabId,
      template: `modules/${this.moduleId}/templates/gem-details-tab.hbs`
    });

    this.addContext(partId, (sheet) => ({
      gemDetails: this.buildGemDetailsContext(sheet, { partId, tab: tabId }),
      gemEvents: GemEventsPane.buildContext(sheet?.item)
    }));
  }

  #resolveCondition(criteria) {
    if (!criteria) {
      return this.makeItemCondition();
    }

    if (typeof criteria?.matches === "function") {
      return (item) => criteria.matches(item);
    }

    if (typeof criteria?.matcher === "function") {
      return (item) => criteria.matcher(item);
    }

    const definition = criteria?.definition ?? criteria;
    return this.makeItemCondition(definition);
  }

  #ensureActivitiesWrapper() {
    if (GemSheetExtension.#activitiesPatched) {
      return;
    }

    const evaluate = function (item, originalResult) {
      if (GemConcealmentService.isGemConcealed(item)) return false;
      if (originalResult) {
        return true;
      }

      if (!GemCriteria.matches(item)) {
        return originalResult;
      }

      return true;
    };

    if (globalThis.libWrapper?.register) {
      libWrapper.register(
        Constants.MODULE_ID,
        Compatibility.getDnd5eItemSheetStaticPath("itemHasActivities"),
        function (wrapped, item) {
          const result = wrapped.call(this, item);
          return evaluate(item, result);
        },
        "WRAPPER"
      );
    } else {
      const Sheet = this.sheetClass;
      const original = Sheet.itemHasActivities;
      if (typeof original === "function") {
        Sheet.itemHasActivities = function (item) {
          const result = original.call(this, item);
          return evaluate(item, result);
        };
      }
    }

    GemSheetExtension.#activitiesPatched = true;
  }

  #isPartActive(sheet, partId, tab) {
    if (!sheet) {
      return false;
    }
    const node = sheet.element?.querySelector?.(`[data-application-part="${partId}"]`);
    if (node?.classList?.contains?.("active")) {
      return true;
    }
    if (sheet.tabGroups?.primary === tab) {
      return true;
    }
    if (sheet._activeTab?.primary === tab) {
      return true;
    }
    return false;
  }
}
