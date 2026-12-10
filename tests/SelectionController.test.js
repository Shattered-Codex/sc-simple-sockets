import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { clearFoundryStubs, installFoundryStubs } from "./support/foundryStubs.js";

let originalDocument;
let originalHTMLElement;
let originalFromUuid;
const TestHTMLElement = globalThis.HTMLElement ?? class {};

class FakeClassList {
  #values = new Set();

  add(...names) {
    for (const name of names) {
      this.#values.add(name);
    }
  }

  remove(...names) {
    for (const name of names) {
      this.#values.delete(name);
    }
  }

  contains(name) {
    return this.#values.has(name);
  }
}

class FakeStyle {
  #values = new Map();

  setProperty(name, value) {
    this.#values.set(name, value);
  }

  removeProperty(name) {
    this.#values.delete(name);
  }
}

class FakeDocumentNode {
  constructor() {
    this.classList = new FakeClassList();
    this.style = new FakeStyle();
  }
}

function datasetKeyFromSelector(selector) {
  const match = /^\[data-([a-z0-9-]+)\]$/i.exec(selector.trim());
  if (!match) return null;
  return match[1].replace(/-([a-z])/g, (_full, char) => char.toUpperCase());
}

class FakeElement extends TestHTMLElement {
  constructor({ dataset = {}, parent = null } = {}) {
    super();
    this.dataset = dataset;
    this.parentElement = parent;
    this.ownerDocument = null;
    this.#clickHandlers = [];
  }

  #clickHandlers;

  matches(selector) {
    return selector
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .some((part) => {
        const datasetKey = datasetKeyFromSelector(part);
        return datasetKey ? Boolean(this.dataset?.[datasetKey]) : false;
      });
  }

  closest(selector) {
    if (this.matches(selector)) {
      return this;
    }

    return this.parentElement?.closest?.(selector) ?? null;
  }

  querySelector() {
    return null;
  }

  addClickHandler(handler) {
    this.#clickHandlers.push(handler);
  }

