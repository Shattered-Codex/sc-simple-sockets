import { Constants } from "../Constants.js";
import { GemConcealmentService } from "../../domain/gems/GemConcealmentService.js";
import { GemEventEditorService } from "../services/GemEventEditorService.js";
import { GemEventSchema } from "../../domain/gems/events/GemEventSchema.js";
import { poolMarks } from "../../domain/gems/events/gemEventGrants.js";
import { gemEventLabel } from "./gemEventLabels.js";
import { runGemEventWrite } from "./gemEventWrite.js";
import { findActivityHost, findEffectHost } from "./sheetEntryHosts.js";
import { SheetMutationObserver } from "./SheetMutationObserver.js";

const MARK_CLASS = "sc-sockets-pool-mark";
const RESERVE_CLASS = "sc-sockets-pool-reserve";
/** Set on a sheet's root while it shows marks, so a gem that lost its events is cleaned once. */
const DRAWN = "scSocketsPoolMarks";
const ROWS = "[data-activity-id], [data-effect-id]";
const EDITORS = "[contenteditable], prose-mirror, .editor, .prosemirror";

/** The tab panels a reserve strip goes into, in the dnd5e and Tidy 5e layouts. */
const PANELS = Object.freeze({
  effects: ['.tab[data-tab="effects"]', '.tidy-tab-contents[data-tab="effects"]', '[data-tab-contents-for="effects"]'],
  activities: ['.tab[data-tab="activities"]', '.tidy-tab-contents[data-tab="activities"]', '[data-tab-contents-for="activities"]'],
  // The gem's +Details tab: the reserve's last place when neither native tab is shown
  // (dnd5e drops Effects from a loot item without effects; Tidy's loot sheet has neither).
  details: [".tab.sc-sockets-gem-details", '[data-tab*="gem-details"]:not([role="tab"]):not(a)']
});
const ANY_PANEL = Object.values(PANELS).flat().join(", ");

const ICONS = Object.freeze({ pool: "fa-solid fa-list-ul", automatic: "fa-solid fa-bolt", chosen: "fa-solid fa-lock", reserve: "fa-solid fa-box-archive" });

/**
 * Marks, on a gem's sheet, the effects and activities that do not go to the
 * item on their own (#67): "Option" for those in a grant's pool ("Automatic"
 * when every such grant gives its whole pool), "Chosen" for
 * those a permanent choice kept, and an "In reserve" strip for the ones it
 * left out, which are no longer on the gem. A gem without event flags costs
 * one flag check per render.
 */
export class GemPoolMarksUI {
  static #hooks = new Map();

  static activate() {
    this.deactivate();
    const handler = (sheet, html) => this.render(sheet, html);
    for (const hook of ["renderItemSheet5e", "renderItemSheet"]) {
      Hooks.on(hook, handler);
      this.#hooks.set(hook, handler);
    }
  }

