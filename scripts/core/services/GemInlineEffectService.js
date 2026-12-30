import { Constants } from "../Constants.js";
import { SocketStore } from "../SocketStore.js";
import { ScResourcesBridge } from "../integrations/sc-resources/ScResourcesBridge.js";
import { GemEventSequencer } from "../support/GemEventSequencer.js";
import { HostOperationQueue } from "../support/HostOperationQueue.js";
import { HostItemUpdateService } from "../support/HostItemUpdateService.js";
import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";

/**
 * The effects and conditions gem automations apply and remove
 * (architecture-cr6.md §5, §15.3, §18). An inline effect is created from a
 * fresh copy of the consequence's data, with one copy per (gem instance,
 * consequence): an active or manually disabled copy is left as it is, an
 * expired one is replaced. Its `target` says where:
 *
 * - "gem": on the host item, like the copies of the gem's own effects
 *   (`transfer: true`: it reaches the actor through the item, following
 *   equipped and attunement, and travels with it). It carries the same copy
 *   mark, `flags.<module>.sourceGem = { slot, type }` without a `sourceId`,
 *   plus `inline: { gemInstanceId, automationId, consequenceId }`, so the
 *   paths that remove and shift the gem's copies by slot take it along; no
 *   path that reads a copy's `sourceId` or `temp` mark takes it for a grant.
 *   Written in the host's queue, against the socket that holds the instance.
 * - "actor": on the actor, marked `flags.<module>.gemEvent = { gemInstanceId,
 *   automationId, consequenceId, target }`, for the effect's own duration; it
 *   stays after the extraction.
 */
export class GemInlineEffectService {
  /** The actor copy's mark. */
  static MARK = "gemEvent";
  /** The host copy's own mark, inside its `sourceGem` copy mark. */
  static INLINE = "inline";

  /** The gem mark of an actor's effect, or null. */
  static markOf(effect) {
    const mark = effect?.flags?.[Constants.MODULE_ID]?.[GemInlineEffectService.MARK];
    return mark && typeof mark === "object" ? mark : null;
  }

