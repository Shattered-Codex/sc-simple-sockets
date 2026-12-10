import { ScMoreActivitiesIntegration } from "../../ScMoreActivitiesIntegration.js";
import { SC_MORE_ACTIVITIES_ACTIVITY_TYPES, SC_MORE_ACTIVITIES_ICONS } from "../../ScMoreActivitiesConstants.js";
import { ScMoreActivitiesGemResetActivitySheet } from "./ScMoreActivitiesGemResetActivitySheet.js";

/**
 * Undoes the permanent grant choice of gems in the user's inventory; it has no
 * options of its own. Only this class and its sheet load with the module:
 * SC More Activities registers types synchronously in its own init, so they
 * must exist then, and Foundry offers no way to know before init whether it
 * is active. The service holding the logic loads on the first use.
 */
export class ScMoreActivitiesGemResetActivity extends dnd5e.documents.activity.ActivityMixin(dnd5e.dataModels.activity.BaseActivityData) {
  static LOCALIZATION_PREFIXES = [...super.LOCALIZATION_PREFIXES, "SCSockets.Integrations.ScMoreActivities.GemReset"];

  static metadata = Object.freeze(
    foundry.utils.mergeObject(super.metadata, {
      type: SC_MORE_ACTIVITIES_ACTIVITY_TYPES.GEM_RESET,
      img: SC_MORE_ACTIVITIES_ICONS.GEM_RESET,
      title: "SCSockets.Integrations.ScMoreActivities.GemReset.Title",
      hint: "SCSockets.Integrations.ScMoreActivities.GemReset.Hint",
      sheetClass: ScMoreActivitiesGemResetActivitySheet
    }, { inplace: false })
  );

  static availableForItem(item, ...args) {
    const base = typeof super.availableForItem === "function" ? super.availableForItem(item, ...args) : true;
    return base && ScMoreActivitiesIntegration.isTypeEnabled(SC_MORE_ACTIVITIES_ACTIVITY_TYPES.GEM_RESET);
  }

  async use(usage = {}, dialog = {}, message = {}) {
    if (!ScMoreActivitiesIntegration.canUseType(
      SC_MORE_ACTIVITIES_ACTIVITY_TYPES.GEM_RESET,
      "SCSockets.Integrations.ScMoreActivities.GemReset.Title"
    )) {
      return undefined;
    }

    const { ScMoreActivitiesGemResetActivityService: Service } = await import("./ScMoreActivitiesGemResetActivityService.js");

    // Checked before the activity is used, so a use without a gem to reset
    // does not spend its uses or resources.
    if (!Service.ensureResettable(this)) {
      return undefined;
    }

    const results = await super.use(usage, dialog, message);
    if (results === undefined) {
      return results;
    }

    return Service.execute(this, { usage, dialog, message, results });
  }
}