  static deactivate() {
    for (const [hook, handler] of this.#hooks) Hooks.off(hook, handler);
    this.#hooks.clear();
  }

  /** Draws the marks of the sheet's item, and keeps them while its rows re-render (Tidy). */
  static render(sheet, html) {
    const item = sheet?.item ?? sheet?.document;
    const root = rootOf(html) ?? sheet?.element ?? null;
    if (!root?.querySelectorAll || item?.documentName !== "Item") return;
    if (!GemEventSchema.hasEventFlags(item)) {
      if (root.dataset?.[DRAWN]) {
        this.clear(root);
        SheetMutationObserver.unsubscribe(root, this);
      }
      return;
    }
    this.draw(root, item);
    SheetMutationObserver.subscribe(root, this, () => this.draw(root, sheet?.item ?? sheet?.document ?? item), {
      attributes: ["data-activity-id", "data-effect-id"],
      relevant: (mutation) => {
        if (mutation.target?.closest?.(EDITORS)) return false;
        if (mutation.type === "attributes") return true;
        const relevant = (node) => node.nodeType === 1 && !node.classList?.contains(MARK_CLASS) && !node.classList?.contains(RESERVE_CLASS)
          && (node.matches?.(`${ROWS}, ${ANY_PANEL}`) || node.querySelector?.(`${ROWS}, ${ANY_PANEL}, .${RESERVE_CLASS}`));
        return [...mutation.addedNodes, ...mutation.removedNodes].some(relevant);
      }
    });
  }

  /** Removes every mark from `root`. */
  static clear(root) {
    root.querySelectorAll(`.${MARK_CLASS}, .${RESERVE_CLASS}`).forEach((node) => node.remove());
    if (root.dataset) delete root.dataset[DRAWN];
  }

  /**
   * Draws `marks` (gemEventGrants.poolMarks) on `root`, replacing any drawn
   * before. `{ effects: Map<id, Mark>, activities: Map<id, Mark>, reserve: [] }`.
   */
  static draw(root, item, marks = null) {
    this.clear(root);
    // A concealed gem (unidentified, for this user) shows nothing of what it holds.
    if (GemConcealmentService.isGemConcealed(item)) return;
    marks ??= poolMarks(GemEventSchema.read(item), GemEventSchema.readFixed(item));
    const document = root.ownerDocument;
    for (const [id, mark] of marks?.effects ?? []) rowHost(root, "effect", id)?.append(markBadge(document, mark));
    for (const [id, mark] of marks?.activities ?? []) rowHost(root, "activity", id)?.append(markBadge(document, mark));

    // Each reserve goes to its own tab, else to the other one, else to +Details: one strip per place.
    const reserve = Array.isArray(marks?.reserve) ? marks.reserve : [];
    const places = new Map();
    for (const [tab, other, type] of [["effects", "activities", "effect"], ["activities", "effects", "activity"]]) {
      const entries = reserve.filter((entry) => entry?.type === type);
      const panel = entries.length ? (findPanel(root, tab) ?? findPanel(root, other) ?? findPanel(root, "details")) : null;
      if (panel) places.set(panel, [...(places.get(panel) ?? []), ...entries]);
    }
    // The GM can undo a permanent choice on the loose gem; the socketed copy has "Ask again".
    const undo = globalThis.game?.user?.isGM && !item?.[Constants.PROP_SOCKET_SOURCE] && GemEventSchema.readFixed(item)
      ? () => GemPoolMarksUI.undoChoice(item) : null;
    for (const [panel, entries] of places) panel.append(reserveStrip(document, entries, undo));
    if (root.dataset) root.dataset[DRAWN] = "1";
  }

  /**
   * Asks the GM to confirm, then undoes the gem's permanent choice: its reserve
   * goes back to the gem and the next insertion asks again. The service
   * re-renders the sheet; a refusal is shown as a warning.
   */
  static async undoChoice(item) {
    const text = gemEventLabel("PoolMark.UndoConfirm");
    const confirmed = await foundry.applications.api.DialogV2.confirm({
      classes: [Constants.DIALOG_THEME_CLASS],
      window: { title: gemEventLabel("PoolMark.UndoTitle"), icon: "fa-solid fa-rotate-left" },
      content: `<p>${foundry.utils.escapeHTML?.(text) ?? text}</p>`,
      rejectClose: false
    });
    if (!confirmed) return null;
    // A refusal shows its own message; a failed save (the service throws) gets the generic one.
    const result = await runGemEventWrite(() => GemEventEditorService.undoDecision(item));
    if (!result.ok) {
      if (result.error) console.error(`[${Constants.MODULE_ID}] Failed to undo the gem's choice`, result.error);
      // A failure may come after the save: say only what the gem shows now.
      const undone = Boolean(result.error) && !GemEventSchema.readFixed(item);
      if (!undone) globalThis.ui?.notifications?.warn?.(result.error ? gemEventLabel("PoolMark.UndoFailed") : (result.message || gemEventLabel("PoolMark.UndoFailed")));
    }
    return result;
  }
}

/**
 * A mark's kind: "chosen" (a permanent choice kept it), "automatic" (every
 * grant it is in gives its whole pool, with no choice and no roll) or
 * "option" (at least one grant chooses or rolls among its pool).
 */
export function markKind(mark) {
  const sources = Array.isArray(mark?.sources) ? mark.sources : [];
  if (mark?.state === "chosen") {
    // A permanent grant of its whole pool chose nothing: everything went, as it always will.
    const decided = sources.find((source) => source?.kind === "grant");
    return decided?.whole === true ? "automatic" : "chosen";
  }
  return sources.length && sources.every((source) => source?.whole === true) ? "automatic" : "option";
}

/** The tooltip of a mark: what the kind means, and for the others the grants it belongs to. */
export function markTooltip(mark) {
  const kind = markKind(mark);
  if (kind === "chosen") return gemEventLabel("PoolMark.ChosenTip");
  // A decided permanent of the whole pool: each document goes on its own, wherever the item accepts it.
  if (mark?.state === "chosen") return gemEventLabel("PoolMark.AutomaticChosenTip");
  const events = [];
  for (const source of Array.isArray(mark?.sources) ? mark.sources : []) {
    const title = eventTitle(source?.event);
    let text = source?.kind === "tempGrant" ? gemEventLabel("PoolMark.Temporary", { event: title }) : title;
    // In a mixed mark, say which grant gives everything without a choice.
    if (kind === "option" && source?.whole === true) text = gemEventLabel("PoolMark.Whole", { event: text });
    if (text && !events.includes(text)) events.push(text);
  }
  // A mark both chosen among a pool and given with a whole one needs an opening true of both.
  const mixed = kind === "option" && (mark?.sources ?? []).some((source) => source?.whole === true);
  const key = kind === "automatic" ? "PoolMark.AutomaticTip" : mixed ? "PoolMark.MixedTip" : "PoolMark.OptionTip";
  return gemEventLabel(key, { events: events.join("; ") });
}

function eventTitle(event) {
  if (!event) return "";
  const name = gemEventLabel(`Event.Name.${event}`);
  const title = gemEventLabel(`Event.Title.${event}`, { event: name });
  // An event without a title of its own (another module's) shows its id.
  return title === `Event.Title.${event}` ? (name === `Event.Name.${event}` ? String(event) : name) : title;
}

const MARK_LABELS = Object.freeze({ chosen: "PoolMark.Chosen", automatic: "PoolMark.Automatic", option: "PoolMark.Option" });

function markBadge(document, mark) {
  const kind = markKind(mark);
  const chosen = kind === "chosen";
  const text = gemEventLabel(MARK_LABELS[kind]);
  const tooltip = markTooltip(mark);
  const badge = document.createElement("span");
  badge.className = `${MARK_CLASS} is-${kind}`;
  // Focusable: keyboard users get the same explanation, as a note shown on focus.
  badge.tabIndex = 0;
  badge.setAttribute("role", "img");
  badge.setAttribute("aria-label", `${text}: ${tooltip}`);
  badge.dataset.tooltip = tooltip;
  badge.dataset.tooltipDirection = "UP";
  const label = document.createElement("span");
  label.className = `${MARK_CLASS}__text`;
  label.textContent = text;
  badge.append(icon(document, chosen ? ICONS.chosen : kind === "automatic" ? ICONS.automatic : ICONS.pool), label, focusNote(document, tooltip, MARK_CLASS));
  return badge;
}

/** The explanation shown while its owner has keyboard focus (the pointer gets Foundry's tooltip). */
function focusNote(document, text, block) {
  const note = document.createElement("span");
  note.className = `${block}__note`;
  note.setAttribute("aria-hidden", "true");
  note.textContent = text;
  return note;
}

function reserveStrip(document, entries, undo = null) {
  const title = gemEventLabel("PoolMark.Reserve");
  const tooltip = gemEventLabel("PoolMark.ReserveTip");
  const strip = document.createElement("section");
  strip.className = RESERVE_CLASS;
  strip.setAttribute("aria-label", title);

  const header = document.createElement("header");
  const heading = document.createElement("span");
  heading.textContent = title;
  const help = document.createElement("span");
  help.className = `${RESERVE_CLASS}__help`;
  help.tabIndex = 0;
  help.setAttribute("role", "img");
  help.setAttribute("aria-label", tooltip);
  help.dataset.tooltip = tooltip;
  help.dataset.tooltipDirection = "UP";
  help.append(icon(document, "fa-solid fa-circle-info"), focusNote(document, tooltip, RESERVE_CLASS));
  header.append(icon(document, ICONS.reserve), heading, help);
  if (undo) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `${RESERVE_CLASS}__undo interface-only always-interactive`;
    button.append(icon(document, "fa-solid fa-rotate-left"), document.createTextNode(gemEventLabel("PoolMark.Undo")));
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      Promise.resolve(undo()).catch((error) => console.error(error));
    });
    header.append(button);
  }

  const list = document.createElement("ul");
  for (const entry of entries) {
    const row = document.createElement("li");
    if (entry.img) {
      const image = document.createElement("img");
      image.src = entry.img;
      image.alt = "";
      row.append(image);
    } else {
      row.append(icon(document, entry.type === "activity" ? "fa-solid fa-play" : "fa-solid fa-person-rays"));
    }
    const name = document.createElement("span");
    name.textContent = String(entry.name ?? "");
    row.append(name);
    list.append(row);
  }
  strip.append(header, list);
  return strip;
}

function icon(document, className) {
  const node = document.createElement("i");
  node.className = className;
  node.setAttribute("aria-hidden", "true");
  return node;
}

/**
 * Where a mark goes on a row: the row's name block, so the badge sits in a
 * column of its own centred on the row (dnd5e `.item-name`, Tidy's primary
 * cell), else the name element the other decorators use.
 */
function rowHost(root, type, id) {
  const escaped = globalThis.CSS?.escape ? globalThis.CSS.escape(String(id)) : String(id).replace(/["\\]/g, "\\$&");
  const row = root.querySelector(`[data-${type}-id="${escaped}"]`);
  const block = row?.querySelector(".tidy-table-cell.primary .item-name, .item-name");
  if (block) return block;
  return type === "effect" ? findEffectHost(root, id) : findActivityHost(root, id);
}

function findPanel(root, tab) {
  for (const selector of PANELS[tab]) {
    const panel = root.querySelector(selector);
    if (panel) return panel;
  }
  return null;
}

function rootOf(html) {
  if (!html) return null;
  if (html.jquery || typeof html.get === "function") return html[0] ?? html.get(0) ?? null;
  return html.querySelectorAll ? html : null;
}
