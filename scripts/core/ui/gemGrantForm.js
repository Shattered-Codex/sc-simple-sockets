import { gemEventLabel, gemEventProblemMessage } from "./gemEventLabels.js";
import { CONSEQUENCE_ICONS } from "./gemEventsPaneContext.js";

/**
 * Pure form model of the grant dialog: the pool, count and mode of a gem
 * grant (`grant`, `tempGrant`), its permanence or duration, how the form
 * reads back into consequence fields (architecture-cr6 §1.1, after
 * architecture.md §13.1 and §17.1), and how the logic side's validation
 * codes map to messages next to their fields.
 */

const POOL_KINDS = new Set(["grant", "tempGrant"]);
export const DURATION_TYPES = Object.freeze(["untilShortRest", "untilLongRest", "rounds"]);
const DURATION_LABEL_KEYS = Object.freeze({
  untilShortRest: "Lasts.UntilShortRest",
  untilLongRest: "Lasts.UntilLongRest",
  rounds: "Lasts.Rounds.Label"
});

/** The dialog's name for a grant type. */
export function kindLabel(kind) {
  return gemEventLabel(`Consequence.Type.${kind}`);
}

/**
 * Reads the dialog's flat form values (`FormDataExtended#object`) back into
 * the consequence fields of `kind` (the patch the editor service saves).
 * Pool rows are `pool.<row>.{on,ref,id,label}`; the checked rows become the
 * options, in row order. An option keeps its id; a
 * newly checked one gets `newId()` (the id is the prompt's key, §13.5).
 */
export function readGrantForm(kind, values = {}, { newId = defaultId } = {}) {
  const text = (name) => String(values[name] ?? "").trim();
  switch (kind) {
    case "grant":
    case "tempGrant": {
      const options = [];
      for (let row = 0; Object.hasOwn(values, `pool.${row}.ref`); row += 1) {
        if (values[`pool.${row}.on`] !== true) continue;
        const ref = parseRef(text(`pool.${row}.ref`));
        if (!ref) continue;
        options.push({ id: text(`pool.${row}.id`) || newId(), ref, label: text(`pool.${row}.label`) });
      }
      const data = {
        question: text("question"),
        options,
        count: toInteger(values.count, 1),
        mode: values.mode === "random" ? "random" : "player"
      };
      if (kind === "grant") data.permanence = values.permanence === "permanent" ? "permanent" : "untilExtracted";
      else data.duration = readDuration(values);
      return data;
    }
    default: return {};
  }
}

function readDuration(values) {
  const type = DURATION_TYPES.includes(values["duration.type"]) ? values["duration.type"] : "untilShortRest";
  return type === "rounds" ? { type, rounds: toInteger(values["duration.rounds"], 1) } : { type };
}

function toInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function parseRef(value) {
  const [type, ...rest] = String(value ?? "").split(":");
  const id = rest.join(":");
  return (type === "effect" || type === "activity") && id ? { type, id } : null;
}

function refKey(ref) {
  return ref?.type && ref?.id ? `${ref.type}:${ref.id}` : "";
}

function defaultId() {
  return globalThis.foundry?.utils?.randomID?.() ?? Math.random().toString(36).slice(2, 18);
}

/** The form fields each kind shows; a problem on any other field is shown at the top. */
const FORM_FIELDS = Object.freeze({
  grant: (field) => ["question", "options", "count", "mode", "permanence"].includes(field)
    || /^options\.\d+\.(ref|id|label)$/.test(field),
  tempGrant: (field) => ["question", "options", "count", "mode", "duration.type", "duration.rounds"].includes(field)
    || /^options\.\d+\.(ref|id|label)$/.test(field),
});

/**
 * Splits GemEventSchema's problems (`[{ field, code, params, severity? }]`)
 * into a message per form field of `kind`, the messages for the top of the
 * dialog (fields the form does not show, such as `type`), and warnings,
 * which never block Apply.
 */
