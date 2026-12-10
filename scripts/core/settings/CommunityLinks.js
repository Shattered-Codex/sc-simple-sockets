import { Constants } from "../Constants.js";

/**
 * The outbound links the module offers: wiki, Patreon, and Discord.
 *
 * They used to be registered settings menus, which Foundry renders as a full
 * label + hint + button row each — two rows of vertical space for what are
 * really just links. They are injected as one compact strip at the end of the
 * module's settings section instead, followed by a short support note.
 */
const LINKS = Object.freeze([
  Object.freeze({
    id: "wiki",
    url: Constants.MODULE_WIKI_URL,
    icon: "fas fa-hat-wizard",
    labelKey: "SCSockets.Settings.WikiLink.Label",
    labelFallback: "Open wiki",
    hintKey: "SCSockets.Settings.WikiLink.Hint",
    hintFallback: "Open the SC - Simple Sockets documentation wiki."
  }),
  Object.freeze({
    id: "patreon",
    url: Constants.PATREON_URL,
    icon: "fas fa-heart",
    labelKey: "SCSockets.Settings.PatreonLink.Label",
    labelFallback: "Patreon support",
    hintKey: "SCSockets.Settings.PatreonLink.Hint",
    hintFallback: "Support Shattered Codex development on Patreon."
  }),
  Object.freeze({
    id: "discord",
    url: Constants.DISCORD_URL,
    icon: "fab fa-discord",
    labelKey: "SCSockets.Settings.DiscordLink.Label",
    labelFallback: "Discord",
    hintKey: "SCSockets.Settings.DiscordLink.Hint",
    hintFallback: "Join the Shattered Codex Discord server."
  })
]);

/** The lines of the support note under the strip, one per span. */
const NOTE_LINES = Object.freeze([
  Object.freeze({
    key: "SCSockets.Settings.CommunityLinks.NotePatreon",
    fallback: "Enjoying this module? Consider joining my Patreon for access to many more modules, and take a look at the wiki."
  }),
  Object.freeze({
    key: "SCSockets.Settings.CommunityLinks.NoteDiscord",
    fallback: "Have a suggestion or found a bug? Let me know on the Discord channel."
  })
]);

export class CommunityLinks {
  static definitions() {
    return LINKS;
  }

  /** The lines of the note under the strip, localized. */
  static noteLines() {
    return NOTE_LINES.map((line) => Constants.localize(line.key, line.fallback));
  }

  /** The links with their labels resolved, in the order the strip renders. */
  static links() {
    return LINKS.map((link) => ({
      id: link.id,
      url: link.url,
      icon: link.icon,
      label: Constants.localize(link.labelKey, link.labelFallback),
      tooltip: Constants.localize(link.hintKey, link.hintFallback)
    }));
  }

  static open(id) {
    const link = LINKS.find((entry) => entry.id === id);
    if (!link) {
      return null;
    }
    globalThis.window?.open?.(link.url, "_blank", "noopener");
    return link.url;
  }

  /**
   * Appends the strip, and the note under it, to the module's own settings section. Foundry renders one
   * `section[data-category="<module id>"]` per package, so the strip can be
   * anchored directly instead of walking up from a button.
   */
  static inject(html) {
    const section = CommunityLinks.#moduleSection(html);
    if (!section || section.querySelector(".sc-sockets-community-links")) {
      return null;
    }

    const strip = globalThis.document?.createElement?.("div");
    if (!strip) {
      return null;
    }
    strip.className = "sc-sockets-community-links";
    strip.setAttribute(
      "aria-label",
      Constants.localize("SCSockets.Settings.CommunityLinks.Aria", "Community links")
    );

    for (const link of CommunityLinks.links()) {
      strip.append(CommunityLinks.#button(link));
    }

    // The strip doubles as the "already injected" marker checked above, so the
    // note is only ever appended together with it.
    section.append(strip, CommunityLinks.#note());
    return strip;
  }

  static #note() {
    const note = globalThis.document.createElement("p");
    note.className = "sc-sockets-community-note";
    for (const text of CommunityLinks.noteLines()) {
      const line = globalThis.document.createElement("span");
      line.textContent = text;
      note.append(line);
    }
    return note;
  }

  static #button(link) {
    const button = globalThis.document.createElement("button");
    button.type = "button";
    button.className = `sc-sockets-community-link sc-sockets-community-link--${link.id}`;
    button.dataset.scSocketsLink = link.id;
    button.setAttribute("data-tooltip", link.tooltip);
    button.setAttribute("aria-label", link.tooltip);

    const icon = globalThis.document.createElement("i");
    icon.className = link.icon;
    icon.setAttribute("inert", "");

    const label = globalThis.document.createElement("span");
    label.textContent = link.label;

    button.append(icon, label);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      // The settings form owns the surrounding submit handler; a stray bubble
      // here would save the whole settings sheet just for opening a link.
      event.stopPropagation();
      CommunityLinks.open(link.id);
    });

    return button;
  }

  static #moduleSection(html) {
    const root = CommunityLinks.#resolveRoot(html);
    if (!root) {
      return null;
    }
    if (root.matches?.(`[data-category="${Constants.MODULE_ID}"]`)) {
      return root;
    }
    return root.querySelector?.(`[data-category="${Constants.MODULE_ID}"]`)
      ?? root.querySelector?.(`[data-tab="${Constants.MODULE_ID}"]`)
      ?? null;
  }

  static #resolveRoot(html) {
    if (!html) {
      return null;
    }
    if (html.jquery || typeof html.get === "function") {
      return html[0] ?? html.get(0) ?? null;
    }
    // Duck-typed rather than `instanceof Element`: every Element has
    // querySelector, and this stays safe where the global is not defined.
    if (typeof html.querySelector === "function") {
      return html;
    }
    return null;
  }
}
