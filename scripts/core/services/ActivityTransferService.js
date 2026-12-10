import { ItemResolver } from "../ItemResolver.js";
import { Compatibility } from "../support/Compatibility.js";
import { Constants } from "../Constants.js";
import { ActivityReferenceRemapper } from "./ActivityReferenceRemapper.js";
import { HostItemUpdateService } from "../support/HostItemUpdateService.js";
import { ItemSheetSync } from "../support/ItemSheetSync.js";
import { Dnd5eActivityCompatibility } from "../support/Dnd5eActivityCompatibility.js";

export class ActivityTransferService {
  static UPDATE_OPTION_SKIP_RECONCILE = "skipActivityReconcile";
  static UPDATE_OPTION_SKIP_REMOVE_EXISTING = "skipRemoveExisting";
  static UPDATE_OPTION_EXTRA_UPDATE_DATA = "extraUpdateData";
  static UPDATE_OPTION_EFFECT_ID_MAP = "effectIdMap";
  /**
   * Gem events: `{ controlled: [gemActivityId], granted: [gemActivityId] }`.
   * A controlled activity is copied only when it is granted (architecture.md §13.2).
   */
  static UPDATE_OPTION_ACTIVITY_SELECTION = "activitySelection";
  /**
   * Gem events, a grant swap (architecture.md §15.2): `{ remove: [hostActivityId] }`.
   * The slot's other copies stay; the removed ones are deleted and the new
   * ones added in the same update, and the slot's socketActivities entry is
   * merged instead of replaced.
   */
  static UPDATE_OPTION_APPEND = "appendActivities";
  /** Gem events: `{ [gemActivityId]: tempId }`, the copies a temporary grant makes (§17.3). */
  static UPDATE_OPTION_TEMP = "temporaryActivities";

