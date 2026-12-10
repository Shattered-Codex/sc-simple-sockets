import { Constants } from "../Constants.js";
import { gemEventLabel } from "./gemEventLabels.js";

/**
 * Edits an Active Effect kept inside an `effect` consequence of a gem
 * automation (architecture-cr6 §5), tied to no document. A port of SC
 * Resources' InlineEffectEditor.
 *
 * It opens the world's own Active Effect sheet (core's, the system's or a
 * module's) over an effect held in memory, so changes, duration and statuses
 * are chosen as for any effect. Nothing is written to a document: each save
 * hands the effect's data back, and the caller keeps it in the consequence.
 *
 * The data is always a fresh JSON copy before it reaches the document
 * constructor: a frozen or shared object (the gem's config as read) would
 * fail with "object is not extensible" when the document sets its parent.
 */
export class GemInlineEffectEditor {
  static DEFAULT_IMG = "icons/svg/aura.svg";
  /** What ties an effect to a document, or is the database's: none of it belongs in a consequence. */
  static DOCUMENT_KEYS = Object.freeze(["_id", "_stats", "origin", "transfer", "sort", "folder"]);
  static #sheets = new WeakMap();
  static #listeners = new WeakMap();

  /** A new effect: a name and an image, and nothing it changes yet. */
  static blank() {
    return { name: gemEventLabel("Consequence.Effect.NewName"), img: GemInlineEffectEditor.DEFAULT_IMG };
  }

  /** When an effect started (v14 `start`, v13 `duration.start*`): each application starts anew. */
  static START_KEYS = Object.freeze(["startTime", "startRound", "startTurn", "combat"]);

  /**
   * An effect's data as a consequence keeps it: its own, without what ties it
   * to a document, and without when the source started, so a copy of an
   * effect already running (or over) starts fresh each time it is applied.
   * Its configured duration stays.
   */
  static clean(data) {
    const copy = JSON.parse(JSON.stringify(data ?? {}));
    for (const key of GemInlineEffectEditor.DOCUMENT_KEYS) delete copy[key];
    delete copy.start;
    if (copy.duration && typeof copy.duration === "object") {
      for (const key of GemInlineEffectEditor.START_KEYS) delete copy.duration[key];
    }
    copy.disabled = false;
    return copy;
  }

  /** The data of the Active Effect `uuid` names, to keep in the consequence; null when it is not one. */
  static async copyOf(uuid) {
    let source = null;
    try {
      source = await globalThis.fromUuid?.(uuid);
    } catch {
      source = null;
    }
    if (source?.documentName !== "ActiveEffect") return null;
    return GemInlineEffectEditor.clean(source.toObject());
  }

  /**
   * Opens the sheet. `onChange(data)` receives the effect's data each time the
   * sheet saves; the sheet itself writes nothing.
   * @param {object|null} data            The effect's data, or null for a new one.
   * @param {object} options
   * @param {Actor|null} [options.actor]  The actor it will apply to, when known.
   * @param {(data: object) => unknown} options.onChange
   */
  static async open(data, { actor = null, onChange } = {}) {
    const DocumentClass = globalThis.CONFIG?.ActiveEffect?.documentClass;
    if (typeof DocumentClass !== "function") return null;
    const parent = actor?.documentName === "Actor" ? actor : GemInlineEffectEditor.#memoryActor();
    if (!parent) return null;
    let effect;
    try {
      // A new id each time: the sheet is named after it, so each opening is its own window.
      effect = new DocumentClass({
        ...GemInlineEffectEditor.blank(),
        ...GemInlineEffectEditor.clean(data),
        _id: globalThis.foundry.utils.randomID(),
        transfer: false
      }, { parent });
    } catch (error) {
      console.warn(`[${Constants.MODULE_ID}] The gem effect could not be opened for editing`, error);
      return null;
    }
    GemInlineEffectEditor.#listeners.set(effect, onChange);
    const Sheet = GemInlineEffectEditor.#sheetClass(effect);
    return new Sheet({ document: effect, editable: true }).render({ force: true });
  }

  /** The effect's own sheet class, saving into memory instead of the database. */
  static #sheetClass(effect) {
    const Base = effect._getSheetClass?.() ?? globalThis.foundry?.applications?.sheets?.ActiveEffectConfig;
    if (!GemInlineEffectEditor.#sheets.has(Base)) {
      class GemInlineEffectSheet extends Base {
        /** The edits stay on the effect in memory and go back to the consequence; no document is written. */
        async _processSubmitData(_event, _form, submitData) {
          this.document.updateSource(submitData);
          await GemInlineEffectEditor.#listeners.get(this.document)?.(GemInlineEffectEditor.clean(this.document.toObject()));
          return {};
        }
      }
      GemInlineEffectEditor.#sheets.set(Base, GemInlineEffectSheet);
    }
    return GemInlineEffectEditor.#sheets.get(Base);
  }

  /** An actor of the system's first type that exists only in memory, owned by everyone, when the gem has no actor. */
  static #memoryActor() {
    const ActorClass = globalThis.CONFIG?.Actor?.documentClass;
    if (typeof ActorClass !== "function") return null;
    const types = Array.from(ActorClass.TYPES ?? []).filter((type) => type !== "base");
    try {
      return new ActorClass({ name: gemEventLabel("Consequence.Effect.NewName"), type: types[0] ?? "base", ownership: { default: 3 } });
    } catch (error) {
      console.warn(`[${Constants.MODULE_ID}] No actor could be prepared to edit the gem effect`, error);
      return null;
    }
  }
}