export function problemsByField(problems = [], kind = null) {
  const byField = {};
  const step = [];
  const warnings = {};
  const stepWarnings = [];
  const isFormField = FORM_FIELDS[kind] ?? (() => true);
  for (const problem of Array.isArray(problems) ? problems : []) {
    const message = gemEventProblemMessage(problem);
    const warning = problem?.severity === "warning";
    if (problem?.field && isFormField(problem.field)) {
      if (warning) warnings[problem.field] ??= message;
      else byField[problem.field] ??= message;
    } else if (warning) {
      stepWarnings.push(message);
    } else {
      step.push(message);
    }
  }
  return { byField, step, warnings, stepWarnings, count: Object.keys(byField).length + step.length };
}

/**
 * Template context of the grant dialog.
 *
 * @param {object} args
 * @param {string} args.kind               `grant` or `tempGrant`.
 * @param {object} args.draft              Current consequence fields.
 * @param {object} args.sources            `{ effects, activities }` of the gem.
 * @param {object[]} [args.problems]
 */
export function buildGrantFormContext({ kind, draft, sources = {}, problems = [] }) {
  const split = problemsByField(problems, kind);
  const fieldError = (name) => split.byField[name] ?? "";
  const base = {
    kind,
    icon: CONSEQUENCE_ICONS[kind] ?? "fa-solid fa-bolt",
    isGrant: kind === "grant",
    isTempGrant: kind === "tempGrant",
    isPool: POOL_KINDS.has(kind),
    stepErrors: split.step,
    stepWarnings: split.stepWarnings,
    hasErrors: split.count > 0,
    labels: {
      cancel: gemEventLabel("Dialog.Cancel"),
      apply: gemEventLabel("Dialog.Apply")
    }
  };

  return POOL_KINDS.has(kind) ? { ...base, pool: poolContext(kind, draft, sources, split, fieldError) } : base;
}

/**
 * The pool editor shared by the grant and the temporary grant: one row per
 * passive effect and activity of the gem, then any saved option the gem no
 * longer offers, so it can be unchecked. Option problems (`options.<k>.*`)
 * show on the k-th checked row.
 */