  static async applyFromGem(hostItem, slotIndex, gemItem, options = {}) {
    hostItem = ItemSheetSync.resolve(hostItem);
    if (!hostItem || !gemItem) return;
    if (!ActivityTransferService.#hasActivitiesField(hostItem)) {
      return;
    }

    const { extraUpdateData, updateOptions, effectIdMap, activitySelection, append, temporary } = ActivityTransferService.#splitUpdateOptions(options);

    if (!append && !options?.[Constants.MODULE_ID]?.[ActivityTransferService.UPDATE_OPTION_SKIP_REMOVE_EXISTING]) {
      await ActivityTransferService.removeForSlot(hostItem, slotIndex, options);
    }
    // A swap writes its removals and the slot entry field by field with whatever it adds:
    // the whole entry written at once would merge with the stored one and keep removed metadata.
    const entryPath = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}.${slotIndex}`;
    const withAppend = (data, created = {}) => {
      if (!append) return data;
      const { [entryPath]: _wholeEntry, ...rest } = data;
      return { ...rest, ...ActivityTransferService.#appendUpdate(hostItem, slotIndex, gemItem, append, created) };
    };

    const identity = ItemResolver.getSourceMeta(gemItem);
    const sourceActivities = gemItem.system?.activities?.contents ?? [];
    if (!sourceActivities.length) {
      if (Object.keys(withAppend(extraUpdateData)).length) {
        await ActivityTransferService.#updateHostItem(hostItem, withAppend(extraUpdateData), updateOptions, {
          reason: "extraUpdateData-only"
        });
      }
      return;
    }

    const createdIds = [];
    const activityMeta = {};
    const activityIdMap = new Map();
    // Every activity is written by the single host update below, the way
    // Item5e#createActivity writes one: a write per activity costs a server
    // round trip, a sheet render and a reconcile pass each.
    const payloads = {};
    let sort = ActivityTransferService.#nextActivitySort(hostItem);
    for (const activity of sourceActivities) {
      if (activitySelection.controlled.has(activity.id) && !activitySelection.granted.has(activity.id)) continue;
      const original = activity.toObject();
      const type = original.type;
      const config = CONFIG.DND5E.activityTypes[type];
      if (!config) continue;
      const ActivityClass = config.documentClass;
      if (typeof ActivityClass?.availableForItem === "function"
        && ActivityClass.availableForItem(hostItem) === false) {
        if (Constants.isDebugEnabled()) {
          console.warn(
            `[${Constants.MODULE_ID}] skipping incompatible activity type "${type}" for host item type "${hostItem?.type ?? "unknown"}"`
          );
        }
        continue;
      }

      const createData = foundry.utils.deepClone(original);
      delete createData._id;
      ActivityTransferService.#remapActivityEffectReferences(createData, effectIdMap, gemItem);
      createData.flags ??= {};
      createData.flags[Constants.MODULE_ID] ??= {};
      const tempId = temporary[activity.id] ?? null;
      createData.flags[Constants.MODULE_ID][Constants.FLAG_SOURCE_GEM] = {
        uuid: gemItem.uuid,
        slot: slotIndex,
        sourceId: activity.id,
        ...(tempId ? { temp: tempId } : {})
      };

      const doc = new ActivityClass({ type, ...createData }, { parent: hostItem });
      if (doc._preCreate(createData) === false) {
        continue;
      }

      const payload = doc.toObject();
      ActivityTransferService.#sanitizeTransferredActivityPayload(payload, hostItem);

      const newId = payload._id ?? doc.id ?? foundry.utils.randomID();
      payloads[newId] = { ...payload, _id: newId, sort };
      sort += ActivityTransferService.#SORT_STEP;
      createdIds.push(newId);
      activityIdMap.set(String(activity.id), String(newId));
      activityMeta[newId] = {
        sourceId: activity.id,
        hostActivityId: newId,
        slot: slotIndex,
        gemImg: identity.img,
        gemName: identity.name,
        gemUuid: gemItem.uuid,
        activityName: original.name,
        ...(tempId ? { temp: tempId } : {})
      };
    }

    if (!createdIds.length) {
      if (Object.keys(withAppend(extraUpdateData)).length) {
        await ActivityTransferService.#updateHostItem(hostItem, withAppend(extraUpdateData), updateOptions, {
          reason: "applyFromGem-no-created-activities"
        });
      }
      return;
    }

    const flagPayload = {
      gemUuid: gemItem.uuid,
      gemName: identity.name,
      gemImg: identity.img,
      activityIds: createdIds,
      activityMeta
    };

    const updateData = { ...extraUpdateData };
    // References between the gem's own activities point at the new ids.
    const remapped = ActivityReferenceRemapper.buildUpdateData(sourceActivities, activityIdMap);
    for (const [path, value] of Object.entries(remapped)) {
      const [id, ...rest] = path.slice("system.activities.".length).split(".");
      foundry.utils.setProperty(payloads[id], rest.join("."), value);
    }
    for (const [id, payload] of Object.entries(payloads)) {
      updateData[`system.activities.${id}`] = payload;
    }
    const flagPath = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}.${slotIndex}`;
    updateData[flagPath] = flagPayload;
    await ActivityTransferService.#updateHostItem(hostItem, withAppend(updateData, { ids: createdIds, meta: activityMeta }), updateOptions, {
      reason: "applyFromGem"
    });
  }

  /**
   * The update data of a swap (UPDATE_OPTION_APPEND): the removed copies
   * deleted, and the slot's socketActivities entry kept with them out and
   * the `created` ones in. The entry is written field by field, with an
   * explicit deletion per removed activityMeta key, as buildSlotRemovalUpdate
   * does. Copies of other gems or slots are never touched.
   */
  static #appendUpdate(hostItem, slotIndex, gemItem, append, { ids = [], meta = {} } = {}) {
    const data = {};
    const activitySource = hostItem.toObject().system?.activities ?? {};
    const removed = new Set(append.remove);
    for (const id of removed) {
      if (Object.prototype.hasOwnProperty.call(activitySource, id)) Compatibility.addDeletion(data, `system.activities.${id}`);
    }
    const path = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}.${slotIndex}`;
    const stored = hostItem.getFlag(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)?.[slotIndex];
    const entry = stored && typeof stored === "object" ? stored : null;
    const keptIds = (Array.isArray(entry?.activityIds) ? entry.activityIds : []).filter((id) => !removed.has(id));
    const activityIds = [...keptIds, ...ids.filter((id) => !keptIds.includes(id))];
    if (!activityIds.length) {
      if (entry) Compatibility.addDeletion(data, path);
      return data;
    }
    if (!entry) {
      const identity = ItemResolver.getSourceMeta(gemItem);
      data[path] = { gemUuid: gemItem.uuid, gemName: identity.name, gemImg: identity.img, activityIds, activityMeta: meta };
      return data;
    }
    data[`${path}.activityIds`] = activityIds;
    for (const id of Object.keys(entry.activityMeta ?? {})) {
      if (removed.has(id)) Compatibility.addDeletion(data, `${path}.activityMeta.${id}`);
    }
    for (const [id, value] of Object.entries(meta)) data[`${path}.activityMeta.${id}`] = value;
    return data;
  }

  /**
   * Removes some copies of socketed activities (a temporary grant that ends):
   * `removals` maps a slot to host activity ids. One host update deletes them
   * and their socketActivities metadata, with the options' extra update data
   * (the sockets) in the same write.
   */
  static async removeCopies(hostItem, removals, options = {}) {
    hostItem = ItemSheetSync.resolve(hostItem);
    if (!hostItem) return;
    const { extraUpdateData, updateOptions } = ActivityTransferService.#splitUpdateOptions(options);
    const data = { ...extraUpdateData };
    if (ActivityTransferService.#hasActivitiesField(hostItem)) {
      for (const [slotIndex, ids] of removals) {
        if (ids.length) Object.assign(data, ActivityTransferService.#appendUpdate(hostItem, slotIndex, null, { remove: ids }));
      }
    }
    if (Object.keys(data).length) {
      await ActivityTransferService.#updateHostItem(hostItem, data, updateOptions, { reason: "removeCopies" });
    }
  }

  static async removeForSlot(hostItem, slotIndex, options = {}) {
    hostItem = ItemSheetSync.resolve(hostItem);
    if (!hostItem || !ActivityTransferService.#hasActivitiesField(hostItem)) {
      return;
    }

    const { extraUpdateData, updateOptions } = ActivityTransferService.#splitUpdateOptions(options);
    const flag = hostItem.getFlag(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES);
    const slotData = flag?.[slotIndex];
    const ids = new Set(Array.isArray(slotData?.activityIds) ? slotData.activityIds : []);
    const meta = slotData?.activityMeta ?? {};

    const activitySource = hostItem.toObject().system?.activities ?? {};
    for (const [activityId, activity] of Object.entries(activitySource)) {
      const sourceGem = activity?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
      if (Number(sourceGem?.slot) === Number(slotIndex)) {
        ids.add(activityId);
      }
    }

    if (!ids.size) {
      if (Object.keys(extraUpdateData).length) {
        await ActivityTransferService.#updateHostItem(hostItem, extraUpdateData, updateOptions, {
          reason: "removeForSlot-extraUpdateData-only"
        });
      }
      return;
    }

    const collection = hostItem.system?.activities;
    const updateData = {
      [`flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}.${slotIndex}`]: null
    };

    const idsToDelete = [];
    for (const id of ids) {
      const hasActivity = Object.prototype.hasOwnProperty.call(activitySource, id);
      if (!hasActivity && !collection?.has?.(id)) {
        continue;
      }
      idsToDelete.push(id);
      const source = meta[id]?.sourceId;
      if (source) {
        const activity = collection?.get?.(id);
        if (activity && !activity.cachedSpell) {
          const cached = activity.toObject();
          if (cached.spell?.uuid && foundry.utils.getType(cached.spell.uuid) === "string") {
            updateData[`flags.${Constants.MODULE_ID}.cachedSpells`] ??= {};
            updateData[`flags.${Constants.MODULE_ID}.cachedSpells`][cached.spell.uuid] = true;
          }
        }
      }
    }

    for (const id of idsToDelete) {
      Compatibility.addDeletion(updateData, `system.activities.${id}`);
    }

    await ActivityTransferService.#updateHostItem(hostItem, {
      ...updateData,
      ...extraUpdateData
    }, updateOptions, {
      reason: "removeForSlot"
    });
  }

  /**
   * Writes the spent uses of the host's copies of a slot's activities back
   * into the gem's data, before those copies are removed. The gem data was
   * captured when the gem was socketed; uses spent or recovered since then
   * only exist on the host copies.
   * @param {Item} hostItem The item holding the socket.
   * @param {number} slotIndex The socket the gem leaves.
   * @param {object|null} gemData The expanded gem source, changed in place.
   * @returns {object|null} gemData.
   */
  static copySpentUsesToGem(hostItem, slotIndex, gemData) {
    hostItem = ItemSheetSync.resolve(hostItem);
    const gemActivities = gemData?.system?.activities;
    if (!hostItem || !gemActivities || typeof gemActivities !== "object") {
      return gemData;
    }

    const slotData = hostItem.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES)?.[slotIndex];
    const listedIds = new Set(Array.isArray(slotData?.activityIds) ? slotData.activityIds : []);
    const meta = slotData?.activityMeta ?? {};
    const hostActivities = hostItem.toObject().system?.activities ?? {};
    for (const [hostActivityId, activity] of Object.entries(hostActivities)) {
      const sourceGem = activity?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
      // The activity's own link decides; older transfers only listed the
      // activity under its slot in the socketActivities flag.
      const inSlot = sourceGem?.slot != null
        ? Number(sourceGem.slot) === Number(slotIndex)
        : listedIds.has(hostActivityId) || Boolean(meta[hostActivityId]);
      if (!inSlot) continue;

      const sourceId = sourceGem?.sourceId ?? meta[hostActivityId]?.sourceId;
      const target = sourceId ? gemActivities[sourceId] : null;
      const spent = Number(activity?.uses?.spent);
      if (!target || typeof target !== "object" || !Number.isFinite(spent)) continue;

      target.uses = { ...(target.uses ?? {}), spent };
    }
    return gemData;
  }

  /**
   * Update data that keeps transferred activities and the socketActivities
   * flag pointing at the same sockets once `removedIndex` is spliced out of
   * the socket list: every later socket moves down by one. Meant to be written
   * in the same update as the new socket list.
   * @param {Item} hostItem The item losing a socket.
   * @param {number} removedIndex The socket being removed.
   * @returns {object} Flattened update data; empty when nothing moves.
   */
  static buildSlotRemovalUpdate(hostItem, removedIndex) {
    hostItem = ItemSheetSync.resolve(hostItem);
    const updateData = {};
    if (!hostItem || !Number.isInteger(removedIndex) || removedIndex < 0) {
      return updateData;
    }

    const sourceFlagPath = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOURCE_GEM}.slot`;
    const activities = hostItem.toObject().system?.activities ?? {};
    for (const [activityId, activity] of Object.entries(activities)) {
      const slot = Number(activity?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM]?.slot);
      if (Number.isInteger(slot) && slot > removedIndex) {
        updateData[`system.activities.${activityId}.${sourceFlagPath}`] = slot - 1;
      }
    }

    const stored = hostItem.getFlag?.(Constants.MODULE_ID, Constants.FLAG_SOCKET_ACTIVITIES);
    if (!stored || typeof stored !== "object") {
      return updateData;
    }
    const flagPath = `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}`;
    const moved = new Map();
    for (const [key, payload] of Object.entries(stored)) {
      const slot = Number(key);
      if (!Number.isInteger(slot) || slot <= removedIndex || !payload || typeof payload !== "object") continue;
      moved.set(slot - 1, {
        ...payload,
        activityMeta: Object.fromEntries(Object.entries(payload.activityMeta ?? {}).map(([id, meta]) => [
          id,
          meta && typeof meta === "object" ? { ...meta, slot: slot - 1 } : meta
        ]))
      });
    }

    // Entries are written field by field: an update merges objects, so a
    // whole entry written over another would keep the other's activityMeta.
    for (const key of Object.keys(stored)) {
      const slot = Number(key);
      if (Number.isInteger(slot) && slot >= removedIndex && !moved.has(slot)) {
        Compatibility.addDeletion(updateData, `${flagPath}.${key}`);
      }
    }
    for (const [slot, payload] of moved) {
      const current = stored[slot];
      if (!current || typeof current !== "object") {
        updateData[`${flagPath}.${slot}`] = payload;
        continue;
      }
      for (const id of Object.keys(current.activityMeta ?? {})) {
        if (!Object.prototype.hasOwnProperty.call(payload.activityMeta, id)) {
          Compatibility.addDeletion(updateData, `${flagPath}.${slot}.activityMeta.${id}`);
        }
      }
      for (const [field, value] of Object.entries(payload)) {
        if (field === "activityMeta") {
          for (const [id, meta] of Object.entries(value)) {
            updateData[`${flagPath}.${slot}.activityMeta.${id}`] = meta;
          }
        } else {
          updateData[`${flagPath}.${slot}.${field}`] = value;
        }
      }
    }
    return updateData;
  }

  static async reconcileDerivedActivities(hostItem, _changes = {}, options = {}) {
    hostItem = ItemSheetSync.resolve(hostItem);
    if (!hostItem || !ActivityTransferService.#hasActivitiesField(hostItem)) {
      return;
    }
    if (options?.[Constants.MODULE_ID]?.[ActivityTransferService.UPDATE_OPTION_SKIP_RECONCILE]) {
      return;
    }
    if (!ActivityTransferService.#shouldReconcile(_changes)) {
      return;
    }

    const source = hostItem.toObject();
    const moduleFlags = source.flags?.[Constants.MODULE_ID] ?? {};
    const storedSocketActivities = moduleFlags[Constants.FLAG_SOCKET_ACTIVITIES];
    const sockets = Array.isArray(moduleFlags[Constants.FLAGS.sockets]) ? moduleFlags[Constants.FLAGS.sockets] : [];
    const activities = ActivityTransferService.#getActivityMap(source);

    if (!Object.keys(activities).length && (!storedSocketActivities || typeof storedSocketActivities !== "object")) {
      return;
    }

    const rebuiltSocketActivities = ActivityTransferService.#buildSocketActivityFlag(
      activities,
      storedSocketActivities,
      sockets,
      hostItem.name
    );
    const flagsChanged = ActivityTransferService.#stableStringify(rebuiltSocketActivities)
      !== ActivityTransferService.#stableStringify(storedSocketActivities ?? {});

    if (!flagsChanged) {
      return;
    }

    const reconcileOpts = {
      [Constants.MODULE_ID]: {
        ...(options?.[Constants.MODULE_ID] ?? {}),
        [ActivityTransferService.UPDATE_OPTION_SKIP_RECONCILE]: true
      }
    };
    if (options?.render === false) reconcileOpts.render = false;
    await ActivityTransferService.#updateHostItem(hostItem, {
      [`flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}`]: rebuiltSocketActivities
    }, reconcileOpts, {
      reason: "reconcileDerivedActivities"
    });
  }

  static #getActivityMap(item) {
    const source = item?.toObject?.() ?? item ?? {};
    const activities = source.system?.activities;
    if (!activities || typeof activities !== "object" || Array.isArray(activities)) {
      return {};
    }

    return Object.fromEntries(
      Object.entries(activities)
        .filter(([, activity]) => ActivityTransferService.#isValidActivity(activity))
    );
  }

  static #primeActivitySource(item) {
    const activities = ActivityTransferService.#getActivityMap(item);
    if (item?.updateSource) {
      item.updateSource({ "system.activities": activities });
    }
    return activities;
  }

  static #isValidActivity(activity) {
    return Boolean(
      activity
      && typeof activity === "object"
      && typeof activity.type === "string"
      && activity.type.length
    );
  }

  static #hasActivitiesField(item) {
    return item?.system && Object.prototype.hasOwnProperty.call(item.system, "activities");
  }

  static #shouldReconcile(changes) {
    if (!changes || typeof changes !== "object") {
      return false;
    }

    const getProperty = foundry?.utils?.getProperty;
    if (typeof getProperty === "function") {
      if (getProperty(changes, "system.activities")) return true;
      if (getProperty(changes, `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}`)) return true;
      if (getProperty(changes, `flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`)) return true;
    }

    return Object.keys(changes).some((key) => (
      key === "system.activities"
      || key.startsWith("system.activities.")
      || key === `flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}`
      || key.startsWith(`flags.${Constants.MODULE_ID}.${Constants.FLAG_SOCKET_ACTIVITIES}.`)
      || key === `flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}`
      || key.startsWith(`flags.${Constants.MODULE_ID}.${Constants.FLAGS.sockets}.`)
    ));
  }

  static #buildSocketActivityFlag(activities, existingFlag, sockets, fallbackName) {
    const rebuilt = {};

    for (const [activityId, activity] of Object.entries(activities ?? {})) {
      const sourceGem = activity?.flags?.[Constants.MODULE_ID]?.[Constants.FLAG_SOURCE_GEM];
      const slotIndex = Number(sourceGem?.slot);
      if (!Number.isInteger(slotIndex) || slotIndex < 0) continue;

      const slotKey = String(slotIndex);
      const previous = existingFlag?.[slotKey] ?? {};
      const previousMeta = previous.activityMeta?.[activityId] ?? {};
      const slot = Array.isArray(sockets) ? sockets[slotIndex] : sockets?.[slotKey];

      const prevGemImg1 = previous.gemImg !== Constants.SOCKET_SLOT_IMG ? previous.gemImg : null;
      rebuilt[slotKey] ??= {
        gemUuid: previous.gemUuid ?? sourceGem?.uuid ?? slot?.gem?.uuid ?? null,
        gemName: ItemResolver.getSnapshotMeta(slot?._gemData)?.name || slot?.gem?.name || previous.gemName || slot?.name || fallbackName,
        gemImg: ItemResolver.getSnapshotMeta(slot?._gemData)?.img || slot?.gem?.img || prevGemImg1 || Constants.SOCKET_SLOT_IMG,
        activityIds: [],
        activityMeta: {}
      };

      rebuilt[slotKey].activityIds.push(activityId);
      rebuilt[slotKey].activityMeta[activityId] = {
        sourceId: previousMeta.sourceId ?? sourceGem?.sourceId ?? null,
        hostActivityId: activityId,
        slot: slotIndex,
        gemImg: rebuilt[slotKey].gemImg,
        gemName: rebuilt[slotKey].gemName,
        gemUuid: previousMeta.gemUuid ?? rebuilt[slotKey].gemUuid,
        activityName: previousMeta.activityName ?? activity?.name ?? null
      };
    }

    for (const [slotKey, payload] of Object.entries(existingFlag ?? {})) {
      const slotIndex = Number(slotKey);
      if (!Number.isInteger(slotIndex) || slotIndex < 0) continue;

      for (const activityId of Array.isArray(payload?.activityIds) ? payload.activityIds : []) {
        if (!activities?.[activityId]) continue;
        if (rebuilt[slotKey]?.activityMeta?.[activityId]) continue;

        const previousMeta = payload?.activityMeta?.[activityId] ?? {};
        const slot = Array.isArray(sockets) ? sockets[slotIndex] : sockets?.[slotKey];
        const prevGemImg2 = payload?.gemImg !== Constants.SOCKET_SLOT_IMG ? payload?.gemImg : null;
        rebuilt[slotKey] ??= {
          gemUuid: payload?.gemUuid ?? slot?.gem?.uuid ?? null,
          gemName: ItemResolver.getSnapshotMeta(slot?._gemData)?.name || slot?.gem?.name || payload?.gemName || slot?.name || fallbackName,
          gemImg: ItemResolver.getSnapshotMeta(slot?._gemData)?.img || slot?.gem?.img || prevGemImg2 || Constants.SOCKET_SLOT_IMG,
          activityIds: [],
          activityMeta: {}
        };

        rebuilt[slotKey].activityIds.push(activityId);
        rebuilt[slotKey].activityMeta[activityId] = {
          sourceId: previousMeta.sourceId ?? null,
          hostActivityId: activityId,
          slot: slotIndex,
          gemImg: rebuilt[slotKey].gemImg,
          gemName: rebuilt[slotKey].gemName,
          gemUuid: previousMeta.gemUuid ?? rebuilt[slotKey].gemUuid,
          activityName: previousMeta.activityName ?? activities[activityId]?.name ?? null
        };
      }
    }

    for (const payload of Object.values(rebuilt)) {
      payload.activityIds.sort((left, right) => String(left).localeCompare(String(right)));
    }

    return rebuilt;
  }

  static #stableStringify(value) {
    try {
      return JSON.stringify(ActivityTransferService.#sortValue(value ?? {}));
    } catch {
      return "";
    }
  }

  static #sortValue(value) {
    if (Array.isArray(value)) {
      return value.map((entry) => ActivityTransferService.#sortValue(entry));
    }
    if (!value || typeof value !== "object") {
      return value;
    }
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, ActivityTransferService.#sortValue(entry)])
    );
  }

  static #splitUpdateOptions(options = {}) {
    const moduleOptions = options?.[Constants.MODULE_ID];
    const extraUpdateData = (moduleOptions && typeof moduleOptions === "object")
      ? foundry.utils.deepClone(moduleOptions[ActivityTransferService.UPDATE_OPTION_EXTRA_UPDATE_DATA] ?? {})
      : {};
    const effectIdMap = ActivityTransferService.#normalizeEffectIdMap(
      moduleOptions?.[ActivityTransferService.UPDATE_OPTION_EFFECT_ID_MAP]
    );
    const rawAppend = moduleOptions?.[ActivityTransferService.UPDATE_OPTION_APPEND];
    const append = rawAppend && typeof rawAppend === "object"
      ? { remove: Array.isArray(rawAppend.remove) ? rawAppend.remove.map(String) : [] }
      : null;
    const rawTemporary = moduleOptions?.[ActivityTransferService.UPDATE_OPTION_TEMP];
    const temporary = rawTemporary && typeof rawTemporary === "object" ? { ...rawTemporary } : {};
    const rawSelection = moduleOptions?.[ActivityTransferService.UPDATE_OPTION_ACTIVITY_SELECTION];
    const activitySelection = {
      controlled: new Set(Array.isArray(rawSelection?.controlled) ? rawSelection.controlled : []),
      granted: new Set(Array.isArray(rawSelection?.granted) ? rawSelection.granted : [])
    };

    const updateOptions = { ...options };
    if (moduleOptions && typeof moduleOptions === "object") {
      const nextModuleOptions = { ...moduleOptions };
      delete nextModuleOptions[ActivityTransferService.UPDATE_OPTION_EXTRA_UPDATE_DATA];
      delete nextModuleOptions[ActivityTransferService.UPDATE_OPTION_SKIP_REMOVE_EXISTING];
      delete nextModuleOptions[ActivityTransferService.UPDATE_OPTION_EFFECT_ID_MAP];
      delete nextModuleOptions[ActivityTransferService.UPDATE_OPTION_ACTIVITY_SELECTION];
      delete nextModuleOptions[ActivityTransferService.UPDATE_OPTION_APPEND];
      delete nextModuleOptions[ActivityTransferService.UPDATE_OPTION_TEMP];
      if (Object.keys(nextModuleOptions).length) {
        updateOptions[Constants.MODULE_ID] = nextModuleOptions;
      } else {
        delete updateOptions[Constants.MODULE_ID];
      }
    }

    return { extraUpdateData, updateOptions, effectIdMap, activitySelection, append, temporary };
  }

  static #normalizeEffectIdMap(value) {
    if (value instanceof Map) {
      return value;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return new Map();
    }
    return new Map(
      Object.entries(value)
        .map(([sourceId, createdId]) => [String(sourceId), String(createdId)])
        .filter(([sourceId, createdId]) => sourceId && createdId)
    );
  }

  static #remapActivityEffectReferences(activityData, effectIdMap, gemItem) {
    if (!effectIdMap?.size || !Array.isArray(activityData?.effects)) {
      return;
    }
    activityData.effects = activityData.effects.map((effectRef) => (
      Dnd5eActivityCompatibility.remapEffectReference(effectRef, effectIdMap, gemItem)
    ));
  }

  static #sanitizeTransferredActivityPayload(payload, hostItem) {
    if (!payload || typeof payload !== "object") {
      return payload;
    }

    // Sidebar/world items reject nested Item document payloads inside activity data.
    // Actor-owned items tolerate this better because their parent can embed Items,
    // but transferred activities should still resolve their owning item from parent.
    delete payload.item;
    delete payload.parent;

    if (!hostItem?.actor && payload.consumption && typeof payload.consumption === "object") {
      const targets = Array.isArray(payload.consumption.targets) ? payload.consumption.targets : [];
      payload.consumption.targets = targets.map((target) => {
        if (!target || typeof target !== "object") {
          return target;
        }

        const nextTarget = foundry.utils.deepClone(target);
        if (nextTarget.type === "itemUses") {
          delete nextTarget.target;
        }
        return nextTarget;
      });
    }

    return payload;
  }

  static get #SORT_STEP() {
    return globalThis.CONST?.SORT_INTEGER_DENSITY ?? 100000;
  }

  static #nextActivitySort(hostItem) {
    const sorts = Array.from(hostItem.system?.activities ?? [], (activity) => Number(activity?.sort) || 0);
    return sorts.length ? Math.max(...sorts) + ActivityTransferService.#SORT_STEP : 0;
  }

  static async #updateHostItem(hostItem, updateData, updateOptions, context = {}) {
    try {
      return await HostItemUpdateService.update(hostItem, updateData, updateOptions);
    } catch (error) {
      if (Constants.isDebugEnabled()) {
        const flattenObject = foundry?.utils?.flattenObject;
        const flattened = typeof flattenObject === "function" ? flattenObject(updateData) : {};
        const activityPaths = Object.keys(flattened).filter((key) => key.startsWith("system.activities."));
        const resolved = HostItemUpdateService.resolve(hostItem);
        console.error(`[${Constants.MODULE_ID}] host item update failed`, {
          error,
          reason: context.reason ?? "unknown",
          hostItemUuid: hostItem?.uuid ?? null,
          hostItemId: hostItem?.id ?? null,
          hostItemName: hostItem?.name ?? null,
          hostItemParentDocumentName: hostItem?.parent?.documentName ?? null,
          hostItemParentUuid: hostItem?.parent?.uuid ?? null,
          resolvedWorldItemMatches: Boolean(hostItem?.id && game?.items?.get?.(hostItem.id) === hostItem),
          resolvedHostItemUuid: resolved?.uuid ?? null,
          resolvedHostItemParentDocumentName: resolved?.parent?.documentName ?? null,
          resolvedHostItemParentUuid: resolved?.parent?.uuid ?? null,
          updateKeys: Object.keys(updateData ?? {}),
          activityPaths,
          activityPathSamples: activityPaths.slice(0, 10).map((path) => ({
            path,
            keys: updateData[path] && typeof updateData[path] === "object" ? Object.keys(updateData[path]) : null
          }))
        });
      }
      throw error;
    }
  }
}
