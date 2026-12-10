import { Constants } from "../Constants.js";
import { runGemEventWrite } from "./gemEventWrite.js";

/**
 * Binds the gem automations pane (`templates/gem-events/events-pane.hbs`) to
 * the actions of one gem. The pane only reads the DOM and calls `actions`;
 * the caller wires `actions` to the logic side (GemEventEditorService, the
 * grant dialog and the inline editors), so this class never touches documents.
 *
 * Automations are named by `data-gem-automation`, consequences by
 * `data-gem-consequence` (architecture-cr6 §11).
 *
 * @typedef {{ step: -1 | 1 } | { to: string }} GemEventsPanePlace
 *           Where a reorder goes: one step from where the entry is stored, or the
 *           place of the entry `to` names. Read when the move runs, never from the
 *           list on screen, which a queued write may already have changed.
 *
 * @typedef {object} GemEventsPaneActions
 * @property {() => unknown} [addAutomation]               Resolves `{ success, automationId }`.
 * @property {(automationId: string) => unknown} [removeAutomation]
 * @property {(automationId: string, place: GemEventsPanePlace) => unknown} [moveAutomation]
 * @property {(automationId: string, patch: object) => unknown} [setAutomation]
 * @property {(automationId: string, type: string) => unknown} [addConsequence]
 * @property {(automationId: string, consequenceId: string) => unknown} [removeConsequence]
 * @property {(automationId: string, consequenceId: string, place: GemEventsPanePlace) => unknown} [moveConsequence]
 * @property {(automationId: string, consequenceId: string, patch: object) => unknown} [updateConsequence]
 * @property {(automationId: string, consequenceId: string, action: string) => unknown} [openEditor]
 *           `createEffect`, `editEffect`, `writeMacro`, `editMacro` or `editGrant`.
 * @property {(automationId: string, consequenceId: string, data: object) => unknown} [dropOnConsequence]
 * @property {(automationId: string, consequenceId: string, uuid: string) => unknown} [setReference]
 * @property {(automationId: string, consequenceId: string) => unknown} [approveScript]  A GM approves a stored macro.
 *           The keyboard path for a drop: a UUID typed or pasted in the row.
 * @property {() => unknown} [askAgain]
 */
export class GemEventsPaneUI {
  static SELECTOR = '[data-sc-sockets="gem-events"]';
  static #BOUND_FLAG = "scSocketsGemEventsBound";

