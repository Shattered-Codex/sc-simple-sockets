import { Constants } from "../Constants.js";
import { gemEventLabel } from "./gemEventLabels.js";

const api = globalThis.foundry?.applications?.api ?? {};
const BaseApplication = api.HandlebarsApplicationMixin(api.ApplicationV2);
const TEMPLATE_PATH = `modules/${Constants.MODULE_ID}/templates/gem-events/macro-editor.hbs`;
const REFRESH_DELAY_MS = 250;

/** How each state reads: its icon and its label key. */
const STATES = Object.freeze({
  off: "fa-ban",
  all: "fa-shield-halved",
  approved: "fa-circle-check",
  unapproved: "fa-circle-exclamation",
  pending: "fa-hourglass-half",
  empty: "fa-shield-halved"
});

/**
 * Edits the JavaScript a Run macro consequence of a gem automation keeps of
 * its own (architecture-cr6 §7). A port of SC Resources' InlineMacroEditor:
 * it shows whether the text as typed runs in this world and offers Approve to
 * a user who may. Save hands the text to `onSave`, whose write approves it
 * (GemEventEditorService.updateConsequence). Nothing is written until Save; a
 * failing `onSave` keeps the window open.
 *
 * The world's rules come from the caller, so this window does not depend on
 * how approvals are stored:
 * - `mode()`: "approved" | "all" | "off";
 * - `isApproved(text)`, `canApprove()`;
 * - `approve(text)` → Promise<boolean>.
 *
 * One window per consequence: opening the same one again brings it to the
 * front with its unsaved edits, answering to the caller that opened it last.
 *
 * Only a GM edits a macro. A player sees the script read-only (a readonly
 * textarea, so it can still be read aloud, selected and copied), with no Save
 * and no variable buttons; `save()` refuses for a player, and the editor
 * service refuses a player's script write as well.
 */
export class GemInlineMacroEditor extends BaseApplication {
  static DEFAULT_OPTIONS = {
    tag: "form",
    classes: ["standard-form", "sc-sockets-gem-macro-editor"],
    position: { width: 620, height: 520 },
    window: { icon: "fa-solid fa-terminal", resizable: true },
    form: { handler: null, submitOnChange: false, closeOnSubmit: false },
    actions: {
      save: GemInlineMacroEditor.#onSave,
      approve: GemInlineMacroEditor.#onApprove,
      insertVariable: GemInlineMacroEditor.#onInsertVariable,
      cancel: GemInlineMacroEditor.#onCancel
    }
  };

  static PARTS = { body: { template: TEMPLATE_PATH } };

  static #open = new Map();

  #config;
  #saving = false;
  #abort = null;

