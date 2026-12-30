import { GemConsequenceModel } from "../../domain/gems/events/GemConsequenceModel.js";
import { gemEventLabel, gemEventProblemMessage } from "./gemEventLabels.js";

/**
 * Turns the gem automations view model (built by the logic side, see
 * handoff/67/architecture-cr6.md §11 and §15.7) into the context of
 * `templates/gem-events/events-pane.hbs`. Pure: no Foundry documents.
 *
 * Presentation rules live here, not in the template:
 * - edit controls only when the view model allows editing (`canEdit`, a GM on
 *   a gem that is not socketed);
 * - read-only views (a player, or a socketed copy) never list automations
 *   that are off or have errors, nor consequences with errors, unless the
 *   reader is a GM; a pane with nothing to show is hidden;
 * - a card shows its event, a chip per consequence, and, open, its event,
 *   limit, condition and ordered consequences, as SC Resources does;
 * - the Add consequence menu lists every type in the logic's order, the ones
 *   that do not fit disabled with the logic's reason.
 */

/** Icon and tone of each event. The tone colours the card's badge. */
export const EVENT_META = Object.freeze({
  inserted: { icon: "fa-solid fa-right-to-bracket", tone: "socket" },
  extracted: { icon: "fa-solid fa-right-from-bracket", tone: "out" },
  shortRest: { icon: "fa-solid fa-mug-hot", tone: "rest" },
  longRest: { icon: "fa-solid fa-moon", tone: "rest" },
  damageTaken: { icon: "fa-solid fa-heart-crack", tone: "harm" },
  healed: { icon: "fa-solid fa-heart", tone: "heal" },
  droppedToZero: { icon: "fa-solid fa-skull", tone: "harm" },
  turnStart: { icon: "fa-solid fa-hourglass-start", tone: "turn" },
  turnEnd: { icon: "fa-solid fa-hourglass-end", tone: "turn" }
});

const NEW_EVENT = Object.freeze({ icon: "fa-solid fa-bolt", tone: "new" });

/** The icon of each consequence type: SC Resources' own, plus the gem grants. */
export const CONSEQUENCE_ICONS = Object.freeze({
  grant: "fa-solid fa-gift",
  regrant: "fa-solid fa-arrows-rotate",
  tempGrant: "fa-solid fa-hourglass-half",
  status: "fa-solid fa-flag",
  effect: "fa-solid fa-layer-group",
  removeStatus: "fa-solid fa-ban",
  removeEffect: "fa-solid fa-eraser",
  activity: "fa-solid fa-wand-sparkles",
  event: "fa-solid fa-bolt",
  message: "fa-solid fa-comment",
  macro: "fa-solid fa-terminal",
  damage: "fa-solid fa-heart-crack",
  resource: "fa-solid fa-right-left"
});

/** The menu's order when the view model brings no menu (architecture-cr6 §2.2). */
export const CONSEQUENCE_TYPES = Object.freeze(Object.keys(CONSEQUENCE_ICONS));

export const EVENT_LIMITS = Object.freeze(["every", "oncePerRound", "oncePerTurn"]);
export const HP_EVENTS = Object.freeze(["damageTaken", "healed", "droppedToZero"]);
export const CONDITION_HOST_EQUIPPED = "hostEquipped";
export const EFFECT_TARGETS = Object.freeze(["gem", "actor"]);
export const MESSAGE_VISIBILITY = Object.freeze(["everyone", "gm", "owner"]);
export const RESOURCE_OPERATIONS = Object.freeze(["add", "subtract", "set"]);
export const MACRO_STATES = Object.freeze(["approved", "unapproved", "script-disabled"]);

const DEFAULT_LIMITS = Object.freeze({ automations: 20, consequences: 20 });

const OUTCOME_CHIPS = Object.freeze({
  ran: { tone: "ok", labelKey: "Ran" },
  "skipped-condition": { tone: "muted", labelKey: "SkippedCondition" },
  "skipped-invalid": { tone: "warn", labelKey: "Skipped.Invalid" },
  "skipped-disabled": { tone: "muted", labelKey: "Skipped.Disabled" },
  "skipped-unavailable": { tone: "warn", labelKey: "Skipped.Unavailable" }
});

/** Outcomes a reader needs to see even when nothing else shows (the item, not the gem, decided). */
const OUTCOMES_SHOWN_ALONE = new Set(["skipped-unavailable"]);

/**
 * @param {object|null} vm         The view model, or null when the gem has none.
 * @param {object} [viewer]
 * @param {boolean} [viewer.isGM]
 * @param {string} [viewer.hostName]  Name of the host item, for the socketed banner.
 * @param {string} [viewer.hintPrefix]  Unique prefix for this rendered pane's descriptions.
 * @param {Iterable<string>} [viewer.open]  Ids of the cards this sheet keeps open.
 */
