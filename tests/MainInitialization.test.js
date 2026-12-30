import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../scripts/main.js", import.meta.url), "utf8");

test("socket roll data activates synchronously during init before document preparation", () => {
  const initStart = source.indexOf('Hooks.once("init"');
  const setupStart = source.indexOf('Hooks.once("setup"');
  const firstAwait = source.indexOf("\n  await ", initStart);
  const activation = source.indexOf("SocketRollDataService.activate();", initStart);

  assert.ok(initStart >= 0, "init hook should exist");
  assert.ok(activation > initStart, "socket roll data should activate inside init");
  assert.ok(activation < firstAwait, "activation must happen before init's first await");
  assert.ok(activation < setupStart, "activation must not wait until setup");
});

test("socket effect formulas activate during init, before actors apply their effects", () => {
  const initStart = source.indexOf('Hooks.once("init"');
  const setupStart = source.indexOf('Hooks.once("setup"');
  const firstAwait = source.indexOf("\n  await ", initStart);
  const activation = source.indexOf("SocketEffectFormulaService.activate();", initStart);

  assert.ok(activation > initStart, "socket effect formulas should activate inside init");
  assert.ok(activation < firstAwait, "activation must happen before init's first await");
  assert.ok(activation < setupStart, "activation must not wait until setup");
});

test("gem turn events register when the module loads, before init", () => {
  const registration = source.indexOf("\nGemEventTurnSource.register();");
  assert.ok(registration > 0 && registration < source.indexOf('Hooks.once("init"'));
});

test("gem damage hooks register during setup, before modules that hook damage rolls on ready", () => {
  const setupStart = source.indexOf('Hooks.once("setup"');
  const readyStart = source.indexOf('Hooks.once("ready"');
  const activation = source.indexOf("GemDamageService.activate();");

  assert.ok(activation > setupStart, "gem damage should activate inside setup");
  assert.ok(activation < readyStart, "activation must not wait until ready");
});
