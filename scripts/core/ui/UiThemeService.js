import { ModuleSettings } from "../settings/ModuleSettings.js";

/**
 * The module windows' theme: `data-sc-sockets-theme="<id>"` on the page's
 * body, which the stylesheets read; "foundry" removes it (Foundry's own
 * look). Applied at setup and when the world setting changes: only the
 * saved value (the configuration window previews a choice by CSS on its own
 * controls, without touching the body). Never in a hot hook.
 */
export class UiThemeService {
  static ATTRIBUTE = "data-sc-sockets-theme";

  /** Applies `theme` (an unknown id is the default theme). @returns {string} The id applied. */
  static apply(theme, body = globalThis.document?.body) {
    const id = ModuleSettings.normalizeUiTheme(theme);
    if (!body?.dataset) return id;
    if (id === ModuleSettings.UI_THEME_FOUNDRY) delete body.dataset.scSocketsTheme;
    else body.dataset.scSocketsTheme = id;
    return id;
  }

  /** Applies the world's stored theme. */
  static applyStored(body) {
    return UiThemeService.apply(ModuleSettings.getUiTheme(), body);
  }
}