  /**
   * Whether an actor's effect is this gem instance's on this host item: the
   * same instance on a duplicated item is another copy. Its host is the
   * mark's `hostUuid`, or, for a copy made before the mark carried it, the
   * effect's origin (always the host item).
   */
  static #fromHost(effect, mark, hostItem) {
    return (mark.hostUuid ?? effect?.origin ?? null) === (hostItem?.uuid ?? null);
  }

  /** The inline mark of a host item's effect, or null. */
  static hostMarkOf(effect) {
    const mark = effect?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM]?.[GemInlineEffectService.INLINE];
    return mark && typeof mark === "object" ? mark : null;
  }

  /**
   * Whether an effect's duration ran out: v14 marks it `duration.expired`;
   * v13 leaves `duration.remaining <= 0` with a duration type other than
   * "none". An effect without a duration never expires; one turned off by
   * hand is not expired.
   */
  static isExpired(effect) {
    const duration = effect?.duration;
    if (!duration || typeof duration !== "object") return false;
    // v14 says it: trust its answer, false included (in combat `remaining` may reach 0 before the
    // configured expiry event, e.g. one round until the start of a turn). Only v13 has no such flag.
    if (typeof duration.expired === "boolean") return duration.expired;
    if (!duration.type || duration.type === "none") return false;
    if (duration.remaining === null || duration.remaining === undefined || duration.remaining === "") return false;
    const remaining = Number(duration.remaining);
    return Number.isFinite(remaining) && remaining <= 0;
  }

  /** Our writes carry our depth and, with SC Resources active, its cause depth. A new object each time. */
  static writeOptions(depth = 1) {
    return { [Constants.MODULE_ID]: { gemEventDepth: depth }, ...ScResourcesBridge.causeOptions(depth) };
  }

  /**
   * Applies an `effect` consequence where its target says.
   * @returns {Promise<{ ok: boolean, unchanged?: boolean, skipped?: string, reason?: string }>}
   */
  static async apply(consequence, { actor = null, hostItem = null, gemInstanceId, automationId, depth = 1 } = {}) {
    if (!consequence?.effect) return { ok: false, skipped: "effect-missing" };
    return consequence.target === GemConsequenceModel.TARGET_ACTOR
      ? GemInlineEffectService.#applyToActor(actor, consequence, { hostItem, gemInstanceId, automationId, depth })
      : GemInlineEffectService.#applyToHost(hostItem, consequence, { actor, gemInstanceId, automationId, depth });
  }

  /** Applies (`active`) or removes a condition, as SC Resources does: `actor.toggleStatusEffect`. */
  static async setStatus(actor, statusId, active) {
    if (!statusId) return { ok: false, skipped: "unknown" };
    if (typeof actor?.toggleStatusEffect !== "function") return { ok: false, skipped: "unknown" };
    if (!active && !GemInlineEffectService.#own(actor).some((effect) => GemInlineEffectService.#hasStatus(effect, statusId))) {
      return { ok: true, unchanged: true };
    }
    // dnd5e 6 lowers a condition with levels (exhaustion) by one, as it raises it by one.
    await actor.toggleStatusEffect(statusId, active ? { active: true } : { active: false, levels: -1 });
    return { ok: true };
  }

  /**
   * A `removeEffect` consequence. With no value: the inline effects this gem
   * instance applied, on the host item and on the actor, all of them or only
   * those of `effectOf`. By UUID or by name: the actor's own effects only,
   * never an item's.
   */
  static async remove(actor, consequence, { hostItem = null, gemInstanceId, depth = 1 } = {}) {
    const value = String(consequence?.value ?? "").trim();
    if (!value) {
      const mine = (mark) => mark?.gemInstanceId === gemInstanceId && (!consequence.effectOf || mark.consequenceId === consequence.effectOf);
      const onHost = hostItem ? await GemInlineEffectService.#removeFromHost(hostItem, mine, depth) : false;
      const onActor = actor
        ? await GemInlineEffectService.#delete(actor, GemInlineEffectService.#own(actor).filter((effect) => {
          const mark = GemInlineEffectService.markOf(effect);
          return mine(mark) && GemInlineEffectService.#fromHost(effect, mark, hostItem);
        }), depth)
        : false;
      return onHost || onActor ? { ok: true } : { ok: true, unchanged: true };
    }
    const own = GemInlineEffectService.#own(actor);
    let targets;
    if (!GemConsequenceModel.isUuid(value)) {
      const wanted = value.toLocaleLowerCase();
      targets = own.filter((effect) => String(effect?.name ?? "").trim().toLocaleLowerCase() === wanted);
    } else {
      targets = GemInlineEffectService.#byReference(own, value, consequence, await GemInlineEffectService.#resolve(value));
    }
    return (await GemInlineEffectService.#delete(actor, targets, depth)) ? { ok: true } : { ok: true, unchanged: true };
  }

  static async #applyToActor(actor, consequence, { hostItem, gemInstanceId, automationId, depth }) {
    const key = `gem-effect:${actor.uuid}:${hostItem?.uuid ?? ""}:${gemInstanceId}:${consequence.id}`;
    // One application per copy at a time: a second finds the first's copy.
    return GemEventSequencer.run(key, async () => {
      const copies = GemInlineEffectService.#own(actor).filter((effect) => {
        const mark = GemInlineEffectService.markOf(effect);
        return mark?.gemInstanceId === gemInstanceId && mark?.consequenceId === consequence.id
          && GemInlineEffectService.#fromHost(effect, mark, hostItem);
      });
      // Active, or turned off by hand (the player's now): never a second copy.
      if (copies.some((effect) => !GemInlineEffectService.isExpired(effect))) return { ok: true, unchanged: true };
      await GemInlineEffectService.#delete(actor, copies, depth);
      const data = GemInlineEffectService.#data(consequence, { origin: hostItem?.uuid ?? null, transfer: false });
      data.flags[Constants.MODULE_ID][GemInlineEffectService.MARK] = {
        gemInstanceId,
        hostUuid: hostItem?.uuid ?? null,
        automationId,
        consequenceId: consequence.id,
        target: GemConsequenceModel.TARGET_ACTOR
      };
      // Foundry starts it from the combat this client views: one in rounds or turns starts here, from the actor's.
      if (GemInlineEffectService.#combatBased(data.duration)) GemInlineEffectService.#startNow(data, actor);
      const EffectClass = globalThis.CONFIG?.ActiveEffect?.documentClass ?? globalThis.ActiveEffect;
      const created = await EffectClass.create(data, { parent: actor, ...GemInlineEffectService.writeOptions(depth) });
      return created ? { ok: true } : { ok: false, reason: "update-cancelled" };
    });
  }

  /**
   * In the host's queue, so it never lands between a socket write's read and
   * its write: found by instance, the socket that holds the gem now gets the
   * copy, marked with its slot like the gem's own copies.
   */
  static async #applyToHost(hostItem, consequence, { actor, gemInstanceId, automationId, depth }) {
    if (!hostItem) return { ok: false, skipped: "gem-gone" };
    return HostOperationQueue.enqueue(hostItem, async () => {
      const host = HostItemUpdateService.resolve(hostItem) ?? hostItem;
      const slotIndex = SocketStore.peekSlots(host).findIndex((slot) => slot?._gemInstanceId === gemInstanceId);
      if (slotIndex < 0) return { ok: false, skipped: "gem-gone" };
      const copies = (host.effects?.contents ?? []).filter((effect) => {
        const mark = GemInlineEffectService.hostMarkOf(effect);
        return mark?.gemInstanceId === gemInstanceId && mark?.consequenceId === consequence.id;
      });
      if (copies.some((effect) => !GemInlineEffectService.isExpired(effect))) return { ok: true, unchanged: true };
      await GemInlineEffectService.#delete(host, copies, depth);
      const data = GemInlineEffectService.#data(consequence, { origin: host.uuid ?? null, transfer: true });
      // dnd5e never suppresses a condition on an item: as a base effect with the same statuses it follows
      // the host's equipped and attunement, like the gem's own copies.
      if (GemConsequenceModel.GEM_BASE_EFFECT_TYPES.includes(data.type)) data.type = "base";
      // Foundry starts an effect's duration only when its parent is an Actor: on the item it starts here.
      GemInlineEffectService.#startNow(data, host.actor ?? actor);
      data.flags[Constants.MODULE_ID][Constants.FLAG_SOURCE_GEM] = {
        slot: slotIndex,
        type: data.type ?? "base",
        [GemInlineEffectService.INLINE]: { gemInstanceId, automationId, consequenceId: consequence.id }
      };
      const created = await host.createEmbeddedDocuments("ActiveEffect", [data], GemInlineEffectService.writeOptions(depth));
      return created?.length ? { ok: true } : { ok: false, reason: "update-cancelled" };
    });
  }

  /**
   * Gives `data` the start of a new effect, in the version's shape, keeping
   * its configured duration: v14 `start` (`getEffectStart`), v13
   * `duration.startTime/startRound/startTurn` (`getInitialDuration`), or,
   * without either, from the world time and the combat. A duration in rounds
   * or turns starts in `actor`'s combat (none when it is in none), never in
   * whichever one this client views; any other keeps Foundry's default.
   */
  static #startNow(data, actor) {
    const EffectClass = globalThis.CONFIG?.ActiveEffect?.documentClass ?? globalThis.ActiveEffect;
    const configured = data.duration && typeof data.duration === "object" ? data.duration : {};
    // undefined: Foundry's default, the viewed combat.
    const combat = GemInlineEffectService.#combatBased(configured) ? GemInlineEffectService.#combatOf(actor) : undefined;
    let initial;
    if (typeof EffectClass?.getEffectStart === "function") {
      // v14; its `getInitialDuration` is a deprecated alias of this.
      initial = { start: EffectClass.getEffectStart(combat) };
    } else if (typeof EffectClass?.getInitialDuration === "function") {
      initial = EffectClass.getInitialDuration() ?? {};
      if (combat !== undefined) {
        // v13 reads only the viewed combat: replace its round and turn with the actor's.
        const duration = { ...initial.duration };
        for (const key of ["startRound", "startTurn", "combat"]) delete duration[key];
        if (combat) Object.assign(duration, { startRound: combat.round, startTurn: combat.turn ?? 0, combat: combat.id });
        initial = { ...initial, duration };
      }
    } else {
      const chosen = combat === undefined ? globalThis.game?.combat : combat;
      const started = chosen?.started ? chosen : null;
      const time = Number(globalThis.game?.time?.worldTime) || 0;
      initial = Number(globalThis.game?.release?.generation) >= 14
        ? { start: { time, combat: started?.id ?? null, round: started?.round ?? null, turn: started?.turn ?? null } }
        : { duration: { startTime: time, ...(started ? { startRound: started.round, startTurn: started.turn, combat: started.id } : {}) } };
    }
    if (initial.start) data.start = { ...initial.start };
    if (initial.duration) data.duration = { ...initial.duration, ...configured };
  }

  /** Whether a duration counts rounds or turns: v14 `units`, v13 `rounds`/`turns`. */
  static #combatBased(duration) {
    if (!duration || typeof duration !== "object") return false;
    if (typeof duration.units === "string" && duration.units) return duration.units === "rounds" || duration.units === "turns";
    return Number(duration.rounds) > 0 || Number(duration.turns) > 0;
  }

  /**
   * The started combat `actor` fights in: the viewed one when it is in it,
   * else any other; null when none. The document, as `getEffectStart` takes it
   * (GemAutomationRunner.combatOf returns a summary, and importing it would
   * close a cycle through GemConsequenceRunner).
   */
  static #combatOf(actor) {
    if (!actor) return null;
    const inCombat = (combat) => Boolean(combat?.started && (
      combat.getCombatantsByActor?.(actor)?.length
      ?? Array.from(combat.combatants ?? []).some((combatant) => combatant?.actor?.uuid === actor.uuid)
    ));
    const viewed = globalThis.game?.combat;
    return inCombat(viewed) ? viewed : Array.from(globalThis.game?.combats ?? []).find(inCombat) ?? null;
  }

  static async #removeFromHost(hostItem, mine, depth) {
    return HostOperationQueue.enqueue(hostItem, async () => {
      const host = HostItemUpdateService.resolve(hostItem) ?? hostItem;
      const targets = (host.effects?.contents ?? []).filter((effect) => mine(GemInlineEffectService.hostMarkOf(effect)));
      return GemInlineEffectService.#delete(host, targets, depth);
    });
  }

  /** A fresh copy of the consequence's effect: never the configuration's object, never anything frozen. */
  static #data(consequence, { origin, transfer }) {
    const data = structuredClone(consequence.effect);
    delete data._id;
    // Each copy starts when it is created, even from data stored with an old start.
    GemConsequenceModel.clearStart(data);
    data.transfer = transfer;
    data.origin = origin;
    data.flags = { ...(data.flags ?? {}) };
    data.flags[Constants.MODULE_ID] = { ...(data.flags[Constants.MODULE_ID] ?? {}) };
    return data;
  }

  static async #delete(parent, effects, depth) {
    if (!effects.length) return false;
    await parent.deleteEmbeddedDocuments("ActiveEffect", effects.map((effect) => effect.id), GemInlineEffectService.writeOptions(depth));
    return true;
  }

  /**
   * The actor's effects a removal by UUID takes, with SC Resources'
   * precedence (EffectApplication): the effect itself, plus its copies, that
   * share its SC Resources `uniqueId` when it has one, or else its name (the
   * reference's, or the name kept when it is gone). A same-name effect from
   * another origin stays; removing by a typed name is the way to take those.
   */
  static #byReference(own, uuid, consequence, reference) {
    if (reference && reference.documentName && reference.documentName !== "ActiveEffect") return own.filter((effect) => effect?.uuid === uuid);
    const unique = GemInlineEffectService.#uniqueId(reference);
    const named = String(reference?.name ?? consequence.name ?? "");
    return own.filter((effect) => effect?.uuid === uuid
      || (unique ? GemInlineEffectService.#uniqueId(effect) === unique : Boolean(named) && effect?.name === named));
  }

  static #uniqueId(effect) {
    const id = effect?.flags?.[ScResourcesBridge.MODULE_ID]?.uniqueId;
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
  }

  static #hasStatus(effect, statusId) {
    const statuses = effect?.statuses;
    if (statuses instanceof Set) return statuses.has(statusId);
    return Array.isArray(statuses) && statuses.includes(statusId);
  }

  static async #resolve(uuid) {
    try {
      return await globalThis.fromUuid?.(uuid) ?? null;
    } catch {
      return null;
    }
  }

  static #own(actor) {
    const effects = actor?.effects;
    if (!effects) return [];
    return (effects.contents ?? Array.from(effects)).filter(Boolean);
  }
}
