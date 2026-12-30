import { Constants } from "../Constants.js";
import { ScResourcesBridge } from "../integrations/sc-resources/ScResourcesBridge.js";
import { GemEventChain } from "../support/GemEventChain.js";
import { GemEventCatalog } from "../../domain/gems/events/GemEventCatalog.js";
import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { consequenceKey } from "../../domain/gems/events/gemEventKeys.js";
import { GemActivityConsequence } from "./GemActivityConsequence.js";
import { GemEventChatService } from "./GemEventChatService.js";
import { GemEventScriptTrust } from "./GemEventScriptTrust.js";
import { GemInlineEffectService } from "./GemInlineEffectService.js";
import { GemInlineMacro } from "./GemInlineMacro.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";

/** Skip reasons → `SCSockets.GemEventRuntime.Skipped.*`. */
const SKIP_LABELS = Object.freeze({
  "no-actor": "noActor",
  "needs-sc-resources": "needsScResources",
  "sc-resources-api-missing": "scResourcesApiMissing",
  "script-unapproved": "scriptBlocked",
  "script-disabled": "scriptBlocked",
  "macro-not-gm": "macroNotGm",
  "macro-not-on-hp": "macroNotOnHp",
  "activity-not-found": "activityNotFound",
  "gem-gone": "gemGone",
  "effect-gem-on-extracted": "effectGemOnExtracted",
  "effect-gem-type": "effectGemType",
  "effect-gem-levels": "effectGemLevels",
  formula: "formula"
});
/** Expected in play, not a configuration to fix: logged only (architecture-cr6.md §15.7). */
const QUIET = new Set(["gem-gone", "activity-not-found", "cooldown", "resource-no-max"]);

/**
 * Runs one consequence of a gem automation that is not a grant
 * (architecture-cr6.md §4.2), ported from SC Resources' ConsequenceRunner:
 * a message, a condition or an effect, an activity, an SC Resources event or
 * resource change, a macro, or damage. What it cannot do is skipped with a
 * log, and a toast to the GM when the configuration needs attention; it
 * never throws for an expected failure.
 *
 * `context`: `{ actor, hostItem, gemInstanceId, automation, event, amount,
 * depth, occurrence, gemName, flavor, extracted, renderMessage(consequence) }`.
 */
export class GemConsequenceRunner {
  /** @returns {Promise<{ ok: boolean, skipped?: string }>} */
  static async run(consequence, context) {
    const outcome = await GemConsequenceRunner.#run(consequence, context);
    if (outcome?.skipped) {
      GemConsequenceRunner.#report(consequence, outcome.skipped, context);
    } else if (outcome?.ok === false) {
      // A normal refusal (SC Resources found no such resource, a hook kept an effect): logged, no toast.
      GemConsequenceRunner.#refused(consequence, outcome, context);
    }
    return outcome ?? { ok: true };
  }

  /** The data a formula reads: the actor's, with `@event.amount` (and SC Resources' `@scEvent.amount`). */
  static rollData(actor, amount) {
    const event = { amount: Number.isFinite(Number(amount)) ? Number(amount) : 0 };
    return { ...(actor?.getRollData?.() ?? {}), event, scEvent: event };
  }

  /** A formula's whole result: a plain number as it is, anything else rolled; null when it is not a number. */
  static async amount(formula, rollData) {
    const source = String(formula ?? "").trim();
    const numeric = Number(source);
    if (source !== "" && Number.isFinite(numeric)) return Math.floor(numeric);
    const roll = await GemConsequenceRunner.roll(source, rollData);
    return roll ? Math.floor(Number(roll.total)) : null;
  }

  /** An evaluated roll with a finite total, or null. */
  static async roll(formula, data) {
    const source = String(formula ?? "").trim();
    if (!source || typeof globalThis.Roll !== "function") return null;
    try {
      const roll = new Roll(source, data);
      await roll.evaluate();
      return Number.isFinite(Number(roll.total)) ? roll : null;
    } catch {
      return null;
    }
  }

