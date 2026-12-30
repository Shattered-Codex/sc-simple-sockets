import { Constants } from "../Constants.js";

export class HostItemUpdateService {
  /** The live document of `item` (an embedded gem copy resolves to its host), or `item` itself when there is none. */
  static resolve(item) {
    if (!item?.id) {
      return item ?? null;
    }

    const root = HostItemUpdateService.#resolveRootItem(item);
    return HostItemUpdateService.#resolveByUuid(root?.uuid)
      ?? root?.parent?.items?.get?.(root.id)
      ?? root?.actor?.items?.get?.(root.id)
      ?? game?.items?.get?.(root.id)
      ?? root
      ?? item;
  }

  /**
   * Like `resolve`, for a write that waited: null once an actor's item is gone
   * with its actor or token, instead of the document that was left behind.
   */
  static resolveExisting(item) {
    const root = item?.id ? HostItemUpdateService.#resolveRootItem(item) : null;
    const actor = root?.parent?.documentName === "Actor" ? root.parent : root?.actor;
    if (!actor) {
      return HostItemUpdateService.resolve(item);
    }

    const token = actor.token;
    const owner = token ?? actor;
    const collection = token?.parent?.tokens ?? owner.collection;
    const current = typeof collection?.get === "function" ? collection.get(owner.id) : owner;
    // A reassigned or reset token can still leave the old actor and items reachable.
    if (!current || (token && current.actor !== actor)) return null;
    return (token ? actor : current).items?.get?.(root.id) ?? null;
  }

  static async update(hostItem, data, options = {}) {
    const item = HostItemUpdateService.resolve(hostItem);
    if (!item) {
      return null;
    }

    if (item.actor) {
      const [updated] = await item.actor.updateEmbeddedDocuments("Item", [{
        _id: item.id,
        ...data
      }], options);
      return updated ?? item.actor.items.get(item.id) ?? item;
    }

    const operation = {
      ...options,
      parent: null,
      parentUuid: null
    };
    if (item.pack) {
      operation.pack = item.pack;
    }

    try {
      const [updated] = await item.constructor.updateDocuments([{
        _id: item.id,
        ...data
      }], operation);
      return updated ?? game?.items?.get?.(item.id) ?? item;
    } catch (error) {
      if (Constants.isDebugEnabled()) {
        console.error(`[${Constants.MODULE_ID}] HostItemUpdateService.update failed`, {
          error,
          itemUuid: item?.uuid ?? null,
          itemId: item?.id ?? null,
          itemParentDocumentName: item?.parent?.documentName ?? null,
          itemParentUuid: item?.parent?.uuid ?? null,
          optionsParentDocumentName: options?.parent?.documentName ?? null,
          optionsParentUuid: options?.parent?.uuid ?? null,
          optionsParentUuidRaw: options?.parentUuid ?? null,
          operationParentDocumentName: operation?.parent?.documentName ?? null,
          operationParentUuid: operation?.parent?.uuid ?? null,
          operationParentUuidRaw: operation?.parentUuid ?? null
        });
      }
      throw error;
    }
  }

  static #resolveRootItem(item) {
    let current = item ?? null;
    const visited = new Set();

    while (current?.documentName === "Item" && current?.parent?.documentName === "Item") {
      const key = current.uuid ?? current.id ?? null;
      if (key && visited.has(key)) {
        break;
      }
      if (key) {
        visited.add(key);
      }
      current = current.parent;
    }

    return current ?? item ?? null;
  }

  static #resolveByUuid(uuid) {
    if (typeof uuid !== "string" || !uuid.length) {
      return null;
    }

    try {
      const syncResolved = typeof fromUuidSync === "function" ? fromUuidSync(uuid, { strict: false }) : null;
      if (syncResolved?.documentName === "Item") {
        return syncResolved;
      }
    } catch {
      // Fall through to collection lookups.
    }

    return null;
  }
}
