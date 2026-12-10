import { Constants } from "../Constants.js";
import { GemSheetExtension } from "../GemSheetExtension.js";

/** Set by GemEventEditorService.writeOptions() on every write of the events editor. */
export const GEM_EVENTS_EDIT_OPTION = "gemEventsEdit";

/**
 * Re-renders only what an edit of the gem events changed (performance
 * requirement, handoff/67/architecture.md §17.5). The editor writes with
 * `render: false`, so Foundry renders no sheet; this hook then renders the
 * +Details part of each open sheet of that gem. A sheet without that part
 * (Tidy, which diffs its own DOM) renders whole. Every other item update
 * leaves on the first line.
 */
export class GemEventsRenderSync {
  static #active = false;

  static activate() {
    if (GemEventsRenderSync.#active) return;
    Hooks.on("updateItem", GemEventsRenderSync.onUpdateItem);
    GemEventsRenderSync.#active = true;
  }

  /** The `updateItem` handler. Update options travel with the update, so this runs on every client. */
  static onUpdateItem(item, _changes, options) {
    if (options?.[Constants.MODULE_ID]?.[GEM_EVENTS_EDIT_OPTION] !== true) return;
    for (const app of Object.values(item?.apps ?? {})) GemEventsRenderSync.renderPane(app);
  }

  static renderPane(app) {
    if (!app?.rendered) return;
    const part = GemSheetExtension.DETAILS_PART_ID;
    if (app.parts?.[part]) app.render({ parts: [part] });
    else app.render();
  }
}
