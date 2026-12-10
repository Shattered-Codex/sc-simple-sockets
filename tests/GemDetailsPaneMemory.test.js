import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import { Constants } from "../scripts/core/Constants.js";
import { GemDetailsUI } from "../scripts/core/ui/GemDetailsUI.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const MODULE = Constants.MODULE_ID;

/** The +Details pills and panes as both sheets render them, reduced to what GemDetailsUI reads. */
const DETAILS_HTML = `<form><div data-sc-sockets="gem-details-container">
  <nav>
    ${["combat", "resource", "tags", "events"].map((pane) =>
      `<button type="button" data-action="showGemPane" data-pane="${pane}"></button>`).join("")}
  </nav>
  ${["combat", "resource", "tags", "events"].map((pane) => `<div data-sc-sockets-pane="${pane}"></div>`).join("")}
</div></form>`;

describe("+Details remembers the open pane", () => {
  beforeEach(() => {
    installFoundryStubs({ settings: { [`${MODULE}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"] } });
  });
  afterEach(() => clearFoundryStubs());

  /** Renders +Details for `sheet` and returns the pane shown. */
  function render(sheet) {
    const dom = new JSDOM(DETAILS_HTML);
    for (const name of ["HTMLElement", "Element", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement"]) {
      globalThis[name] = dom.window[name];
    }
    const root = dom.window.document.querySelector("form");
    GemDetailsUI.bindToSheet(sheet, root);
    return {
      root,
      shown: () => [...root.querySelectorAll("[data-sc-sockets-pane]")].filter((pane) => !pane.hidden).map((pane) => pane.dataset.scSocketsPane)
    };
  }

  test("a gem opened from a socket, without a uuid, keeps Events after a re-render", () => {
    const item = {
      type: "loot",
      uuid: null,
      system: { type: { value: "gem" } },
      [Constants.PROP_SOCKET_SOURCE]: { hostItem: { uuid: "Actor.a.Item.host" }, slotIndex: 1, gemInstanceId: "gi-1" }
    };
    const sheet = { item };

    const first = render(sheet);
    first.root.querySelector('[data-pane="events"]').click();
    assert.deepEqual(first.shown(), ["events"]);

    // Ask again re-renders the inspected sheet: the pane must stay on Events, not go back to Combat.
    assert.deepEqual(render(sheet).shown(), ["events"]);
  });
});

describe("+Details: focus after a gem events save re-renders the part", () => {
  let originalLimit;

  beforeEach(async () => {
    installFoundryStubs({ isGM: true, settings: { [`${MODULE}.${Constants.SETTING_GEM_LOOT_SUBTYPES}`]: ["gem"] } });
    const { GemEventEditorService } = await import("../scripts/core/services/GemEventEditorService.js");
    originalLimit = GemEventEditorService.setAutomation;
    GemEventEditorService.setAutomation = async () => ({ success: true, changed: true });
  });

  afterEach(async () => {
    const { GemEventEditorService } = await import("../scripts/core/services/GemEventEditorService.js");
    GemEventEditorService.setAutomation = originalLimit;
    clearFoundryStubs();
  });

  /** +Details as the templates render it: every pane but the remembered one starts hidden. */
  const PART_HTML = `<div data-sc-sockets="gem-details-container">
    <nav>${["combat", "events"].map((pane) =>
      `<button type="button" data-action="showGemPane" data-pane="${pane}"></button>`).join("")}</nav>
    <div data-sc-sockets-pane="combat"></div>
    <div data-sc-sockets-pane="events" hidden>
      <div data-sc-sockets="gem-events"><ul>
        <li data-gem-automation="dmg">
          <select data-gem-automation-field="limit"><option value="every">Every</option><option value="oncePerRound">Round</option></select>
        </li>
      </ul></div>
    </div>
  </div>`;

  test("the saved control takes the focus once the Events pane is shown again", async () => {
    const dom = new JSDOM(`<form id="part">${PART_HTML}</form>`);
    for (const name of ["HTMLElement", "Element", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement"]) {
      globalThis[name] = dom.window[name];
    }
    const document = dom.window.document;
    const item = { type: "loot", uuid: "Item.gem-focus", system: { type: { value: "gem" } }, flags: {} };
    const sheet = { item };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    GemDetailsUI.bindToSheet(sheet, document.getElementById("part"));
    document.querySelector('[data-pane="events"]').click();
    await settle();

    const limit = document.querySelector('[data-gem-automation-field="limit"]');
    limit.focus();
    limit.value = "oncePerRound";
    limit.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await settle();

    // The editor's write renders the +Details part anew: Events hidden again until +Details shows it.
    const fresh = document.createElement("form");
    fresh.id = "part";
    fresh.innerHTML = PART_HTML;
    document.getElementById("part").replaceWith(fresh);
    GemDetailsUI.bindToSheet(sheet, fresh);
    await settle();

    assert.equal(fresh.querySelector('[data-sc-sockets-pane="events"]').hidden, false);
    assert.equal(document.activeElement, fresh.querySelector('[data-gem-automation-field="limit"]'));
    dom.window.close();
  });
});