export function buildGemEventsPaneContext(vm, { isGM = false, hostName = "", open = [], hintPrefix = "sc-sockets-gem-hint" } = {}) {
  if (!vm || vm.mode === "hidden") return hiddenContext();

  const isSocketedCopy = Boolean(vm.isSocketedCopy);
  const canEdit = vm.canEdit === true && !isSocketedCopy;
  const catalog = normalizeCatalog(vm.catalog);
  const openIds = new Set(open ?? []);
  const view = { canEdit, readOnly: !canEdit, isGM, isSocketedCopy, vm, catalog, openIds, hintPrefix };

  const all = Array.isArray(vm.automations) ? vm.automations : [];
  const automations = all
    .map((automation, index) => buildAutomation(automation, index, all.length, view))
    .filter(Boolean);

  const active = view.readOnly ? buildActive(vm, view) : null;
  const permanent = buildPermanent(vm.locked, view);
  const status = isSocketedCopy && OUTCOMES_SHOWN_ALONE.has(vm.instance?.outcome);
  if (view.readOnly && !automations.length && !active && !permanent && !status) return hiddenContext();

  const problemCount = canEdit ? countErrors(all) : 0;
  const atAutomationCap = all.length >= catalog.limits.automations;
  return {
    visible: true,
    canEdit,
    readOnly: view.readOnly,
    isSocketedCopy,
    pill: buildPill(problemCount, all.length > 0),
    header: canEdit ? {
      title: gemEventLabel("Automations.Title"),
      info: gemEventLabel("Automations.Info"),
      add: {
        label: gemEventLabel("Automations.Add"),
        disabled: atAutomationCap,
        hint: atAutomationCap ? gemEventLabel("Automations.Max", { max: catalog.limits.automations }) : ""
      }
    } : null,
    empty: canEdit && !all.length ? { text: gemEventLabel("Empty.Hint") } : null,
    banner: problemCount > 0 ? {
      text: problemCount === 1 ? gemEventLabel("Problems.One") : gemEventLabel("Problems.Many", { count: problemCount })
    } : null,
    locked: isSocketedCopy && isGM ? { text: gemEventLabel("Socketed.Locked", { item: hostName }) } : null,
    permanent,
    active,
    automations,
    hasAutomations: automations.length > 0,
    labels: {
      edit: gemEventLabel("Automation.Edit"),
      close: gemEventLabel("Automation.Close"),
      remove: gemEventLabel("Automation.Remove"),
      reorder: gemEventLabel("Automation.Reorder"),
      reorderConsequence: gemEventLabel("Consequence.Reorder"),
      removeConsequence: gemEventLabel("Consequence.Remove"),
      when: gemEventLabel("Automation.When"),
      event: gemEventLabel("Automation.Event"),
      limit: gemEventLabel("Automation.Limit"),
      condition: gemEventLabel("Automation.Condition"),
      consequences: gemEventLabel("Automation.Consequences"),
      noConsequences: gemEventLabel("Automation.NoConsequences"),
      addConsequence: gemEventLabel("Automation.AddConsequence")
    }
  };
}

function hiddenContext() {
  return { visible: false };
}

/** The Events pill: `dot` for the presenter's tests, booleans for the +Details template. */
function buildPill(problemCount, configured) {
  const dot = problemCount > 0 ? "error" : (configured ? "set" : "none");
  return {
    label: gemEventLabel("Pane"),
    dot,
    showDot: dot !== "none",
    isError: dot === "error",
    dotLabel: dot === "error" ? gemEventLabel("Pill.Problems") : gemEventLabel("Pill.Configured")
  };
}

/** What the catalog brings, with safe defaults for each list (architecture-cr6 §11, §15.7). */
function normalizeCatalog(catalog) {
  const list = (value) => (Array.isArray(value) ? value : []);
  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const value = Number(catalog?.limits?.[key]);
    if (Number.isInteger(value) && value > 0) limits[key] = value;
  }
  const sc = catalog?.sc ?? {};
  return {
    events: list(catalog?.events),
    statuses: list(catalog?.statuses),
    damageTypes: list(catalog?.damageTypes),
    gemActivities: list(catalog?.gemActivities),
    ownEffects: list(catalog?.ownEffects),
    limits,
    scripts: { mode: String(catalog?.scripts?.mode ?? "approved"), canApprove: catalog?.scripts?.canApprove === true },
    sc: {
      active: sc.active === true,
      emit: sc.emit === true,
      eventsList: list(sc.eventsList),
      resourcesList: list(sc.resourcesList),
      resourceOps: list(sc.resourceOps).filter((operation) => RESOURCE_OPERATIONS.includes(operation))
    }
  };
}

function problemsOf(entry) {
  return Array.isArray(entry?.problems) ? entry.problems : [];
}

