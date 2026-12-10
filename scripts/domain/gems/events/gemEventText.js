import { GemConcealmentService } from "../GemConcealmentService.js";
import { canUserSeeSlot } from "../../../core/helpers/socketSlotConfig.js";

/** Placeholders a gem event message may use. */
export const GEM_EVENT_TOKENS = Object.freeze(["gem", "item", "actor", "granted"]);

const TOKEN_PATTERN = /\{([^{}\s]*)\}/g;

/** The tokens written in `text`, in order, without braces. */
export function findTokens(text) {
  return Array.from(String(text ?? "").matchAll(TOKEN_PATTERN), (match) => match[1]);
}

/**
 * Tokens of `text` that are not in `allowed`, each with the closest allowed
 * token when one is near enough to be a typo: `[{ token, suggestion }]`.
 */
export function unknownTokens(text, allowed = GEM_EVENT_TOKENS) {
  const seen = new Set();
  const unknown = [];
  for (const token of findTokens(text)) {
    if (allowed.includes(token) || seen.has(token)) continue;
    seen.add(token);
    unknown.push({ token, suggestion: closestToken(token, allowed) });
  }
  return unknown;
}

/**
 * Replaces known tokens with their values, HTML-escaped. The author's own
 * text is escaped too: messages are plain text.
 */
export function renderText(text, values = {}) {
  return escapeHtml(String(text ?? "")).replace(TOKEN_PATTERN, (match, token) => (
    Object.prototype.hasOwnProperty.call(values, token) ? escapeHtml(values[token] ?? "") : match
  ));
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[character]);
}

/**
 * Whether a socketed gem is hidden from `user`: its slot is hidden, or the
 * sheet masks it because the host or the gem is unidentified. Gem events
 * check both before showing a socketed gem in a prompt, a pane or a message.
 */
export function isInstanceHiddenFor(hostItem, slot, user = globalThis.game?.user) {
  return !canUserSeeSlot(slot, user) || GemConcealmentService.isSlotConcealed(hostItem, slot, user);
}

function closestToken(token, allowed) {
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    const distance = editDistance(token.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  // A typo, not a different word: at most two edits, and fewer than half the letters.
  return bestDistance <= 2 && bestDistance < Math.max(token.length, 1) / 2 + 1 ? best : null;
}

function editDistance(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}
