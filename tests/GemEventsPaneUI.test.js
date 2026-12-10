import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { JSDOM } from "jsdom";

import { GemEventsPaneUI } from "../scripts/core/ui/GemEventsPaneUI.js";

/** The pane's markup, reduced to the attributes GemEventsPaneUI reads. */
const PANE_HTML = `
<form id="sheet">
  <div data-sc-sockets="gem-events">
    <button type="button" data-gem-event-action="addAutomation">add</button>
    <ol>
      <li data-gem-automation="a1" data-index="0">
        <span data-gem-event-grip="automation" tabindex="0" draggable="true"></span>
        <button type="button" data-gem-event-action="toggleCard" aria-expanded="false">summary</button>
        <input type="checkbox" data-gem-automation-field="enabled" checked>
        <button type="button" data-gem-event-action="toggleCard"><i class="fa-solid fa-pen"></i></button>
        <button type="button" data-gem-event-action="removeAutomation">x</button>
        <div data-gem-automation-body hidden>
          <select data-gem-automation-field="event"><option value="inserted" selected>In</option><option value="longRest">Rest</option></select>
          <select data-gem-automation-field="condition"><option value="" selected>Always</option><option value="hostEquipped">Equipped</option></select>
          <ol>
            <li data-gem-consequence="c1" data-index="0">
              <span data-gem-event-grip="consequence" tabindex="0" draggable="true"></span>
              <div data-gem-drop="ActiveEffect">
                <button type="button" data-gem-event-action="editEffect">edit</button>
                <button type="button" data-gem-event-action="clearEffect">clear</button>
              </div>
              <select data-gem-field="target"><option value="gem" selected>Gem</option><option value="actor">Actor</option></select>
              <button type="button" data-gem-event-action="removeConsequence">r</button>
            </li>
            <li data-gem-consequence="c2" data-index="1" class="is-removeEffect">
              <span data-gem-event-grip="consequence" tabindex="0" draggable="true"></span>
              <input type="text" data-gem-field="value" value="hello">
              <input type="checkbox" data-gem-field="chat" checked>
              <input type="text" data-gem-reference value="">
              <button type="button" data-gem-event-action="clearValue">clear</button>
              <button type="button" data-gem-event-action="approveScript">approve</button>
              <button type="button" data-gem-event-action="writeMacro">write</button>
            </li>
          </ol>
          <details open>
            <summary>Add consequence</summary>
            <button type="button" data-gem-event-action="addConsequence" data-type="message">Message</button>
            <button type="button" data-gem-event-action="addConsequence" data-type="grant" disabled>Grant</button>
          </details>
        </div>
      </li>
      <li data-gem-automation="a2" data-index="1">
        <span data-gem-event-grip="automation" tabindex="0" draggable="true"></span>
        <select data-gem-automation-field="limit"><option value="every" selected>Every</option><option value="oncePerTurn">Turn</option></select>
        <button type="button" data-gem-event-action="askAgain">again</button>
        <ol>
          <li data-gem-consequence="c3"><button type="button" data-gem-event-action="viewMacro" disabled>view</button></li>
        </ol>
      </li>
    </ol>
  </div>
</form>`;