/** Warnings explain; only errors skip an automation. */
function hasErrors(problems) {
  return problems.some((problem) => problem?.severity !== "warning");
}

function countErrors(automations) {
  let count = 0;
  for (const automation of automations) {
    if (hasErrors(problemsOf(automation))) count += 1;
    for (const consequence of Array.isArray(automation?.consequences) ? automation.consequences : []) {
      if (hasErrors(problemsOf(consequence))) count += 1;
    }
  }
  return count;
}

function eventLabel(id, catalog) {
  const entry = catalog.events.find((event) => event?.id === id);
  return String(entry?.label || gemEventLabel(`Event.Name.${id}`));
}

/** One card. Null when a read-only reader should not see it. */
function buildAutomation(source, index, total, view) {
  const id = String(source?.id ?? "");
  const event = String(source?.event ?? "");
  const enabled = source?.enabled !== false;
  const problems = problemsOf(source);
  const ownErrors = hasErrors(problems);
  const allConsequences = Array.isArray(source?.consequences) ? source.consequences : [];
  const anyErrors = ownErrors || allConsequences.some((consequence) => hasErrors(problemsOf(consequence)));

  if (view.readOnly && !view.isGM && (!enabled || anyErrors)) return null;

  const isHp = HP_EVENTS.includes(event);
  const limit = EVENT_LIMITS.includes(source?.limit) ? source.limit : "every";
  const meta = event ? (EVENT_META[event] ?? NEW_EVENT) : NEW_EVENT;
  const title = event ? gemEventLabel(`Event.Title.${event}`, { event: eventLabel(event, view.catalog) }) : gemEventLabel("Automation.New");
  const automationView = { ...view, event, isHp, consequences: allConsequences, hintPrefix: `${view.hintPrefix}-${index}` };

  const consequences = allConsequences
    .filter((consequence) => view.canEdit || view.isGM || !hasErrors(problemsOf(consequence)))
    .map((consequence, position) => buildConsequence(consequence, position, automationView));
  if (view.readOnly && !consequences.length) return null;

  const open = view.canEdit && (view.openIds.has(id) || !event);
  const chips = buildChips(source, { enabled, anyErrors, isHp, limit, consequences, view });
  const atCap = allConsequences.length >= view.catalog.limits.consequences;

  return {
    id,
    index,
    first: index === 0,
    last: index === total - 1,
    event,
    title,
    icon: meta.icon,
    tone: meta.tone,
    enabled,
    off: !enabled,
    hasError: view.canEdit && anyErrors,
    open,
    canEdit: view.canEdit,
    chips,
    toggle: view.canEdit ? { checked: enabled, label: gemEventLabel("Automation.Enabled", { event: title }) } : null,
    eventSelect: view.canEdit ? buildEventSelect(event, view.catalog) : null,
    limit: view.canEdit && isHp ? {
      options: EVENT_LIMITS.map((value) => ({ value, label: gemEventLabel(`Limit.${value}`), selected: value === limit }))
    } : null,
    condition: buildCondition(source?.condition, problems, view),
    problems: view.canEdit
      ? problems.filter((problem) => problem?.field !== "condition").map((problem) => ({
        text: gemEventProblemMessage(problem),
        isError: problem?.severity !== "warning"
      }))
      : [],
    consequences,
    hasConsequences: consequences.length > 0,
    menu: view.canEdit ? buildMenu(source, atCap, view) : null
  };
}

/** The collapsed card's summary: limit, condition, outcome or last result, then a chip per consequence. */
function buildChips(source, { enabled, anyErrors, isHp, limit, consequences, view }) {
  const chips = [];
  if (view.canEdit && !enabled) chips.push({ tone: "muted", label: gemEventLabel("Automation.Off") });
  if (view.canEdit && anyErrors) chips.push({ tone: "warn", label: gemEventLabel("Automation.HasErrors") });
  if (isHp && limit !== "every") chips.push({ tone: "plain", label: gemEventLabel(`Limit.${limit}`) });
  if (source?.condition?.type === CONDITION_HOST_EQUIPPED) chips.push({ tone: "plain", label: gemEventLabel("Chip.IfEquipped") });

  if (view.isSocketedCopy && source?.event === "inserted") {
    const outcome = OUTCOME_CHIPS[view.vm.instance?.outcome];
    if (outcome) chips.push({ tone: outcome.tone, label: gemEventLabel(outcome.labelKey) });
  }
  if (view.isSocketedCopy && source?.last?.text) {
    chips.push({ tone: "plain", label: gemEventLabel("Automation.Last", { result: String(source.last.text) }) });
  }
  if (view.canEdit) {
    for (const consequence of consequences) chips.push({ tone: consequence.hasError ? "warn" : "plain", label: consequence.chip });
    if (!consequences.length) chips.push({ tone: "muted", label: gemEventLabel("Chip.NoConsequences") });
  }
  return chips;
}

