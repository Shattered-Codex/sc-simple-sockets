import { Constants } from "../Constants.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { GemEventViewModelBuilder } from "../../domain/gems/events/GemEventViewModelBuilder.js";
import { GemEventEditorService } from "../services/GemEventEditorService.js";
import { GemEventInstanceService } from "../services/GemEventInstanceService.js";
import { gemEventLabel } from "./gemEventLabels.js";
import { buildGemEventsPaneContext } from "./gemEventsPaneContext.js";
import { GemEventsPaneUI } from "./GemEventsPaneUI.js";

/** What each consequence type takes when a document is dropped on its row. */
const DROPS = Object.freeze({
  effect: ["ActiveEffect"],
  removeEffect: ["ActiveEffect"],
  activity: ["Activity", "Item"],
  macro: ["Macro"]
});

/**
 * Connects the gem's +Details › Events pane to the logic side
 * (handoff/67/architecture-cr6.md §11): the view model for the template
 * context, and the editor service, the grant dialog, the inline effect
 * editor and Ask again for the pane's actions.
 *
 * Performance (§9): a gem without automations costs one flag read; the
 * dialogs load on first use; the pane's listeners are delegated on its root
 * (GemEventsPaneUI).
 */
export class GemEventsPane {
  /** The Events pane's template context for `item`, or `{ visible: false }`. */
  static buildContext(item) {
    if (!item) return { visible: false };
    const user = game.user;
    const socketSource = item[Constants.PROP_SOCKET_SOURCE] ?? null;
    // Fast path: a gem with no automations and no permanent record costs one
    // read of the module's flags. The GM gets the empty pane to add one;
    // anyone else, and a socketed copy, gets nothing, without the view model.
    if (!GemEventsPane.#hasEvents(item)) {
      return user?.isGM && !socketSource ? GemEventsPane.#emptyContext() : { visible: false };
    }
    try {
      const vm = GemEventViewModelBuilder.build({ item, user, socketSource });
      return buildGemEventsPaneContext(vm, {
        isGM: Boolean(user?.isGM),
        hostName: socketSource?.hostItem?.name ?? "",
        hintPrefix: vm.canEdit ? `sc-sockets-gem-hint-${foundry.utils.randomID()}` : "",
        open: GemEventsPaneUI.openIds(GemEventsPane.#paneKey(item))
      });
    } catch (error) {
      console.error(`[${Constants.MODULE_ID}] Failed to build the gem events pane`, error);
      return { visible: false };
    }
  }

  /** An automations config, or a permanent decision recorded on the gem (shown even without automations). */
  static #hasEvents(item) {
    const flags = item?.flags?.[Constants.MODULE_ID];
    return Boolean(flags?.[Constants.FLAG_GEM_EVENTS] || flags?.[GemEventSchema.FIXED_FLAG]);
  }

  static #empty = null;

