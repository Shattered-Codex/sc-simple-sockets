import { Constants } from "../Constants.js";
import { ItemResolver } from "../ItemResolver.js";
import { getSlotConfig } from "../helpers/socketSlotConfig.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import {
  controlledRefs,
  drawKeys,
  eligibility,
  projectPermanent,
  refKey,
  refName,
  wholePool
} from "../../domain/gems/events/gemEventGrants.js";
import { escapeHtml, isInstanceHiddenFor, renderText } from "../../domain/gems/events/gemEventText.js";
import { GemEventChatService } from "./GemEventChatService.js";
import { GemEventPromptService } from "./GemEventPromptService.js";
import { runtimeLabel } from "./gemEventRuntimeText.js";

/**
 * Turns a gem's automations into a plan for one socket operation, before
 * any write (architecture.md §4, §13, §15, §16; architecture-cr6.md §4.1,
 * §15.6, §16.4). Planning may ask the owner to pick, or draw, the grant; the
 * socket workflow then writes what the plan says in its own writes, verifies
 * that the expected grants exist and, once the operation succeeded, runs
 * exactly the Inserted automations the plan fired (GemAutomationRunner).
 */
export class GemEventPlanner {
  static REASON_CANCELLED = "gem-event-cancelled";
  static REASON_TIMEOUT = "gem-event-timeout";
  static REASON_INVALID_CHOICE = "gem-event-invalid-choice";
  static REASON_CHOICE_NOT_ALLOWED = "gem-event-choice-not-allowed";
  static REASON_GRANT_NOT_APPLIED = "grant-not-applied";
  static REASON_CHANGED = "gem-event-changed";

  /** Whether removing the gem in `slot` involves gem events (its own events or a permanent decision). */
  static concernsRemoval(slot) {
    // O(1): every socketing of a gem with events leaves a state in its slot
    // (planInsertion); a slot without one holds a gem without events, and
    // its snapshot is never decoded for this (§17.5).
    if (!slot?._gemEvents) return false;
    const source = GemEventPlanner.#slotSource(slot);
    return GemEventSchema.hasConsequences(GemEventSchema.read(source)) || Boolean(GemEventSchema.readFixed(source));
  }

  /**
   * Whether inserting `gemItem` into `slot` involves gem events at all. A
   * decided gem always does, even without consequences (§16.3): it must
   * never take the path that transfers everything.
   */
  static concernsInsertion(gemItem, slot) {
    const evented = GemEventSchema.hasEventFlags(gemItem)
      && (GemEventSchema.hasConsequences(GemEventSchema.read(gemItem)) || Boolean(GemEventSchema.readFixed(gemItem)));
    return evented || GemEventPlanner.concernsRemoval(slot);
  }

  /**
   * Plans inserting `gemItem` into `slotIndex`, replacing `slot`'s gem if any.
   * `choicesUser`: who gave `options.gemEventChoices`. Only internal callers
   * that know it from Foundry (the query sender) pass it; otherwise this user.
   * The plan records `plannedFired`, the Inserted automations that hold now
   * (the base of a prepared choice), and `run`, those that run after the
   * commit; the queue refuses the insertion when they no longer hold.
   * @returns {Promise<{ plan: object } | { reason: string, notice: string|null }>}
   *   `reason` when the insertion must not happen (the pick was cancelled, or
   *   an answer given in advance is not valid); `notice` is the toast to show.
   */
  static async planInsertion(request) {
    const result = await GemEventPlanner.#planInsertion(request);
    if (result?.plan) GemEventPlanner.#markPendingTemporary(result.plan, request.gemItem);
    return result;
  }

