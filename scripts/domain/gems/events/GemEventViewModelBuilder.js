import { Constants } from "../../../core/Constants.js";
import { SocketStore } from "../../../core/SocketStore.js";
import { ScResourcesBridge } from "../../../core/integrations/sc-resources/ScResourcesBridge.js";
import { GemEventScriptTrust } from "../../../core/services/GemEventScriptTrust.js";
import { Compatibility } from "../../../core/support/Compatibility.js";
import { ModuleSettings } from "../../../core/settings/ModuleSettings.js";
import { durationText, runtimeLabel } from "../../../core/services/gemEventRuntimeText.js";
import { GemConcealmentService } from "../GemConcealmentService.js";
import { GemEventCatalog } from "./GemEventCatalog.js";
import { GemConsequenceModel } from "./GemConsequenceModel.js";
import { GemEventSchema } from "./GemEventSchema.js";
import { refName, wholePool } from "./gemEventGrants.js";
import { isInstanceHiddenFor } from "./gemEventText.js";

/**
 * The view model of a gem's Events pane (architecture-cr6.md §11, §15.7):
 * what the UI renders, already written for the person looking.
 *
 * `{ mode, canEdit, automations, catalog, instance, ... }`. A GM edits a gem
 * (`canEdit`); a GM on a socketed copy, or a player when the world setting
 * allows it and the gem is not hidden from them, sees it read-only;
 * otherwise the pane is hidden. A player never sees problems, scripts,
 * automations that do not run, or GM-only messages.
 */
export class GemEventViewModelBuilder {
  static HIDDEN = Object.freeze({ mode: "hidden" });

