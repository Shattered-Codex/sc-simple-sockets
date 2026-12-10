import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import { GemChoicePrompt } from "../scripts/core/ui/GemChoicePrompt.js";
import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

const WARDS = [
  { key: "fire", label: "Ward of Fire", img: "fire.webp", kind: "effect", description: "Resistance to fire damage." },
  { key: "frost", label: "Ward of Frost", img: "frost.webp", kind: "effect", description: "Resistance to cold damage." },
  { key: "storm", label: "Ward of Storms", img: "storm.webp", kind: "effect", description: "Resistance to lightning damage." }
];

const REQUEST = {
  gem: { name: "Prismatic Ward Stone", img: "gem.webp" },
  item: { name: "Mithral Shield" },
  actor: { name: "Liriel" },
  question: "",
  options: WARDS,
  count: 1
};

/** The prompt's card markup for `context`, as the template renders it (what bindSelection reads). */
function promptDom(context, { buttons = ["cancel", "confirm"] } = {}) {
  const dom = new JSDOM(`<form>
    <p data-choice-counter></p>
    ${context.options.map((card) => `<label data-choice-card><input type="checkbox" name="${context.inputName}"
      value="${card.key}" ${card.checked ? "checked" : ""} ${card.disabled ? "disabled" : ""}></label>`).join("")}
    ${buttons.map((action) => `<button type="${action === "cancel" ? "button" : "submit"}" data-action="${action}"><span></span></button>`).join("")}
  </form>`);
  return { dom, root: dom.window.document.querySelector("form") };
}