  /**
   * An Inserted automation that runs a temporary grant until a rest picks it
   * after the insertion: the slot's state records it as pending until that
   * pick is written or dropped, so every client's index finds the actor.
   */
  static #markPendingTemporary(plan, gemItem) {
    if (!plan.state || !plan.run?.length) return;
    const pending = GemEventSchema.read(gemItem).automations
      .filter((automation) => automation.event === GemEventSchema.EVENT_INSERTED && plan.run.includes(automation.id))
      .flatMap((automation) => automation.consequences
        .filter((consequence) => consequence.type === GemEventSchema.TYPE_TEMP_GRANT
          && (consequence.duration?.type === "untilShortRest" || consequence.duration?.type === "untilLongRest"))
        .map((consequence) => ({ automationId: automation.id, type: consequence.duration.type })));
    if (pending.length) plan.state.pendingTemporary = pending;
  }

  static async #planInsertion({ hostItem, slotIndex, slot, gemItem, options = {}, choicesUser = null }) {
    const replacing = Boolean(slot?.gem || slot?._gemData);
    const config = GemEventSchema.read(gemItem);
    const fixed = GemEventSchema.readFixed(gemItem);
    const marker = GemEventSchema.automationMarker(config);
    const problems = GemEventSchema.validateNormalized(config, gemItem);
    const fired = GemEventPlanner.#fired(config, problems, hostItem, GemEventSchema.EVENT_INSERTED);
    const plan = {
      gemUuid: gemItem.uuid,
      // The gem's automations and decision as planned: an edit while the pick was open discards the plan.
      gemFingerprint: GemEventSchema.fingerprint(gemItem),
      slotIndex,
      replacedInstanceId: replacing ? (slot?._gemInstanceId ?? null) : null,
      state: null,
      marker: marker.length ? marker : null,
      effects: null,
      activities: null,
      projection: null,
      expected: [],
      plannedFired: fired,
      run: fired,
      // Set in the host's queue: the replaced gem's extraction, and the new instance once written.
      extraction: null,
      gemInstanceId: null,
      messages: [],
      notices: []
    };

    // Pool documents are granted only by a consequence, never transferred on their own (§13.2, CR-6 §15.6).
    const controlled = controlledRefs(config, fixed);
    if (controlled.effects.size || controlled.activities.size) {
      plan.effects = { controlledEffectIds: [...controlled.effects], appliedEffectIds: [] };
      plan.activities = { controlled: [...controlled.activities], granted: [] };
    }

    // An enabled Inserted automation with errors is skipped: the GM is told.
    const skipped = config.automations.some((automation) => automation.event === GemEventSchema.EVENT_INSERTED
      && automation.enabled && automation.consequences.length
      && GemEventSchema.automationErrors(problems, automation.id).length > 0);
    if (skipped) GemEventPlanner.#notify(plan, "Toast.Skipped", gemItem, hostItem);

    const grantAutomation = GemEventSchema.grantAutomation(config);
    const grant = GemEventSchema.grantConsequence(config);
    if (!grantAutomation && !fixed) {
      // The slot's state marks a gem with automations (concernsRemoval reads it
      // in O(1)); grants made while it is socketed are also recorded in it.
      if (GemEventSchema.hasConsequences(config)) plan.state = { inserted: { outcome: GemEventSchema.OUTCOME_RAN } };
      return { plan };
    }

    // A decided gem follows its decision whatever its automation says now
    // (§15.1): its record is granted on every socketing, even with the
    // automation turned off or its condition false. Those only stop new
    // picks and the automation's other consequences.
    const outcome = GemEventPlanner.#grantOutcome(grantAutomation, fired, problems, hostItem, { fixed: Boolean(fixed) });
    plan.state = { inserted: { outcome } };
    if (fixed) {
      GemEventPlanner.#applyGrant(plan, GemEventPlanner.#fixedGrant(fixed, grant, gemItem, hostItem), grantAutomation);
    }
    if (fixed || !grant || outcome !== GemEventSchema.OUTCOME_RAN) {
      return { plan };
    }

    const picked = await GemEventPlanner.#pick({ hostItem, slotIndex, slot, gemItem, step: grant, replacing, options, choicesUser });
    if (picked.reason) return picked;
    if (picked.unavailable) {
      plan.state.inserted.outcome = GemEventSchema.OUTCOME_SKIPPED_UNAVAILABLE;
      // Nothing of that automation runs: the same as before CR-6, when the Inserted event stopped.
      plan.run = fired.filter((id) => id !== grantAutomation.id);
      GemEventPlanner.#notify(plan, "Toast.Unavailable", gemItem, hostItem);
      return { plan };
    }
    GemEventPlanner.#applyGrant(plan, picked.grant, grantAutomation);
    if (picked.grant.permanent) {
      plan.projection = {
        stepId: grant.id,
        pool: grant.options.map((option) => option.ref),
        granted: picked.grant.refs,
        names: picked.grant.names,
        mode: picked.grant.mode,
        userId: picked.grant.userId
      };
    }
    return { plan };
  }

  /**
   * The Inserted automations that run for `gemItem` on `hostItem` now:
   * enabled, with consequences, without errors and with their condition
   * true. Ids, in list order (§15.6).
   */
  static firedInsertions(gemItem, hostItem) {
    const config = GemEventSchema.read(gemItem);
    return GemEventPlanner.#fired(config, GemEventSchema.validateNormalized(config, gemItem), hostItem, GemEventSchema.EVENT_INSERTED);
  }

  /**
   * Whether `gemItem`'s automations and permanent record are still the ones
   * `plan` was made from, and the same Inserted automations fire on
   * `hostItem` as when it was planned (§16.4): checked in the host's queue
   * before the gem is consumed; only planned insertions pay for it.
   */
  static planStillHolds(plan, gemItem, hostItem) {
    if (plan?.gemFingerprint !== GemEventSchema.fingerprint(gemItem)) return false;
    const fired = GemEventPlanner.firedInsertions(gemItem, hostItem);
    const planned = plan.plannedFired ?? [];
    return fired.length === planned.length && fired.every((id, index) => id === planned[index]);
  }

  /**
   * What the extraction of the gem in `slot` runs once it is committed, read
   * from the slot as it is before the removal (its snapshot): the Extracted
   * automations that hold now. Null when there is nothing (O(1) for a gem
   * without events). Its inline effects on the host item leave with the
   * gem's copies, in the removal itself. No prompts.
   */
  static planExtraction({ hostItem, slot }) {
    // O(1) for a gem without events: no slot state (see concernsRemoval).
    if (!slot?._gemEvents) return null;
    const source = GemEventPlanner.#slotSource(slot);
    if (!source) return null;
    const config = GemEventSchema.read(source);
    const fired = GemEventPlanner.#fired(config, GemEventSchema.validateNormalized(config, source), hostItem, GemEventSchema.EVENT_EXTRACTED);
    if (!fired.length) return null;
    return {
      hostItem,
      slot,
      source,
      gemInstanceId: slot._gemInstanceId ?? null,
      fired
    };
  }

  /**
   * Renders planned messages against the slot as it is when the operation
   * writes, inside the host's queue: a slot hidden or a host left
   * unidentified while a choice was open is honored. Messages already
   * rendered (notices to the GMs) pass through.
   */
  static renderMessages(messages, { hostItem, slot }) {
    return (Array.isArray(messages) ? messages : []).map((message) => (
      message?.step
        ? GemEventPlanner.#message(message.step, {
          hostItem,
          hidden: Boolean(getSlotConfig(slot).hidden),
          snapshot: message.fromSlot ? slot?._gemData : null,
          gemSource: message.gemSource,
          granted: message.granted,
          flavor: message.flavor,
          extra: message.extra
        })
        : message
    ));
  }

  /**
   * The slot's copy of a gem decided for good (§16.2): the pool documents not
   * granted leave its data for the decision's reserve, and the decision is
   * recorded in its flags. Takes and returns a compact snapshot; `gemUuid`
   * is the UUID of the gem the snapshot was taken from, when known.
   */
  static projectSnapshot(snapshot, projection, { gemUuid = null } = {}) {
    const source = ItemResolver.expandSnapshot(snapshot);
    if (!source || !projection) return snapshot;
    const { source: projected, reserve } = projectPermanent(source, projection.pool, projection.granted, { gemUuid });
    projected.flags ??= {};
    projected.flags[Constants.MODULE_ID] ??= {};
    projected.flags[Constants.MODULE_ID][GemEventSchema.FIXED_FLAG] = {
      stepId: projection.stepId,
      pool: projection.pool,
      granted: projection.granted,
      names: projection.names,
      mode: projection.mode,
      userId: projection.userId ?? null,
      at: Date.now(),
      reserve
    };
    return ItemResolver.compactSnapshot(projected);
  }

  /**
   * Records `grant` in the plan: its refs are the only pool documents that
   * reach the host, and what it granted is its automation's "Last".
   */
  static #applyGrant(plan, grant, automation) {
    plan.state.inserted.grant = grant;
    if (automation && grant.names.length) {
      plan.state.last = { [automation.id]: { result: "granted", names: grant.names, at: Date.now() } };
    }
    plan.effects ??= { controlledEffectIds: [], appliedEffectIds: [] };
    plan.activities ??= { controlled: [], granted: [] };
    plan.effects.appliedEffectIds = grant.refs.filter((ref) => ref.type === "effect").map((ref) => ref.id);
    plan.activities.granted = grant.refs.filter((ref) => ref.type === "activity").map((ref) => ref.id);
    plan.expected = grant.refs;
  }

  /** Ids of the automations of `event` that run now, in list order. */
  static #fired(config, problems, hostItem, event) {
    return config.automations
      .filter((automation) => automation.event === event && automation.enabled && automation.consequences.length
        && !GemEventSchema.automationErrors(problems, automation.id).length
        && GemEventPlanner.conditionHolds(automation, hostItem))
      .map((automation) => automation.id);
  }

  /**
   * The grant automation's outcome. A decided gem only checks whether its
   * automation runs, not whether its edited consequences are valid.
   */
  static #grantOutcome(automation, fired, problems, hostItem, { fixed }) {
    if (!automation) return GemEventSchema.OUTCOME_RAN;
    if (!automation.enabled) return GemEventSchema.OUTCOME_SKIPPED_DISABLED;
    if (!fixed && GemEventSchema.automationErrors(problems, automation.id).length) return GemEventSchema.OUTCOME_SKIPPED_INVALID;
    if (!GemEventPlanner.conditionHolds(automation, hostItem)) return GemEventSchema.OUTCOME_SKIPPED_CONDITION;
    return fixed || fired.includes(automation.id) ? GemEventSchema.OUTCOME_RAN : GemEventSchema.OUTCOME_SKIPPED_INVALID;
  }

  /** Whether an automation's declarative condition holds for `hostItem` (no condition: yes). */
  static conditionHolds(automation, hostItem) {
    if (!automation.condition) return true;
    if (automation.condition.type === GemEventSchema.CONDITION_HOST_EQUIPPED) {
      return hostItem?.system?.equipped === true;
    }
    return false;
  }

  /**
   * A permanent decision on a new host: granted refs that can take effect
   * here are expected; the others are shown as unavailable here, without a
   * new pick and without rewriting the decision (§16.3).
   */
  static #fixedGrant(fixed, grant, gemItem, hostItem) {
    const optionFor = (ref) => grant?.options.find((option) => refKey(option.ref) === refKey(ref)) ?? null;
    const checked = eligibility(gemItem, hostItem, {
      options: fixed.granted.map((ref) => ({ id: optionFor(ref)?.id ?? refKey(ref), ref, label: optionFor(ref)?.label ?? "" }))
    });
    const available = checked.filter((entry) => entry.eligible);
    return {
      stepId: fixed.stepId,
      keys: available.map((entry) => entry.key),
      refs: available.map((entry) => entry.ref),
      names: available.map((entry) => refName(gemItem, entry.ref, entry.label)),
      mode: fixed.mode,
      userId: fixed.userId,
      rolled: fixed.mode === GemEventSchema.MODE_RANDOM && !wholePool(fixed),
      permanent: true,
      unavailable: checked
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => !entry.eligible)
        .map(({ entry, index }) => ({
          name: fixed.names[index] || refName(gemItem, entry.ref, entry.label) || entry.ref.id,
          reason: entry.reason
        }))
    };
  }

  /**
   * A new pick for the Inserted grant: all options when N covers them, a
   * draw (never replaced by an answer given in advance), an answer given in
   * advance, or the owner's prompt. N is kept: with
   * fewer than N options able to take effect here, nothing is granted.
   */
  static async #pick({ hostItem, slotIndex, slot, gemItem, step, replacing, options, choicesUser }) {
    const checked = eligibility(gemItem, hostItem, step);
    const eligible = checked.filter((entry) => entry.eligible);
    if (eligible.length < step.count) {
      return { unavailable: true };
    }

    let keys;
    let userId = null;
    let rolled = false;
    const advance = options?.gemEventChoices?.[GemEventSchema.EVENT_INSERTED];
    if (step.count === step.options.length) {
      keys = eligible.map((entry) => entry.key);
    } else if (step.mode === GemEventSchema.MODE_RANDOM) {
      // A draw is the executor's: an answer given in advance never replaces it.
      keys = drawKeys(eligible.map((entry) => entry.key), step.count);
      rolled = true;
    } else if (advance !== undefined && advance !== null) {
      // An answer given in advance is the caller's own: only a GM or an owner may give one.
      const caller = choicesUser ?? game.user;
      if (!GemEventPromptService.canRequest(hostItem, caller)) {
        return { reason: GemEventPlanner.REASON_CHOICE_NOT_ALLOWED, notice: runtimeLabel("Refusal.ChoiceNotAllowed") };
      }
      const given = Array.isArray(advance) ? advance : [advance];
      const allowed = new Set(eligible.map((entry) => entry.key));
      if (given.length !== step.count || new Set(given).size !== given.length || !given.every((key) => allowed.has(key))) {
        return { reason: GemEventPlanner.REASON_INVALID_CHOICE, notice: null };
      }
      keys = given;
      userId = caller?.id ?? null;
    } else {
      const gemName = GemEventPlanner.#localGemName(gemItem);
      const answer = await GemEventPromptService.requestSelection({
        hostItem,
        slotIndex,
        gemRef: { uuid: gemItem.uuid },
        event: GemEventSchema.EVENT_INSERTED,
        step,
        count: step.count,
        unavailable: Object.fromEntries(checked.filter((entry) => !entry.eligible).map((entry) => [entry.key, entry.reason])),
        replacing,
        gemName
      });
      if (answer.status !== "answered") {
        return GemEventPlanner.#cancelled(answer, { hostItem, slot, gemItem, gemName, replacing });
      }
      keys = answer.keys;
      userId = answer.userId;
    }

    const chosen = keys.map((key) => checked.find((entry) => entry.key === key));
    return {
      grant: {
        stepId: step.id,
        keys,
        refs: chosen.map((entry) => entry.ref),
        names: chosen.map((entry) => refName(gemItem, entry.ref, entry.label)),
        mode: step.mode,
        userId,
        rolled,
        permanent: step.permanence === GemEventSchema.PERMANENCE_PERMANENT,
        unavailable: []
      }
    };
  }

  static #cancelled(answer, { hostItem, slot, gemItem, gemName, replacing }) {
    const actor = gemItem?.actor?.name ?? hostItem?.actor?.name ?? "";
    let notice;
    if (answer.status === "timeout") {
      notice = runtimeLabel("Toast.Timeout", { user: answer.user?.name ?? "", gem: gemName, actor });
    } else if (replacing) {
      const kept = isInstanceHiddenFor(hostItem, slot, game.user)
        ? GemConcealmentService.placeholderName()
        : (ItemResolver.getSlotGemMeta(slot).name ?? "");
      notice = runtimeLabel("Toast.CancelledReplace", { gem: kept });
    } else {
      notice = runtimeLabel("Toast.Cancelled", { gem: gemName, actor });
    }
    return {
      reason: answer.status === "timeout" ? GemEventPlanner.REASON_TIMEOUT : GemEventPlanner.REASON_CANCELLED,
      notice
    };
  }

  /** A toast to the inserter and, from a player, a whisper to the GMs who fix the automations. */
  static #notify(plan, key, gemItem, hostItem) {
    const notice = runtimeLabel(key, {
      gem: GemEventPlanner.#gemName(gemItem, hostItem, null, { gmOnly: false }),
      item: GemEventPlanner.#hostName(hostItem, { gmOnly: false })
    });
    plan.notices.push(notice);
    if (!game.user?.isGM) {
      plan.messages.push({ content: escapeHtml(notice), flavor: runtimeLabel("Chat.Inserted"), whisper: true, actor: hostItem?.actor ?? null });
    }
  }

  /**
   * A rendered `message` consequence. In a hidden slot it goes to the GMs
   * only; "owner" goes to the GMs and the actor's owners; in a message
   * players see, the gem and what it granted are named as they see them
   * (§5.2, §15.4). `extra`: the automation's own tokens, already worded
   * (`{amount}`, `{duration}`).
   */
  static #message(step, { hostItem, hidden, snapshot, gemSource, granted, flavor, extra = null }) {
    const gmOnly = hidden || (step.visibility !== GemEventSchema.VISIBILITY_EVERYONE && step.visibility !== GemEventSchema.VISIBILITY_OWNER);
    const owners = !gmOnly && step.visibility === GemEventSchema.VISIBILITY_OWNER;
    const masked = !gmOnly && GemEventPlanner.#masked(gemSource, hostItem, snapshot);
    const values = {
      gem: masked ? GemConcealmentService.placeholderName() : GemEventPlanner.#gemName(gemSource, hostItem, snapshot, { gmOnly: true }),
      item: GemEventPlanner.#hostName(hostItem, { gmOnly }),
      actor: hostItem?.actor?.name ?? "",
      granted: (granted ?? []).map((name) => (masked ? runtimeLabel("Granted.Hidden") : name)).join(", "),
      ...(extra && typeof extra === "object" ? extra : {})
    };
    return {
      content: renderText(step.value ?? step.text, values),
      flavor,
      whisper: gmOnly || owners,
      ...(owners ? { recipients: GemEventChatService.ownerIds(hostItem?.actor ?? null) } : {}),
      actor: hostItem?.actor ?? null
    };
  }

  /** Whether players see this gem masked: concealment on and the host or the gem unidentified. */
  static #masked(gemSource, hostItem, snapshot) {
    return GemConcealmentService.isEnabled() && (
      GemConcealmentService.isUnidentified(hostItem)
      || GemConcealmentService.isUnidentified(gemSource)
      || GemConcealmentService.isSnapshotUnidentified(snapshot)
    );
  }

  /** The gem's name for a message: real for the GMs, masked for everyone when the sheet masks it. */
  static #gemName(gemSource, hostItem, snapshot, { gmOnly }) {
    const real = ItemResolver.getSourceMeta(gemSource).name ?? gemSource?.name ?? "";
    if (gmOnly) return real;
    return GemEventPlanner.#masked(gemSource, hostItem, snapshot) ? GemConcealmentService.placeholderName() : real;
  }

  static #hostName(hostItem, { gmOnly }) {
    const real = hostItem?._source?.name ?? hostItem?.name ?? "";
    if (gmOnly || hostItem?.system?.identified !== false) return real;
    return hostItem?.system?.unidentified?.name || hostItem?.name || real;
  }

  /** The gem's name as this user sees it, for toasts on this client. */
  static #localGemName(gemItem) {
    return GemConcealmentService.isGemConcealed(gemItem, game.user)
      ? GemConcealmentService.placeholderName()
      : (ItemResolver.getSourceMeta(gemItem).name ?? gemItem?.name ?? "");
  }

  static #slotSource(slot) {
    return slot?._gemData ? ItemResolver.expandSnapshot(slot._gemData) : null;
  }
}