/**
 * The event select, grouped as the catalog groups it. An event that is not
 * available stays listed and disabled; a stored event the
 * catalog does not know stays selected, so the select never shows a value
 * that is not saved.
 */
function buildEventSelect(selected, catalog) {
  const groups = new Map();
  for (const entry of catalog.events) {
    const id = String(entry?.id ?? "");
    if (!id) continue;
    const group = String(entry?.group ?? "");
    if (!groups.has(group)) groups.set(group, { label: gemEventLabel(`Event.Group.${group}`), options: [] });
    const label = eventLabel(id, catalog);
    const available = entry?.available !== false;
    groups.get(group).options.push({
      value: id,
      label: available ? label : gemEventLabel("Event.Soon", { event: label }),
      selected: id === selected,
      disabled: !available && id !== selected
    });
  }
  const known = catalog.events.some((entry) => entry?.id === selected);
  return {
    placeholder: { label: gemEventLabel("Automation.ChooseEvent"), selected: !selected },
    unknown: selected && !known ? { value: selected, label: gemEventLabel("Event.Unknown", { event: selected }) } : null,
    groups: [...groups.values()]
  };
}

/**
 * The condition row of a card being edited. A stored condition this version
 * does not know stays selected as "Unknown condition", and its problem shows
 * under the row.
 */
function buildCondition(condition, problems, view) {
  const type = typeof condition?.type === "string" ? condition.type : (condition ? "" : null);
  const known = type === null || type === CONDITION_HOST_EQUIPPED;
  const problem = problems.find((entry) => entry?.field === "condition");

  if (view.canEdit) {
    const options = [
      { value: "", label: gemEventLabel("Condition.Always"), selected: type === null },
      { value: CONDITION_HOST_EQUIPPED, label: gemEventLabel("Condition.HostEquipped"), selected: type === CONDITION_HOST_EQUIPPED }
    ];
    if (!known) {
      options.unshift({
        value: type,
        label: type ? gemEventLabel("Condition.Unknown", { type }) : gemEventLabel("Condition.Invalid"),
        selected: true
      });
    }
    return { editable: true, options, error: problem ? gemEventProblemMessage(problem) : "" };
  }
  // Read-only cards say it with their "If equipped" chip.
  return null;
}

/** The Add consequence menu: the logic's `menu`, each type with its label, icon and the reason it is off. */
function buildMenu(source, atCap, view) {
  const entries = Array.isArray(source?.menu) && source.menu.length
    ? source.menu
    : CONSEQUENCE_TYPES.map((type) => ({ type, available: Boolean(source?.event), reason: source?.event ? null : "choose-event-first" }));
  return {
    disabled: atCap,
    hint: atCap ? gemEventLabel("Automation.MaxConsequences", { max: view.catalog.limits.consequences }) : "",
    items: entries
      .filter((entry) => CONSEQUENCE_ICONS[entry?.type])
      .map((entry) => {
        const available = entry.available !== false && !atCap;
        return {
          type: entry.type,
          icon: CONSEQUENCE_ICONS[entry.type],
          label: gemEventLabel(`Consequence.Type.${entry.type}`),
          disabled: !available,
          reason: entry.available === false && entry.reason ? gemEventLabel(`Reason.${entry.reason}`) : ""
        };
      })
  };
}

/**
 * Choices for a select. A stored value this world does not list stays
 * selected so the select never shows a value that is not saved; with
 * `unavailable`, it also shows as unavailable and cannot be picked again.
 */
function choices(list, selected, { idKey = "id", labelKey = "label", empty = null, unavailable = false } = {}) {
  const value = String(selected ?? "");
  const options = list
    .filter((entry) => entry?.[idKey] != null && entry[idKey] !== "")
    .map((entry) => ({ value: String(entry[idKey]), label: String(entry[labelKey] || entry[idKey]), selected: String(entry[idKey]) === value }));
  if (value && !options.some((option) => option.selected)) {
    options.push(unavailable
      ? { value, label: gemEventLabel("Consequence.Unavailable", { name: value }), selected: true, disabled: true }
      : { value, label: value, selected: true });
  }
  if (empty !== null) options.unshift({ value: "", label: empty, selected: !value });
  return options;
}

/** A UUID rather than a gem activity's id or an effect's name: the logic's own rule, so both read a value alike. */
export function looksLikeUuid(value) {
  return GemConsequenceModel.isUuid(value);
}

function tokensFor(view) {
  const tokens = ["{gem}", "{item}", "{actor}", "{granted}"];
  if (view.isHp) tokens.push("{amount}");
  if (view.consequences.some((consequence) => consequence?.type === "tempGrant")) tokens.push("{duration}");
  return tokens.join(" ");
}