  static async #run(consequence, context) {
    const { actor, depth = 1 } = context;
    if (consequence.type === GemConsequenceModel.MESSAGE) {
      const message = context.renderMessage?.(consequence);
      if (message) await GemEventChatService.post([message]);
      return { ok: Boolean(message) };
    }
    if (!actor && GemConsequenceRunner.#needsActor(consequence)) return { ok: false, skipped: "no-actor" };
    switch (consequence.type) {
      case GemConsequenceModel.STATUS:
        return GemInlineEffectService.setStatus(actor, consequence.value, true);
      case GemConsequenceModel.REMOVE_STATUS:
        return GemInlineEffectService.setStatus(actor, consequence.value, false);
      case GemConsequenceModel.EFFECT:
        // Defence against data edited outside the editor: an extracted gem has no socket to hold it.
        if (consequence.target === GemConsequenceModel.TARGET_GEM && context.extracted) return { ok: false, skipped: "effect-gem-on-extracted" };
        if (consequence.target === GemConsequenceModel.TARGET_GEM) {
          const reason = GemConsequenceModel.gemTargetReason(consequence.effect);
          if (reason) return { ok: false, skipped: reason === "levels" ? "effect-gem-levels" : "effect-gem-type" };
        }
        return GemInlineEffectService.apply(consequence, {
          actor,
          hostItem: context.hostItem,
          gemInstanceId: context.gemInstanceId,
          automationId: context.automation.id,
          depth
        });
      case GemConsequenceModel.REMOVE_EFFECT:
        return GemInlineEffectService.remove(actor, consequence, { hostItem: context.hostItem, gemInstanceId: context.gemInstanceId, depth });
      case GemConsequenceModel.ACTIVITY:
        // As in SC Resources, a chain of consequences never uses activities.
        if (depth > 1) return { ok: false, skipped: "activity-depth" };
        return GemActivityConsequence.use(actor, consequence, { hostItem: context.hostItem, gemInstanceId: context.gemInstanceId, depth });
      case GemConsequenceModel.EVENT:
        return ScResourcesBridge.emit(consequence.value, actor, context.amount === null || context.amount === undefined ? {} : { amount: context.amount }, {
          eventKey: GemConsequenceRunner.#key(consequence, context),
          depth
        });
      case GemConsequenceModel.MACRO:
        return GemConsequenceRunner.#macro(consequence, context);
      case GemConsequenceModel.DAMAGE:
        return GemConsequenceRunner.#damage(consequence, context);
      case GemConsequenceModel.RESOURCE: {
        const requireMax = consequence.requireMax === true;
        const skipped = requireMax ? ScResourcesBridge.maximumSkipReason(actor, consequence.resourceId) : null;
        if (skipped) return { ok: false, skipped };
        const amount = await GemConsequenceRunner.amount(consequence.value, GemConsequenceRunner.rollData(actor, context.amount));
        if (amount === null) return { ok: false, skipped: "formula" };
        return ScResourcesBridge.changeResource(actor, {
          resourceId: consequence.resourceId,
          operation: consequence.operation,
          amount,
          operationId: GemConsequenceRunner.#key(consequence, context),
          depth,
          requireMax
        });
      }
      default:
        return { ok: false, skipped: "unknown" };
    }
  }

