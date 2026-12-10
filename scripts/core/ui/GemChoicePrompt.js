import { Constants } from "../Constants.js";
import { gemEventLabel } from "./gemEventLabels.js";

const TEMPLATE_PATH = `modules/${Constants.MODULE_ID}/templates/gem-events/choice-prompt.hbs`;
const INPUT_NAME = "sc-sockets-gem-choice";
const MODES = Object.freeze(["insert", "rest", "askAgain", "temp"]);
/** Modes that start from the current grant: Keep is the default, Change needs a different pick. */
const KEEPS_CURRENT = new Set(["rest", "askAgain"]);
const MODE_ICONS = Object.freeze({
  insert: "fa-solid fa-gem",
  rest: "fa-solid fa-moon",
  askAgain: "fa-solid fa-arrows-rotate",
  temp: "fa-solid fa-clock"
});
const PLACEHOLDER_ICONS = Object.freeze({
  effect: "fa-solid fa-person-rays",
  activity: "fa-solid fa-play"
});
/** What the event behind a temporary grant reads as on the prompt's context line. */
const EVENT_CONTEXT_KEYS = Object.freeze({
  damageTaken: "Prompt.Context.damageTaken",
  healed: "Prompt.Context.healed",
  droppedToZero: "Prompt.Context.droppedToZero"
});

/**
 * The prompt that asks for the options a grant gives (architecture.md §13.5,
 * §14.5, §17.6). The logic side decides who is asked and calls `ask` on that
 * client; this class only renders, keeps the selection to exactly N, and
 * returns.
 *
 * Modes:
 * - `insert` (default): Cancel = the gem is not inserted; Confirm = `{ keys }`.
 * - `rest` and `askAgain` (the GM's Ask again): the current grant is pre-selected; Keep (the
 *   default) = `{ keys: current, kept: true }`, Change = `{ keys }` (only with N picked and
 *   different from the current).
 * - `temp`: Skip = nothing granted (null); Take = `{ keys }`.
 * Closing, Escape or the deadline always resolve to null.
 */
export class GemChoicePrompt {
  /**
   * @param {object} request
   * @param {{ name: string, img?: string }} request.gem         Identity the person asked may see.
   * @param {{ name: string }} request.item                      The host item.
   * @param {{ name: string }} [request.actor]
   * @param {string} [request.question]                          Empty = "Choose N".
   * @param {{ key, label, img?, kind?, description?, unavailable? }[]} request.options
   * @param {number} [request.count]                             N; 1 by default.
   * @param {"insert"|"rest"|"askAgain"|"temp"} [request.mode]
   * @param {string[]} [request.current]                         Rest and Ask again: the keys granted now.
   * @param {string} [request.duration]                          Temp mode: "2 rounds", already worded.
   * @param {boolean} [request.permanent]                        Insert mode: the grant is permanent (written on the gem for good).
   * @param {string} [request.event]                             Temp mode: the sub-event behind it.
   * @param {string} [request.eventLabel]                        Title suffix ("Long rest").
   * @param {number} [request.amount]                            Temp mode: HP lost/regained.
   * @param {{ name: string, img?: string }|null} [request.replacing]
   * @param {number} [request.timeoutMs]
   * @param {() => void} [request.onTimeout]
   * @returns {Promise<{ keys: string[], kept?: true }|null>}
   */
  static async ask(request) {
    const context = GemChoicePrompt.buildContext(request);
    if (!context.selectable) return null;

    const content = document.createElement("div");
    content.innerHTML = await foundry.applications.handlebars.renderTemplate(TEMPLATE_PATH, context);

    const timeoutMs = Number(request?.timeoutMs);
    let timer = null;
    let expired = false;
    const { DialogV2 } = foundry.applications.api;
    const result = await DialogV2.wait({
      window: { title: context.title, icon: context.icon },
      // is-rest: Keep is the primary button and Change the secondary one.
      classes: ["sc-sockets-gem-choice-dialog", ...(context.keepsCurrent ? ["is-rest"] : [])],
      position: { width: 480 },
      modal: true,
      content,
      buttons: GemChoicePrompt.#buttons(context),
      render: (_event, dialog) => {
        GemChoicePrompt.bindSelection(dialog.element, context);
        if (timeoutMs > 0 && timer === null) {
          timer = setTimeout(() => {
            expired = true;
            dialog.close();
          }, timeoutMs);
        }
      }
    });
    clearTimeout(timer);

    if (expired) {
      ui.notifications?.warn?.(gemEventLabel("Prompt.TimedOut", { gem: context.gem.name }));
      try {
        request?.onTimeout?.();
      } catch (error) {
        console.error(`[${Constants.MODULE_ID}] gem choice prompt onTimeout failed`, error);
      }
      return null;
    }
    return GemChoicePrompt.readResult(result, context);
  }

