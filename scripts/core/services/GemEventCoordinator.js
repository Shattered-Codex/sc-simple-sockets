import { GemEventIndex } from "./GemEventIndex.js";

/**
 * The one client that runs an actor's automations (architecture.md §19.1):
 * the active GM, or, with no GM online, that actor's connected owner with
 * the lowest id. Both are cached, the fallback per indexed actor, so a hook
 * compares ids in O(1) and never lists users. Recomputed on connections,
 * ownership changes and when actors join the index.
 */
export class GemEventCoordinator {
  static #activeGmId = null;
  /** actorUuid → userId, only for indexed actors */
  static #fallback = new Map();
  static #registered = false;

  /** O(1): the user that runs this actor's automations, or null. */
  static executorId(actor) {
    return GemEventCoordinator.#activeGmId ?? GemEventCoordinator.#fallback.get(actor?.uuid) ?? null;
  }

  static isExecutor(actor) {
    const id = GemEventCoordinator.executorId(actor);
    return id !== null && id === globalThis.game?.user?.id;
  }

  static refreshGm() {
    const gm = globalThis.game?.users?.activeGM ?? null;
    GemEventCoordinator.#activeGmId = gm && gm.active !== false ? gm.id : null;
  }

  static refreshActor(actor) {
    if (!actor?.uuid) return;
    const owner = GemEventCoordinator.#users()
      .filter((user) => user?.active && !user.isGM && actor.testUserPermission?.(user, "OWNER"))
      .sort((left, right) => String(left.id).localeCompare(String(right.id)))[0];
    if (owner) GemEventCoordinator.#fallback.set(actor.uuid, owner.id);
    else GemEventCoordinator.#fallback.delete(actor.uuid);
  }

  static refreshAll() {
    GemEventCoordinator.refreshGm();
    GemEventCoordinator.#fallback.clear();
    for (const actor of GemEventIndex.indexedActors()) GemEventCoordinator.refreshActor(actor);
  }

  /**
   * Whether an actor or token update changes who owns it. Reads direct
   * properties of the expanded changes the hooks deliver: no key enumeration.
   */
  static touchesOwnership(changes) {
    if (!changes || typeof changes !== "object") return false;
    return changes.ownership !== undefined
      || changes.actorLink !== undefined
      || changes.actorId !== undefined
      || changes.delta?.ownership !== undefined;
  }

  /** Test support. */
  static reset() {
    GemEventCoordinator.#activeGmId = null;
    GemEventCoordinator.#fallback.clear();
    GemEventCoordinator.#registered = false;
  }

  static register() {
    if (GemEventCoordinator.#registered) return;
    GemEventCoordinator.#registered = true;
    Hooks.once("ready", () => GemEventCoordinator.refreshAll());
    Hooks.on("userConnected", () => GemEventCoordinator.refreshAll());
    GemEventIndex.onBatchIndexed((actors) => actors.forEach((actor) => GemEventCoordinator.refreshActor(actor)));
    // Hot: every actor update. Cold or empty index, then this actor, before reading the changes.
    Hooks.on("updateActor", (actor, changes) => {
      if (!GemEventIndex.isIndexed(actor)) return;
      if (GemEventCoordinator.touchesOwnership(changes)) GemEventCoordinator.refreshActor(actor);
    });
    // A new synthetic actor (link or base changed) arrives through the index batch listener above.
    Hooks.on("updateToken", (token, changes) => {
      if (!GemEventIndex.isIndexed(token?.actor)) return;
      if (GemEventCoordinator.touchesOwnership(changes)) GemEventCoordinator.refreshActor(token.actor);
    });
  }

  static #users() {
    const users = globalThis.game?.users;
    if (!users) return [];
    return Array.from(users.contents ?? users.values?.() ?? users);
  }
}
