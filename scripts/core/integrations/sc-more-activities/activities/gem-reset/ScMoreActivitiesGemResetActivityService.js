import { Constants } from "../../../../Constants.js";
import { GemEventDecisionService } from "../../../../services/GemEventDecisionService.js";
import { HostOperationQueue } from "../../../../support/HostOperationQueue.js";
import { GemCriteria } from "../../../../../domain/gems/GemCriteria.js";
import { ScMoreActivitiesGemPickerApp } from "../../ScMoreActivitiesGemPickerApp.js";

const I18N = "SCSockets.Integrations.ScMoreActivities.GemReset";

/**
 * Undoes the permanent grant choice of gems in the inventory of the actor
 * using the activity, the GM's "Undo choice" in the owner's hands: each gem's
 * reserve goes back on it and its next socketing asks again. Socketed gems
 * are left out (their socket has "Ask again") and spent uses stay as they are
 * (Socket Recharge restores those). The actor's owner writes its own gems, so
 * no GM mediation is needed.
 */
export class ScMoreActivitiesGemResetActivityService {
  /** Warns and returns false without an actor, its ownership, or a gem to reset. */
  static ensureResettable(activity) {
    const actor = ScMoreActivitiesGemResetActivityService.#getActor(activity);
    if (!actor) {
      ui.notifications?.warn?.(Constants.localize(`${I18N}.Warnings.NoActor`, "This activity must be used by an actor."));
      return false;
    }
    if (!ScMoreActivitiesGemResetActivityService.canReset(actor)) {
      ui.notifications?.warn?.(Constants.localize(
        "SCSockets.Integrations.ScMoreActivities.Warnings.ActivityPermission",
        "You do not have permission to use this activity."
      ));
      return false;
    }
    if (!ScMoreActivitiesGemResetActivityService.listTargetGems(actor).length) {
      ui.notifications?.warn?.(
        game.i18n?.format?.(`${I18N}.Warnings.NoDecidedGems`, { actor: actor.name })
          ?? `${actor.name} has no gems with a permanent choice to reset.`
      );
      return false;
    }
    return true;
  }

  /** The actor's owner, or a GM. */
  static canReset(actor, user = game.user) {
    return Boolean(user?.isGM || actor?.isOwner);
  }

  /** Loose gems of the actor with a permanent choice to undo. */
  static listTargetGems(actor) {
    const items = actor?.items?.contents ?? Array.from(actor?.items ?? []);
    return items.filter((item) => GemCriteria.matches(item) && GemEventDecisionService.isUndoable(item));
  }

  static async execute(activity, usageContext = {}) {
    const actor = ScMoreActivitiesGemResetActivityService.#getActor(activity);
    const gems = actor && ScMoreActivitiesGemResetActivityService.canReset(actor)
      ? ScMoreActivitiesGemResetActivityService.listTargetGems(actor)
      : [];
    if (!gems.length) {
      return usageContext.results;
    }

    const picks = await ScMoreActivitiesGemResetActivityService.#pickGems(actor, gems);
    if (!picks.length) {
      return usageContext.results;
    }

    const reset = [];
    const messages = [];
    let failure = null;
    for (const gem of picks) {
      // Re-read the gem: the picker may have been open for a while.
      const outcome = await HostOperationQueue.enqueue(actor, async () => {
        const current = actor.items?.get?.(gem.id) ?? null;
        if (!current) return { success: false, reason: "gem-gone" };
        return { ...await GemEventDecisionService.undo(current), gem: current };
      });
      if (outcome.success) {
        const message = game.i18n?.format?.(`${I18N}.Notifications.Reset`, { name: outcome.gem.name })
          ?? `${outcome.gem.name}: choice undone. Its next socketing asks again.`;
        ui.notifications?.info?.(message);
        reset.push(outcome.gem);
        messages.push(message);
        continue;
      }
      if (outcome.message) ui.notifications?.warn?.(outcome.message);
      failure = outcome;
    }

    if (!reset.length) {
      return { ok: false, reason: failure.reason, ...(failure.message ? { message: failure.message } : {}) };
    }
    return { ok: true, reason: "gem-reset", message: messages.join(" "), gem: reset[0], gems: reset };
  }

  static #getActor(activity) {
    return activity?.actor ?? activity?.item?.actor ?? null;
  }

  /**
   * Always asks which gems to reset; resolves to the gems chosen. A stack is
   * one gem: its choice is the stack's. Nothing is preselected, so a choice
   * is never undone by confirming a default.
   */
  static async #pickGems(actor, gems) {
    const entries = gems.map((gem) => {
      const name = String(gem.name ?? "").trim();
      const quantity = Math.max(Number(gem.system?.quantity ?? 1) || 1, 1);
      return {
        ariaLabel: name,
        filterName: name.toLowerCase(),
        img: String(gem.img ?? "").trim(),
        name,
        quantityLabel: quantity > 1 ? `×${quantity}` : "",
        titleText: name,
        units: 1,
        uuid: gem.uuid
      };
    });

    const picked = await ScMoreActivitiesGemPickerApp.pick({
      title: Constants.localize(`${I18N}.App.Title`, "Choose Gems to Reset"),
      subtitle: Constants.formatCount(`${I18N}.App.Subtitle`, { actor: actor.name, count: entries.length })
        ?? `${actor.name} has ${entries.length} gems with a permanent choice. Choose which ones to reset.`,
      confirmLabel: Constants.localize(`${I18N}.App.Confirm`, "Reset"),
      confirmIcon: "fa-solid fa-rotate-left",
      multiple: true,
      limit: null,
      selected: [],
      selectionLabel: (selected) => Constants.formatCount(`${I18N}.App.Selected`, { count: selected }) ?? `${selected} selected`,
      gems: entries
    });

    return (Array.isArray(picked) ? picked : [])
      .map(({ uuid }) => gems.find((gem) => gem.uuid === uuid))
      .filter(Boolean);
  }
}