  /** Pure: the template context for a request. */
  static buildContext({
    gem, item, actor, question, options, count, mode, current, duration, event, eventLabel, amount, replacing, permanent
  } = {}) {
    const promptMode = MODES.includes(mode) ? mode : "insert";
    const keepsCurrent = KEEPS_CURRENT.has(promptMode);
    const gemName = String(gem?.name ?? "");
    const currentKeys = new Set((Array.isArray(current) ? current : []).map(String));
    const cards = (Array.isArray(options) ? options : [])
      .filter((option) => option && String(option.key ?? "").length)
      .map((option, index) => GemChoicePrompt.#card(option, index, {
        checked: keepsCurrent && currentKeys.has(String(option.key)),
        current: keepsCurrent && currentKeys.has(String(option.key))
      }));
    const n = Math.max(1, Math.trunc(Number(count) || 1));
    const available = cards.filter((card) => !card.disabled).length;

    const heading = String(question ?? "").trim()
      || (keepsCurrent
        ? gemEventLabel("Prompt.RestQuestion")
        : promptMode === "temp" && duration
          ? gemEventLabel("Prompt.TempHeading", { count: n, duration })
          : gemEventLabel("Prompt.ChooseN", { count: n }));

    return {
      mode: promptMode,
      keepsCurrent,
      isTemp: promptMode === "temp",
      title: GemChoicePrompt.#title(promptMode, gemName, eventLabel),
      icon: MODE_ICONS[promptMode],
      inputName: INPUT_NAME,
      gem: { name: gemName, img: String(gem?.img ?? "") },
      heading,
      subtitle: GemChoicePrompt.#subtitle(promptMode, { item, actor, event, amount }),
      count: n,
      options: cards,
      // The logic only asks when N options can be received (architecture.md §16.1).
      selectable: available >= n,
      // The grant as the slot records it, which Keep returns as it is: it may hold fewer than N
      // options when some of a permanent grant cannot be received on this item.
      current: keepsCurrent ? [...currentKeys] : [],
      replacing: replacing ? {
        name: String(replacing.name ?? ""),
        img: String(replacing.img ?? ""),
        text: gemEventLabel("Prompt.Replaces", { gem: String(replacing.name ?? "") })
      } : null,
      note: GemChoicePrompt.#note(promptMode, { cards, currentKeys: [...currentKeys], duration, permanent: permanent === true }),
      labels: {
        cancel: replacing
          ? gemEventLabel("Prompt.CancelReplace", { gem: String(replacing.name ?? "") })
          : gemEventLabel("Prompt.Cancel"),
        skip: gemEventLabel("Prompt.Skip"),
        current: gemEventLabel("Prompt.Current")
      }
    };
  }

  /**
   * Pure: what the current selection allows. `keys` are the checked keys in
   * card order.
   */
  static selectionState(context, keys) {
    const picked = (Array.isArray(keys) ? keys : []).filter((key) => context.options.some((card) => card.key === key && !card.disabled));
    const missing = Math.max(0, context.count - picked.length);
    const complete = missing === 0;
    const names = picked.map((key) => context.options.find((card) => card.key === key).label).join(", ");
    const currentNames = GemChoicePrompt.#currentNames(context);
    const sameAsCurrent = complete && picked.length === context.current.length
      && picked.every((key) => context.current.includes(key));
    return {
      picked,
      complete,
      missing,
      counter: gemEventLabel("Prompt.Counter", { picked: picked.length, count: context.count }),
      // At N picked, the cards not picked lock (with N = 1 a new pick replaces the old one instead).
      lockOthers: context.count > 1 && complete,
      confirm: {
        enabled: complete && !(context.keepsCurrent && sameAsCurrent),
        label: !complete
          ? gemEventLabel("Prompt.ChooseMore", { missing })
          : context.keepsCurrent
            ? (sameAsCurrent ? gemEventLabel("Prompt.ChangeToSelected") : gemEventLabel("Prompt.ChangeTo", { granted: names }))
            : context.isTemp
              ? gemEventLabel("Prompt.Take", { granted: names })
              : gemEventLabel("Prompt.InsertWith", { granted: names })
      },
      keep: { label: currentNames ? gemEventLabel("Prompt.Keep", { granted: currentNames }) : gemEventLabel("Prompt.KeepCurrent") }
    };
  }

  /**
   * Pure: a confirmed, valid result, or null for anything else. Keep is valid
   * when it returns the current grant as it is (even partial or empty);
   * only a new pick needs exactly N options that can be received.
   */
  static readResult(result, context) {
    if (!result || typeof result !== "object" || !Array.isArray(result.keys)) return null;
    const keys = [...new Set(result.keys.map(String))];
    if (result.kept === true && context.keepsCurrent) {
      const same = keys.length === context.current.length && keys.every((key) => context.current.includes(key));
      return same ? { keys: [...context.current], kept: true } : null;
    }
    const valid = keys.length === context.count
      && keys.every((key) => context.options.some((card) => card.key === key && !card.disabled));
    return valid ? { keys } : null;
  }

  /** The names of the current grant, or "" when any of it has no card to name it. */
  static #currentNames(context) {
    const names = context.current.map((key) => context.options.find((card) => card.key === key)?.label);
    return names.length && names.every(Boolean) ? names.join(", ") : "";
  }

  static #card(option, index, { checked, current }) {
    const key = String(option.key);
    const kind = option.kind === "activity" ? "activity" : "effect";
    const unavailable = option.unavailable ? String(option.unavailable.reason ?? "") : "";
    return {
      key,
      id: `${INPUT_NAME}-${index}`,
      label: String(option.label || gemEventLabel("Prompt.HiddenOption", { n: index + 1 })),
      img: String(option.img ?? ""),
      placeholderIcon: PLACEHOLDER_ICONS[kind],
      kindLabel: gemEventLabel(`Prompt.Kind.${kind}`),
      description: String(option.description ?? ""),
      disabled: Boolean(option.unavailable),
      reason: unavailable === "temporary" ? gemEventLabel("Prompt.ActiveAsTemporary") : unavailable,
      checked: checked && !option.unavailable,
      current
    };
  }

  static #subtitle(mode, { item, actor, event, amount }) {
    const itemName = String(item?.name ?? "");
    const actorName = String(actor?.name ?? "");
    if (mode === "temp" && EVENT_CONTEXT_KEYS[event]) {
      return gemEventLabel(EVENT_CONTEXT_KEYS[event], { actor: actorName, amount: amount ?? "", item: itemName });
    }
    if (mode === "insert") return gemEventLabel("Prompt.Inserting", { item: itemName, actor: actorName });
    return gemEventLabel("Prompt.Socketed", { item: itemName, actor: actorName });
  }

  static #title(mode, gemName, eventLabel) {
    const suffix = mode === "askAgain" ? gemEventLabel("AskAgain.Label") : eventLabel;
    return suffix ? gemEventLabel("Prompt.RestTitle", { gem: gemName, rest: suffix }) : gemName;
  }

  static #note(mode, { cards, currentKeys, duration, permanent }) {
    if (KEEPS_CURRENT.has(mode)) {
      const names = currentKeys.map((key) => cards.find((card) => card.key === key)?.label);
      const granted = names.length && names.every(Boolean) ? names.join(", ") : gemEventLabel("Prompt.CurrentGrant");
      return gemEventLabel(mode === "askAgain" ? "Prompt.AskAgainNote" : "Prompt.RestNote", { granted });
    }
    if (mode === "temp") return gemEventLabel("Prompt.TempNote", { duration: duration ?? "" });
    // A permanent grant's first choice is written on the gem and never changes: not "until extracted".
    return gemEventLabel(permanent ? "Prompt.PermanentNote" : "Prompt.Note");
  }

  static #buttons(context) {
    const read = (dialog) => Array.from(
      dialog.element.querySelectorAll(`input[name="${INPUT_NAME}"]:checked`),
      (input) => input.value
    );
    const state = GemChoicePrompt.selectionState(context, context.current);
    if (context.keepsCurrent) {
      return [
        {
          action: "confirm",
          label: state.confirm.label,
          icon: "fa-solid fa-arrows-rotate",
          type: "button",
          disabled: true,
          callback: (_event, _button, dialog) => ({ keys: read(dialog) })
        },
        {
          action: "keep",
          label: state.keep.label,
          icon: "fa-solid fa-check",
          default: true,
          callback: () => ({ keys: context.current, kept: true })
        }
      ];
    }
    return [
      // Not a submit button: Enter must never pick Cancel/Skip as the form's default.
      { action: "cancel", label: context.isTemp ? context.labels.skip : context.labels.cancel, type: "button" },
      {
        action: "confirm",
        label: state.confirm.label,
        icon: "fa-solid fa-check",
        default: true,
        disabled: true,
        callback: (_event, _button, dialog) => ({ keys: read(dialog) })
      }
    ];
  }

  /**
   * Selection and keyboard behavior of the prompt's root element:
   * - each change keeps the selection at N (N = 1 replaces, N > 1 locks the rest),
   *   updates the counter and names the result on the confirm button;
   * - Enter on an option presses the default button only when it is enabled
   *   (rest: Keep; otherwise Confirm), never a browser-picked one;
   * - Escape and the close button are DialogV2's own and resolve to null.
   */
  static bindSelection(root, context) {
    const confirm = root?.querySelector?.('button[data-action="confirm"]');
    if (!root || !confirm) return;
    const isOption = (element) => element?.name === INPUT_NAME;
    const inputs = () => Array.from(root.querySelectorAll(`input[name="${INPUT_NAME}"]`));

    const refresh = () => {
      const keys = inputs().filter((input) => input.checked).map((input) => input.value);
      const state = GemChoicePrompt.selectionState(context, keys);
      for (const input of inputs()) {
        const card = context.options.find((entry) => entry.key === input.value);
        input.disabled = Boolean(card?.disabled) || (state.lockOthers && !input.checked);
        input.closest("[data-choice-card]")?.classList.toggle("is-checked", input.checked);
      }
      confirm.disabled = !state.confirm.enabled;
      (confirm.querySelector("span") ?? confirm).textContent = state.confirm.label;
      const counter = root.querySelector("[data-choice-counter]");
      if (counter) {
        counter.textContent = state.counter;
        counter.classList.toggle("is-complete", keys.length >= context.count);
      }
    };

    root.addEventListener("change", (event) => {
      if (!isOption(event.target)) return;
      if (context.count === 1 && event.target.checked) {
        for (const input of inputs()) if (input !== event.target) input.checked = false;
      }
      refresh();
    });
    root.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || !isOption(event.target)) return;
      // Never let the browser's implicit submission choose a button.
      event.preventDefault();
      const primary = context.keepsCurrent ? root.querySelector('button[data-action="keep"]') : confirm;
      if (primary && !primary.disabled) primary.click();
    });
    refresh();
  }
}
