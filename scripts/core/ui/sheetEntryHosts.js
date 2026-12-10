/**
 * Where a decorator puts its marks on an item sheet's activity and effect rows:
 * the row's name element, in the dnd5e and Tidy 5e layouts. Shared by
 * ItemActivityBadges and GemPoolMarksUI.
 */

/** The name element of the activity row `activityId`, or null. */
export function findActivityHost(root, activityId) {
  const id = escapeSelectorValue(activityId);
  if (!root || !id) return null;
  return findFirst(root, [
    `.item.activity[data-activity-id="${id}"] .item-name.activity-name .name.name-stacked`,
    `.activity-row[data-activity-id="${id}"] .item-name.activity-name .name.name-stacked`,
    `[data-activity-id="${id}"] .item-name.activity-name .name.name-stacked`,
    `.activity.card[data-activity-id="${id}"] button.name`,
    `[data-activity-id="${id}"] button.name`,
    `.tidy-table-row.activity[data-activity-id="${id}"] .tidy-table-cell.primary .item-name .cell-text`,
    `[data-activity-id="${id}"] .tidy-table-cell.primary .item-name .cell-text`,
    `.activity.card[data-activity-id="${id}"] .name`,
    `[data-activity-id="${id}"] .item-name .cell-text`,
    `[data-activity-id="${id}"] .cell-text`
  ]);
}

/** The name element of the effect row `effectId`, or null. */
export function findEffectHost(root, effectId) {
  const id = escapeSelectorValue(effectId);
  if (!root || !id) return null;
  return findFirst(root, [
    `.item.effect[data-effect-id="${id}"] .item-name.effect-name .name.name-stacked`,
    `.activity-row[data-effect-id="${id}"] .item-name.effect-name .name.name-stacked`,
    `[data-effect-id="${id}"] .item-name.effect-name .name.name-stacked`,
    `.item.effect[data-effect-id="${id}"] .item-name.effect-name span.truncate`,
    `[data-effect-id="${id}"] .item-name.effect-name span.truncate`,
    `.item.effect[data-effect-id="${id}"] .item-name.effect-name .truncate`,
    `[data-effect-id="${id}"] .item-name.effect-name .truncate`,
    `.item.effect[data-effect-id="${id}"] .item-name.effect-name`,
    `[data-effect-id="${id}"] .item-name.effect-name`,
    `[data-effect-id="${id}"] .tidy-table-cell.primary .item-name .cell-text`,
    `[data-effect-id="${id}"] .item-name .cell-text`,
    `[data-effect-id="${id}"] .cell-text`,
    `[data-effect-id="${id}"] .cell-name`
  ]);
}

function findFirst(root, selectors) {
  for (const selector of selectors) {
    const node = root.querySelector(selector);
    if (node instanceof HTMLElement) return node;
  }
  return null;
}

function escapeSelectorValue(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (globalThis.CSS?.escape) return globalThis.CSS.escape(text);
  return text.replace(/["\\]/g, "\\$&");
}
