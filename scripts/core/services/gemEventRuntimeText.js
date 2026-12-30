import { Constants } from "../Constants.js";

/**
 * Text the gem events logic writes: view model sentences, results, skip
 * reasons, toasts, refusals and chat headers. Keys live under
 * `SCSockets.GemEventRuntime.*`; the UI's own text is `SCSockets.GemEvents.*`.
 */
const LABELS = Object.freeze({
  "Sentence.GrantPlayer": "The player picks {count} of {total}",
  "Sentence.GrantRandom": "Draws {count} of {total}",
  "Sentence.GrantAll": "Grants all {total}",
  "Sentence.Regrant": "The player may swap {count} of {total}",
  "Sentence.RegrantRandom": "Draws again {count} of {total}",
  "Sentence.RegrantPermanent": "Does not swap (permanent grant)",
  "Sentence.TempGrant": "The player picks {count} of {total} for {duration}",
  "Sentence.TempGrantRandom": "Draws {count} of {total} for {duration}",
  "Sentence.TempGrantAll": "Grants all {total} for {duration}",
  "Reader.GrantPlayer": "You pick {count} of {total}",
  "Reader.GrantRandom": "{count} of {total} are drawn for you",
  "Reader.GrantAll": "You get all {total}",
  "Reader.Regrant": "You may swap {count} of {total}",
  "Reader.RegrantRandom": "{count} of {total} are drawn again",
  "Reader.TempGrant": "You pick {count} of {total} for {duration}",
  "Reader.TempGrantRandom": "{count} of {total} are drawn for {duration}",
  "Duration.Rounds": "{rounds} rounds",
  "Duration.Round": "1 round",
  "Duration.untilShortRest": "until the next short rest",
  "Duration.untilLongRest": "until the next long rest",
  "Result.ChosenBy": "Chosen by {user}: {names}",
  "Result.YouChose": "You chose {names}",
  "Result.Drawn": "Drawn: {names}",
  "Result.Fixed": "Kept for good: {names}",
  "Result.LastSwap": "swapped to {names}",
  "Result.LastGranted": "granted {names}",
  "Unavailable.missing": "No longer on this gem",
  "Unavailable.notPassive": "Used by an activity",
  "Unavailable.incompatible": "Not available on this item",
  "Unavailable.temporary": "Active as temporary",
  "Unavailable.granted": "Already granted",
  "Option.Placeholder": "Option {n}",
  "Granted.Hidden": "Hidden grant",
  "Condition.HostEquipped": "Only if the host item is equipped",
  "Condition.Unknown": "Unknown condition",
  "Toast.Waiting": "Waiting for {user} to choose for {gem}…",
  "Toast.Cancelled": "Insertion cancelled. {gem} stays in {actor}'s inventory.",
  "Toast.CancelledReplace": "Insertion cancelled. {gem} stays in the socket.",
  "Toast.Timeout": "{user} did not answer in time. Insertion cancelled; {gem} stays in {actor}'s inventory.",
  "Toast.Skipped": "{gem} was inserted, but its Inserted steps were skipped: they need the GM's attention.",
  "Toast.Unavailable": "{gem} was inserted into {item}, but not enough of its grants can take effect there: nothing was granted.",
  "Toast.GrantNotApplied": "{gem} was not inserted: one of its grants could not be created on {item}.",
  "Toast.Changed": "The gem's events changed while the choice was open. Nothing was inserted; try again.",
  "Toast.AskAgainCancelled": "The choice was not changed.",
  "Toast.AskAgainTimeout": "{user} did not answer in time. The choice was not changed.",
  "Toast.SourceHidden": "{user} cannot open {gem} (it comes from a compendium they cannot see). Choose for them.",
  "Toast.Expired": "{granted} from {gem} wore off.",
  "Toast.SkippedOutOfCombat": "{gem}: {event} grants nothing out of combat.",
  "Chat.Inserted": "Gem event · Inserted",
  "Chat.Extracted": "Gem event · Extracted",
  "Chat.ShortRest": "Gem event · Short rest",
  "Chat.LongRest": "Gem event · Long rest",
  "Chat.SubEvent": "Gem event · {event}",
  "Catalog.shortRest": "Short rest",
  "Catalog.shortRestHint": "The bearer finishes a short rest.",
  "Catalog.longRest": "Long rest",
  "Catalog.longRestHint": "The bearer finishes a long rest.",
  "Catalog.damageTaken": "Takes damage",
  "Catalog.damageTakenHint": "The bearer loses hit points. {amount} is the damage taken.",
  "Catalog.healed": "Is healed",
  "Catalog.healedHint": "The bearer regains hit points. {amount} is the healing received.",
  "Catalog.droppedToZero": "Drops to 0 hit points",
  "Catalog.droppedToZeroHint": "The bearer falls to 0 hit points. {amount} is the hit points it had before.",
  "Catalog.turnStart": "Starts its turn",
  "Catalog.turnStartHint": "The bearer's turn starts in combat.",
  "Catalog.turnEnd": "Ends its turn",
  "Catalog.turnEndHint": "The bearer's turn ends in combat.",
  "Limit.every": "Every time",
  "Limit.oncePerRound": "Once per round",
  "Limit.oncePerTurn": "Once per turn",
  "Refusal.PermissionDenied": "Only a GM can edit gem events.",
  "Refusal.SocketedCopy": "This gem is socketed. Extract it to edit its events.",
  "Refusal.SlotChanged": "The socket changed meanwhile. Open the gem again.",
  "Refusal.ChoiceNotAllowed": "Only a GM or the item's owner can answer a gem event choice in advance.",
  "Refusal.GrantUnavailable": "Not enough of this gem's options can take effect on {item}. Nothing changed.",
  "Catalog.inserted": "Inserted",
  "Catalog.insertedHint": "The gem goes into a socket.",
  "Catalog.extracted": "Extracted",
  "Catalog.extractedHint": "The gem leaves its socket.",
  "Sentence.Message": "Chat: “{text}”",
  "Sentence.EffectGem": "Applies {name} through the host item while the gem is socketed",
  "Sentence.EffectActor": "Applies {name} to the bearer for the effect's own duration",
  "Detail.TargetGem": "While the gem is socketed",
  "Detail.TargetActor": "For the effect's own duration",
  "Sentence.EffectNone": "Applies an effect (none set yet)",
  "Sentence.RemoveEffect": "Removes {name} from the bearer",
  "Sentence.RemoveEffectOwn": "Removes the effects this gem applied",
  "Sentence.RemoveEffectOf": "Removes {name}, applied by this gem",
  "Sentence.Status": "Applies the {name} condition",
  "Sentence.RemoveStatus": "Removes the {name} condition",
  "Sentence.Activity": "Uses {name}",
  "Sentence.ActivityFree": "Uses {name} without paying its costs",
  "Sentence.Event": "Fires the SC Resources event {name}",
  "Sentence.Macro": "Runs the macro {name}",
  "Sentence.MacroScript": "Runs its own macro",
  "Sentence.Damage": "Deals {formula} {type} damage",
  "Sentence.Healing": "Heals {formula} hit points",
  "Sentence.TempHp": "Grants {formula} temporary hit points",
  "Sentence.ResourceAdd": "Adds {formula} to {resource}",
  "Sentence.ResourceSubtract": "Subtracts {formula} from {resource}",
  "Sentence.ResourceSet": "Sets {resource} to {formula}",
  "Sentence.ResourceRequireMax": "{sentence}, only if it has a maximum",
  "Sentence.UnknownConsequence": "Unknown consequence",
  "Reader.Message": "A chat message announces it",
  "Skipped.noActor": "the host item is not on an actor",
  "Skipped.needsScResources": "SC Resources is not active",
  "Skipped.scResourcesApiMissing": "this SC Resources version cannot do it",
  "Skipped.scriptBlocked": "its own macro is not approved, or scripts are off",
  "Skipped.macroNotGm": "the macro must exist and be authored by a GM",
  "Skipped.macroNotOnHp": "macros do not run on hit point events",
  "Skipped.activityNotFound": "the activity is not on this actor",
  "Skipped.gemGone": "the gem left its socket",
  "Skipped.effectGemOnExtracted": "an effect on the gem cannot start when the gem is extracted",
  "Skipped.effectGemType": "an enchantment cannot be applied through the gem; choose On the character",
  "Skipped.effectGemLevels": "a condition with levels cannot be applied through the gem; choose On the character",
  "Skipped.formula": "the formula could not be rolled",
  "Skipped.unknown": "it could not be done",
  "Toast.ConsequenceSkipped": "{gem}: a consequence of {event} was skipped: {reason}.",
  "Refusal.InvalidConsequence": "This consequence has problems. Fix them before saving.",
  "Refusal.ConsequenceMissing": "That consequence is no longer on this gem.",
  "Refusal.AutomationMissing": "That automation is no longer on this gem.",
  "Refusal.Limit": "This gem already has the most it can hold ({max}).",
  "Refusal.ScriptNotApproved": "The script could not be approved.",
  "Refusal.NotDecided": "This gem has no choice to undo.",
  "Refusal.NotSaved": "The gem was not saved. Nothing changed."
});

/** The localized text for `key`, with `{name}` placeholders filled from `data`. */
export function runtimeLabel(key, data = {}) {
  const template = Constants.localize(`SCSockets.GemEventRuntime.${key}`, LABELS[key] ?? key);
  return String(template ?? "").replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(data, name) ? String(data[name] ?? "") : match
  ));
}

/** A temporary grant's duration, worded: "3 rounds", "until the next short rest". */
export function durationText(duration) {
  if (duration?.type === "rounds") {
    return duration.rounds === 1 ? runtimeLabel("Duration.Round") : runtimeLabel("Duration.Rounds", { rounds: duration.rounds });
  }
  return runtimeLabel(`Duration.${duration?.type ?? "untilShortRest"}`);
}

/** The fallback keys, so tests and the lang files can be checked against one list. */
export function runtimeLabelKeys() {
  return Object.keys(LABELS);
}

/** The localized label of an ability key, or the key itself. */
export function abilityLabel(key) {
  const label = globalThis.CONFIG?.DND5E?.abilities?.[key]?.label;
  return label ? Constants.localize(label, label) : String(key ?? "");
}
