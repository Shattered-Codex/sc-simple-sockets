/**
 * Saving a select setting from a window that stays open: the window writes
 * only a value it changed, and remembers what it saved as the value it shows.
 *
 * The value shown is the select's default (`option.defaultSelected`): the one
 * rendered, or the last one this window saved or found already stored.
 */

/**
 * What saving does with a select:
 * - "unchanged": the window left it as it shows it, so nothing is written and
 *   a value another GM stored meanwhile stays;
 * - "stored": the world already has the value;
 * - "write": the value is new, and is written.
 */
export function selectSettingChange({ shown, value, stored }) {
  if (shown !== undefined && shown === value) return "unchanged";
  if (stored === value) return "stored";
  return "write";
}

/** The value a select shows as saved, or undefined when it has none. */
export function shownValue(select) {
  return Array.from(select?.options ?? []).find((option) => option.defaultSelected)?.value;
}

/** Makes `value` the one the select shows as saved, so a later change back to the old value is a change again. */
export function markShown(select, value) {
  for (const option of Array.from(select?.options ?? [])) option.defaultSelected = option.value === value;
}

/**
 * A queue for one setting's saves: each runs after the previous one ended,
 * failed or not, so a second Save sent while the first is still writing
 * compares against what the first left.
 */
export function saveQueue() {
  let last = Promise.resolve();
  return (save) => {
    const run = last.then(save);
    last = run.catch(() => {});
    return run;
  };
}

/**
 * Saves a select setting the window changed, against the value the logic
 * actually uses (`trusted()`, which may differ from the raw setting), and
 * confirms it the same way. Resolves to the change made; rejects with
 * `notSaved` when the trusted value does not follow.
 *
 * @param {object} args
 * @param {HTMLSelectElement|null} args.select
 * @param {string} args.value              The value in the form.
 * @param {() => string} args.trusted       The value the logic uses now.
 * @param {(value: string) => Promise<unknown>} args.write
 * @param {() => Error} args.notSaved       The error for a write that did not hold.
 */
export async function saveSelectSetting({ select, value, trusted, write, notSaved }) {
  const change = selectSettingChange({ shown: shownValue(select), value, stored: trusted() });
  if (change === "unchanged") return change;
  if (change === "write") {
    await write(value);
    if (trusted() !== value) throw notSaved();
  }
  // Saved, or already what the logic uses: it is now the value this window shows.
  markShown(select, value);
  return change;
}