/** One consequence row: what every type shares, then its own fields. */
function buildConsequence(source, position, view) {
  const type = String(source?.type ?? "");
  const id = String(source?.id ?? "");
  const problems = problemsOf(source);
  const errors = hasErrors(problems);
  const shownProblem = problems.find((problem) => problem?.severity !== "warning") ?? problems[0] ?? null;
  const label = gemEventLabel(`Consequence.Type.${type}`);
  const fields = buildFields(type, source, view);
  return {
    id,
    index: position,
    number: position + 1,
    type,
    kind: { [type]: true },
    icon: errors && view.canEdit ? "fa-solid fa-triangle-exclamation" : (CONSEQUENCE_ICONS[type] ?? "fa-solid fa-bolt"),
    label,
    sentence: String(source?.sentence || fields.chip || label),
    chip: fields.chip || label,
    canEdit: view.canEdit,
    readOnly: view.readOnly,
    ...(view.canEdit && type === "resource" ? { requireMaxHintId: `${view.hintPrefix}-${position}` } : {}),
    hasError: view.canEdit && errors,
    hasWarning: view.canEdit && !errors && problems.length > 0,
    problem: view.canEdit && shownProblem ? gemEventProblemMessage(shownProblem) : "",
    askAgain: type === "grant" && view.isSocketedCopy && view.isGM && view.vm.askAgain === true
      ? { label: gemEventLabel("AskAgain.Label"), hint: gemEventLabel("AskAgain.Hint") }
      : null,
    ...fields
  };
}

function grantOptions(source) {
  return (Array.isArray(source?.options) ? source.options : []).map((option) => ({
    name: String(option?.label || option?.name || ""),
    img: String(option?.img || ""),
    missing: option?.missing === true
  }));
}

function grantChip(key, source) {
  const total = Array.isArray(source?.options) ? source.options.length : 0;
  const count = Math.max(1, Number(source?.count) || 1);
  return gemEventLabel(key, { count, total });
}

function tempDuration(duration) {
  if (duration?.type === "rounds") {
    const rounds = Math.max(1, Number(duration.rounds) || 1);
    return rounds === 1 ? gemEventLabel("Temp.Left.Round") : gemEventLabel("Lasts.Rounds.Value", { rounds });
  }
  if (duration?.type === "untilShortRest") return gemEventLabel("Lasts.UntilShortRest");
  if (duration?.type === "untilLongRest") return gemEventLabel("Lasts.UntilLongRest");
  return "";
}

