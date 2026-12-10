import { Constants } from "../Constants.js";
import { SocketStore } from "../SocketStore.js";
import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";

/**
 * "Use this activity" as a gem consequence (architecture-cr6.md §15.4,
 * §16.2), ported from SC Resources' dnd5e adapter.
 *
 * Resolution, always on the actor itself: a gem activity's id is the copy
 * on the host item of the socket that still holds this gem instance; a UUID
 * is the actor's own Activity or Item, or the actor's copy of a world or
 * compendium document (by source, then by name and type), never another
 * actor's item.
 *
 * The actor's connected player uses it, with the usage dialog and their own
 * targets: directly when that is this client, otherwise through a query.
 * With no player connected, or on Foundry v13 (no query sender), the client
 * running the automation uses it itself, without a dialog for a GM. The
 * runner never awaits the use.
 */
export class GemActivityConsequence {
  static QUERY = `${Constants.MODULE_ID}.gemEventUseActivity`;
  static COOLDOWN_MS = 1500;
  static TIMEOUT_MS = 120000;
  static #recent = new Map();
  static #registered = false;

  static register() {
    if (GemActivityConsequence.#registered) return;
    GemActivityConsequence.#registered = true;
    Hooks.once("init", () => {
      globalThis.CONFIG.queries ??= {};
      CONFIG.queries[GemActivityConsequence.QUERY] = (payload, context) => GemActivityConsequence.handleQuery(payload, context);
    });
  }

  /**
   * Uses `value` on `actor` for the gem instance in `hostItem`.
   * @returns {Promise<{ ok: boolean, skipped?: string, routed?: string }>} Settles once the use is
   *   started or handed over, never after a dialog.
   */
  static async use(actor, { value, consume = true }, { hostItem = null, gemInstanceId = null, depth = 1 } = {}) {
    const ref = { value, hostItemUuid: hostItem?.uuid ?? null, gemInstanceId };
    const activity = await GemActivityConsequence.resolve(actor, ref);
    if (!activity) return { ok: false, skipped: "activity-not-found" };
    // A short guard against automations triggering each other faster than anyone can react.
    const key = `${actor.uuid}|${activity.uuid ?? activity.id}`;
    const now = Date.now();
    for (const [used, at] of GemActivityConsequence.#recent) {
      if (now - at >= GemActivityConsequence.COOLDOWN_MS) GemActivityConsequence.#recent.delete(used);
    }
    if (GemActivityConsequence.#recent.has(key)) return { ok: false, skipped: "cooldown" };
    GemActivityConsequence.#recent.set(key, now);

    const target = GemActivityConsequence.executor(actor);
    const senderKnown = Number(globalThis.game?.release?.generation) >= 14;
    if (!target || target.id === game.user?.id || !senderKnown || typeof target.query !== "function") {
      GemActivityConsequence.#useHere(activity, consume);
      return { ok: true, routed: "here" };
    }
    Promise.resolve(target.query(GemActivityConsequence.QUERY, {
      actorUuid: actor.uuid,
      activityRef: ref,
      consume: consume !== false,
      depth
    }, { timeout: GemActivityConsequence.TIMEOUT_MS })).catch((error) => {
      console.warn(`[${Constants.MODULE_ID}] gem activity query failed`, error);
    });
    return { ok: true, routed: target.id };
  }

  /** The actor's connected player: its assigned player first, then the non-GM owner with the lowest id; else null. */
  static executor(actor) {
    const users = GemActivityConsequence.#users().filter((user) => user?.active !== false && user?.isGM !== true);
    const assigned = users.find((user) => user.character?.uuid === actor?.uuid || (actor?.id && user.character?.id === actor.id));
    const owner = users.filter((user) => actor?.testUserPermission?.(user, "OWNER") === true)
      .sort((left, right) => String(left.id).localeCompare(String(right.id)))[0];
    return assigned ?? owner ?? null;
  }

  /**
   * The actor's own activity for `ref` (`{ value, hostItemUuid, gemInstanceId }`), or null.
   */
  static async resolve(actor, { value, hostItemUuid = null, gemInstanceId = null } = {}) {
    const source = String(value ?? "").trim();
    if (actor?.documentName !== "Actor" || !source) return null;
    if (!GemConsequenceModel.isUuid(source)) return GemActivityConsequence.#gemActivity(actor, source, { hostItemUuid, gemInstanceId });

    let found = await GemActivityConsequence.#fromUuid(source);
    // Some resolvers stop at the item: find the activity by its id there.
    const embedded = found ? null : /^(.+)\.Activity\.([A-Za-z0-9]+)$/.exec(source);
    if (embedded) {
      const parent = await GemActivityConsequence.#fromUuid(embedded[1]);
      found = GemActivityConsequence.#activities(parent).find((activity) => activity?.id === embedded[2]) ?? null;
    }
    let item = null;
    let activityId = null;
    if (found?.documentName === "Activity" || (found?.item && found?.documentName !== "Item")) {
      item = found.item;
      activityId = found.id;
    } else if (found?.documentName === "Item") {
      item = found;
    }
    if (!item) return null;
    if (!GemActivityConsequence.#onActor(item, actor)) {
      // Never another actor's item: this actor's copy of it, or nothing.
      const origin = item.uuid;
      const items = Array.from(actor.items ?? []);
      item = items.find((candidate) => candidate?._stats?.compendiumSource === origin || candidate?.flags?.core?.sourceId === origin)
        ?? items.find((candidate) => candidate?.name === item.name && candidate?.type === item.type)
        ?? null;
      if (!item) return null;
    }
    const activities = GemActivityConsequence.#activities(item);
    if (activityId) return activities.find((activity) => activity?.id === activityId) ?? null;
    return activities[0] ?? null;
  }

  /**
   * On the client asked: only from a GM or one of the actor's owners, and
   * only for an activity of this actor this user may use.
   */
  static async handleQuery(payload, { user: sender } = {}) {
    if (!sender) return { ok: false, reason: "permission" };
    const actor = await GemActivityConsequence.#fromUuid(payload?.actorUuid);
    if (actor?.documentName !== "Actor") return { ok: false, reason: "invalid-request" };
    if (sender.isGM !== true && actor.testUserPermission?.(sender, "OWNER") !== true) return { ok: false, reason: "permission" };
    const activity = await GemActivityConsequence.resolve(actor, payload?.activityRef ?? {});
    if (!activity || typeof activity.use !== "function") return { ok: false, reason: "activity-not-found" };
    if (game.user?.isGM !== true && activity.item?.testUserPermission?.(game.user, "OWNER") !== true) {
      return { ok: false, reason: "permission" };
    }
    GemActivityConsequence.#useHere(activity, payload?.consume !== false);
    return { ok: true };
  }

  /** Test support. */
  static reset() {
    GemActivityConsequence.#recent.clear();
  }

  /** Not awaited: a player may keep the usage dialog open. A GM standing in for an absent player gets none. */
  static #useHere(activity, consume) {
    Promise.resolve()
      .then(() => activity.use(consume === false ? { consume: false } : {}, game.user?.isGM === true ? { configure: false } : {}, {}))
      .catch((error) => console.error(`[${Constants.MODULE_ID}] gem activity could not be used`, error));
  }

  /**
   * The copy of the gem activity `id` on the host item, in the socket that
   * holds `gemInstanceId` now (found by identity, not position).
   */
  static async #gemActivity(actor, id, { hostItemUuid, gemInstanceId }) {
    if (!gemInstanceId) return null;
    const host = Array.from(actor.items ?? []).find((item) => item?.uuid === hostItemUuid) ?? null;
    if (!host) return null;
    const slotIndex = SocketStore.peekSlots(host).findIndex((slot) => slot?._gemInstanceId === gemInstanceId);
    if (slotIndex < 0) return null;
    return GemActivityConsequence.#activities(host).find((activity) => {
      const origin = activity?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
      return origin?.sourceId === id && Number(origin?.slot) === slotIndex;
    }) ?? null;
  }

  static #onActor(item, actor) {
    return item?.parent?.uuid === actor.uuid || item?.actor?.uuid === actor.uuid;
  }

  static #activities(item) {
    const activities = item?.system?.activities;
    if (!activities) return [];
    if (Array.isArray(activities.contents)) return activities.contents;
    if (typeof activities.values === "function") return Array.from(activities.values());
    return Object.values(activities);
  }

  static async #fromUuid(uuid) {
    if (typeof uuid !== "string" || !uuid) return null;
    try {
      return await globalThis.fromUuid?.(uuid) ?? null;
    } catch {
      return null;
    }
  }

  static #users() {
    const users = globalThis.game?.users;
    if (!users) return [];
    return Array.from(users.contents ?? (typeof users.values === "function" ? users.values() : users));
  }
}