  /**
   * @param {object} options
   * @param {string} options.target           Names the consequence; one window per target.
   * @param {string} [options.script]         The stored JavaScript.
   * @param {string} [options.subject]        What is being edited, for the window's title.
   * @param {object} options.trust            `{ mode, isApproved, canApprove, approve }` (see the class comment).
   * @param {object[]} [options.variables]    `[{ name, kind, description }]` the macro can read.
   * @param {number} [options.maxLength]      Longest text a consequence keeps.
   * @param {(script: string) => unknown} options.onSave   Saves the trimmed text; a throw keeps the window open.
   * @param {boolean} [options.readOnly]      Shows the macro without editing (a player always reads only).
   */
  constructor({ target, script = "", subject = "", trust = {}, variables = [], maxLength = 8192, onSave = null, readOnly = false, ...options } = {}) {
    super({ ...options, id: GemInlineMacroEditor.idFor(target) });
    this.#config = Object.freeze({
      target: String(target ?? ""), script: String(script ?? ""), subject: String(subject ?? ""),
      trust, variables: Array.isArray(variables) ? variables : [], maxLength, onSave, readOnly: readOnly === true
    });
  }

  static idFor(target) {
    return `${Constants.MODULE_ID}-gem-macro-${String(target ?? "").replace(/[^A-Za-z0-9_-]/g, "-")}`;
  }

  /** Opens the editor for a target, or brings its window forward with its unsaved edits, answering to this caller. */
  static open(options = {}) {
    const id = GemInlineMacroEditor.idFor(options.target);
    let existing = GemInlineMacroEditor.#open.get(id) ?? null;
    if (existing && existing.state < 0) existing = null;
    if (existing) {
      const readOnly = options.readOnly === true;
      const reading = readOnly || globalThis.game?.user?.isGM !== true;
      // A window opened to read shows the script as it is stored now, never an older text; one opened
      // the other way (to read, or to edit) is drawn again in that mode. An editing window keeps its edits.
      const redraw = reading || existing.#config.readOnly !== readOnly;
      existing.#config = Object.freeze({ ...existing.#config, subject: String(options.subject ?? existing.#config.subject),
        onSave: options.onSave ?? existing.#config.onSave, readOnly,
        ...(reading ? { script: String(options.script ?? "") } : {}) });
      if (redraw) existing.render?.({ force: true });
      if (existing.minimized) void existing.maximize?.();
      existing.bringToFront?.();
      return existing;
    }
    const app = new GemInlineMacroEditor(options);
    GemInlineMacroEditor.#open.set(id, app);
    app.render({ force: true });
    return app;
  }

  get config() {
    return this.#config;
  }

  /** Whether this window only shows the macro: opened to read, or for anyone but a GM. */
  get readOnly() {
    return this.#config?.readOnly === true || globalThis.game?.user?.isGM !== true;
  }

  get title() {
    const title = gemEventLabel("MacroEditor.Title");
    return this.#config?.subject ? `${title}: ${this.#config.subject}` : title;
  }

  /**
   * Whether `script` runs in this world, as `{ state, icon, text, canApprove }`:
   * `off` or `all` as the world's setting says, else `approved`, `unapproved`
   * (this user may approve it), `pending` (a GM must) or `empty`.
   */
  static status(script, trust = {}) {
    const mode = typeof trust.mode === "function" ? trust.mode() : "approved";
    const text = String(script ?? "").trim();
    const approver = mode === "approved" && trust.canApprove?.() === true;
    const state = mode === "off" || mode === "all" ? mode
      : !text ? "empty"
        : trust.isApproved?.(text) === true ? "approved"
          : approver ? "unapproved" : "pending";
    return { state, icon: STATES[state] ?? STATES.empty, text: gemEventLabel(`MacroEditor.Status.${state}`), canApprove: state === "unapproved" };
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    // Read-only shows the stored text; an editing window keeps what was typed across renders.
    const script = this.element && !this.readOnly ? this.#value() : this.#config.script;
    const trust = this.#config.trust;
    const status = this.#status(script);
    return {
      ...context,
      subject: this.#config.subject,
      script,
      readOnly: this.readOnly,
      mayApprove: !this.readOnly && (typeof trust.mode === "function" ? trust.mode() : "approved") === "approved" && trust.canApprove?.() === true,
      status,
      variables: this.#config.variables.map(({ name, kind, description }) => ({
        name: String(name), kind: String(kind ?? ""), description: String(description ?? "")
      })),
      labels: {
        label: gemEventLabel("MacroEditor.Label"),
        hint: gemEventLabel("MacroEditor.Hint"),
        variables: gemEventLabel("MacroEditor.Variables"),
        approve: gemEventLabel("MacroEditor.Approve"),
        approveHint: gemEventLabel("MacroEditor.ApproveHint"),
        save: gemEventLabel("MacroEditor.Save"),
        cancel: gemEventLabel("Dialog.Cancel"),
        readOnly: gemEventLabel(this.#readOnlyKey()),
        close: gemEventLabel("MacroEditor.Close")
      }
    };
  }

  async _onRender(context, options) {
    await super._onRender?.(context, options);
    this.#abort?.abort();
    this.#abort = new AbortController();
    const listen = { signal: this.#abort.signal };
    const debounce = globalThis.foundry?.utils?.debounce;
    const refresh = typeof debounce === "function" ? debounce(() => this.refreshStatus(), REFRESH_DELAY_MS) : () => this.refreshStatus();
    // CodeMirror does not always report its edits as input events: pasting, deleting and, on some versions, any typing.
    for (const type of ["input", "change", "keyup", "paste", "cut", "drop"]) this.#editor()?.addEventListener?.(type, refresh, listen);
  }

  _onClose(options) {
    if (GemInlineMacroEditor.#open.get(this.id) === this) GemInlineMacroEditor.#open.delete(this.id);
    this.#abort?.abort();
    this.#abort = null;
    return super._onClose?.(options);
  }

  /** Says whether the text as it reads now runs, and offers Approve while it needs approving. */
  refreshStatus() {
    const status = this.#status(this.#value());
    const line = this.element?.querySelector?.("[data-gem-macro-status]");
    if (line) {
      line.dataset.state = status.state;
      const icon = line.querySelector?.("i");
      if (icon) icon.className = `fa-solid ${status.icon}`;
      const text = line.querySelector?.("[data-gem-macro-status-text]");
      if (text) text.textContent = status.text;
    }
    const button = this.element?.querySelector?.("[data-gem-macro-approve]");
    if (button) button.hidden = !status.canApprove;
    return status;
  }

  /**
   * The status of `script` for this window. Reading is not approving: a read-only window, even a GM's,
   * offers no Approve and says what it awaits ("a GM saves or approves it"), never "save it, or Approve".
   */
  #status(script) {
    const trust = this.#config.trust;
    return GemInlineMacroEditor.status(script, this.readOnly ? { ...trust, canApprove: () => false } : trust);
  }

  /** Why this window only reads: a player never edits; a GM reads a socketed copy, edited on the gem itself. */
  #readOnlyKey() {
    return globalThis.game?.user?.isGM === true ? "MacroEditor.ReadOnlyCopy" : "MacroEditor.ReadOnly";
  }

  #editor() {
    return this.element?.querySelector?.('code-mirror[name="script"], textarea[name="script"]') ?? null;
  }

  #value() {
    const editor = this.#editor();
    return editor ? String(editor.value ?? "") : this.#config.script;
  }

  /**
   * Hands the trimmed text to `onSave` and closes. Text past the length a
   * consequence keeps is refused; a refused or failing `onSave` keeps the
   * window open with the text, and so does a save whose approval was not
   * confirmed (`scriptApproved: false`), so the GM can Approve again.
   * @returns {Promise<boolean>} Whether it was saved.
   */
  async save(text = this.#value()) {
    if (this.#saving) return false;
    if (this.readOnly) {
      globalThis.ui?.notifications?.warn?.(gemEventLabel(this.#readOnlyKey()));
      return false;
    }
    const script = String(text ?? "").trim();
    if (script.length > this.#config.maxLength) {
      globalThis.ui?.notifications?.warn?.(gemEventLabel("MacroEditor.TooLong", { max: this.#config.maxLength }));
      return false;
    }
    this.#saving = true;
    const button = this.element?.querySelector?.('[data-action="save"]');
    if (button) button.disabled = true;
    try {
      const result = await this.#config.onSave?.(script);
      if (result === false || result?.success === false) throw Object.assign(new Error("refused"), { userMessage: result?.message || "" });
      // Saved, but the approval the write should have given was not confirmed: say so and stay
      // open on the saved text, so the GM can Approve again.
      if (result?.scriptApproved === false && this.#expectsApproval(script)) {
        globalThis.ui?.notifications?.warn?.(gemEventLabel("MacroEditor.ApproveFailed"));
        this.#config = Object.freeze({ ...this.#config, script });
        this.refreshStatus();
        return false;
      }
    } catch (error) {
      if (error?.userMessage !== undefined) globalThis.ui?.notifications?.warn?.(error.userMessage || gemEventLabel("MacroEditor.SaveFailed"));
      else {
        console.error(`[${Constants.MODULE_ID}] The gem macro could not be saved`, error);
        globalThis.ui?.notifications?.error?.(gemEventLabel("MacroEditor.SaveFailed"));
      }
      return false;
    } finally {
      this.#saving = false;
      if (button) button.disabled = false;
    }
    await this.close();
    return true;
  }

  /** Whether saving `script` here should approve it: only approved texts run, this user may approve, and it is not yet. */
  #expectsApproval(script) {
    const trust = this.#config.trust;
    const mode = typeof trust.mode === "function" ? trust.mode() : "approved";
    return Boolean(script) && mode === "approved" && trust.canApprove?.() === true;
  }

  /** Approves as a user who may, where only approved scripts run; a failed approval is said, and the text is kept. */
  async #approve(script) {
    const trust = this.#config.trust;
    const mode = typeof trust.mode === "function" ? trust.mode() : "approved";
    if (this.readOnly || !script || mode !== "approved" || trust.canApprove?.() !== true || trust.isApproved?.(script) === true) return false;
    let approved = false;
    try {
      approved = await trust.approve?.(script);
    } catch (error) {
      console.warn(`[${Constants.MODULE_ID}] The gem macro could not be approved`, error);
    }
    if (approved !== true) globalThis.ui?.notifications?.warn?.(gemEventLabel("MacroEditor.ApproveFailed"));
    return approved === true;
  }

  /** Writes a variable's name where the cursor is, or at the end. */
  insertVariable(name) {
    const editor = this.#editor();
    if (this.readOnly || !editor || editor.editable === false || !this.#config.variables.some((variable) => variable.name === name)) return false;
    const value = String(editor.value ?? "");
    const cursor = Number.isFinite(editor.cursor) ? Math.max(0, Math.min(editor.cursor, value.length)) : value.length;
    editor.value = `${value.slice(0, cursor)}${name}${value.slice(cursor)}`;
    (editor.querySelector?.('[contenteditable="true"]') ?? editor).focus?.();
    return true;
  }

  static async #onSave() {
    await this.save();
  }

  static async #onApprove() {
    if (this.readOnly) return;
    await this.#approve(this.#value().trim());
    this.refreshStatus();
  }

  static #onInsertVariable(_event, target) {
    this.insertVariable(target.dataset.variable);
  }

  static #onCancel() {
    void this.close();
  }
}