/** The fields of each type, and the short text its chip shows. */
function buildFields(type, source, view) {
  const value = String(source?.value ?? "");
  const catalog = view.catalog;
  switch (type) {
    case "grant": return {
      options: grantOptions(source),
      chipText: String(source?.permanence === "permanent" ? gemEventLabel("Field.Permanence.permanent") : gemEventLabel("Field.Permanence.untilExtracted")),
      note: gemEventLabel("Consequence.Grant.WithInsertion"),
      editGrant: view.canEdit ? gemEventLabel("Consequence.Grant.Edit") : "",
      chip: grantChip("Chip.Grant", source)
    };
    case "regrant": return { note: gemEventLabel("Consequence.Regrant.Note"), chip: gemEventLabel("Chip.Regrant") };
    case "tempGrant": return {
      options: grantOptions(source),
      chipText: tempDuration(source?.duration),
      editGrant: view.canEdit ? gemEventLabel("Consequence.Grant.Edit") : "",
      chip: grantChip("Chip.TempGrant", source)
    };
    case "status":
    case "removeStatus": {
      const options = choices(catalog.statuses, value, { empty: "—" });
      const name = options.find((option) => option.selected && option.value)?.label ?? "";
      return {
        statusOptions: options,
        chip: name ? (type === "status" ? name : gemEventLabel("Chip.Remove", { name })) : gemEventLabel(`Consequence.Type.${type}`)
      };
    }
    case "effect": {
      const hasEffect = Boolean(source?.effect && typeof source.effect === "object");
      const name = String(source?.name || source?.effect?.name || "");
      const onExtracted = view.event === "extracted";
      const target = EFFECT_TARGETS.includes(source?.target) ? source.target : "gem";
      // The logic says when "On the gem" cannot hold this effect (an enchantment): `targetBlocked.gem` is the reason code.
      const gemBlocked = typeof source?.targetBlocked?.gem === "string" ? source.targetBlocked.gem : "";
      return {
        hasEffect,
        effectName: name || gemEventLabel("Consequence.Effect.NewName"),
        effectImg: String(source?.img || source?.effect?.img || ""),
        effectKept: gemEventLabel("Consequence.Effect.Kept"),
        createEffect: gemEventLabel("Consequence.Effect.Create"),
        effectDropHint: gemEventLabel("Consequence.Effect.DropHint"),
        editEffect: gemEventLabel("Consequence.Effect.Edit"),
        clearEffect: gemEventLabel("Consequence.Effect.Clear"),
        targetLabel: gemEventLabel("Consequence.Effect.WhereLabel"),
        targetOptions: EFFECT_TARGETS.map((entry) => ({
          value: entry,
          label: gemEventLabel(`Consequence.Effect.Where.${entry}`),
          selected: entry === target,
          // The gem has left the item when Extracted runs, and some effects cannot ride on an item (architecture-cr6 §18).
          disabled: entry === "gem" && (onExtracted || Boolean(gemBlocked))
        })),
        targetHint: onExtracted ? gemEventLabel("Consequence.Effect.WhereExtracted")
          : gemBlocked ? gemEventLabel(`Reason.${gemBlocked}`)
            : gemEventLabel(`Consequence.Effect.WhereHint.${target}`),
        chip: hasEffect
          ? gemEventLabel(`Chip.Effect.${target}`, { name: name || gemEventLabel("Consequence.Effect.NewName") })
          : gemEventLabel("Chip.EffectMissing")
      };
    }
    case "removeEffect": {
      const ownOptions = choices(catalog.ownEffects, source?.effectOf, {
        idKey: "consequenceId", labelKey: "name", empty: gemEventLabel("Consequence.RemoveEffect.All")
      });
      // A typed name is its own label; only a document's UUID reads as the name stored with it.
      const named = looksLikeUuid(value) ? String(source?.name || value) : value;
      const of = ownOptions.find((option) => option.selected && option.value)?.label ?? "";
      return {
        value,
        removePlaceholder: gemEventLabel("Consequence.RemoveEffect.Placeholder"),
        removeOwn: !value,
        removeOwnLabel: gemEventLabel("Consequence.RemoveEffect.Own"),
        ownEffectOptions: ownOptions,
        chip: value ? gemEventLabel("Chip.Remove", { name: named }) : (of ? gemEventLabel("Chip.Remove", { name: of }) : gemEventLabel("Chip.RemoveOwn"))
      };
    }
    case "activity": {
      const isRef = looksLikeUuid(value);
      const fromGem = !isRef ? catalog.gemActivities.find((activity) => activity?.id === value) : null;
      // A gem activity reads its name from the catalog, never from a name stored for an earlier choice:
      // the summary names the activity that will run.
      const name = isRef ? String(source?.name || "") : String(fromGem?.name || value);
      return {
        activityRef: isRef ? { name: name || value, img: String(source?.img || ""), clear: gemEventLabel("Consequence.Clear") } : null,
        activityOptions: isRef ? [] : choices(catalog.gemActivities, value, { labelKey: "name", empty: gemEventLabel("Consequence.Activity.Choose") }),
        activityGroup: gemEventLabel("Consequence.Activity.FromGem"),
        activityDropHint: gemEventLabel("Consequence.Activity.Drop"),
        referencePlaceholder: gemEventLabel("Consequence.Activity.Uuid"),
        consume: source?.consume !== false,
        consumeLabel: gemEventLabel("Consequence.Activity.Consume"),
        chip: name || gemEventLabel("Consequence.Type.activity")
      };
    }
    case "event": {
      const options = choices(catalog.sc.eventsList, value, { empty: "—", unavailable: true });
      const name = options.find((option) => option.selected && option.value)?.label ?? "";
      const usable = catalog.sc.active && catalog.sc.emit;
      return {
        scEventOptions: options,
        scEventDisabled: !usable,
        scEventReason: usable ? "" : gemEventLabel(catalog.sc.active ? "Reason.sc-resources-api-missing" : "Reason.needs-sc-resources"),
        scEventHint: gemEventLabel("Consequence.Event.Hint"),
        chip: name ? gemEventLabel("Chip.Fire", { name }) : gemEventLabel("Consequence.Type.event")
      };
    }
    case "message": {
      const visibility = MESSAGE_VISIBILITY.includes(source?.visibility) ? source.visibility : "everyone";
      return {
        value,
        messagePlaceholder: gemEventLabel("Consequence.Message.Placeholder"),
        visibilityLabel: gemEventLabel("Field.Visibility.Label"),
        visibilityOptions: MESSAGE_VISIBILITY.map((entry) => ({
          value: entry, label: gemEventLabel(`Field.Visibility.${entry[0].toUpperCase()}${entry.slice(1)}`), selected: entry === visibility
        })),
        tokens: gemEventLabel("Field.Tokens", { tokens: tokensFor(view) }),
        chip: gemEventLabel("Chip.Message")
      };
    }
    case "macro": {
      const script = typeof source?.script === "string" && source.script.trim() !== "";
      const state = MACRO_STATES.includes(source?.scriptState) ? source.scriptState : "unapproved";
      return {
        macroScript: script ? {
          label: gemEventLabel("Consequence.Macro.Own"),
          state,
          stateLabel: gemEventLabel(`Consequence.Macro.State.${state}`),
          edit: gemEventLabel("Consequence.Macro.Edit"),
          clear: gemEventLabel("Consequence.Clear"),
          // A GM approves the text as it is stored, without opening it.
          approve: state === "unapproved" && catalog.scripts.canApprove ? gemEventLabel("MacroEditor.Approve") : ""
        } : null,
        macroRef: !script && value ? { name: String(source?.name || value), img: String(source?.img || ""), clear: gemEventLabel("Consequence.Clear") } : null,
        macroDropHint: gemEventLabel("Consequence.Macro.Drop"),
        referencePlaceholder: gemEventLabel("Consequence.Macro.Uuid"),
        writeMacro: !script && !value ? { label: gemEventLabel("Consequence.Macro.Write") } : null,
        // Who only reads the pane (a player, or a GM on a socketed copy) may still read the macro, never edit it.
        viewMacro: view.readOnly && script ? { label: gemEventLabel("Consequence.Macro.View") } : null,
        chip: script ? gemEventLabel("Consequence.Macro.Own") : (String(source?.name || "") || gemEventLabel("Consequence.Type.macro"))
      };
    }
    case "damage": {
      const selected = String(source?.damageType ?? "");
      const option = (entry) => ({ value: String(entry.id), label: String(entry.label || entry.id), selected: String(entry.id) === selected });
      const groups = [
        { label: gemEventLabel("Consequence.Damage.GroupDamage"), options: catalog.damageTypes.filter((entry) => entry?.id && !entry.healing).map(option) },
        { label: gemEventLabel("Consequence.Damage.GroupHealing"), options: catalog.damageTypes.filter((entry) => entry?.id && entry.healing).map(option) }
      ].filter((group) => group.options.length);
      const known = catalog.damageTypes.find((entry) => entry?.id === selected);
      if (selected && !known) groups.push({ label: selected, options: [{ value: selected, label: selected, selected: true }] });
      const amount = value.trim() || "0";
      const typeLabel = String(known?.label ?? selected);
      const summary = known?.healing
        ? gemEventLabel("Consequence.Damage.Gain", { amount, type: typeLabel })
        : gemEventLabel("Consequence.Damage.Take", { amount, type: typeLabel });
      return {
        value,
        formulaPlaceholder: gemEventLabel("Consequence.Damage.Placeholder"),
        formulaHint: gemEventLabel("Consequence.Formula.Hint"),
        damageTypeLabel: gemEventLabel("Consequence.Damage.Type"),
        damageTypeGroups: groups,
        chat: source?.chat !== false,
        chatLabel: gemEventLabel("Consequence.Damage.Chat"),
        summary,
        chip: gemEventLabel(known?.healing ? "Chip.Heal" : "Chip.Damage", { amount })
      };
    }
    case "resource": {
      const resourceId = String(source?.resourceId ?? "");
      const operation = RESOURCE_OPERATIONS.includes(source?.operation) ? source.operation : "add";
      const operations = catalog.sc.resourceOps;
      const listed = catalog.sc.resourcesList.find((entry) => entry?.id === resourceId);
      const resource = String(listed?.label || resourceId || "—");
      const amount = value.trim() || "0";
      const operationOptions = operations.map((entry) => ({
        value: entry, label: gemEventLabel(`Consequence.Resource.Operation.${entry}`), selected: entry === operation
      }));
      // A stored operation this SC Resources no longer offers stays selected, unavailable (its problem says why).
      // With SC Resources off the whole row is off and says why; the stored operation reads as itself.
      if (!operations.includes(operation)) {
        const name = gemEventLabel(`Consequence.Resource.Operation.${operation}`);
        operationOptions.push({
          value: operation,
          label: catalog.sc.active ? gemEventLabel("Consequence.Unavailable", { name }) : name,
          selected: true,
          disabled: true
        });
      }
      const usable = catalog.sc.active && operations.length > 0;
      return {
        value,
        resourceId,
        // Suggestions only: any resource id can be typed, as SC Resources allows (§6).
        resourceSuggestions: catalog.sc.resourcesList
          .filter((entry) => entry?.id)
          .map((entry) => ({ value: String(entry.id), label: String(entry.label || entry.id) })),
        resourcePlaceholder: gemEventLabel("Consequence.Resource.IdPlaceholder"),
        operationOptions,
        resourceLabel: gemEventLabel("Consequence.Resource.Resource"),
        operationLabel: gemEventLabel("Consequence.Resource.OperationLabel"),
        amountLabel: gemEventLabel("Consequence.Resource.Amount"),
        formulaPlaceholder: gemEventLabel("Consequence.Resource.Placeholder"),
        formulaHint: gemEventLabel("Consequence.Formula.Hint"),
        requireMax: source?.requireMax === true,
        requireMaxLabel: gemEventLabel("Consequence.Resource.RequireMax"),
        requireMaxHint: gemEventLabel("Consequence.Resource.RequireMaxHint"),
        resourceDisabled: !usable,
        resourceReason: usable ? "" : gemEventLabel(catalog.sc.active ? "Reason.sc-resources-api-missing" : "Reason.needs-sc-resources"),
        summary: gemEventLabel(`Consequence.Resource.Summary.${operation}`, { amount, resource }),
        chip: gemEventLabel(`Chip.Resource.${operation}`, { amount, resource })
      };
    }
    default: return { chip: "" };
  }
}