  /**
   * @param {object} request
   * @param {Item} request.item  The gem, or a socketed copy (built from its slot).
   * @param {User} [request.user]
   * @param {{ hostItem, slotIndex, gemInstanceId }|null} [request.socketSource]
   */
  static build({ item, user = globalThis.game?.user, socketSource = item?.[Constants.PROP_SOCKET_SOURCE] ?? null } = {}) {
    if (!item) return GemEventViewModelBuilder.HIDDEN;
    const isGM = Boolean(user?.isGM);
    const socketed = GemEventViewModelBuilder.#socketed(socketSource);
    if (!isGM) {
      if (ModuleSettings.getGemEventsPlayerVisibility() !== ModuleSettings.GEM_EVENTS_PLAYER_READONLY) {
        return GemEventViewModelBuilder.HIDDEN;
      }
      const hidden = socketed
        ? isInstanceHiddenFor(socketed.hostItem, socketed.slot, user)
        : GemConcealmentService.isGemConcealed(item, user);
      if (hidden) return GemEventViewModelBuilder.HIDDEN;
    }

    const caps = ScResourcesBridge.capabilities();
    const config = GemEventSchema.read(item);
    const problems = GemEventSchema.validateNormalized(config, item, { caps, scriptState: GemEventScriptTrust.state });
    const errors = GemEventSchema.errors(problems);
    const fixed = GemEventSchema.readFixed(item);
    const state = socketed ? GemEventSchema.normalizeInstanceState(socketed.slot?._gemEvents) : null;
    const view = {
      item,
      config,
      user,
      isGM,
      reader: !isGM,
      socketed: Boolean(socketed),
      fixed,
      state,
      caps,
      // Each list the rows and the catalog name things from, read once for this build.
      lists: GemEventViewModelBuilder.#lists(item, config, caps),
      grant: state?.inserted?.grant ?? null,
      source: item?._source ?? item?.toObject?.() ?? item
    };
    const automations = config.automations
      .filter((automation) => !view.reader || (automation.enabled && !GemEventSchema.automationErrors(problems, automation.id).length))
      .map((automation) => GemEventViewModelBuilder.#automation(automation, problems, view));
    return {
      mode: isGM ? "edit" : "readonly",
      canEdit: isGM && !view.socketed,
      isSocketedCopy: view.socketed,
      hasConsequences: GemEventSchema.hasConsequences(config),
      problemCount: view.reader ? 0 : errors.length,
      warningCount: view.reader ? 0 : problems.length - errors.length,
      automations,
      catalog: GemEventViewModelBuilder.#catalog(view.lists, caps),
      // Ask again for the GM on a socketed copy with a grant, decided or not, whatever its automations say now.
      askAgain: isGM && view.socketed && Boolean(view.grant || fixed),
      locked: fixed ? GemEventViewModelBuilder.#locked(fixed, view) : null,
      instance: state ? GemEventViewModelBuilder.#instance(state, view) : null
    };
  }

  /** What the grant dialog offers: the gem's passive effects and every activity. Compatibility with a host is only known at insertion. */
  static sources(item) {
    return {
      effects: GemEventSchema.passiveEffects(item).map(({ id, name, img }) => ({ id, name, img })),
      activities: GemEventSchema.gemActivities(item).map(({ id, name, img }) => ({ id, name, img }))
    };
  }

  static #automation(automation, problems, view) {
    const own = view.reader ? [] : problems.filter((problem) => problem.automationId === automation.id);
    const menu = GemEventCatalog.consequenceTypes(automation, view.config, view.caps);
    const consequences = automation.consequences
      .filter((consequence) => !view.reader || GemEventViewModelBuilder.#readerSees(consequence))
      .map((consequence) => GemEventViewModelBuilder.#consequence(consequence, automation, own, menu, view));
    return {
      id: automation.id,
      event: automation.event,
      enabled: automation.enabled,
      condition: automation.condition ? { ...automation.condition } : null,
      limit: automation.limit,
      problems: own.filter((problem) => problem.consequenceId === null),
      last: GemEventViewModelBuilder.#last(automation, view),
      menu,
      consequences
    };
  }

  static #consequence(consequence, automation, problems, menu, view) {
    const vm = {
      // A shallow copy: the config was read for this build only.
      ...consequence,
      sentence: GemEventViewModelBuilder.#sentence(consequence, automation, view),
      problems: problems.filter((problem) => problem.consequenceId === consequence.id)
    };
    if (consequence.type === GemConsequenceModel.DAMAGE) vm.chat = consequence.chat !== false;
    if (consequence.type === GemConsequenceModel.EFFECT) {
      const blocked = GemConsequenceModel.gemTargetBlocked(consequence.effect);
      // The UI disables "On the gem" for this effect.
      if (blocked) vm.targetBlocked = { gem: blocked };
      vm.detail = runtimeLabel(consequence.target === GemConsequenceModel.TARGET_ACTOR ? "Detail.TargetActor" : "Detail.TargetGem");
    }
    if (consequence.type === GemConsequenceModel.GRANT || consequence.type === GemConsequenceModel.TEMP_GRANT) {
      vm.options = GemEventViewModelBuilder.#options(consequence, view);
    }
    if (consequence.type === GemConsequenceModel.TEMP_GRANT) vm.durationText = durationText(consequence.duration);
    if (consequence.type === GemConsequenceModel.MACRO && consequence.script) {
      vm.scriptState = GemEventScriptTrust.state(consequence.script);
      // A player reads the script (read-only, the user's decision); only a GM edits it.
    }
    // Availability of a type that depends on SC Resources or on the event, from the automation's menu.
    if ([GemConsequenceModel.EVENT, GemConsequenceModel.RESOURCE, GemConsequenceModel.MACRO].includes(consequence.type)) {
      const entry = menu.find((candidate) => candidate.type === consequence.type);
      let reason = entry?.available ? null : entry?.reason ?? null;
      if (!reason && consequence.type === GemConsequenceModel.RESOURCE && !view.caps.resourceOps.includes(consequence.operation)) {
        reason = GemEventCatalog.REASON_SC_RESOURCES_API_MISSING;
      }
      vm.available = !reason;
      if (reason) vm.reason = reason;
    }
    return vm;
  }

  /** Players see what reaches them: no GM-only message. */
  static #readerSees(consequence) {
    return consequence.type !== GemConsequenceModel.MESSAGE || consequence.visibility !== GemConsequenceModel.VISIBILITY_GM;
  }

