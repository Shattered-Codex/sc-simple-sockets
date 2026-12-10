import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { GemSheetExtension } from "../scripts/core/GemSheetExtension.js";
import { GemEventEditorService } from "../scripts/core/services/GemEventEditorService.js";
import { GEM_EVENTS_EDIT_OPTION, GemEventsRenderSync } from "../scripts/core/ui/GemEventsRenderSync.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

/** An open sheet that records how it was asked to render. */
function sheet({ rendered = true, withPart = true } = {}) {
  const calls = [];
  return {
    calls,
    rendered,
    parts: withPart ? { [GemSheetExtension.DETAILS_PART_ID]: {}, details: {} } : undefined,
    render: (options) => { calls.push(options ?? null); }
  };
}

describe("gem events: render only the edited pane", () => {
  beforeEach(() => installFoundryStubs());
  afterEach(() => clearFoundryStubs());

  test("the option it waits for is the one the editor writes with, without a render of its own", () => {
    assert.equal(GemEventEditorService.writeOptions()[Constants.MODULE_ID][GEM_EVENTS_EDIT_OPTION], true);
    assert.equal(GemEventEditorService.writeOptions().render, false);
  });

  test("each write gets its own extensible options, because Document#update assigns operation.parent", () => {
    const first = GemEventEditorService.writeOptions();
    assert.notEqual(first, GemEventEditorService.writeOptions());
    assert.equal(Object.isExtensible(first), true);
    assert.equal(Object.isExtensible(first[Constants.MODULE_ID]), true);
  });

  test("any other update renders nothing here", () => {
    const dnd5e = sheet();
    const item = { apps: { 1: dnd5e } };
    GemEventsRenderSync.onUpdateItem(item, { name: "x" }, {});
    GemEventsRenderSync.onUpdateItem(item, { name: "x" }, undefined);
    GemEventsRenderSync.onUpdateItem(item, { name: "x" }, { [Constants.MODULE_ID]: { skipItemSheetSync: true } });
    assert.deepEqual(dnd5e.calls, []);
  });

  test("an editor write renders the +Details part of each open sheet, the whole sheet without it, and skips closed ones", () => {
    const dnd5e = sheet();
    const tidy = sheet({ withPart: false });
    const closed = sheet({ rendered: false });
    const item = { apps: { 1: dnd5e, 2: tidy, 3: closed } };

    GemEventsRenderSync.onUpdateItem(item, {}, GemEventEditorService.writeOptions());

    assert.deepEqual(dnd5e.calls, [{ parts: [GemSheetExtension.DETAILS_PART_ID] }]);
    assert.deepEqual(tidy.calls, [null]);
    assert.deepEqual(closed.calls, []);
  });
});