  /** Fields whose patch clears what the row named (a document pill's ×). */
  static #CLEARED = Object.freeze({
    clearValue: { value: "", name: "", img: "" },
    clearEffect: { effect: null, name: "", img: "" },
    clearMacro: { script: "", value: "" }
  });

  /** Rows whose value names a document, with its name and image stored beside it. */
  static #REFERENCE_ROWS = Object.freeze(["activity", "removeEffect", "macro"]);

  /** Editors that open in their own window. */
  static #EDITORS = new Set(["createEffect", "editEffect", "writeMacro", "editMacro", "viewMacro", "editGrant"]);

  /**
   * The cards each gem keeps open, by gem key (its uuid), for this session.
   * A save re-renders the pane; the cards the GM had open stay open.
   */
  static #open = new Map();

  /**
   * The control to focus again once a save re-renders the pane: `{ scope, key }`.
   * A save replaces the pane's nodes, and its controls have no id or name for
   * Foundry to restore focus by. `scope` is the sheet, so another sheet's pane
   * never takes it.
   */
  static #pendingFocus = null;

  /**
   * The pane each sheet shows now. A save can re-render the sheet before the
   * editor service answers (the update hook runs inside the update): what the
   * answer opens or focuses then goes to the pane that is mounted, not to the
   * one that sent it.
   */
  static #live = new WeakMap();

  /**
   * The last queued write of each gem (pane key): a gem's writes run one
   * after another, in the order the user made them. Static because a saved
   * write re-renders the sheet and mounts a new pane, whose changes still wait
   * their turn. Per gem because Ask again can wait for a player's answer,
   * which must not hold up the edits of another gem.
   */
  static #writes = new Map();
  /** `${gem key}|${action}` of the clicked actions queued or running now. */
  static #pendingActions = new Set();
  /**
   * `${gem key}|${field key}` → { turn, raw } of each field with a save queued
   * or running: the number of its latest change and the value it sent. Kept
   * by field, not by element, so a pane a save re-rendered shows it too.
   */
  static #fieldSaves = new Map();
  /**
   * `${gem key}|${field key}` → text typed in a field and not committed yet
   * (no change event so far). A save that re-renders the pane meanwhile must
   * not erase it: the new pane shows it again, and a late save leaves it be.
   */
  static #drafts = new Map();

  #root;
  #actions;
  #scope;
  #key;
  #dragged = null;


  /** The ids of the cards open for `key` (a gem's uuid). */
  static openIds(key) {
    return [...(GemEventsPaneUI.#open.get(String(key ?? "")) ?? [])];
  }

  static #setOpen(key, automationId, open) {
    const name = String(key ?? "");
    const ids = GemEventsPaneUI.#open.get(name) ?? new Set();
    if (open) ids.add(automationId);
    else ids.delete(automationId);
    if (ids.size) GemEventsPaneUI.#open.set(name, ids);
    else GemEventsPaneUI.#open.delete(name);
  }

  /**
   * @param {HTMLElement|null} container  The pane, or an element that contains it.
   * @param {GemEventsPaneActions} actions
   * @param {object} [options]
   * @param {object} [options.scope]  What the pane belongs to (its sheet), for focus after a re-render.
   * @param {string} [options.key]    The gem's key, for the cards it keeps open.
   * @returns {GemEventsPaneUI|null}
   */
  static bind(container, actions, { scope = null, key = "" } = {}) {
    const root = container?.matches?.(GemEventsPaneUI.SELECTOR)
      ? container
      : container?.querySelector?.(GemEventsPaneUI.SELECTOR);
    if (!root || root.dataset[GemEventsPaneUI.#BOUND_FLAG] === "true") return null;
    root.dataset[GemEventsPaneUI.#BOUND_FLAG] = "true";

    const pane = new GemEventsPaneUI(root, actions ?? {}, scope, key);
    if (scope && typeof scope === "object") GemEventsPaneUI.#live.set(scope, pane);
    pane.#showPendingSaves();
    // A socketed copy renders as not editable, and the host sheet may have
    // disabled its buttons; Ask again is meant for exactly that sheet, and
    // View macro for whoever only reads the pane.
    for (const button of root.querySelectorAll('[data-gem-event-action="askAgain"], [data-gem-event-action="viewMacro"]')) button.disabled = false;
    // +Details binds the pane before it shows the remembered pill's pane, in
    // the same task; a control inside a hidden pane cannot take the focus.
    queueMicrotask(() => {
      pane.#restoreFocus();
      pane.#commitStrayDrafts();
    });
    return pane;
  }

  constructor(root, actions, scope = null, key = "") {
    this.#root = root;
    this.#actions = actions;
    this.#scope = scope;
    this.#key = String(key ?? "");
    root.addEventListener("click", (event) => this.#onClick(event));
    root.addEventListener("change", (event) => this.#onChange(event));
    root.addEventListener("input", (event) => this.#onInput(event));
    root.addEventListener("focusout", (event) => this.#onFocusOut(event));
    root.addEventListener("keydown", (event) => this.#onKeyDown(event));
    root.addEventListener("dragstart", (event) => this.#onDragStart(event));
    root.addEventListener("dragover", (event) => this.#onDragOver(event));
    root.addEventListener("dragleave", (event) => this.#onDragLeave(event));
    root.addEventListener("drop", (event) => this.#onDrop(event));
    root.addEventListener("dragend", () => this.#clearDrag());
    // The Add consequence menu opens where the sheet shows it whole. Toggle events do not bubble.
    root.addEventListener("toggle", (event) => {
      if (event.target?.matches?.(".sc-sockets-gem-events__add-menu") && event.target.open) GemEventsPaneUI.placeMenu(event.target);
    }, true);
    // A picture that does not load (a moved or deleted file) leaves no empty box: load errors do not
    // bubble, so the pane listens in the capture phase.
    root.addEventListener("error", (event) => {
      if (event.target?.tagName === "IMG") event.target.hidden = true;
    }, true);
  }

  #onClick(event) {
    const button = event.target?.closest?.("[data-gem-event-action]");
    if (!button || !this.#root.contains(button) || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();

    const action = button.dataset.gemEventAction;
    const automationId = GemEventsPaneUI.#automationOf(button);
    const consequenceId = GemEventsPaneUI.#consequenceOf(button);
    if (action === "toggleCard") return this.#toggleCard(button.closest("[data-gem-automation]"));
    if (action === "addAutomation") return this.#addAutomation();
    if (action === "addConsequence") return this.#addConsequence(button, automationId);
    // A repeated click on the same button and row while its first click waits is dropped.
    const once = `${action}|${automationId ?? ""}|${consequenceId ?? ""}`;
    if (action === "askAgain") return this.#run(() => this.#actions.askAgain?.(), once);
    if (action === "removeAutomation") {
      GemEventsPaneUI.#setOpen(this.#key, automationId, false);
      return this.#run(() => this.#actions.removeAutomation?.(automationId), once);
    }
    if (action === "removeConsequence") return this.#run(() => this.#actions.removeConsequence?.(automationId, consequenceId), once);
    if (action === "approveScript") return this.#run(() => this.#actions.approveScript?.(automationId, consequenceId), once);
    if (GemEventsPaneUI.#CLEARED[action]) {
      return this.#run(() => this.#actions.updateConsequence?.(automationId, consequenceId, { ...GemEventsPaneUI.#CLEARED[action] }), once);
    }
    if (GemEventsPaneUI.#EDITORS.has(action)) return this.#run(() => this.#actions.openEditor?.(automationId, consequenceId, action), once);
    return undefined;
  }

  /** Space kept between the menu and the edge of what is visible, in pixels. */
  static #MENU_MARGIN = 8;
  /** The menu is never squeezed below this height: it scrolls inside instead. */
  static #MENU_MIN = 96;

  /**
   * Places an open Add consequence menu: below its button when it fits there,
   * otherwise on the side with more room, with the height that fits. "Room" is
   * what is visible: the window and the sheet's scrolling area, whichever ends
   * first, so the last entry is never out of reach.
   */
  static placeMenu(details) {
    const summary = details.querySelector(":scope > summary");
    const menu = details.querySelector(".sc-sockets-gem-events__menu");
    if (!summary || !menu) return;
    const view = details.ownerDocument?.defaultView;
    let top = 0;
    let bottom = view?.innerHeight ?? 0;
    for (let element = details.parentElement; element && element !== details.ownerDocument.body; element = element.parentElement) {
      const overflow = view?.getComputedStyle?.(element)?.overflowY ?? "visible";
      if (overflow === "visible") continue;
      const box = element.getBoundingClientRect();
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
    const anchor = summary.getBoundingClientRect();
    const below = bottom - anchor.bottom - GemEventsPaneUI.#MENU_MARGIN;
    const above = anchor.top - top - GemEventsPaneUI.#MENU_MARGIN;
    menu.style.maxHeight = "";
    const natural = menu.scrollHeight;
    const up = below < natural && above > below;
    details.classList.toggle("is-up", up);
    menu.style.maxHeight = `${Math.max(GemEventsPaneUI.#MENU_MIN, Math.floor(up ? above : below))}px`;
  }

  /** Opens or closes a card in place, without a render, and remembers it for the next one. */
  #toggleCard(card) {
    const body = card?.querySelector("[data-gem-automation-body]");
    if (body) GemEventsPaneUI.#showCard(card, body.hidden, this.#key);
  }

  static #showCard(card, open, key) {
    const body = card.querySelector("[data-gem-automation-body]");
    if (!body) return;
    // A card that closes closes its Add consequence menu: it opens again only when asked, placed anew.
    if (!open) for (const menu of body.querySelectorAll("details[open]")) menu.open = false;
    body.hidden = !open;
    card.classList.toggle("is-open", open);
    for (const toggle of card.querySelectorAll('[data-gem-event-action="toggleCard"]')) {
      if (toggle.hasAttribute("aria-expanded")) toggle.setAttribute("aria-expanded", String(open));
      const icon = toggle.querySelector("i.fa-pen, i.fa-chevron-up");
      if (icon) {
        icon.classList.toggle("fa-pen", !open);
        icon.classList.toggle("fa-chevron-up", open);
      }
    }
    GemEventsPaneUI.#setOpen(key, card.dataset.gemAutomation, open);
  }

  /** The pane its sheet shows now: this one, or the one a render mounted since. */
  #current() {
    const live = this.#scope && typeof this.#scope === "object" ? GemEventsPaneUI.#live.get(this.#scope) : null;
    return live && live !== this && live.#root.isConnected ? live : this;
  }

  /**
   * After an addition: remember the card open and the control to focus, and
   * apply both at once if the render the write causes has already mounted
   * the new pane; otherwise that render reads them when it binds.
   */
  #afterAdd(automationId, focusKey) {
    GemEventsPaneUI.#setOpen(this.#key, automationId, true);
    this.#holdFocus(focusKey);
    const pane = this.#current();
    if (pane === this) return;
    const card = Array.from(pane.#root.querySelectorAll("[data-gem-automation]")).find((element) => element.dataset.gemAutomation === automationId);
    if (card) GemEventsPaneUI.#showCard(card, true, pane.#key);
    pane.#restoreFocus();
  }

  async #addAutomation() {
    let created = null;
    const ok = await this.#run(async () => {
      const result = await this.#actions.addAutomation?.();
      created = result?.automationId ?? null;
      return result;
    }, "addAutomation");
    // The new card opens; its event select takes the focus.
    if (ok && created) this.#afterAdd(created, `${created}|event`);
  }

  async #addConsequence(button, automationId) {
    button.closest("details")?.removeAttribute("open");
    let created = null;
    const ok = await this.#run(async () => {
      const result = await this.#actions.addConsequence?.(automationId, button.dataset.type);
      created = result?.consequenceId ?? null;
      return result;
    }, `addConsequence|${automationId}|${button.dataset.type}`);
    if (ok && created) this.#afterAdd(automationId, `${automationId}|${created}|grip`);
  }

  /**
   * The pane sits inside the item sheet's form. Its controls have no `name`,
   * but a change that bubbles to the form would still trigger the sheet's
   * submit-on-change, so it stops here and goes to the editor instead.
   */
  async #onChange(event) {
    const target = event.target;
    const automationId = GemEventsPaneUI.#automationOf(target);
    let action;
    let trimmed = false;
    if (target?.matches?.("[data-gem-automation-field]")) {
      const field = target.dataset.gemAutomationField;
      const patch = { [field]: GemEventsPaneUI.#automationValue(target, field) };
      action = () => this.#actions.setAutomation?.(automationId, patch);
    } else if (target?.matches?.("[data-gem-reference]")) {
      const consequenceId = GemEventsPaneUI.#consequenceOf(target);
      const uuid = String(target.value ?? "").trim();
      event.stopPropagation();
      GemEventsPaneUI.#drafts.delete(`${this.#key}|${GemEventsPaneUI.#focusKey(target)}`);
      if (!uuid) return;
      if (await this.#run(() => this.#actions.setReference?.(automationId, consequenceId, uuid))) return;
      target.value = "";
      return;
    } else if (target?.matches?.("[data-gem-field]")) {
      const consequenceId = GemEventsPaneUI.#consequenceOf(target);
      const field = target.dataset.gemField;
      const isText = target.tagName === "INPUT" && target.type === "text";
      const value = target.type === "checkbox" ? target.checked === true : String(target.value ?? "");
      // On a row that names a document, a new value names another one: the name and image stored
      // for the old one no longer apply.
      const row = target.closest("[data-gem-consequence]");
      const names = field === "value" && GemEventsPaneUI.#REFERENCE_ROWS.some((type) => row?.classList.contains(`is-${type}`));
      // A reference (a UUID or an effect's name) with spaces around it is the same reference.
      // Other text, such as a message, keeps every edit.
      trimmed = isText && names;
      const sentValue = trimmed ? value.trim() : value;
      const patch = names ? { value: sentValue, name: "", img: "" } : { [field]: value };
      action = () => this.#actions.updateConsequence?.(automationId, consequenceId, patch);
    } else {
      return;
    }
    event.stopPropagation();

    const fieldKey = GemEventsPaneUI.#focusKey(target);
    const entryKey = `${this.#key}|${fieldKey}`;
    const saves = GemEventsPaneUI.#fieldSaves;
    const drafts = GemEventsPaneUI.#drafts;
    // This change commits what was typed: it is no longer a draft.
    drafts.delete(entryKey);
    const pending = saves.get(entryKey);
    const raw = trimmed ? String(target.value ?? "").trim() : GemEventsPaneUI.#rawValue(target);
    // One rule for every control (select, text, number, checkbox): a change back to
    // the value this field already has queued, or stored when nothing is queued,
    // writes nothing; anything else is queued, even a return to the stored value.
    const baseline = pending ? pending.raw : GemEventsPaneUI.#storedRaw(target);
    if (raw === baseline) {
      GemEventsPaneUI.#showRaw(target, baseline);
      return;
    }

    // A saved change re-renders the pane: keep the keyboard where it was.
    const focusKey = target === target.ownerDocument?.activeElement ? fieldKey : null;
    if (focusKey) this.#holdFocus(focusKey);
    // Every change is queued in order, so the last one is stored last. Only the
    // latest decides what the field shows: an older save that ends first just
    // becomes the value a failure returns to.
    const turn = (pending?.turn ?? 0) + 1;
    saves.set(entryKey, { turn, raw });
    // Marked busy rather than disabled: disabling the focused control would drop keyboard focus.
    target.setAttribute("aria-busy", "true");
    const ok = await this.#run(action);
    // A save may have re-rendered the pane meanwhile: act on the field shown now.
    const control = this.#current().#field(fieldKey) ?? target;
    const latest = saves.get(entryKey)?.turn === turn;
    // Text typed in the field since (a draft) stays as typed: it is committed on its own change.
    const typedSince = drafts.has(entryKey);
    if (ok) {
      if (latest && !typedSince) GemEventsPaneUI.#markSaved(control, raw);
      else GemEventsPaneUI.#setSaved(control, raw);
    } else if (latest && !typedSince) {
      GemEventsPaneUI.#restoreSaved(control);
      if (focusKey) this.#releaseFocus(focusKey);
    }
    if (latest) {
      saves.delete(entryKey);
      control.removeAttribute("aria-busy");
      if (control !== target) target.removeAttribute("aria-busy");
    }
  }

  /** Typing in a text field: kept as a draft until its change, and the field keeps the focus over a re-render. */
  #onInput(event) {
    const target = event.target;
    if (target?.tagName !== "INPUT" || !["text", "number", "search"].includes(target.type)) return;
    const fieldKey = GemEventsPaneUI.#focusKey(target);
    if (!fieldKey || !this.#root.contains(target)) return;
    GemEventsPaneUI.#drafts.set(`${this.#key}|${fieldKey}`, String(target.value ?? ""));
    this.#holdFocus(fieldKey);
  }

  /**
   * Leaving a field whose draft a re-render put back: the browser sends no
   * change for a value set by script, so the draft is committed here. A field
   * left as it was ends its draft without a write.
   */
  #onFocusOut(event) {
    const target = event.target;
    const fieldKey = GemEventsPaneUI.#focusKey(target);
    const entryKey = `${this.#key}|${fieldKey}`;
    if (!fieldKey || !GemEventsPaneUI.#drafts.has(entryKey)) return;
    // The user left the field: a later re-render must not pull the focus back to it.
    this.#releaseFocus(fieldKey);
    this.#commitDraft(target, entryKey);
  }

  /**
   * After a render's focus pass: a field that shows a draft but did not get
   * the focus back will never be left, so its draft is committed now. A draft
   * is never kept on screen unsaved.
   */
  #commitStrayDrafts() {
    const drafts = GemEventsPaneUI.#drafts;
    if (!drafts.size || !this.#root.isConnected) return;
    const active = this.#root.ownerDocument?.activeElement;
    for (const control of this.#root.querySelectorAll("[data-gem-field], [data-gem-reference]")) {
      const entryKey = `${this.#key}|${GemEventsPaneUI.#focusKey(control)}`;
      if (control !== active && drafts.has(entryKey)) this.#commitDraft(control, entryKey);
    }
  }

  /** Writes a draft through the change path, or just ends it when it matches what is queued or stored. */
  #commitDraft(target, entryKey) {
    const pending = GemEventsPaneUI.#fieldSaves.get(entryKey);
    const baseline = target.matches("[data-gem-reference]") ? "" : (pending ? pending.raw : GemEventsPaneUI.#storedRaw(target));
    if (String(target.value ?? "") === baseline) {
      GemEventsPaneUI.#drafts.delete(entryKey);
      return;
    }
    void this.#onChange({ target, stopPropagation() {} });
  }

  /** The field of this pane that `fieldKey` (see #focusKey) names, if it shows one. */
  #field(fieldKey) {
    for (const control of this.#root.querySelectorAll("[data-gem-automation-field], [data-gem-field], [data-gem-reference]")) {
      if (GemEventsPaneUI.#focusKey(control) === fieldKey) return control;
    }
    return null;
  }

  /**
   * A pane a save re-rendered shows what the one before showed: the values
   * still queued, busy, and over them the text typed and not committed yet.
   */
  #showPendingSaves() {
    const saves = GemEventsPaneUI.#fieldSaves;
    const drafts = GemEventsPaneUI.#drafts;
    if (!saves.size && !drafts.size) return;
    for (const control of this.#root.querySelectorAll("[data-gem-automation-field], [data-gem-field], [data-gem-reference]")) {
      const entryKey = `${this.#key}|${GemEventsPaneUI.#focusKey(control)}`;
      const pending = saves.get(entryKey);
      if (pending) {
        GemEventsPaneUI.#showRaw(control, pending.raw);
        control.setAttribute("aria-busy", "true");
      }
      if (drafts.has(entryKey)) control.value = drafts.get(entryKey);
    }
  }

  /** The stored shape of an automation field: the condition is an object, `enabled` a boolean. */
  static #automationValue(control, field) {
    if (field === "enabled") return control.checked === true;
    if (field === "condition") return control.value === "hostEquipped" ? { type: "hostEquipped" } : null;
    return String(control.value ?? "");
  }

  /** What the field holds: a checkbox's state, else its value. */
  static #rawValue(control) {
    return control.type === "checkbox" ? control.checked === true : String(control.value ?? "");
  }

  /** What the field last stored: the rendered value, or the last one saved since. */
  static #storedRaw(control) {
    if (control.type === "checkbox") return control.defaultChecked === true;
    if (control.tagName === "SELECT") {
      const options = Array.from(control.options ?? []);
      return String((options.find((option) => option.defaultSelected) ?? options[0])?.value ?? "");
    }
    return String(control.defaultValue ?? "");
  }

  static #showRaw(control, raw) {
    if (control.type === "checkbox") control.checked = raw === true;
    else control.value = raw;
  }

  /** `raw` is stored: show it, and make it the value a later failed change returns to. */
  static #markSaved(control, raw) {
    GemEventsPaneUI.#setSaved(control, raw);
    GemEventsPaneUI.#showRaw(control, raw);
  }

  /** `raw` is stored: the value a later failed change returns to, without changing what shows. */
  static #setSaved(control, raw) {
    if (control.type === "checkbox") control.defaultChecked = raw === true;
    else if (control.tagName === "SELECT") {
      for (const option of control.options ?? []) option.defaultSelected = option.value === raw;
    } else control.defaultValue = raw;
  }

  /** Back to the last stored value. */
  static #restoreSaved(control) {
    GemEventsPaneUI.#showRaw(control, GemEventsPaneUI.#storedRaw(control));
  }

  /**
   * Enter in a text field commits it without submitting the sheet's form.
   * Alt+Up / Alt+Down on a grip move its card or row: the keyboard path for reordering.
   */
  #onKeyDown(event) {
    const target = event.target;
    if (event.key === "Enter" && target?.matches?.('input[type="text"]:is([data-gem-field], [data-gem-reference])')) {
      event.preventDefault();
      event.stopPropagation();
      target.blur();
      return;
    }
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    const grip = target?.closest?.("[data-gem-event-grip]");
    if (!grip || target !== grip || !this.#editable()) return;
    const item = GemEventsPaneUI.#reorderItem(grip);
    if (!item) return;

    event.preventDefault();
    event.stopPropagation();
    const focusKey = GemEventsPaneUI.#focusKey(grip);
    this.#holdFocus(focusKey);
    // One step from where the entry is stored when the move runs: at an end it changes nothing.
    this.#move(item, { step: event.key === "ArrowUp" ? -1 : 1 }).then((ok) => { if (!ok) this.#releaseFocus(focusKey); });
  }

  /**
   * Whether the sheet lets this pane edit now. dnd5e's play mode disables the
   * sheet's fields and buttons, but not dragging, keys or drops: those follow
   * the pane's own fields, so play mode changes nothing through them either.
   */
  #editable() {
    // An automation's own fields are disabled only by the sheet. The Add automation button is also
    // disabled at the automation cap, so it only speaks for a pane without automations.
    const field = this.#root.querySelector("[data-gem-automation-field]")
      ?? this.#root.querySelector('[data-gem-event-action="addAutomation"]');
    return Boolean(field) && !field.disabled;
  }

  /** The card or row a grip moves. */
  static #reorderItem(grip) {
    return grip.dataset.gemEventGrip === "consequence"
      ? grip.closest("[data-gem-consequence]")
      : grip.closest("[data-gem-automation]");
  }

  /** Queues a reorder: `place` is read against the stored list when it runs (GemEventsPanePlace). */
  #move(item, place) {
    const automationId = GemEventsPaneUI.#automationOf(item);
    if (item.matches("[data-gem-consequence]")) {
      return this.#run(() => this.#actions.moveConsequence?.(automationId, item.dataset.gemConsequence, place));
    }
    return this.#run(() => this.#actions.moveAutomation?.(automationId, place));
  }

  #onDragStart(event) {
    const grip = event.target?.closest?.("[data-gem-event-grip]");
    if (!grip || !this.#root.contains(grip)) return;
    if (!this.#editable()) {
      event.preventDefault();
      return;
    }
    const item = GemEventsPaneUI.#reorderItem(grip);
    if (!item) return;
    // Keep the sheet's own item drop handling out of a reorder.
    event.stopPropagation();
    this.#dragged = item;
    item.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", "");
    }
  }

  /** A reorder target, or a row that takes the dragged document. */
  #onDragOver(event) {
    const target = this.#dropTarget(event);
    if (target) {
      event.preventDefault();
      event.stopPropagation();
      for (const element of this.#root.querySelectorAll(".is-drop-target")) {
        if (element !== target) element.classList.remove("is-drop-target");
      }
      target.classList.add("is-drop-target");
      return;
    }
    const zone = !this.#dragged ? event.target?.closest?.("[data-gem-drop]") : null;
    if (zone && this.#root.contains(zone) && this.#editable()) {
      event.preventDefault();
      event.stopPropagation();
      zone.classList.add("is-drop-over");
    }
  }

  #onDragLeave(event) {
    event.target?.closest?.(".is-drop-target")?.classList.remove("is-drop-target");
    event.target?.closest?.("[data-gem-drop]")?.classList.remove("is-drop-over");
  }

  #onDrop(event) {
    const target = this.#dropTarget(event);
    if (target) {
      event.preventDefault();
      event.stopPropagation();
      const item = this.#dragged;
      const to = target.dataset.gemConsequence ?? target.dataset.gemAutomation;
      this.#clearDrag();
      if (to) this.#move(item, { to });
      return;
    }
    const zone = !this.#dragged ? event.target?.closest?.("[data-gem-drop]") : null;
    if (!zone || !this.#root.contains(zone) || !this.#editable()) return;
    event.preventDefault();
    event.stopPropagation();
    zone.classList.remove("is-drop-over");
    const data = GemEventsPaneUI.#dragData(event);
    if (!data) return;
    const automationId = GemEventsPaneUI.#automationOf(zone);
    const consequenceId = GemEventsPaneUI.#consequenceOf(zone);
    this.#run(() => this.#actions.dropOnConsequence?.(automationId, consequenceId, data), `drop|${automationId}|${consequenceId}`);
  }

  /** Foundry's drag data: `{ type, uuid }` as JSON in text/plain. */
  static #dragData(event) {
    try {
      const text = event.dataTransfer?.getData?.("text/plain");
      const data = text ? JSON.parse(text) : null;
      return data && typeof data === "object" ? data : null;
    } catch {
      return null;
    }
  }

  /** A card or row of the same list as the dragged one, other than itself. */
  #dropTarget(event) {
    const dragged = this.#dragged;
    if (!dragged) return null;
    const selector = dragged.matches("[data-gem-consequence]") ? "[data-gem-consequence]" : "[data-gem-automation]";
    const item = event.target?.closest?.(selector);
    if (!item || item === dragged || item.parentElement !== dragged.parentElement) return null;
    return item;
  }

  #clearDrag() {
    this.#dragged = null;
    for (const element of this.#root.querySelectorAll(".is-dragging, .is-drop-target, .is-drop-over")) {
      element.classList.remove("is-dragging", "is-drop-target", "is-drop-over");
    }
  }

  /**
   * Queues a write behind every write already waiting (see #writes), so a
   * change to one field never overtakes, or is lost behind, a change to
   * another. `once` names a clicked action: while that same action is queued
   * or running, a repeat (a double click) is dropped, so it never adds two
   * automations. Field changes pass none: each of them is written.
   * Resolves true only when the write succeeded (see gemEventWrite.js): a
   * refusal or an error resolves false and is reported.
   */
  async #run(action, once = null) {
    const key = once === null ? null : `${this.#key}|${once}`;
    if (key !== null) {
      if (GemEventsPaneUI.#pendingActions.has(key)) return false;
      GemEventsPaneUI.#pendingActions.add(key);
    }
    // runGemEventWrite never rejects: a failed write cannot stall the queue.
    const writes = GemEventsPaneUI.#writes;
    const turn = (writes.get(this.#key) ?? Promise.resolve()).then(() => runGemEventWrite(action));
    writes.set(this.#key, turn);
    try {
      const { ok, message, error } = await turn;
      if (error) console.error(`[${Constants.MODULE_ID}] Gem events pane action failed`, error);
      if (!ok && message) globalThis.ui?.notifications?.warn?.(message);
      return ok;
    } finally {
      if (key !== null) GemEventsPaneUI.#pendingActions.delete(key);
      if (writes.get(this.#key) === turn) writes.delete(this.#key);
    }
  }

  #holdFocus(key) {
    if (key) GemEventsPaneUI.#pendingFocus = { scope: this.#scope, key };
  }

  #releaseFocus(key) {
    const pending = GemEventsPaneUI.#pendingFocus;
    if (pending?.scope === this.#scope && pending.key === key) GemEventsPaneUI.#pendingFocus = null;
  }

  /**
   * After a re-render of this pane's sheet, focus the control that was saved.
   * Only when nothing else took the focus meanwhile (the replaced control
   * left it on the document body), and only once the control is shown: while
   * the pane is hidden the reference stays for the next bind.
   */
  #restoreFocus() {
    const pending = GemEventsPaneUI.#pendingFocus;
    if (!pending || pending.scope !== this.#scope || !this.#root.isConnected) return;
    const active = this.#root.ownerDocument?.activeElement;
    if (active && active !== this.#root.ownerDocument.body) {
      GemEventsPaneUI.#pendingFocus = null;
      return;
    }
    const control = Array.from(this.#root.querySelectorAll("[data-gem-automation-field], [data-gem-field], [data-gem-reference], [data-gem-event-grip]"))
      .find((element) => GemEventsPaneUI.#focusKey(element) === pending.key);
    if (control?.closest("[hidden]")) return;
    GemEventsPaneUI.#pendingFocus = null;
    control?.focus?.();
    // Typing goes on where it stopped: the caret at the end of the text put back.
    if (control?.type === "text" && typeof control.setSelectionRange === "function") {
      const end = String(control.value ?? "").length;
      control.setSelectionRange(end, end);
    }
    // While it holds a draft, the field keeps the focus over the next re-render too.
    if (control && GemEventsPaneUI.#drafts.has(`${this.#key}|${pending.key}`)) this.#holdFocus(pending.key);
  }

  /** `<automation>|<field>` for a card's control, `<automation>|<consequence>|<field>` for a row's. */
  static #focusKey(element) {
    const automationId = GemEventsPaneUI.#automationOf(element);
    if (element?.dataset?.gemEventGrip === "automation") return `${automationId}|grip`;
    if (element?.dataset?.gemAutomationField) return `${automationId}|${element.dataset.gemAutomationField}`;
    const consequenceId = GemEventsPaneUI.#consequenceOf(element);
    if (element?.dataset?.gemEventGrip === "consequence") return `${automationId}|${consequenceId}|grip`;
    if (element?.dataset?.gemField) return `${automationId}|${consequenceId}|${element.dataset.gemField}`;
    if (element?.matches?.("[data-gem-reference]")) return `${automationId}|${consequenceId}|reference`;
    return null;
  }

  static #automationOf(element) {
    return element?.closest?.("[data-gem-automation]")?.dataset.gemAutomation ?? "";
  }

  static #consequenceOf(element) {
    return element?.closest?.("[data-gem-consequence]")?.dataset.gemConsequence ?? "";
  }
}