  /**
   * Whether a consequence acts on the actor. An effect on the gem lives on the
   * host item, and removing this gem's own effects reaches the host item too:
   * both work for a host that is not on an actor.
   */
  static #needsActor(consequence) {
    if (consequence.type === GemConsequenceModel.EFFECT) return consequence.target === GemConsequenceModel.TARGET_ACTOR;
    if (consequence.type === GemConsequenceModel.REMOVE_EFFECT) return Boolean(consequence.value);
    return GemConsequenceModel.ACTOR_TYPES.includes(consequence.type);
  }

  /** A macro by UUID runs only when a GM wrote it; one of its own only as the world's script mode allows (GemEventScriptTrust). */
  static async #macro(consequence, context) {
    // Not run on hit point events in this release (§17).
    if (GemEventCatalog.isHitPoints(context.event)) return { ok: false, skipped: "macro-not-on-hp" };
    const { actor } = context;
    const scope = {
      actor,
      token: actor.getActiveTokens?.()?.[0] ?? null,
      gemEvent: { gem: context.gemName ?? "", item: context.hostItem?.name ?? "", event: context.event, amount: context.amount ?? null }
    };
    if (consequence.script) {
      const blocked = GemEventScriptTrust.blocked(consequence.script);
      if (blocked) return { ok: false, skipped: blocked };
      await GemInlineMacro.execute(consequence.script, scope);
      return { ok: true };
    }
    let macro = null;
    try {
      macro = await globalThis.fromUuid?.(consequence.value) ?? null;
    } catch {
      macro = null;
    }
    // Automations may run on a GM's client: only a GM's macro runs there.
    if (macro?.documentName !== "Macro" || macro.author?.isGM !== true || typeof macro.execute !== "function") {
      return { ok: false, skipped: "macro-not-gm" };
    }
    await macro.execute(scope);
    return { ok: true };
  }

  /**
   * Rolls and applies damage, healing or temporary hit points (dnd5e
   * `applyDamage`). dnd5e updates the actor without our options: that one
   * update is announced, so the hit point source neither fires this actor's
   * hit point automations again nor lets SC Resources take it for a root
   * change (§15.1).
   */
  static async #damage(consequence, context) {
    const { actor } = context;
    if (typeof actor.applyDamage !== "function") return { ok: false, skipped: "unknown" };
    const kind = GemEventSchema.damageTypes().find((entry) => entry.id === consequence.damageType);
    if (!kind) return { ok: false, skipped: "unknown" };
    const roll = await GemConsequenceRunner.roll(consequence.value, GemConsequenceRunner.rollData(actor, context.amount));
    if (!roll) return { ok: false, skipped: "formula" };
    // Posted as a plain roll: a dnd5e damage roll would offer the GM its tray, and the damage twice.
    if (consequence.chat !== false && typeof roll.toMessage === "function") {
      const ChatMessageClass = globalThis.ChatMessage?.implementation ?? globalThis.ChatMessage;
      await roll.toMessage({ speaker: ChatMessageClass?.getSpeaker?.({ actor }), flavor: context.flavor ?? "" });
    }
    const value = Math.max(0, Number(roll.total) || 0);
    if (value > 0) {
      await GemEventChain.during(actor, context.depth ?? 1, { count: 1 }, () => actor.applyDamage([{ value, type: kind.id }], {}));
    }
    return { ok: true };
  }

  static #key(consequence, context) {
    return consequenceKey({
      occurrence: context.occurrence,
      hostUuid: context.hostItem?.uuid ?? "",
      gemInstanceId: context.gemInstanceId,
      automationId: context.automation.id,
      consequenceId: consequence.id
    });
  }

  static #refused(consequence, outcome, context) {
    const target = consequence.resourceId || consequence.value || consequence.id;
    const reason = outcome.result?.reason ?? outcome.reason ?? "unknown";
    console.warn(`[${Constants.MODULE_ID}] gem consequence ${consequence.type} ${target} was not applied: ${reason}`, {
      gemInstanceId: context.gemInstanceId,
      automationId: context.automation?.id,
      consequenceId: consequence.id
    });
  }

  static #report(consequence, reason, context) {
    console.warn(`[${Constants.MODULE_ID}] gem consequence skipped (${reason})`, {
      gemInstanceId: context.gemInstanceId,
      automationId: context.automation?.id,
      consequenceId: consequence.id,
      type: consequence.type
    });
    if (QUIET.has(reason) || !globalThis.game?.user?.isGM) return;
    ui.notifications?.warn?.(runtimeLabel("Toast.ConsequenceSkipped", {
      gem: context.gemName ?? "",
      event: runtimeLabel(`Catalog.${context.event}`),
      reason: runtimeLabel(`Skipped.${SKIP_LABELS[reason] ?? "unknown"}`)
    }));
  }
}