  /** The GM's pane for a gem without automations: built once, the same for every gem. */
  static #emptyContext() {
    return GemEventsPane.#empty ??= buildGemEventsPaneContext({ mode: "edit", canEdit: true, automations: [], catalog: {} }, { isGM: true });
  }

  /** Binds the pane rendered inside `container` (the +Details tab) to `sheet.item`. */
  static bind(sheet, container) {
    const item = sheet?.item;
    if (!item) return;
    GemEventsPaneUI.bind(container, GemEventsPane.#actions(sheet, item), { scope: sheet, key: GemEventsPane.#paneKey(item) });
  }

  /**
   * The pane's identity: its open cards and its queue of writes. A gem opened
   * from a socket is a temporary document, possibly without a uuid, so its
   * socket names it; two socketed gems never share a key.
   */
  static #paneKey(item) {
    const source = item?.[Constants.PROP_SOCKET_SOURCE];
    if (!source?.hostItem) return String(item?.uuid ?? "");
    return `socket:${source.hostItem.uuid ?? source.hostItem.id}#${source.slotIndex}#${source.gemInstanceId ?? ""}`;
  }

  static #actions(sheet, item) {
    const edit = (method, ...args) => GemEventsPane.#call(GemEventEditorService, method, item, ...args);
    return {
      addAutomation: () => edit("addAutomation"),
      removeAutomation: (automationId) => edit("removeAutomation", automationId),
      moveAutomation: (automationId, place) => GemEventsPane.#move(GemEventSchema.read(item)?.automations, automationId, place,
        (toIndex) => edit("moveAutomation", automationId, toIndex)),
      setAutomation: (automationId, patch) => edit("setAutomation", automationId, patch),
      addConsequence: (automationId, type) => edit("addConsequence", automationId, type),
      removeConsequence: (automationId, consequenceId) => edit("removeConsequence", automationId, consequenceId),
      moveConsequence: (automationId, consequenceId, place) => GemEventsPane.#move(
        (GemEventSchema.read(item)?.automations ?? []).find((entry) => entry?.id === automationId)?.consequences, consequenceId, place,
        (toIndex) => edit("moveConsequence", automationId, consequenceId, toIndex)),
      updateConsequence: (automationId, consequenceId, patch) => edit("updateConsequence", automationId, consequenceId, patch),
      approveScript: (automationId, consequenceId) => edit("approveScript", automationId, consequenceId),
      openEditor: (automationId, consequenceId, action) => GemEventsPane.#openEditor(item, automationId, consequenceId, action),
      dropOnConsequence: (automationId, consequenceId, data) => GemEventsPane.#drop(item, automationId, consequenceId, data),
      setReference: (automationId, consequenceId, uuid) => GemEventsPane.#reference(item, automationId, consequenceId, uuid),
      askAgain: () => GemEventsPane.#askAgain(sheet, item)
    };
  }

  /** A consequence of the gem's stored config, or null. */
  /**
   * A reorder from the pane (GemEventsPanePlace), read against the list as it
   * is stored now, when the queued move runs: `{ step }` from where `id` is,
   * `{ to }` the place of that entry. A step past an end, or onto its own
   * place, changes nothing; an entry that is gone is refused.
   */
  static #move(list, id, place, write) {
    const ids = (Array.isArray(list) ? list : []).map((entry) => entry?.id);
    const from = ids.indexOf(id);
    const target = typeof place?.to === "string" ? ids.indexOf(place.to) : from + Math.sign(Number(place?.step) || 0);
    if (from < 0 || target < 0 && typeof place?.to === "string") return { success: false, reason: "move-missing" };
    if (target < 0 || target >= ids.length || target === from) return { success: true, changed: false };
    return write(target);
  }

  static consequenceAt(item, automationId, consequenceId) {
    const config = GemEventSchema.read(item);
    const automation = (config?.automations ?? []).find((entry) => entry?.id === automationId);
    const consequence = (automation?.consequences ?? []).find((entry) => entry?.id === consequenceId);
    return consequence ? { config, automation, consequence } : null;
  }

  /**
   * The editors that open in their own window: the inline effect (§5), and
   * the grant dialog for grant, regrant and tempGrant. Each saves through
   * the editor service; a closed editor changes nothing.
   */
  static async #openEditor(item, automationId, consequenceId, action) {
    const found = GemEventsPane.consequenceAt(item, automationId, consequenceId);
    if (!found) return { success: false, reason: "consequence-missing" };
    if (action === "createEffect" || action === "editEffect") {
      // Loaded on first use: its sheet class extends the world's AE sheet.
      const { GemInlineEffectEditor } = await import("./GemInlineEffectEditor.js");
      await GemInlineEffectEditor.open(found.consequence.effect ?? null, {
        actor: item.actor ?? null,
        onChange: (effect) => GemEventsPane.#call(GemEventEditorService, "updateConsequence", item, automationId, consequenceId,
          { effect, name: String(effect?.name ?? ""), img: String(effect?.img ?? "") })
      });
      return { success: true, changed: false };
    }
    if (action === "editGrant") return GemEventsPane.#openGrantDialog(item, found);
    if (action === "writeMacro" || action === "editMacro") return GemEventsPane.#openMacroEditor(item, found);
    if (action === "viewMacro") return GemEventsPane.#openMacroEditor(item, found, { readOnly: true });
    return { success: false, reason: "unknown-editor" };
  }

  /**
   * The editor of a macro of its own, loaded on first use with the world's
   * script rules (GemEventScriptTrust) and the variables a macro reads.
   * Saving writes `{ script, value: "" }`; the editor service approves the
   * text as it saves when this user may.
   */
  static async #openMacroEditor(item, { automation, consequence }, { readOnly = false } = {}) {
    const [{ GemInlineMacroEditor }, { GemEventScriptTrust }, { GemInlineMacro }, { GemConsequenceModel }] = await Promise.all([
      import("./GemInlineMacroEditor.js"),
      import("../services/GemEventScriptTrust.js"),
      import("../services/GemInlineMacro.js"),
      import("../../domain/gems/events/GemConsequenceModel.js")
    ]);
    GemInlineMacroEditor.open({
      // The pane's key, not the uuid: two gems opened from sockets may both have no uuid and the same ids.
      target: `${GemEventsPane.#paneKey(item)}-${automation.id}-${consequence.id}`,
      script: String(consequence.script ?? ""),
      subject: gemEventLabel(`Event.Title.${automation.event}`),
      trust: {
        mode: () => GemEventScriptTrust.mode(),
        isApproved: (text) => GemEventScriptTrust.isApproved(text),
        canApprove: () => GemEventScriptTrust.canApprove(),
        approve: (text) => GemEventScriptTrust.approve(text)
      },
      variables: GemInlineMacro.variables ?? [],
      maxLength: GemConsequenceModel.MAX_SCRIPT_LENGTH,
      readOnly,
      onSave: (script) => GemEventsPane.#call(GemEventEditorService, "updateConsequence", item, automation.id, consequence.id,
        { script, value: "" })
    });
    return { success: true, changed: false };
  }

  /**
   * The grant dialog, loaded on first use: its class extends ApplicationV2 at
   * import time. Validation places the draft where it will be saved, so rules
   * that depend on the rest of the gem (one grant per gem, controlled pools)
   * apply as they will on save.
   */
  static async #openGrantDialog(item, { config, automation, consequence }) {
    const { GemGrantDialog } = await import("./GemGrantDialog.js");
    GemGrantDialog.open({
      kind: consequence.type,
      consequence,
      eventTitle: gemEventLabel(`Event.Title.${automation.event}`),
      sources: GemEventViewModelBuilder.sources?.(item) ?? {},
      validate: (_kind, data) => GemEventSchema.validateConsequence?.({ ...consequence, ...data }, { automation, config, gem: item }) ?? [],
      apply: (patch) => GemEventsPane.#call(GemEventEditorService, "updateConsequence", item, automation.id, consequence.id, patch)
    });
    return { success: true, changed: false };
  }

  /**
   * A document dropped on a row: an Active Effect kept as an inline copy
   * (`effect`) or named (`removeEffect`), an activity or item to use, a macro
   * to run. Anything else is refused, with nothing changed.
   */
  static async #drop(item, automationId, consequenceId, data) {
    const found = GemEventsPane.consequenceAt(item, automationId, consequenceId);
    const type = found?.consequence?.type;
    const uuid = typeof data?.uuid === "string" ? data.uuid : "";
    if (!DROPS[type]?.includes(data?.type) || !uuid) return { success: false, reason: "drop-not-accepted" };

    let patch;
    if (type === "effect") {
      const { GemInlineEffectEditor } = await import("./GemInlineEffectEditor.js");
      const effect = await GemInlineEffectEditor.copyOf(uuid);
      if (!effect) return { success: false, reason: "drop-not-accepted" };
      patch = { effect, name: String(effect.name ?? ""), img: String(effect.img ?? "") };
    } else {
      const document = await globalThis.fromUuid?.(uuid);
      patch = GemEventsPane.#referencePatch(item, document, uuid);
    }
    return GemEventsPane.#call(GemEventEditorService, "updateConsequence", item, automationId, consequenceId, patch);
  }

  /**
   * A UUID typed in a row: the keyboard path for a drop. It may be pasted as
   * a content link (`@UUID[…]{name}`). The document it names must be one the
   * row takes (an activity, or an item, for Use activity; a Macro for Run
   * macro), and the row keeps that document's own UUID, so a relative or
   * wrapped reference is stored the way a drop stores it.
   */
  static async #reference(item, automationId, consequenceId, typed) {
    const found = GemEventsPane.consequenceAt(item, automationId, consequenceId);
    const type = found?.consequence?.type;
    const uuid = GemEventsPane.unwrapUuid(typed);
    let document = null;
    try {
      document = uuid ? await globalThis.fromUuid?.(uuid, { relative: item }) : null;
    } catch {
      document = null;
    }
    // Activities are dnd5e pseudo-documents: their documentName is "Activity".
    const kind = document?.documentName ?? null;
    if (!document || !DROPS[type]?.includes(kind)) {
      return { success: false, message: gemEventLabel("Consequence.ReferenceRefused", { uuid: String(typed ?? "").trim() }) };
    }
    return GemEventsPane.#call(GemEventEditorService, "updateConsequence", item, automationId, consequenceId,
      GemEventsPane.#referencePatch(item, document, uuid));
  }

  /**
   * What a row keeps for a document it names. An activity of this gem itself
   * is kept by its id, as "From this gem": its UUID points into the gem item,
   * which is gone once the last gem of a stack is socketed, and the logic
   * resolves the id to the activity's copy on the host item.
   */
  static #referencePatch(item, document, fallbackUuid) {
    const name = String(document?.name ?? "");
    const img = String(document?.img ?? "");
    const uuid = String(document?.uuid || fallbackUuid || "");
    const owner = document?.item?.uuid ?? document?.parent?.parent?.uuid ?? null;
    const ofThisGem = document?.documentName === "Activity" && item?.uuid
      && (owner === item.uuid || uuid.startsWith(`${item.uuid}.Activity.`));
    if (ofThisGem && document.id) return { value: String(document.id), name, img };
    return { value: uuid, name, img };
  }

  /** The UUID in `Item.abc`, `@UUID[Item.abc]` or `@UUID[Item.abc]{Name}`. */
  static unwrapUuid(text) {
    const value = String(text ?? "").trim();
    return /^@UUID\[([^\]]+)\]/.exec(value)?.[1]?.trim() ?? value;
  }

  /**
   * Ask again writes the new grant on the host item. The sheet open here is
   * a temporary copy of the socketed gem, which the host's update does not
   * re-render: render its +Details part once the grant changed (the view
   * model reads the instance from the host's current slot). A cancelled or
   * refused prompt changes nothing and renders nothing.
   */
  static async #askAgain(sheet, item) {
    const result = await GemEventsPane.#call(GemEventInstanceService, "askAgain", GemEventsPane.#socketRef(item));
    if (result?.success === true && result.changed !== false) {
      // Loaded here: it imports GemSheetExtension, which imports this file.
      const { GemEventsRenderSync } = await import("./GemEventsRenderSync.js");
      GemEventsRenderSync.renderPane(sheet);
    }
    return result;
  }

  /** A missing method is a refusal, never a silent success (see gemEventWrite.js), and says so. */
  static #call(service, method, ...args) {
    if (typeof service?.[method] !== "function") {
      return { success: false, reason: "unavailable", message: gemEventLabel("Write.Unavailable") };
    }
    return service[method](...args);
  }

  static #socketRef(item) {
    const source = item?.[Constants.PROP_SOCKET_SOURCE];
    return {
      hostUuid: source?.hostItem?.uuid ?? null,
      slotIndex: source?.slotIndex ?? null,
      gemInstanceId: source?.gemInstanceId ?? null
    };
  }
}
