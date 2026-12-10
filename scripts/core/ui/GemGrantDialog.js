import { Constants } from "../Constants.js";
import { gemEventLabel } from "./gemEventLabels.js";
import { runGemEventWrite } from "./gemEventWrite.js";
import {
  buildGrantFormContext,
  kindLabel,
  problemsByField,
  readGrantForm,
  showGrantProblems
} from "./gemGrantForm.js";

const api = globalThis.foundry?.applications?.api ?? {};
const BaseApplication = api.HandlebarsApplicationMixin(api.ApplicationV2);
const TEMPLATE_PATH = `modules/${Constants.MODULE_ID}/templates/gem-events/grant-dialog.hbs`;

/**
 * Edits a gem grant consequence (`grant` or `tempGrant`): its pool, count,
 * mode, and permanence or duration. Opened by "Edit grant…" on the row.
 * Apply validates through the logic side and hands the fields to `apply`;
 * the dialog stays open while there are errors (warnings never block) or
 * when `apply` fails.
 *
 * @typedef {object} GemGrantDialogOptions
 * @property {string} kind                      `grant` or `tempGrant`.
 * @property {object} consequence               The stored consequence.
 * @property {string} [eventTitle]              The automation's title, for the window title.
 * @property {object} sources                   `{ effects, activities }` of the gem.
 * @property {(kind: string, data: object) => object[]} validate   Returns [{ field, code, params, severity? }].
 * @property {(patch: object) => Promise<unknown>} apply
 */
export class GemGrantDialog extends BaseApplication {
  #kind;
  #eventTitle;
  #sources;
  #validate;
  #apply;
  #draft;
  #problems = [];
  #focusName = null;
  #saving = false;

  static DEFAULT_OPTIONS = {
    tag: "form",
    classes: ["standard-form", "sc-sockets-gem-event-step-dialog"],
    position: { width: 480, height: "auto" },
    window: { icon: "fa-solid fa-gift", resizable: false },
    form: {
      handler: GemGrantDialog.#onSubmit,
      closeOnSubmit: false,
      submitOnChange: false
    },
    actions: {
      countDown: GemGrantDialog.#onStep,
      countUp: GemGrantDialog.#onStep,
      roundsDown: GemGrantDialog.#onStep,
      roundsUp: GemGrantDialog.#onStep,
      editLabel: GemGrantDialog.#onEditLabel,
      cancel: GemGrantDialog.#onCancel
    }
  };

  static PARTS = {
    form: { template: TEMPLATE_PATH }
  };

  /** @param {GemGrantDialogOptions & object} options */
  constructor({ kind, consequence, eventTitle = "", sources = {}, validate, apply, ...options } = {}) {
    super(options);
    this.#kind = kind === "tempGrant" ? "tempGrant" : "grant";
    this.#eventTitle = String(eventTitle ?? "");
    this.#sources = sources ?? {};
    this.#validate = typeof validate === "function" ? validate : () => [];
    this.#apply = apply;
    // A plain copy: the stored consequence may be frozen or shared.
    this.#draft = JSON.parse(JSON.stringify(consequence ?? {}));
    this.#revalidate();
  }