function poolContext(kind, draft, sources, split, fieldError) {
  const saved = Array.isArray(draft.options) ? draft.options : [];
  const savedByRef = new Map(saved.map((option) => [refKey(option.ref), option]));
  const offered = [
    ...(Array.isArray(sources.effects) ? sources.effects : []).map((entry) => ({ ...entry, type: "effect" })),
    ...(Array.isArray(sources.activities) ? sources.activities : []).map((entry) => ({ ...entry, type: "activity" }))
  ];
  const offeredKeys = new Set(offered.map((entry) => `${entry.type}:${entry.id}`));
  const missing = saved
    .filter((option) => !offeredKeys.has(refKey(option.ref)))
    .map((option) => ({ type: option.ref?.type, id: option.ref?.id, name: option.label || String(option.ref?.id ?? ""), img: "", missing: true }));

  let checked = 0;
  const rows = [...offered, ...missing].map((entry, row) => {
    const key = `${entry.type}:${entry.id}`;
    const option = savedByRef.get(key) ?? null;
    const k = option ? checked++ : -1;
    const at = (field) => (k >= 0 ? `options.${k}.${field}` : "");
    const error = k >= 0 ? (split.byField[at("ref")] || split.byField[at("id")] || split.byField[at("label")] || "") : "";
    return {
      row,
      ref: key,
      id: String(option?.id ?? ""),
      on: Boolean(option),
      name: String(entry.name ?? ""),
      img: String(entry.img ?? ""),
      icon: entry.type === "activity" ? "fa-solid fa-play" : "fa-solid fa-person-rays",
      isActivity: entry.type === "activity",
      kindLabel: gemEventLabel(`Prompt.Kind.${entry.type === "activity" ? "activity" : "effect"}`),
      label: String(option?.label ?? ""),
      missing: Boolean(entry.missing),
      errorFor: k >= 0 ? at("ref") : "",
      error,
      warning: k >= 0 ? (split.warnings[at("ref")] ?? "") : ""
    };
  });

  const total = checked;
  const count = Number.isInteger(draft.count) ? draft.count : 1;
  const mode = draft.mode === "random" ? "random" : "player";
  const context = {
    question: {
      value: String(draft.question ?? ""),
      label: gemEventLabel("Field.Question.Label"),
      hint: gemEventLabel("Field.Question.Hint"),
      // What the prompt shows when the question is empty.
      placeholder: gemEventLabel("Prompt.ChooseN", { count: Number.isInteger(draft.count) ? draft.count : 1 }),
      error: fieldError("question")
    },
    label: gemEventLabel("Field.Pool.Label"),
    hint: gemEventLabel("Field.Pool.Hint"),
    error: fieldError("options"),
    empty: rows.length ? "" : gemEventLabel("Field.Pool.Empty"),
    effects: rows.filter((row) => !row.isActivity),
    activities: rows.filter((row) => row.isActivity),
    labels: {
      effects: gemEventLabel("Field.Pool.Effects"),
      activities: gemEventLabel("Field.Pool.Activities"),
      optionLabel: gemEventLabel("Field.OptionLabel"),
      missing: gemEventLabel("Field.Pool.Missing")
    },
    count: {
      label: gemEventLabel("Field.Count.Label"),
      value: count,
      of: gemEventLabel("Field.Count.Of", { total }),
      all: total > 0 && count === total ? gemEventLabel("Field.Count.All") : "",
      error: fieldError("count"),
      canDecrease: count > 1,
      canIncrease: count < Math.max(total, 1),
      fewer: gemEventLabel("Field.Count.Fewer"),
      more: gemEventLabel("Field.Count.More")
    },
    mode: {
      label: gemEventLabel("Field.Mode.Label"),
      options: ["player", "random"].map((value) => ({ value, label: gemEventLabel(`Field.Mode.${value}`), checked: value === mode })),
      hint: mode === "random" ? gemEventLabel("Field.Mode.RandomHint") : ""
    }
  };

  if (kind === "grant") {
    const permanence = draft.permanence === "permanent" ? "permanent" : "untilExtracted";
    context.permanence = {
      label: gemEventLabel("Field.Permanence.Label"),
      options: ["untilExtracted", "permanent"].map((value) => ({
        value, label: gemEventLabel(`Field.Permanence.${value}`), checked: value === permanence
      })),
      hint: permanence === "permanent" ? gemEventLabel("Field.Permanence.Hint") : ""
    };
  } else {
    const type = DURATION_TYPES.includes(draft.duration?.type) ? draft.duration.type : "untilShortRest";
    const rounds = Number.isInteger(draft.duration?.rounds) ? draft.duration.rounds : 1;
    context.duration = {
      label: gemEventLabel("Field.Duration"),
      options: DURATION_TYPES.map((value) => ({ value, label: gemEventLabel(DURATION_LABEL_KEYS[value]), checked: value === type })),
      isRounds: type === "rounds",
      rounds,
      canDecrease: rounds > 1,
      roundsError: fieldError("duration.rounds"),
      roundsHint: gemEventLabel("Lasts.Rounds.Hint", { rounds }),
      fewer: gemEventLabel("Lasts.Rounds.Fewer"),
      more: gemEventLabel("Lasts.Rounds.More")
    };
    context.info = gemEventLabel("Temp.Info");
  }
  return context;
}

/**
 * Shows `problems` on an already rendered grant form without re-rendering it:
 * fills each `[data-error-for]` slot, marks the invalid fields, rebuilds the
 * messages at the top and enables Apply only when no error is left
 * (warnings never block it).
 */
export function showGrantProblems(root, problems, kind) {
  if (!root) return;
  const { byField, step, count } = problemsByField(problems, kind);
  for (const slot of root.querySelectorAll("[data-error-for]")) {
    const message = byField[slot.dataset.errorFor] ?? "";
    slot.textContent = message;
    slot.hidden = !message;
  }
  for (const field of root.querySelectorAll("[name]")) {
    if (byField[field.name]) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }
  const top = root.querySelector("[data-step-errors]");
  if (top) {
    top.replaceChildren(...step.map((message) => {
      const line = root.ownerDocument.createElement("p");
      line.className = "sc-sockets-gem-event-step__error";
      line.textContent = message;
      return line;
    }));
  }
  const apply = root.querySelector("[data-step-apply]");
  if (apply) apply.disabled = count > 0;
}
