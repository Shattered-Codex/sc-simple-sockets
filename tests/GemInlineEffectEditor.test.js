import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { GemInlineEffectEditor } from "../scripts/core/ui/GemInlineEffectEditor.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

describe("GemInlineEffectEditor.clean", () => {
  beforeEach(() => installFoundryStubs());
  afterEach(() => clearFoundryStubs());

  test("a copy of an effect already applied keeps its duration but not when it started, nor what ties it to a document", () => {
    const applied = Object.freeze({
      _id: "abc", _stats: {}, origin: "Actor.a", transfer: true, sort: 1, folder: null, disabled: true,
      name: "Bless", img: "b.webp", changes: [{ key: "system.bonuses.abilities.save", mode: 2, value: "1d4" }],
      start: { time: 120, combat: "c1", round: 3, turn: 1 },
      duration: Object.freeze({ seconds: 60, rounds: 10, turns: null, startTime: 120, startRound: 3, startTurn: 1, combat: "c1" })
    });
    const copy = GemInlineEffectEditor.clean(applied);
    assert.deepEqual(copy, {
      name: "Bless", img: "b.webp", changes: [{ key: "system.bonuses.abilities.save", mode: 2, value: "1d4" }],
      duration: { seconds: 60, rounds: 10, turns: null }, disabled: false
    });
    assert.ok(Object.isExtensible(copy) && Object.isExtensible(copy.duration), "a plain copy, never the frozen source");
  });
});