  async dispatchLocalEvent(type, event) {
    if (type !== "click") {
      return;
    }

    for (const handler of this.#clickHandlers) {
      await handler(event);
    }
  }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeDocumentNode();
    this.body = new FakeDocumentNode();
    this.#listeners = new Map();
  }

  #listeners;

  addEventListener(type, listener) {
    const listeners = this.#listeners.get(type) ?? [];
    listeners.push(listener);
    this.#listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.#listeners.get(type) ?? [];
    this.#listeners.set(type, listeners.filter((entry) => entry !== listener));
  }

  /** Listeners still registered, all types. */
  listenerCount() {
    return Array.from(this.#listeners.values()).reduce((total, listeners) => total + listeners.length, 0);
  }

  createElement() {
    return new FakeDocumentNode();
  }

  async dispatch(type, event) {
    const listeners = [...(this.#listeners.get(type) ?? [])];
    for (const listener of listeners) {
      await listener(event);
      if (event.immediatePropagationStopped) {
        return;
      }
    }

    if (!event.propagationStopped) {
      await event.target?.dispatchLocalEvent?.(type, event);
    }
  }
}

function createEvent(type, target, { button = 0, key = undefined, detail = 1 } = {}) {
  return {
    type,
    target,
    button,
    key,
    detail,
    defaultPrevented: false,
    propagationStopped: false,
    immediatePropagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    stopImmediatePropagation() {
      this.immediatePropagationStopped = true;
      this.propagationStopped = true;
    }
  };
}

describe("SelectionController", () => {
  beforeEach(() => {
    originalDocument = globalThis.document;
    originalHTMLElement = globalThis.HTMLElement;
    originalFromUuid = globalThis.fromUuid;

    installFoundryStubs({
      isGM: true
    });

    globalThis.HTMLElement = TestHTMLElement;
  });

  afterEach(() => {
    clearFoundryStubs();

    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }

    if (originalHTMLElement === undefined) {
      delete globalThis.HTMLElement;
    } else {
      globalThis.HTMLElement = originalHTMLElement;
    }

    if (originalFromUuid === undefined) {
      delete globalThis.fromUuid;
    } else {
      globalThis.fromUuid = originalFromUuid;
    }
  });

  test("swallows the follow-up click after selecting an item", async () => {
    const item = {
      documentName: "Item",
      uuid: "Actor.actor-1.Item.host-1",
      name: "Socketed Sword"
    };

    const fakeDocument = new FakeDocument();
    const target = new FakeElement({
      dataset: {
        uuid: item.uuid
      }
    });
    target.ownerDocument = fakeDocument;

    let clickCount = 0;
    target.addClickHandler(() => {
      clickCount += 1;
    });

    globalThis.document = fakeDocument;
    globalThis.fromUuid = async (uuid) => (uuid === item.uuid ? item : null);

    const { SelectionController } = await import("../scripts/core/api/SelectionController.js");

    const selectionPromise = SelectionController.selectItem({
      notifications: false
    });

    await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", target));
    const selection = await selectionPromise;
    assert.strictEqual(selection, item);

    await fakeDocument.dispatch("mouseup", createEvent("mouseup", target));
    await fakeDocument.dispatch("click", createEvent("click", target));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(clickCount, 0);
  });

  describe("only the selecting gesture's click is swallowed; the user's next click goes through", () => {
    const item = { documentName: "Item", uuid: "Actor.actor-1.Item.host-1", name: "Socketed Sword" };
    const other = { documentName: "Item", uuid: "Actor.actor-1.Item.host-2", name: "Second Sword" };
    let fakeDocument;
    let first;
    let second;
    let dialog;
    let clicks;
    const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
    // A real later click: press, release and click on the second weapon.
    const clickSecond = async () => {
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", second));
      await fakeDocument.dispatch("pointerup", createEvent("pointerup", second));
      await fakeDocument.dispatch("click", createEvent("click", second));
    };

    beforeEach(() => {
      fakeDocument = new FakeDocument();
      first = new FakeElement({ dataset: { uuid: item.uuid } });
      second = new FakeElement({ dataset: { uuid: other.uuid } });
      dialog = new FakeElement({ dataset: {} });
      for (const element of [first, second, dialog]) element.ownerDocument = fakeDocument;
      clicks = [];
      first.addClickHandler(() => clicks.push("first"));
      second.addClickHandler(() => clicks.push("second"));
      globalThis.document = fakeDocument;
      globalThis.fromUuid = async (uuid) => [item, other].find((entry) => entry.uuid === uuid) ?? null;
    });

    test("the selection ends on the press, a dialog takes the release: the next real click reaches the sheet", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      assert.strictEqual(await selection, item);
      // The activity's confirmation opens; the release lands on it, with no click on the weapon.
      await fakeDocument.dispatch("pointerup", createEvent("pointerup", dialog));
      await tick();

      await clickSecond();
      assert.deepEqual(clicks, ["second"]);
    });

    test("held longer than any timer and released on the same item: that click is swallowed", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await selection;
      // The same gesture's mousedown, then the button held (as with a Recharge that ends without a dialog).
      await fakeDocument.dispatch("mousedown", createEvent("mousedown", first));
      await tick(600);
      await fakeDocument.dispatch("pointerup", createEvent("pointerup", first));
      await fakeDocument.dispatch("click", createEvent("click", first));
      assert.deepEqual(clicks, []);
    });

    test("a release never seen: a new press on the same item ends the swallow, and its click goes through", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await selection;
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await fakeDocument.dispatch("pointerup", createEvent("pointerup", first));
      await fakeDocument.dispatch("click", createEvent("click", first));
      assert.deepEqual(clicks, ["first"]);
    });

    test("a quick click on another item right after the selection goes through, even before the swallow ends", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await selection;
      // No release of the selecting press was seen; the user clicks the second weapon at once.
      await clickSecond();
      assert.deepEqual(clicks, ["second"]);
    });

    test("a release never seen: an item activated from the keyboard (Enter/Space) still reacts", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await selection;
      // The keyboard's click: no pointer events, detail 0.
      await fakeDocument.dispatch("click", createEvent("click", first, { detail: 0 }));
      assert.deepEqual(clicks, ["first"]);
    });

    test("touch without Pointer Events: a cancelled touch, then a tap on another item reacts, and no listener stays", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("touchstart", createEvent("touchstart", first));
      await selection;
      await fakeDocument.dispatch("touchcancel", createEvent("touchcancel", first));
      await fakeDocument.dispatch("touchstart", createEvent("touchstart", second));
      await fakeDocument.dispatch("touchend", createEvent("touchend", second));
      await fakeDocument.dispatch("click", createEvent("click", second));
      assert.deepEqual(clicks, ["second"]);
      await tick();
      assert.equal(fakeDocument.listenerCount(), 0);
    });

    test("touch without Pointer Events: the tap's own compatibility mousedown does not end the swallow", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("touchstart", createEvent("touchstart", first));
      await selection;
      await fakeDocument.dispatch("mousedown", createEvent("mousedown", first));
      await fakeDocument.dispatch("click", createEvent("click", first));
      assert.deepEqual(clicks, []);
    });

    test("the window losing focus ends the swallow", async () => {
      fakeDocument.defaultView = new EventTarget();
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await selection;
      fakeDocument.defaultView.dispatchEvent(new Event("blur"));
      await fakeDocument.dispatch("click", createEvent("click", first));
      assert.deepEqual(clicks, ["first"]);
      assert.equal(fakeDocument.listenerCount(), 0);
    });

    test("released before the lookup ended: a new gesture right after the selection, before any timer, reacts", async () => {
      let found;
      globalThis.fromUuid = (uuid) => new Promise((resolve) => { found = () => resolve(uuid === item.uuid ? item : null); });
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      const pressed = fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await tick();
      await fakeDocument.dispatch("pointerup", createEvent("pointerup", first));
      await fakeDocument.dispatch("click", createEvent("click", first));
      found();
      await pressed;
      await selection;
      // No tick: the 0 ms end has not run yet.
      await clickSecond();
      assert.deepEqual(clicks, ["second"]);
    });

    test("released before the async lookup ended: its own click is swallowed, the next one goes through", async () => {
      let found;
      globalThis.fromUuid = (uuid) => new Promise((resolve) => { found = () => resolve(uuid === item.uuid ? item : null); });
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem({ notifications: false });
      const pressed = fakeDocument.dispatch("pointerdown", createEvent("pointerdown", first));
      await tick();
      // The gesture ends while the item is still being looked up.
      await fakeDocument.dispatch("pointerup", createEvent("pointerup", first));
      await fakeDocument.dispatch("click", createEvent("click", first));
      found();
      await pressed;
      assert.strictEqual(await selection, item);
      assert.deepEqual(clicks, []);
      await tick();

      await clickSecond();
      assert.deepEqual(clicks, ["second"]);
    });
  });

  describe("the selection prompt leaves the screen when the selection ends", () => {
    let shown;
    let removed;
    let target;
    let fakeDocument;
    const item = { documentName: "Item", uuid: "Actor.actor-1.Item.host-1", name: "Socketed Sword" };

    beforeEach(() => {
      shown = [];
      removed = [];
      // As Foundry v13/v14: info() returns the notification, remove() takes it.
      ui.notifications.info = (message) => {
        const notice = { id: shown.length + 1, message };
        shown.push(notice);
        return notice;
      };
      ui.notifications.remove = (notice) => removed.push(notice);
      fakeDocument = new FakeDocument();
      target = new FakeElement({ dataset: { uuid: item.uuid } });
      target.ownerDocument = fakeDocument;
      globalThis.document = fakeDocument;
    });

    test("an item clicked", async () => {
      globalThis.fromUuid = async (uuid) => (uuid === item.uuid ? item : null);
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem();
      assert.equal(shown.length, 1);
      assert.deepEqual(removed, []);

      await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", target));
      assert.strictEqual(await selection, item);
      assert.deepEqual(removed, shown);
    });

    test("Esc cancels", async () => {
      const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
      const selection = SelectionController.selectItem();
      await fakeDocument.dispatch("keydown", createEvent("keydown", target, { key: "Escape" }));
      assert.equal(await selection, null);
      assert.deepEqual(removed, shown);
    });

    test("an error reading the clicked element ends the selection", async () => {
      // A lookup that fails returns nothing (the selection waits for another click); an error thrown is the end.
      const broken = new FakeElement({ dataset: { uuid: item.uuid } });
      broken.ownerDocument = fakeDocument;
      broken.closest = () => { throw new Error("detached element"); };
      const errors = [];
      const consoleError = console.error;
      console.error = (...args) => errors.push(args);
      try {
        const { SelectionController } = await import("../scripts/core/api/SelectionController.js");
        const selection = SelectionController.selectItem();
        await fakeDocument.dispatch("pointerdown", createEvent("pointerdown", broken));
        assert.equal(await selection, null);
      } finally {
        console.error = consoleError;
      }
      assert.deepEqual(removed, shown);
      assert.equal(errors.length, 1);
    });
  });
});