function recorder(results = {}) {
  const calls = [];
  const record = (name) => (...args) => { calls.push([name, ...args]); return results[name]; };
  const names = ["addAutomation", "removeAutomation", "moveAutomation", "setAutomation", "addConsequence", "removeConsequence",
    "moveConsequence", "updateConsequence", "openEditor", "dropOnConsequence", "setReference", "approveScript", "askAgain"];
  return { calls, actions: Object.fromEntries(names.map((name) => [name, record(name)])) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("GemEventsPaneUI", () => {
  let dom;
  let document;
  let key = 0;

  beforeEach(() => {
    dom = new JSDOM(PANE_HTML);
    document = dom.window.document;
    key += 1;
  });

  afterEach(() => dom.window.close());

  const bind = (actions, options = {}) => GemEventsPaneUI.bind(document.getElementById("sheet"), actions, { key: `gem-${key}`, ...options });
  const change = (element) => element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

  test("buttons call the matching action with the automation and consequence they sit in", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    const clickAndSettle = async (selector) => { document.querySelector(selector).click(); await settle(); };

    await clickAndSettle('[data-gem-event-action="removeConsequence"]');
    await clickAndSettle('[data-gem-event-action="editEffect"]');
    await clickAndSettle('[data-gem-event-action="clearEffect"]');
    await clickAndSettle('[data-gem-consequence="c2"] [data-gem-event-action="clearValue"]');
    await clickAndSettle('[data-gem-event-action="addConsequence"][data-type="message"]');
    await clickAndSettle('[data-gem-event-action="removeAutomation"]');
    await clickAndSettle('[data-gem-event-action="approveScript"]');
    await clickAndSettle('[data-gem-event-action="writeMacro"]');
    await clickAndSettle('[data-gem-event-action="askAgain"]');

    assert.deepEqual(calls, [
      ["removeConsequence", "a1", "c1"],
      ["openEditor", "a1", "c1", "editEffect"],
      ["updateConsequence", "a1", "c1", { effect: null, name: "", img: "" }],
      ["updateConsequence", "a1", "c2", { value: "", name: "", img: "" }],
      ["addConsequence", "a1", "message"],
      ["removeAutomation", "a1"],
      ["approveScript", "a1", "c2"],
      ["openEditor", "a1", "c2", "writeMacro"],
      ["askAgain"]
    ]);
  });

  test("View macro: usable in a sheet that disabled its buttons, it opens the macro to read", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    const view = document.querySelector('[data-gem-event-action="viewMacro"]');
    assert.equal(view.disabled, false, "a player's sheet in play mode disables buttons; reading the macro stays possible");
    view.click();
    await settle();
    assert.deepEqual(calls, [["openEditor", "a2", "c3", "viewMacro"]]);
  });

  /** Lays out the Add consequence menu: its button at `anchor` in a window of `height`, the menu `natural` tall. */
  function layout(anchor, natural, height = 900) {
    const details = document.querySelector("details");
    details.querySelector("summary").getBoundingClientRect = () => ({ top: anchor, bottom: anchor + 20 });
    const menu = document.createElement("div");
    menu.className = "sc-sockets-gem-events__menu";
    Object.defineProperty(menu, "scrollHeight", { configurable: true, get: () => natural });
    details.append(menu);
    Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: height });
    details.classList.add("sc-sockets-gem-events__add-menu");
    return { details, menu };
  }

  test("the Add consequence menu opens below when it fits, and above, at the height that fits, when the sheet ends first", () => {
    bind(recorder().actions);
    const low = layout(700, 260);
    GemEventsPaneUI.placeMenu(low.details);
    assert.equal(low.details.classList.contains("is-up"), true, "no room below the button: it opens above");
    assert.equal(low.menu.style.maxHeight, "692px");

    low.details.querySelector("summary").getBoundingClientRect = () => ({ top: 200, bottom: 220 });
    GemEventsPaneUI.placeMenu(low.details);
    assert.equal(low.details.classList.contains("is-up"), false);
    assert.equal(low.menu.style.maxHeight, "672px");
  });

  test("opening the menu places it (toggle does not bubble: the pane listens in the capture phase)", () => {
    bind(recorder().actions);
    const { details } = layout(850, 260);
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    assert.equal(details.classList.contains("is-up"), true);
  });

  test("closing a card closes its open menu, so it opens again only when asked, placed anew", () => {
    bind(recorder().actions, { key: "gem-menu-close" });
    const card = document.querySelector('[data-gem-automation="a1"]');
    card.querySelector('[data-gem-event-action="toggleCard"]').click();
    const { details } = layout(200, 260);
    details.open = true;
    details.dispatchEvent(new dom.window.Event("toggle"));
    card.querySelector('[data-gem-event-action="toggleCard"]').click();
    assert.equal(card.querySelector("[data-gem-automation-body]").hidden, true);
    assert.equal(details.open, false);
  });

  test("a picture that does not load is hidden, so it leaves no empty box", () => {
    bind(recorder().actions);
    const image = document.createElement("img");
    document.querySelector('[data-gem-consequence="c1"]').append(image);
    image.dispatchEvent(new dom.window.Event("error"));
    assert.equal(image.hidden, true);
  });

  test("a disabled menu entry does nothing, and adding a consequence closes the menu", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    document.querySelector('[data-type="grant"]').click();
    await settle();
    assert.deepEqual(calls, []);
    document.querySelector('[data-type="message"]').click();
    await settle();
    assert.equal(document.querySelector("details").hasAttribute("open"), false);
  });

  test("automation fields go to setAutomation in their stored shape, and never reach the sheet form", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    let formChanges = 0;
    document.getElementById("sheet").addEventListener("change", () => { formChanges += 1; });

    const enabled = document.querySelector('[data-gem-automation-field="enabled"]');
    enabled.checked = false;
    change(enabled);
    await settle();
    const condition = document.querySelector('[data-gem-automation-field="condition"]');
    condition.value = "hostEquipped";
    change(condition);
    await settle();
    const event = document.querySelector('[data-gem-automation-field="event"]');
    event.value = "longRest";
    change(event);
    await settle();
    const limit = document.querySelector('[data-gem-automation-field="limit"]');
    limit.value = "oncePerTurn";
    change(limit);
    await settle();

    assert.deepEqual(calls, [
      ["setAutomation", "a1", { enabled: false }],
      ["setAutomation", "a1", { condition: { type: "hostEquipped" } }],
      ["setAutomation", "a1", { event: "longRest" }],
      ["setAutomation", "a2", { limit: "oncePerTurn" }]
    ]);
    assert.equal(formChanges, 0);
  });

  test("consequence fields go to updateConsequence: text as typed, checkboxes as booleans", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    const target = document.querySelector('[data-gem-field="target"]');
    target.value = "actor";
    change(target);
    await settle();
    const text = document.querySelector('[data-gem-field="value"]');
    text.value = "{gem} glows";
    change(text);
    await settle();
    const chat = document.querySelector('[data-gem-field="chat"]');
    chat.checked = false;
    change(chat);
    await settle();

    assert.deepEqual(calls, [
      ["updateConsequence", "a1", "c1", { target: "actor" }],
      ["updateConsequence", "a1", "c2", { value: "{gem} glows", name: "", img: "" }],
      ["updateConsequence", "a1", "c2", { chat: false }]
    ]);
  });

  test("on a reference row, spaces around the value change nothing and a new value goes trimmed; a message keeps every edit", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    let formChanges = 0;
    document.getElementById("sheet").addEventListener("change", () => { formChanges += 1; });
    const reference = document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    reference.value = "  hello ";
    change(reference);
    await settle();
    assert.deepEqual(calls, []);
    assert.equal(reference.value, "hello");
    reference.value = " Item.a.ActiveEffect.b  ";
    change(reference);
    await settle();
    assert.deepEqual(calls, [["updateConsequence", "a1", "c2", { value: "Item.a.ActiveEffect.b", name: "", img: "" }]]);

    const row = document.querySelector('[data-gem-consequence="c2"]');
    row.classList.replace("is-removeEffect", "is-message");
    const message = row.querySelector('[data-gem-field="value"]');
    message.defaultValue = "{gem} glows";
    message.value = "{gem} glows ";
    change(message);
    await settle();
    assert.deepEqual(calls.at(-1), ["updateConsequence", "a1", "c2", { value: "{gem} glows " }]);
    assert.equal(formChanges, 0);
  });

  test("a refused change puts the stored value back", async () => {
    const { actions } = recorder({ updateConsequence: { success: false } });
    bind(actions);
    const target = document.querySelector('[data-gem-field="target"]');
    target.value = "actor";
    change(target);
    await settle();
    assert.equal(target.value, "gem");
    const text = document.querySelector('[data-gem-field="value"]');
    text.value = "changed";
    change(text);
    await settle();
    assert.equal(text.value, "hello");
  });

  test("Enter in a text field commits it without submitting the sheet", () => {
    bind(recorder().actions);
    let submits = 0;
    document.getElementById("sheet").addEventListener("keydown", (event) => { if (event.key === "Enter") submits += 1; });
    const text = document.querySelector('[data-gem-field="value"]');
    const enter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    text.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, true);
    assert.equal(submits, 0);
  });

  test("a card opens and closes in place, and stays open for the next render of the same gem", () => {
    bind(recorder().actions, { key: "gem-open" });
    const card = document.querySelector('[data-gem-automation="a1"]');
    const body = card.querySelector("[data-gem-automation-body]");
    card.querySelector('[data-gem-event-action="toggleCard"]').click();
    assert.equal(body.hidden, false);
    assert.equal(card.classList.contains("is-open"), true);
    assert.equal(card.querySelector("[aria-expanded]").getAttribute("aria-expanded"), "true");
    assert.ok(card.querySelector("i.fa-chevron-up"));
    assert.deepEqual(GemEventsPaneUI.openIds("gem-open"), ["a1"]);

    card.querySelectorAll('[data-gem-event-action="toggleCard"]')[1].click();
    assert.equal(body.hidden, true);
    assert.deepEqual(GemEventsPaneUI.openIds("gem-open"), []);
  });

  test("a new automation opens: its id is remembered for the render the addition causes", async () => {
    const { actions } = recorder({ addAutomation: { success: true, automationId: "new1" } });
    bind(actions, { key: "gem-new" });
    document.querySelector('[data-gem-event-action="addAutomation"]').click();
    await settle();
    assert.deepEqual(GemEventsPaneUI.openIds("gem-new"), ["new1"]);
  });

  test("Alt+Up and Alt+Down on a grip move its card or its row one step from where it is stored", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    const press = (grip, key) => grip.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, altKey: true, bubbles: true }));

    press(document.querySelector('[data-gem-consequence="c1"] [data-gem-event-grip]'), "ArrowDown");
    await settle();
    press(document.querySelector('[data-gem-consequence="c1"] [data-gem-event-grip]'), "ArrowUp");
    await settle();
    press(document.querySelector('[data-gem-automation="a2"] > [data-gem-event-grip]'), "ArrowUp");
    await settle();

    // The stored list decides, when the move runs, whether a step at an end changes anything (GemEventsPane).
    assert.deepEqual(calls, [
      ["moveConsequence", "a1", "c1", { step: 1 }],
      ["moveConsequence", "a1", "c1", { step: -1 }],
      ["moveAutomation", "a2", { step: -1 }]
    ]);
  });

  test("in the sheet's play mode (fields disabled), keys, drags and drops change nothing", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    for (const field of document.querySelectorAll("input, select, button")) field.disabled = true;
    const grip = document.querySelector('[data-gem-consequence="c1"] [data-gem-event-grip]');
    grip.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    const drag = new dom.window.Event("dragstart", { bubbles: true, cancelable: true });
    grip.dispatchEvent(drag);
    const zone = document.querySelector("[data-gem-drop]");
    const drop = new dom.window.Event("drop", { bubbles: true, cancelable: true });
    drop.dataTransfer = { getData: () => JSON.stringify({ type: "ActiveEffect", uuid: "Actor.a.ActiveEffect.b" }) };
    zone.dispatchEvent(drop);
    await settle();
    assert.equal(drag.defaultPrevented, true);
    assert.equal(drop.defaultPrevented, false);
    assert.deepEqual(calls, []);
  });

  test("at the automation cap (Add automation disabled) the pane still reorders", async () => {
    const { calls, actions } = recorder();
    bind(actions);
    document.querySelector('[data-gem-event-action="addAutomation"]').disabled = true;
    document.querySelector('[data-gem-consequence="c1"] [data-gem-event-grip]')
      .dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    await settle();
    assert.deepEqual(calls, [["moveConsequence", "a1", "c1", { step: 1 }]]);
  });

  test("one action at a time: a second click while the first runs is ignored", async () => {
    let release;
    const { calls, actions } = recorder({ removeConsequence: new Promise((resolve) => { release = resolve; }) });
    bind(actions);
    const button = document.querySelector('[data-gem-event-action="removeConsequence"]');
    button.click();
    button.click();
    release(true);
    await settle();
    assert.equal(calls.length, 1);
  });

  test("changes to two fields while the first save runs: both are written, in order, and neither control snaps back", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    let first = true;
    actions.setAutomation = (...args) => {
      calls.push(args);
      if (!first) return true;
      first = false;
      return new Promise((resolve) => { release = resolve; });
    };
    bind(actions);
    const event = document.querySelector('[data-gem-automation-field="event"]');
    const condition = document.querySelector('[data-gem-automation-field="condition"]');
    event.value = "longRest";
    change(event);
    condition.value = "hostEquipped";
    change(condition);
    await settle();
    // The second write waits for the first: never two at once on the same gem.
    assert.deepEqual(calls, [["a1", { event: "longRest" }]]);
    assert.equal(condition.value, "hostEquipped");
    release(true);
    await settle();
    await settle();
    assert.deepEqual(calls, [["a1", { event: "longRest" }], ["a1", { condition: { type: "hostEquipped" } }]]);
    assert.equal(event.value, "longRest");
    assert.equal(condition.value, "hostEquipped");
  });

  test("the same select changed and changed back while its first save runs: both go out in order and the latest stays", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    actions.setAutomation = (...args) => {
      calls.push(args);
      return calls.length === 1 ? new Promise((resolve) => { release = resolve; }) : true;
    };
    bind(actions);
    const event = document.querySelector('[data-gem-automation-field="event"]');
    event.value = "longRest";
    change(event);
    event.value = "inserted";
    change(event);
    await settle();
    // The control keeps what the user picked last, and the second write waits for the first.
    assert.equal(event.value, "inserted");
    assert.deepEqual(calls, [["a1", { event: "longRest" }]]);
    release(true);
    await settle();
    await settle();
    assert.deepEqual(calls, [["a1", { event: "longRest" }], ["a1", { event: "inserted" }]]);
    assert.equal(event.value, "inserted");
    assert.equal(event.querySelector("option[value='inserted']").defaultSelected, true);
    assert.equal(event.hasAttribute("aria-busy"), false);
  });

  test("a reorder made while another write waits is queued, and names entries, not positions on screen", async () => {
    let release;
    const { calls, actions } = recorder({ setAutomation: new Promise((resolve) => { release = resolve; }) });
    bind(actions);
    const event = document.querySelector('[data-gem-automation-field="event"]');
    event.value = "longRest";
    change(event);
    const grip = document.querySelector('[data-gem-automation="a1"] > [data-gem-event-grip="automation"]');
    grip.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    await settle();
    assert.deepEqual(calls.map(([name]) => name), ["setAutomation"]);
    release(true);
    await settle();
    await settle();
    assert.deepEqual(calls.slice(1), [["moveAutomation", "a1", { step: 1 }]]);
  });

  test("text, select and checkbox follow one rule: a return to the stored value while another is queued is written too", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    actions.updateConsequence = (...args) => {
      calls.push(args);
      return calls.length === 1 ? new Promise((resolve) => { release = resolve; }) : true;
    };
    actions.setAutomation = (...args) => { calls.push(args); return true; };
    bind(actions);
    // Remove effect names an effect: "hello" → "Bless" → "hello".
    const text = document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    text.value = "Bless";
    change(text);
    text.value = "hello";
    change(text);
    // A repeat of the value already queued writes nothing.
    text.value = " hello ";
    change(text);
    await settle();
    assert.equal(calls.length, 1);
    release(true);
    for (let tick = 0; tick < 4; tick += 1) await settle();
    assert.deepEqual(calls, [
      ["a1", "c2", { value: "Bless", name: "", img: "" }],
      ["a1", "c2", { value: "hello", name: "", img: "" }]
    ]);
    assert.equal(text.value, "hello");
    assert.equal(text.defaultValue, "hello");
    // A checkbox turned off and on again with nothing queued: off is written, then on.
    const enabled = document.querySelector('[data-gem-automation-field="enabled"]');
    enabled.checked = false;
    change(enabled);
    enabled.checked = true;
    change(enabled);
    for (let tick = 0; tick < 4; tick += 1) await settle();
    assert.deepEqual(calls.slice(2), [["a1", { enabled: false }], ["a1", { enabled: true }]]);
    assert.equal(enabled.checked, true);
  });

  test("a save that re-renders the pane: the new pane shows the value still queued, busy, and the late save lands on it", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    actions.setAutomation = (...args) => {
      calls.push(args);
      return calls.length === 1 ? true : new Promise((resolve) => { release = resolve; });
    };
    const scope = {};
    bind(actions, { scope });
    const condition = document.querySelector('[data-gem-automation-field="condition"]');
    const event = document.querySelector('[data-gem-automation-field="event"]');
    condition.value = "hostEquipped";
    change(condition);
    event.value = "longRest";
    change(event);
    await settle();
    // The first save re-rendered the sheet from the stored data: a new pane, event still "inserted".
    const next = new JSDOM(PANE_HTML);
    GemEventsPaneUI.bind(next.window.document.getElementById("sheet"), actions, { key: `gem-${key}`, scope });
    const fresh = next.window.document.querySelector('[data-gem-automation-field="event"]');
    assert.equal(fresh.value, "longRest");
    assert.equal(fresh.getAttribute("aria-busy"), "true");
    release(true);
    for (let tick = 0; tick < 3; tick += 1) await settle();
    assert.equal(fresh.value, "longRest");
    assert.equal(fresh.querySelector("option[value='longRest']").defaultSelected, true);
    assert.equal(fresh.hasAttribute("aria-busy"), false);
    next.window.close();
  });

  test("a late save never erases text typed in its field since: the field keeps it, and only its stored value moves", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    actions.updateConsequence = (...args) => { calls.push(args); return new Promise((resolve) => { release = resolve; }); };
    bind(actions);
    const text = document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    text.value = "Bless";
    change(text);
    await settle();
    // Still typing, not committed.
    text.value = "Blessing";
    text.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    release(true);
    for (let tick = 0; tick < 3; tick += 1) await settle();
    assert.equal(text.value, "Blessing");
    assert.equal(text.defaultValue, "Bless");
    assert.equal(calls.length, 1);
  });

  test("text typed and not committed survives a re-render another save causes, and is saved when the field is left", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    actions.setAutomation = (...args) => { calls.push(["setAutomation", ...args]); return new Promise((resolve) => { release = resolve; }); };
    actions.updateConsequence = (...args) => { calls.push(["updateConsequence", ...args]); return true; };
    const scope = {};
    bind(actions, { scope });
    // The render's own focus pass runs before the user types.
    await settle();
    const event = document.querySelector('[data-gem-automation-field="event"]');
    event.value = "longRest";
    change(event);
    const message = document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    message.focus();
    message.value = "hello world";
    message.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await settle();
    release(true);
    await settle();
    // The save re-rendered the sheet from the stored data, with the card still open.
    const next = new JSDOM(PANE_HTML);
    next.window.document.querySelector('[data-gem-automation="a1"] [data-gem-automation-body]').hidden = false;
    GemEventsPaneUI.bind(next.window.document.getElementById("sheet"), actions, { key: `gem-${key}`, scope });
    await settle();
    const fresh = next.window.document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    assert.equal(fresh.value, "hello world");
    assert.equal(next.window.document.activeElement, fresh);
    // Leaving it commits the text the browser would not report as a change.
    fresh.dispatchEvent(new next.window.FocusEvent("focusout", { bubbles: true }));
    for (let tick = 0; tick < 3; tick += 1) await settle();
    assert.deepEqual(calls.at(-1), ["updateConsequence", "a1", "c2", { value: "hello world", name: "", img: "" }]);
    next.window.close();
  });

  test("a draft over two queued saves: each re-render keeps it and its focus; it is saved once the field is left", async () => {
    const releases = [];
    const calls = [];
    const actions = recorder().actions;
    actions.setAutomation = (...args) => { calls.push(["setAutomation", ...args]); return new Promise((resolve) => { releases.push(resolve); }); };
    actions.updateConsequence = (...args) => { calls.push(["updateConsequence", ...args]); return true; };
    const scope = {};
    bind(actions, { scope });
    await settle();
    const event = document.querySelector('[data-gem-automation-field="event"]');
    event.value = "longRest";
    change(event);
    const condition = document.querySelector('[data-gem-automation-field="condition"]');
    condition.value = "hostEquipped";
    change(condition);
    const message = document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    message.focus();
    message.value = "hello world";
    message.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    const rerender = async () => {
      const next = new JSDOM(PANE_HTML);
      next.window.document.querySelector('[data-gem-automation="a1"] [data-gem-automation-body]').hidden = false;
      GemEventsPaneUI.bind(next.window.document.getElementById("sheet"), actions, { key: `gem-${key}`, scope });
      await settle();
      return next;
    };
    await settle();
    releases[0](true);
    await settle();
    const first = await rerender();
    releases[1](true);
    await settle();
    const second = await rerender();
    const fresh = second.window.document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    assert.equal(fresh.value, "hello world");
    assert.equal(second.window.document.activeElement, fresh);
    assert.equal(calls.filter(([name]) => name === "updateConsequence").length, 0);
    fresh.dispatchEvent(new second.window.FocusEvent("focusout", { bubbles: true }));
    for (let tick = 0; tick < 3; tick += 1) await settle();
    assert.deepEqual(calls.at(-1), ["updateConsequence", "a1", "c2", { value: "hello world", name: "", img: "" }]);
    first.window.close();
    second.window.close();
  });

  test("a draft whose field does not get the focus back after a re-render is saved at once, never left on screen unsaved", async () => {
    let release;
    const calls = [];
    const actions = recorder().actions;
    actions.setAutomation = (...args) => { calls.push(["setAutomation", ...args]); return new Promise((resolve) => { release = resolve; }); };
    actions.updateConsequence = (...args) => { calls.push(["updateConsequence", ...args]); return true; };
    const scope = {};
    bind(actions, { scope });
    await settle();
    const event = document.querySelector('[data-gem-automation-field="event"]');
    event.value = "longRest";
    change(event);
    const message = document.querySelector('[data-gem-consequence="c2"] [data-gem-field="value"]');
    message.value = "typed";
    message.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    await settle();
    release(true);
    await settle();
    // The re-rendered sheet gives the focus to something else.
    const next = new JSDOM(PANE_HTML);
    next.window.document.querySelector('[data-gem-automation="a2"] > [data-gem-event-grip]').focus();
    GemEventsPaneUI.bind(next.window.document.getElementById("sheet"), actions, { key: `gem-${key}`, scope });
    for (let tick = 0; tick < 3; tick += 1) await settle();
    assert.deepEqual(calls.at(-1), ["updateConsequence", "a1", "c2", { value: "typed", name: "", img: "" }]);
    next.window.close();
  });

  test("a different button while one action waits is queued, not dropped; a failed write does not stall the next", async () => {
    let release;
    const { calls, actions } = recorder({
      removeConsequence: new Promise((resolve) => { release = resolve; }),
      approveScript: true
    });
    bind(actions);
    document.querySelector('[data-gem-event-action="removeConsequence"]').click();
    document.querySelector('[data-gem-event-action="approveScript"]').click();
    await settle();
    assert.deepEqual(calls.map(([name]) => name), ["removeConsequence"]);
    release({ success: false });
    await settle();
    await settle();
    assert.deepEqual(calls.map(([name]) => name), ["removeConsequence", "approveScript"]);
  });

  test("a write that waits on one gem (Ask again) does not hold up another gem's pane", async () => {
    const { calls, actions } = recorder({ askAgain: new Promise(() => {}) });
    bind(actions);
    document.querySelector('[data-gem-event-action="askAgain"]').click();
    const other = new JSDOM(PANE_HTML);
    const otherActions = recorder();
    GemEventsPaneUI.bind(other.window.document.getElementById("sheet"), otherActions.actions, { key: `gem-${key}-other` });
    other.window.document.querySelector('[data-gem-event-action="removeConsequence"]').click();
    await settle();
    assert.deepEqual(calls.map(([name]) => name), ["askAgain"]);
    assert.deepEqual(otherActions.calls.map(([name]) => name), ["removeConsequence"]);
    other.window.close();
  });

  test("a typed UUID is the keyboard path for a drop: it goes to setReference, and a refused one is cleared", async () => {
    const { calls, actions } = recorder({ setReference: { success: false } });
    bind(actions);
    let formChanges = 0;
    document.getElementById("sheet").addEventListener("change", () => { formChanges += 1; });
    const input = document.querySelector("[data-gem-reference]");
    input.value = "  Macro.abc  ";
    change(input);
    await settle();
    assert.deepEqual(calls, [["setReference", "a1", "c2", "Macro.abc"]]);
    assert.equal(input.value, "");
    assert.equal(formChanges, 0);
    const enter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, true);
  });

  /**
   * The sheet re-renders while the editor service is still answering (the
   * update hook runs inside the update): a new pane is mounted for the same
   * sheet before the action resolves.
   */
  function remount(sheet, actions, { newCard = null, open = [] } = {}) {
    const fresh = new JSDOM(PANE_HTML).window.document.getElementById("sheet");
    if (newCard) {
      fresh.querySelector("ol").insertAdjacentHTML("beforeend", `<li data-gem-automation="${newCard}" data-index="2">
        <button type="button" data-gem-event-action="toggleCard" aria-expanded="false">s</button>
        <div data-gem-automation-body hidden><select data-gem-automation-field="event"><option value=""></option></select></div></li>`);
    }
    for (const id of open) fresh.querySelector(`[data-gem-automation="${id}"] [data-gem-automation-body]`)?.removeAttribute("hidden");
    const old = document.getElementById("sheet");
    old.replaceWith(document.importNode(fresh, true));
    GemEventsPaneUI.bind(document.getElementById("sheet"), actions, { scope: sheet, key: `gem-${key}` });
    return document.getElementById("sheet");
  }

  test("a new automation opens and takes the focus even when the sheet re-rendered before the service answered", async () => {
    const sheet = {};
    let mounted;
    const actions = recorder().actions;
    actions.addAutomation = async () => {
      mounted = remount(sheet, actions, { newCard: "new1" });
      return { success: true, automationId: "new1" };
    };
    bind(actions, { scope: sheet });
    document.querySelector('[data-gem-event-action="addAutomation"]').click();
    for (let tick = 0; tick < 3; tick += 1) await settle();

    const card = mounted.querySelector('[data-gem-automation="new1"]');
    assert.equal(card.querySelector("[data-gem-automation-body]").hidden, false);
    assert.equal(document.activeElement, card.querySelector('[data-gem-automation-field="event"]'));
    assert.deepEqual(GemEventsPaneUI.openIds(`gem-${key}`), ["new1"]);
  });

  test("a new automation answered before the re-render: the render opens it from memory and focuses it when it binds", async () => {
    const sheet = {};
    const actions = recorder({ addAutomation: { success: true, automationId: "new2" } }).actions;
    bind(actions, { scope: sheet });
    document.querySelector('[data-gem-event-action="addAutomation"]').click();
    await settle();
    assert.deepEqual(GemEventsPaneUI.openIds(`gem-${key}`), ["new2"]);
    // The render reads the memory (the presenter opens the card) and the bind restores the focus.
    const mounted = remount(sheet, actions, { newCard: "new2" });
    mounted.querySelector('[data-gem-automation="new2"] [data-gem-automation-body]').removeAttribute("hidden");
    await settle();
    assert.equal(document.activeElement, mounted.querySelector('[data-gem-automation="new2"] [data-gem-automation-field="event"]'));
  });

  test("a new consequence takes the focus on its row when the re-render came first", async () => {
    const sheet = {};
    let mounted;
    const actions = recorder().actions;
    actions.addConsequence = async () => {
      mounted = remount(sheet, actions, { open: ["a1"] });
      return { success: true, consequenceId: "c2" };
    };
    bind(actions, { scope: sheet });
    document.querySelector('[data-gem-event-action="addConsequence"][data-type="message"]').click();
    for (let tick = 0; tick < 3; tick += 1) await settle();
    assert.equal(document.activeElement, mounted.querySelector('[data-gem-consequence="c2"] [data-gem-event-grip]'));
  });
});