/**
 * What is active on a socketed copy: what its grant gave (with who decided
 * it as the tooltip), what this item could not receive, and the temporary
 * grants with the time left.
 */
function buildActive(vm, view) {
  const instance = view.isSocketedCopy ? vm.instance : null;
  const chips = (Array.isArray(instance?.grant?.granted) ? instance.grant.granted : [])
    .map((entry) => String(entry?.name ?? "").trim())
    .filter(Boolean)
    .map((label) => ({ tone: "accent", label, title: String(instance.grant.result ?? "") }));

  for (const entry of Array.isArray(instance?.grant?.unavailable) ? instance.grant.unavailable : []) {
    chips.push({ tone: "warn", label: gemEventLabel("Band.Unavailable", { name: String(entry?.name ?? "") }), title: String(entry?.reason ?? "") });
  }
  for (const entry of Array.isArray(instance?.temporary) ? instance.temporary : []) {
    const left = timeLeft(entry?.expires);
    chips.push({
      tone: "temp",
      label: left ? gemEventLabel("Band.Temporary", { name: String(entry?.name ?? ""), left }) : String(entry?.name ?? ""),
      title: entry?.from ? gemEventLabel("Band.TemporaryFrom", { event: String(entry.from) }) : ""
    });
  }
  const askAgain = view.isSocketedCopy && view.isGM && vm.askAgain === true
    && !(Array.isArray(vm.automations) && vm.automations.some((automation) => (automation?.consequences ?? []).some((consequence) => consequence?.type === "grant")))
    ? { label: gemEventLabel("AskAgain.Label"), hint: gemEventLabel("AskAgain.Hint") }
    : null;
  if (!chips.length && !askAgain) return null;
  return { title: gemEventLabel("Active.Title"), chips, askAgain };
}

