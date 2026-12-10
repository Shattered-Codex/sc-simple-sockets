/**
 * Socket limit values share one meaning at every level (item, subtype, type,
 * global): an integer >= 0 is a limit, -1 is unlimited. Anything else means
 * "not set", so the level inherits from the next, less specific one.
 */
export const UNLIMITED_SOCKET_LIMIT = -1;

/**
 * @param {unknown} value A stored or typed limit.
 * @returns {number|null} An integer >= -1, or null when the value inherits.
 */
export function normalizeSocketLimit(value) {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= UNLIMITED_SOCKET_LIMIT ? parsed : null;
}

/**
 * Converts a normalized limit to the number compared with the socket count.
 * @param {number} limit
 * @returns {number} Infinity for unlimited.
 */
export function socketLimitToMax(limit) {
  return limit === UNLIMITED_SOCKET_LIMIT ? Infinity : limit;
}

/**
 * @param {number|null} max A limit or a resolved maximum.
 * @returns {string} "∞" for unlimited, the number otherwise, "" when unset.
 */
export function formatSocketLimit(max) {
  if (max === null || max === undefined) return "";
  if (max === Infinity || max === UNLIMITED_SOCKET_LIMIT) return "∞";
  return String(max);
}

/**
 * Where a limit field's value comes from, as the Item types table shows it:
 * "own" for a limit, "unlimited" for -1, otherwise what the field inherits.
 * @param {unknown} value A stored or typed limit.
 * @param {"type"|"default"} [inherited] The source of an empty or invalid field.
 * @returns {"own"|"unlimited"|"type"|"default"}
 */
export function socketLimitFieldSource(value, inherited = "default") {
  const limit = normalizeSocketLimit(value);
  if (limit === null) return inherited;
  return limit === UNLIMITED_SOCKET_LIMIT ? "unlimited" : "own";
}
