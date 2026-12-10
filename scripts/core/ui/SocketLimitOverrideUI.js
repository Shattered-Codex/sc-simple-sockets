import { SocketLimitService } from "../services/SocketLimitService.js";

/**
 * Saves the GM-only "maximum sockets" override typed in an item's Sockets tab.
 * The field has no `name`, so the sheet's own submit never writes it: this
 * listener validates the value and stores or clears the item flag.
 */
export class SocketLimitOverrideUI {
  static SELECTOR = "[data-sc-max-sockets-override]";

  /**
   * Binds the change listener once per root element.
   * @param {HTMLElement} root The element containing the Sockets tab.
   * @param {object} options
   * @param {() => Item|null} options.getItem Resolves the item being edited.
   * @param {() => Promise<void>|void} [options.onSaved] Refreshes the tab after a save.
   */
  static bind(root, { getItem, onSaved } = {}) {
    if (!(root instanceof HTMLElement) || root.dataset.scMaxSocketsOverrideBound === "true") return;
    root.dataset.scMaxSocketsOverrideBound = "true";

    // Capture phase: the sheet form submits itself on every bubbling change
    // (ApplicationV2 submitOnChange). Stopping the event here keeps that
    // submit from running alongside this flag write.
    root.addEventListener("change", async (event) => {
      const input = event.target instanceof HTMLElement
        ? event.target.closest(SocketLimitOverrideUI.SELECTOR)
        : null;
      if (!(input instanceof HTMLInputElement)) return;
      event.stopPropagation();

      const item = getItem?.();
      const text = input.value.trim();
      const invalid = input.validity?.badInput || (text.length && SocketLimitService.normalizeLimit(text) === null);
      if (invalid) {
        // Keep the stored value: restore the field instead of saving an invalid limit.
        const current = SocketLimitService.getItemOverride(item);
        input.value = current === null ? "" : String(current);
        return;
      }

      const changed = await SocketLimitService.setItemOverride(item, text);
      if (changed) await onSaved?.();
    }, { capture: true });
  }
}
