import { Constants } from "../../../../Constants.js";

const GEM_RESET_EFFECT_TEMPLATE = `modules/${Constants.MODULE_ID}/templates/integrations/sc-more-activities/socket-gem-reset-effect.hbs`;

/** The activity has no options: its Effect tab explains what it does. */
export class ScMoreActivitiesGemResetActivitySheet extends dnd5e.applications.activity.ActivitySheet {
  static DEFAULT_OPTIONS = {
    classes: [
      "dnd5e2",
      "sheet",
      "activity-sheet",
      "sc-sockets",
      "sc-sockets-scma-activity--reset"
    ]
  };

  static PARTS = {
    ...super.PARTS,
    effect: {
      template: GEM_RESET_EFFECT_TEMPLATE,
      templates: [...super.PARTS.effect.templates]
    }
  };
}