/** "2 rounds left", "until the next long rest"; empty when it cannot be told. */
export function timeLeft(expires) {
  switch (expires?.type) {
    case "rounds": {
      const rounds = Number(expires.roundsLeft);
      if (expires.roundsLeft == null || !Number.isFinite(rounds) || rounds < 0) return "";
      return rounds === 1 ? gemEventLabel("Temp.Left.Round") : gemEventLabel("Temp.Left.Rounds", { n: rounds });
    }
    case "untilShortRest": return gemEventLabel("Temp.Left.UntilShortRest");
    case "untilLongRest": return gemEventLabel("Temp.Left.UntilLongRest");
    default: return "";
  }
}

/**
 * The permanent decision written on the gem (`vm.locked`, §15.1). GMs see
 * who decided and when; players see what the gem always grants.
 */
function buildPermanent(locked, view) {
  const granted = Array.isArray(locked?.granted) ? locked.granted : [];
  if (!granted.length) return null;
  const names = granted
    .map((entry) => entry?.missing
      ? gemEventLabel("Permanent.Missing", { name: String(entry?.name ?? "") })
      : String(entry?.name ?? ""))
    .filter(Boolean)
    .join(", ");
  if (!view.isGM) return { text: gemEventLabel("Permanent.Player", { granted: names }) };
  return { text: gemEventLabel("Permanent.Gm", { granted: names, decided: decidedText(locked.decidedBy, formatDate(locked.at)) }) };
}

/** How the decision was made (`decidedBy = { mode, name }`): chosen, rolled or all granted. */
function decidedText(decidedBy, date) {
  const mode = decidedBy?.mode;
  const name = String(decidedBy?.name ?? "");
  let key;
  if (mode === "random") key = "Permanent.Rolled";
  else if (mode === "all") key = "Permanent.All";
  else key = name ? "Permanent.ChosenBy" : "Permanent.Chosen";
  return gemEventLabel(date ? key : `${key}NoDate`, { name, date });
}

function formatDate(at) {
  const time = typeof at === "string" ? Date.parse(at) : Number(at);
  if (!Number.isFinite(time) || time <= 0) return "";
  const lang = globalThis.game?.i18n?.lang;
  let text;
  try {
    text = new Date(time).toLocaleDateString(lang || undefined, { month: "short", day: "numeric" });
  } catch {
    text = new Date(time).toLocaleDateString();
  }
  // Some languages end the short month with a period ("7 de dez."); the sentence adds its own.
  return text.replace(/\.$/, "");
}