  /**
   * On a socketed copy, what this automation last did that changed the
   * socket: a grant made or swapped, recorded by that commit. What changes
   * nothing writes nothing (§4.3).
   */
  static #last(automation, view) {
    const last = view.socketed ? view.state?.last?.[automation.id] : null;
    if (!last) return null;
    return {
      text: runtimeLabel(last.result === "swapped" ? "Result.LastSwap" : "Result.LastGranted", { names: last.names.join(", ") }),
      at: last.at
    };
  }

  static #options(consequence, view) {
    const reserve = view.fixed?.reserve ?? { effects: [], activities: {} };
    return consequence.options.map((option) => {
      const doc = GemEventViewModelBuilder.#doc(view.source, option.ref) ?? GemEventViewModelBuilder.#doc({
        effects: reserve.effects,
        system: { activities: reserve.activities }
      }, option.ref);
      return {
        id: option.id,
        ref: option.ref,
        label: option.label,
        name: option.label || doc?.name || option.ref.id,
        img: GemEventViewModelBuilder.#img(option.ref, doc),
        missing: !doc
      };
    });
  }

  static #sentence(consequence, automation, view) {
    const prefix = view.reader ? "Reader" : "Sentence";
    const count = consequence.count;
    const total = consequence.options?.length ?? 0;
    const random = consequence.mode === GemEventSchema.MODE_RANDOM;
    switch (consequence.type) {
      case GemConsequenceModel.GRANT:
        if (count === total) return runtimeLabel(`${prefix}.GrantAll`, { total });
        return runtimeLabel(`${prefix}.${random ? "GrantRandom" : "GrantPlayer"}`, { count, total });
      case GemConsequenceModel.REGRANT: {
        const grant = GemEventSchema.grantConsequence(view.config);
        if (grant?.permanence === GemEventSchema.PERMANENCE_PERMANENT) return runtimeLabel("Sentence.RegrantPermanent");
        const counts = { count: grant?.count ?? 0, total: grant?.options.length ?? 0 };
        return runtimeLabel(`${prefix}.${grant?.mode === GemEventSchema.MODE_RANDOM ? "RegrantRandom" : "Regrant"}`, counts);
      }
      case GemConsequenceModel.TEMP_GRANT: {
        const duration = durationText(consequence.duration);
        if (count === total && !view.reader) return runtimeLabel("Sentence.TempGrantAll", { total, duration });
        return runtimeLabel(`${prefix}.${random ? "TempGrantRandom" : "TempGrant"}`, { count, total, duration });
      }
      case GemConsequenceModel.MESSAGE:
        return view.reader ? runtimeLabel("Reader.Message") : runtimeLabel("Sentence.Message", { text: consequence.value });
      case GemConsequenceModel.EFFECT:
        if (!consequence.effect) return runtimeLabel("Sentence.EffectNone");
        return runtimeLabel(consequence.target === GemConsequenceModel.TARGET_ACTOR ? "Sentence.EffectActor" : "Sentence.EffectGem", { name: consequence.name });
      case GemConsequenceModel.REMOVE_EFFECT: {
        if (consequence.value) return runtimeLabel("Sentence.RemoveEffect", { name: consequence.name || consequence.value });
        const of = consequence.effectOf
          ? view.lists.ownEffects.find((entry) => entry.consequenceId === consequence.effectOf)
          : null;
        return of ? runtimeLabel("Sentence.RemoveEffectOf", { name: of.name }) : runtimeLabel("Sentence.RemoveEffectOwn");
      }
      case GemConsequenceModel.STATUS:
      case GemConsequenceModel.REMOVE_STATUS:
        return runtimeLabel(consequence.type === GemConsequenceModel.STATUS ? "Sentence.Status" : "Sentence.RemoveStatus", {
          name: view.lists.statuses.find((status) => status.id === consequence.value)?.label ?? consequence.value
        });
      case GemConsequenceModel.ACTIVITY: {
        const name = consequence.name
          || view.lists.gemActivities.find((activity) => activity.id === consequence.value)?.name
          || consequence.value;
        return runtimeLabel(consequence.consume === false ? "Sentence.ActivityFree" : "Sentence.Activity", { name });
      }
      case GemConsequenceModel.EVENT:
        return runtimeLabel("Sentence.Event", {
          name: view.lists.scEvents.find((event) => event.id === consequence.value)?.label ?? consequence.value
        });
      case GemConsequenceModel.MACRO:
        return consequence.script && !consequence.value
          ? runtimeLabel("Sentence.MacroScript")
          : runtimeLabel("Sentence.Macro", { name: consequence.name || consequence.value });
      case GemConsequenceModel.DAMAGE: {
        const type = view.lists.damageTypes.find((entry) => entry.id === consequence.damageType);
        if (consequence.damageType === "healing") return runtimeLabel("Sentence.Healing", { formula: consequence.value });
        if (consequence.damageType === "temphp") return runtimeLabel("Sentence.TempHp", { formula: consequence.value });
        return runtimeLabel("Sentence.Damage", { formula: consequence.value, type: type?.label ?? consequence.damageType });
      }
      case GemConsequenceModel.RESOURCE: {
        const resource = view.lists.scResources.find((entry) => entry.id === consequence.resourceId)?.label ?? consequence.resourceId;
        const key = { add: "ResourceAdd", subtract: "ResourceSubtract", set: "ResourceSet" }[consequence.operation] ?? "ResourceAdd";
        const sentence = runtimeLabel(`Sentence.${key}`, { formula: consequence.value, resource });
        return consequence.requireMax ? runtimeLabel("Sentence.ResourceRequireMax", { sentence }) : sentence;
      }
      default:
        return runtimeLabel("Sentence.UnknownConsequence");
    }
  }

  /**
   * The editor's lists (§11, §15.7), read once per build and only while a gem
   * with events renders: SC Resources' lists clone and sort world data.
   */
  static #lists(item, config, caps) {
    return {
      statuses: GemEventViewModelBuilder.#statuses(),
      damageTypes: GemEventSchema.damageTypes(),
      gemActivities: GemEventSchema.gemActivities(item).map(({ id, name, img }) => ({ id, name, img })),
      ownEffects: GemEventViewModelBuilder.#ownEffects(config),
      scEvents: caps.active ? ScResourcesBridge.events() : [],
      scResources: caps.active ? ScResourcesBridge.resources() : []
    };
  }

  static #catalog(lists, caps) {
    return {
      events: GemEventCatalog.list(),
      statuses: lists.statuses,
      damageTypes: lists.damageTypes,
      gemActivities: lists.gemActivities,
      ownEffects: lists.ownEffects,
      limits: { ...GemEventCatalog.LIMITS },
      sc: {
        active: caps.active,
        emit: caps.emit,
        eventsList: lists.scEvents,
        resourceOps: [...caps.resourceOps],
        resourcesList: lists.scResources
      },
      scripts: { mode: GemEventScriptTrust.mode(), canApprove: GemEventScriptTrust.canApprove() }
    };
  }

  /** The gem's own inline effects, `[{ consequenceId, name, img }]`, for a Remove effect narrowed to one. */
  static #ownEffects(config) {
    return config.automations.flatMap((automation) => automation.consequences)
      .filter((consequence) => consequence.type === GemConsequenceModel.EFFECT)
      .map((consequence) => ({ consequenceId: consequence.id, name: consequence.name, img: consequence.img }));
  }

  /** The world's conditions, `[{ id, label }]` (Foundry v13 list or v14 object). */
  static #statuses() {
    return Compatibility.statusEffects()
      .filter((status) => status?.id)
      .map((status) => {
        const label = String(status.name ?? status.label ?? status.id);
        return { id: status.id, label: Constants.localize(label, label) };
      });
  }

  static #locked(fixed, view) {
    return {
      granted: fixed.granted.map((ref, index) => {
        const doc = GemEventViewModelBuilder.#doc(view.source, ref);
        return { name: fixed.names[index] || refName(view.item, ref), img: GemEventViewModelBuilder.#img(ref, doc), missing: !doc };
      }),
      decidedBy: GemEventViewModelBuilder.#decidedBy(fixed),
      at: fixed.at
    };
  }

  /**
   * How a permanent decision was made: `{ mode: "player" | "random" | "all", name }`.
   * "all" is a pool granted whole (N of N), with neither a prompt nor a draw.
   * Only "player" has a name, "" when the user is unknown.
   */
  static #decidedBy(fixed) {
    if (wholePool(fixed)) return { mode: "all", name: "" };
    if (fixed.mode === GemEventSchema.MODE_RANDOM) return { mode: "random", name: "" };
    return { mode: "player", name: (fixed.userId && globalThis.game?.users?.get?.(fixed.userId)?.name) || "" };
  }

  /** The last rest swap, `{ event, granted: [{ name, img }], kept, at }`; images from the grant it wrote. */
  static #rest(state, view) {
    const { rest } = state;
    const grant = state.inserted.grant;
    return {
      event: rest.event,
      granted: rest.keys.map((key, index) => {
        const ref = grant?.refs[grant.keys.indexOf(key)];
        return { name: rest.names[index] ?? "", img: ref ? GemEventViewModelBuilder.#docImg(view.source, ref) : "" };
      }),
      kept: rest.kept,
      at: rest.at
    };
  }

  static #instance(state, view) {
    const grant = state.inserted.grant;
    return {
      outcome: state.inserted.outcome,
      grant: grant
        ? {
          granted: grant.refs.map((ref, index) => ({
            name: grant.names[index] ?? refName(view.item, ref),
            img: GemEventViewModelBuilder.#docImg(view.source, ref)
          })),
          mode: grant.mode,
          rolled: grant.rolled,
          result: GemEventViewModelBuilder.#grantResult(grant, view),
          unavailable: grant.unavailable.map((entry) => ({ name: entry.name, reason: runtimeLabel(`Unavailable.${entry.reason}`) }))
        }
        : null,
      rest: state.rest ? GemEventViewModelBuilder.#rest(state, view) : null,
      temporary: GemEventViewModelBuilder.#temporary(state, view)
    };
  }

  /** Who decided what this socket grants, worded for the viewer; null when nothing was granted. */
  static #grantResult(grant, view) {
    if (!grant.refs.length) return null;
    const names = grant.names.join(", ");
    if (grant.permanent && view.fixed) return runtimeLabel("Result.Fixed", { names });
    if (grant.rolled) return runtimeLabel("Result.Drawn", { names });
    const mine = view.reader && grant.userId && grant.userId === view.user?.id;
    return mine
      ? runtimeLabel("Result.YouChose", { names })
      : runtimeLabel("Result.ChosenBy", { user: globalThis.game?.users?.get?.(grant.userId)?.name ?? "?", names });
  }

  /**
   * The socket's temporary grants, one per granted ref:
   * `[{ name, img, kind, from, expires: { type, roundsLeft? } }]`. Rounds left
   * are read from the combat now.
   */
  static #temporary(state, view) {
    return (state.temporary ?? []).flatMap((entry) => {
      const event = GemEventSchema.automation(view.config, entry.automationId)?.event ?? null;
      const from = event ? runtimeLabel(`Catalog.${event}`) : "";
      const combat = entry.expires.type === "rounds" ? globalThis.game?.combats?.get?.(entry.expires.combatId) : null;
      const expires = combat
        ? { type: entry.expires.type, roundsLeft: Math.max(0, Number(entry.expires.round) - Number(combat.round)) }
        : { type: entry.expires.type };
      return entry.refs.map((ref, index) => ({
        name: entry.names[index] ?? refName(view.item, ref),
        img: GemEventViewModelBuilder.#docImg(view.source, ref),
        kind: ref.type,
        from,
        expires
      }));
    });
  }

  static #doc(source, ref) {
    if (ref?.type === "activity") return source?.system?.activities?.[ref.id] ?? null;
    return (source?.effects ?? []).find((effect) => effect?._id === ref?.id) ?? null;
  }

  /** A referenced document's image; an activity without one shows its type's icon. */
  static #img(ref, doc) {
    return ref?.type === "activity" ? GemEventSchema.activityImg(doc) : doc?.img ?? "";
  }

  static #docImg(source, ref) {
    return GemEventViewModelBuilder.#img(ref, GemEventViewModelBuilder.#doc(source, ref));
  }

  static #socketed(socketSource) {
    const hostItem = socketSource?.hostItem;
    if (!hostItem || !Number.isInteger(socketSource.slotIndex)) return null;
    const slot = SocketStore.peekSlots(hostItem)[socketSource.slotIndex];
    if (!slot || (socketSource.gemInstanceId && slot._gemInstanceId !== socketSource.gemInstanceId)) return null;
    return { hostItem, slot };
  }
}