describe("gem grant prompt", () => {
  beforeEach(() => installFoundryStubs());
  afterEach(() => clearFoundryStubs());

  describe("context", () => {
    test("insertion: default heading, subtitle and one card per option with name, kind and description", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, count: 2 });
      assert.equal(context.mode, "insert");
      assert.equal(context.heading, "Choose 2");
      assert.equal(context.subtitle, "Inserting into Mithral Shield · Liriel");
      assert.deepEqual(context.options.map((card) => [card.label, card.kindLabel, card.description]), [
        ["Ward of Fire", "effect", "Resistance to fire damage."],
        ["Ward of Frost", "effect", "Resistance to cold damage."],
        ["Ward of Storms", "effect", "Resistance to lightning damage."]
      ]);
      assert.equal(context.selectable, true);
    });

    test("the note says how long the grant lasts: until extracted, or written on the gem for good when permanent", () => {
      assert.equal(GemChoicePrompt.buildContext(REQUEST).note, "This lasts until the gem is extracted.");
      assert.equal(GemChoicePrompt.buildContext({ ...REQUEST, permanent: true }).note,
        "Your choice is written on the gem: it will not ask or roll again, in any item, unless the GM asks again.");
      assert.equal(GemChoicePrompt.buildContext({ ...REQUEST, permanent: "yes" }).note, "This lasts until the gem is extracted.",
        "only an explicit true is permanent");
    });

    test("a hidden gem: 'Option n' and a placeholder icon by kind", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, options: [
        { key: "a", label: "", img: "", kind: "effect", description: "" },
        { key: "b", label: "", img: "", kind: "activity", description: "" }
      ] });
      assert.deepEqual(context.options.map((card) => [card.label, card.img, card.placeholderIcon]), [
        ["Option 1", "", "fa-solid fa-person-rays"],
        ["Option 2", "", "fa-solid fa-play"]
      ]);
    });

    test("unavailable options are disabled with their reason; 'temporary' reads 'Active as temporary'", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, options: [
        WARDS[0],
        { ...WARDS[1], unavailable: { reason: "temporary" } },
        { ...WARDS[2], unavailable: { reason: "Can't be granted to Wooden Buckler." } }
      ] });
      assert.deepEqual(context.options.map((card) => [card.disabled, card.reason]), [
        [false, ""],
        [true, "Active as temporary"],
        [true, "Can't be granted to Wooden Buckler."]
      ]);
    });

    test("fewer than N options available: nothing to ask (N is never lowered)", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, count: 2, options: [
        WARDS[0], { ...WARDS[1], unavailable: { reason: "x" } }, { ...WARDS[2], unavailable: { reason: "x" } }
      ] });
      assert.equal(context.selectable, false);
    });

    test("rest: the current grant is pre-selected and tagged", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: ["frost"], eventLabel: "Long rest" });
      assert.equal(context.title, "Prismatic Ward Stone · Long rest");
      assert.equal(context.heading, "Change the grant?");
      assert.deepEqual(context.options.filter((card) => card.checked).map((card) => card.key), ["frost"]);
      assert.deepEqual(context.current, ["frost"]);
      assert.equal(context.note, "Closing or running out of time keeps Ward of Frost.");
    });

    test("Ask again: like a rest, with its own title, icon and note", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, mode: "askAgain", current: ["frost"] });
      assert.equal(context.keepsCurrent, true);
      assert.equal(context.title, "Prismatic Ward Stone · Ask again");
      assert.equal(context.icon, "fa-solid fa-arrows-rotate");
      assert.equal(context.heading, "Change the grant?");
      assert.equal(context.subtitle, "Socketed in Mithral Shield · Liriel");
      assert.deepEqual(context.options.filter((card) => card.checked).map((card) => card.key), ["frost"]);
      assert.equal(context.note, "The GM asks again. Closing or running out of time keeps Ward of Frost.");

      const same = GemChoicePrompt.selectionState(context, ["frost"]);
      assert.deepEqual([same.confirm.enabled, same.keep.label], [false, "Keep Ward of Frost"]);
      assert.equal(GemChoicePrompt.selectionState(context, ["fire"]).confirm.label, "Change to Ward of Fire");
      assert.deepEqual(GemChoicePrompt.readResult({ keys: ["frost"], kept: true }, context), { keys: ["frost"], kept: true });
    });

    test("a permanent grant only partly received here: Keep returns it as it is; Change still needs N", () => {
      // N = 2; the slot holds only Ward of Frost (Storm Bolt cannot be granted to this item); Ward of Storms is free.
      const options = [WARDS[1], WARDS[2], { ...WARDS[0], key: "bolt", label: "Storm Bolt", unavailable: { reason: "Can't be granted here." } }];
      const context = GemChoicePrompt.buildContext({ ...REQUEST, options, count: 2, mode: "askAgain", current: ["frost"] });
      assert.equal(context.selectable, true);
      assert.deepEqual(context.current, ["frost"]);
      assert.deepEqual(context.options.filter((card) => card.checked).map((card) => card.key), ["frost"]);

      const start = GemChoicePrompt.selectionState(context, ["frost"]);
      assert.equal(start.keep.label, "Keep Ward of Frost");
      assert.deepEqual([start.confirm.enabled, start.confirm.label], [false, "Choose 1 more"]);
      assert.deepEqual(GemChoicePrompt.readResult({ keys: ["frost"], kept: true }, context), { keys: ["frost"], kept: true });

      const change = GemChoicePrompt.selectionState(context, ["frost", "storm"]);
      assert.deepEqual([change.confirm.enabled, change.confirm.label], [true, "Change to Ward of Frost, Ward of Storms"]);
      assert.equal(GemChoicePrompt.readResult({ keys: ["frost"] }, context), null, "a new pick still needs N");
    });

    test("Keep only returns the current grant: an empty one is kept, another set is refused, a nameless one reads Keep current", () => {
      const empty = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: [] });
      assert.deepEqual(GemChoicePrompt.readResult({ keys: [], kept: true }, empty), { keys: [], kept: true });
      assert.equal(GemChoicePrompt.selectionState(empty, []).keep.label, "Keep current");
      assert.equal(empty.note, "Closing or running out of time keeps the current grant.");

      const rest = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: ["frost"] });
      assert.equal(GemChoicePrompt.readResult({ keys: ["fire"], kept: true }, rest), null);
      assert.equal(GemChoicePrompt.readResult({ keys: ["frost", "fire"], kept: true }, rest), null);

      const unnamed = GemChoicePrompt.buildContext({ ...REQUEST, mode: "askAgain", current: ["gone"] });
      assert.equal(GemChoicePrompt.selectionState(unnamed, []).keep.label, "Keep current");
      assert.deepEqual(GemChoicePrompt.readResult({ keys: ["gone"], kept: true }, unnamed), { keys: ["gone"], kept: true });
    });

    test("temporary as the logic asks it (CR-4): title, heading, context line per event, unavailable reasons as sent", () => {
      const options = [
        { ...WARDS[0], unavailable: { reason: "Already granted" } },
        { ...WARDS[1], unavailable: { reason: "Active as temporary" } },
        WARDS[2]
      ];
      const zero = GemChoicePrompt.buildContext({ ...REQUEST, options, count: 1, mode: "temp",
        event: "droppedToZero", eventLabel: "Drops to 0 hit points", duration: "until the next short rest", amount: 7 });
      assert.equal(zero.title, "Prismatic Ward Stone · Drops to 0 hit points");
      assert.equal(zero.heading, "Choose 1 · lasts until the next short rest");
      assert.equal(zero.subtitle, "Liriel dropped to 0 hit points · Mithral Shield");
      assert.deepEqual(zero.options.map((card) => card.reason), ["Already granted", "Active as temporary", ""]);
      assert.equal(zero.selectable, true);

      const rest = GemChoicePrompt.buildContext({ ...REQUEST, count: 1, mode: "temp", event: "longRest", eventLabel: "Long rest", duration: "2 rounds" });
      assert.equal(rest.subtitle, "Socketed in Mithral Shield · Liriel", "no hit point line for a rest");

      const regrant = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: ["frost"], event: "damageTaken", eventLabel: "Takes damage" });
      assert.equal(regrant.title, "Prismatic Ward Stone · Takes damage");
      assert.equal(regrant.note, "Closing or running out of time keeps Ward of Frost.");
    });

    test("temporary: heading with the duration and the event on the context line", () => {
      const context = GemChoicePrompt.buildContext({
        ...REQUEST, mode: "temp", duration: "2 rounds", event: "damageTaken", amount: 12, eventLabel: "Takes damage"
      });
      assert.equal(context.heading, "Choose 1 · lasts 2 rounds");
      assert.equal(context.subtitle, "Liriel took 12 damage · Mithral Shield");
    });

    test("replacing names the old gem and keeps it on cancel", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, replacing: { name: "Unidentified Gem" } });
      assert.match(context.replacing.text, /^Replaces Unidentified Gem\./);
      assert.equal(context.labels.cancel, "Cancel: keep Unidentified Gem");
    });
  });

  describe("selection state", () => {
    test("insertion: the button says what is missing, then what will be inserted", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, count: 2 });
      const one = GemChoicePrompt.selectionState(context, ["fire"]);
      assert.deepEqual([one.complete, one.confirm.enabled, one.confirm.label, one.counter],
        [false, false, "Choose 1 more", "1 of 2"]);
      const two = GemChoicePrompt.selectionState(context, ["fire", "storm"]);
      assert.deepEqual([two.complete, two.confirm.enabled, two.confirm.label, two.lockOthers],
        [true, true, "Insert with Ward of Fire, Ward of Storms", true]);
    });

    test("rest: Keep names the current grant; Change only for a different, complete pick", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: ["frost"] });
      const same = GemChoicePrompt.selectionState(context, ["frost"]);
      assert.equal(same.keep.label, "Keep Ward of Frost");
      assert.deepEqual([same.confirm.enabled, same.confirm.label], [false, "Change to selected"]);
      const other = GemChoicePrompt.selectionState(context, ["storm"]);
      assert.deepEqual([other.confirm.enabled, other.confirm.label], [true, "Change to Ward of Storms"]);
    });

    test("temporary: Take names the pick", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, mode: "temp", duration: "2 rounds" });
      assert.equal(GemChoicePrompt.selectionState(context, ["fire"]).confirm.label, "Take Ward of Fire");
    });

    test("disabled options never count", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, options: [WARDS[0], { ...WARDS[1], unavailable: { reason: "x" } }] });
      assert.equal(GemChoicePrompt.selectionState(context, ["frost"]).complete, false);
    });
  });

  describe("result", () => {
    test("only exactly N distinct, selectable keys come back; kept only in rest mode", () => {
      const insert = GemChoicePrompt.buildContext({ ...REQUEST, count: 2 });
      assert.deepEqual(GemChoicePrompt.readResult({ keys: ["fire", "storm"] }, insert), { keys: ["fire", "storm"] });
      assert.equal(GemChoicePrompt.readResult({ keys: ["fire"] }, insert), null);
      assert.equal(GemChoicePrompt.readResult({ keys: ["fire", "fire"] }, insert), null);
      assert.equal(GemChoicePrompt.readResult({ keys: ["fire", "nope"] }, insert), null);
      assert.equal(GemChoicePrompt.readResult("cancel", insert), null);
      assert.equal(GemChoicePrompt.readResult(null, insert), null);
      assert.deepEqual(GemChoicePrompt.readResult({ keys: ["fire", "frost"], kept: true }, insert), { keys: ["fire", "frost"] });

      const rest = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: ["frost"] });
      assert.deepEqual(GemChoicePrompt.readResult({ keys: ["frost"], kept: true }, rest), { keys: ["frost"], kept: true });
    });
  });

  describe("binding (jsdom)", () => {
    test("N = 1: a new pick replaces the old one, and the button follows", () => {
      const context = GemChoicePrompt.buildContext(REQUEST);
      const { dom, root } = promptDom(context);
      GemChoicePrompt.bindSelection(root, context);
      const [fire, frost] = root.querySelectorAll("input");
      const confirm = root.querySelector('[data-action="confirm"]');
      assert.equal(confirm.disabled, true);

      fire.checked = true;
      fire.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      frost.checked = true;
      frost.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      assert.deepEqual([fire.checked, frost.checked], [false, true]);
      assert.equal(confirm.disabled, false);
      assert.equal(confirm.textContent.trim(), "Insert with Ward of Frost");
      assert.equal(root.querySelector("[data-choice-counter]").textContent, "1 of 1");
      assert.equal(root.querySelector("[data-choice-counter]").classList.contains("is-complete"), true);
      frost.checked = false;
      frost.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      assert.equal(root.querySelector("[data-choice-counter]").classList.contains("is-complete"), false, "the counter pill marks only a full choice");
      dom.window.close();
    });

    test("N = 2: at two picks the third card locks; unpicking unlocks it", () => {
      const context = GemChoicePrompt.buildContext({ ...REQUEST, count: 2 });
      const { dom, root } = promptDom(context);
      GemChoicePrompt.bindSelection(root, context);
      const [fire, frost, storm] = root.querySelectorAll("input");
      for (const input of [fire, frost]) {
        input.checked = true;
        input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      }
      assert.equal(storm.disabled, true);
      fire.checked = false;
      fire.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      assert.equal(storm.disabled, false);
      dom.window.close();
    });

    test("Enter presses the default button only when it is enabled (rest: Keep)", () => {
      const enter = (dom, input) => {
        const event = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
        input.dispatchEvent(event);
        return event.defaultPrevented;
      };

      const insert = GemChoicePrompt.buildContext(REQUEST);
      const a = promptDom(insert);
      GemChoicePrompt.bindSelection(a.root, insert);
      let confirms = 0;
      a.root.querySelector('[data-action="confirm"]').addEventListener("click", (event) => { event.preventDefault(); confirms += 1; });
      assert.equal(enter(a.dom, a.root.querySelector("input")), true, "the browser never picks a button");
      assert.equal(confirms, 0, "nothing picked: Enter does nothing");
      a.dom.window.close();

      const rest = GemChoicePrompt.buildContext({ ...REQUEST, mode: "rest", current: ["frost"] });
      const b = promptDom(rest, { buttons: ["confirm", "keep"] });
      GemChoicePrompt.bindSelection(b.root, rest);
      let keeps = 0;
      b.root.querySelector('[data-action="keep"]').addEventListener("click", (event) => { event.preventDefault(); keeps += 1; });
      assert.equal(b.root.querySelector('[data-action="confirm"]').disabled, true, "Change is off while the current is picked");
      enter(b.dom, b.root.querySelector("input"));
      assert.equal(keeps, 1);
      b.dom.window.close();
    });
  });

  describe("ask()", () => {
    let dom;
    let toasts;

    /** DialogV2.wait as Foundry runs it: render, then resolve on a button or on close. */
    function installDialog({ press = null, keys = [] } = {}) {
      dom = new JSDOM("<!DOCTYPE html><body></body>");
      globalThis.document = dom.window.document;
      toasts = [];
      globalThis.ui = { notifications: { warn: (text) => toasts.push(text) } };
      globalThis.foundry.applications.handlebars = { renderTemplate: async () => "<p>prompt</p>" };
      globalThis.foundry.applications.api = {
        DialogV2: {
          wait: ({ render, buttons }) => new Promise((resolve) => {
            const element = dom.window.document.createElement("form");
            element.innerHTML = WARDS.map((ward) =>
              `<input type="checkbox" name="sc-sockets-gem-choice" value="${ward.key}" ${keys.includes(ward.key) ? "checked" : ""}>`).join("")
              + buttons.map((button) => `<button data-action="${button.action}"><span></span></button>`).join("");
            const dialog = { element, close: () => resolve(null) };
            render({}, dialog);
            const button = buttons.find((entry) => entry.action === press);
            if (button) resolve(button.callback ? button.callback({}, null, dialog) : button.action);
          })
        }
      };
    }

    afterEach(() => {
      dom?.window.close();
      delete globalThis.document;
      delete globalThis.ui;
    });

    test("insertion confirmed with the picked keys", async () => {
      installDialog({ press: "confirm", keys: ["frost"] });
      assert.deepEqual(await GemChoicePrompt.ask(REQUEST), { keys: ["frost"] });
    });

    test("rest: Keep returns the current grant, marked kept", async () => {
      installDialog({ press: "keep", keys: ["frost"] });
      assert.deepEqual(await GemChoicePrompt.ask({ ...REQUEST, mode: "rest", current: ["frost"] }), { keys: ["frost"], kept: true });
    });

    test("Ask again: Keep returns the current grant, marked kept; Change returns the new pick", async () => {
      installDialog({ press: "keep", keys: ["frost"] });
      assert.deepEqual(await GemChoicePrompt.ask({ ...REQUEST, mode: "askAgain", current: ["frost"] }), { keys: ["frost"], kept: true });
      dom.window.close();
      installDialog({ press: "confirm", keys: ["storm"] });
      assert.deepEqual(await GemChoicePrompt.ask({ ...REQUEST, mode: "askAgain", current: ["frost"] }), { keys: ["storm"] });
    });

    test("Ask again with a partly received permanent grant: Keep comes back kept, not cancelled", async () => {
      installDialog({ press: "keep", keys: ["frost"] });
      const options = [WARDS[1], WARDS[2], { ...WARDS[0], key: "bolt", unavailable: { reason: "x" } }];
      assert.deepEqual(await GemChoicePrompt.ask({ ...REQUEST, options, count: 2, mode: "askAgain", current: ["frost"] }),
        { keys: ["frost"], kept: true });
    });

    test("temporary: Skip grants nothing", async () => {
      installDialog({ press: "cancel" });
      assert.equal(await GemChoicePrompt.ask({ ...REQUEST, mode: "temp", duration: "2 rounds" }), null);
    });

    test("nothing to ask when fewer than N options are available", async () => {
      installDialog({ press: "confirm", keys: ["fire"] });
      const request = { ...REQUEST, count: 2, options: [WARDS[0], { ...WARDS[1], unavailable: { reason: "x" } }] };
      assert.equal(await GemChoicePrompt.ask(request), null);
    });

    test("when the asker's time runs out, the prompt closes as cancelled and says so", { timeout: 2000 }, async () => {
      installDialog();
      let timeouts = 0;
      const result = await GemChoicePrompt.ask({ ...REQUEST, timeoutMs: 20, onTimeout: () => { timeouts += 1; } });
      assert.equal(result, null);
      assert.equal(timeouts, 1);
      assert.deepEqual(toasts, ["Time ran out for Prismatic Ward Stone: nothing was changed."]);
    });

    test("an answer in time comes back, and the deadline does not fire afterwards", { timeout: 2000 }, async () => {
      installDialog({ press: "confirm", keys: ["fire"] });
      let timeouts = 0;
      const result = await GemChoicePrompt.ask({ ...REQUEST, timeoutMs: 20, onTimeout: () => { timeouts += 1; } });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(result, { keys: ["fire"] });
      assert.equal(timeouts, 0);
      assert.deepEqual(toasts, []);
    });
  });
});