  get title() {
    const kind = kindLabel(this.#kind);
    return this.#eventTitle ? gemEventLabel("Dialog.GrantTitle", { kind, event: this.#eventTitle }) : kind;
  }

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const form = buildGrantFormContext({ kind: this.#kind, draft: this.#draft, sources: this.#sources, problems: this.#problems });
    return { ...context, ...form, applyDisabled: this.#errorCount() > 0 };
  }

  /** The form element outlives re-renders, so its listener is attached once. */
  async _onFirstRender(context, options) {
    await super._onFirstRender?.(context, options);
    this.element.addEventListener("change", (event) => this.#onChange(event));
  }

  _onRender(context, options) {
    super._onRender?.(context, options);
    if (this.#focusName) {
      this.element.querySelector(`[name="${CSS.escape(this.#focusName)}"]`)?.focus();
      this.#focusName = null;
    }
  }

  /**
   * Every committed change re-reads the form and re-validates it. Typing only
   * updates the messages in place: re-rendering on blur would take the focus
   * back from the next field, or swallow a click on a button. Choices
   * (checkbox, radio) change what the form shows, so they re-render, keeping
   * their own focus.
   */
  #onChange(event) {
    const target = event.target;
    this.#readForm();
    this.#revalidate();
    if (target instanceof HTMLSelectElement || target?.type === "checkbox" || target?.type === "radio") {
      this.#focusName = target.name ?? null;
      this.render();
      return;
    }
    showGrantProblems(this.element, this.#problems, this.#kind);
  }

  #readForm() {
    const values = new foundry.applications.ux.FormDataExtended(this.element).object;
    this.#draft = { ...this.#draft, ...readGrantForm(this.#kind, values) };
  }

  #revalidate() {
    const problems = this.#validate(this.#kind, this.#draft);
    this.#problems = Array.isArray(problems) ? problems : [];
  }

  #errorCount() {
    return problemsByField(this.#problems, this.#kind).count;
  }

  static async #onSubmit(event, _form, formData) {
    event?.preventDefault?.();
    if (this.#saving) return;
    this.#draft = { ...this.#draft, ...readGrantForm(this.#kind, formData?.object ?? {}) };
    this.#revalidate();
    if (this.#errorCount()) {
      const { byField } = problemsByField(this.#problems, this.#kind);
      this.#focusName = Object.keys(byField)[0] ?? null;
      await this.render();
      return;
    }

    // Apply writes the grant: a second click or Enter while it is saving must
    // not write it again (the check at the top of this handler).
    this.#saving = true;
    const submit = this.element.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      const patch = readGrantForm(this.#kind, formData?.object ?? {});
      const { ok, message, error } = await runGemEventWrite(() => this.#apply?.(patch));
      if (ok) {
        await this.close();
        return;
      }
      // Refused or failed: keep the dialog and its draft so nothing typed is lost.
      if (error) console.error(`[${Constants.MODULE_ID}] Failed to save the gem grant`, error);
      ui.notifications?.warn?.(message || gemEventLabel("Dialog.NotSaved"));
      if (submit) submit.disabled = false;
    } finally {
      this.#saving = false;
    }
  }

  /** The − / + steppers of "Grants N" and "Rounds". */
  static #onStep(_event, target) {
    this.#readForm();
    const action = target?.dataset?.action;
    if (action === "countDown" || action === "countUp") {
      const count = (Number.isInteger(this.#draft.count) ? this.#draft.count : 1) + (action === "countUp" ? 1 : -1);
      this.#draft.count = Math.max(1, Math.min(count, Math.max(this.#draft.options?.length ?? 0, 1)));
      this.#focusName = "count";
    } else {
      const rounds = (Number.isInteger(this.#draft.duration?.rounds) ? this.#draft.duration.rounds : 1) + (action === "roundsUp" ? 1 : -1);
      this.#draft.duration = { type: "rounds", rounds: Math.max(1, rounds) };
      this.#focusName = "duration.rounds";
    }
    this.#revalidate();
    this.render();
  }

  /**
   * The pencil of a checked row: shows its label field (on the prompt, the
   * option's name when empty) and moves the focus there. Only the page
   * changes; the field is in the form either way, so nothing is read or saved.
   */
  static #onEditLabel(_event, target) {
    const field = this.element?.querySelector(`#${CSS.escape(target?.getAttribute("aria-controls") ?? "")}`);
    if (!field) return;
    field.hidden = false;
    target.setAttribute("aria-expanded", "true");
    field.focus();
  }

  static #onCancel() {
    this.close();
  }

  /** Opens a dialog and returns it. */
  static open(options) {
    const dialog = new GemGrantDialog(options);
    dialog.render({ force: true });
    return dialog;
  }
}
