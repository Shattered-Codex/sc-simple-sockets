import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, test } from "node:test";

import { Constants } from "../scripts/core/Constants.js";
import { CommunityLinks } from "../scripts/core/settings/CommunityLinks.js";
import { clearFoundryStubs, flattenObject, installFoundryStubs } from "./support/foundryStubs.js";

const readLang = (code) =>
  flattenObject(JSON.parse(readFileSync(new URL(`../lang/${code}.json`, import.meta.url), "utf8")));

/**
 * Just enough DOM for `inject`: element creation, attributes, appending, and
 * class lookups. jsdom is not installed in every checkout.
 */
class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.className = "";
    this.textContent = "";
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }

  matches(selector) {
    const match = /^\[data-category="(.+)"\]$/.exec(selector);
    return Boolean(match && this.attributes["data-category"] === match[1]);
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (element) => {
      for (const child of element.children) {
        if (child.matches(selector) || (selector.startsWith(".") && child.className.split(" ").includes(selector.slice(1)))) {
          found.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function buildSettingsRoot() {
  const root = new FakeElement("form");
  const own = new FakeElement("section");
  own.setAttribute("data-category", Constants.MODULE_ID);
  const other = new FakeElement("section");
  other.setAttribute("data-category", "some-other-module");
  root.append(other, own);
  return { root, own, other };
}

describe("CommunityLinks", () => {
  beforeEach(() => {
    installFoundryStubs();
  });

  afterEach(() => {
    clearFoundryStubs();
    delete globalThis.window;
    delete globalThis.document;
  });

  test("the strip renders wiki, Patreon, and Discord, in that order", () => {
    assert.deepEqual(CommunityLinks.links().map((link) => link.id), ["wiki", "patreon", "discord"]);
  });

  test("every link points at the module's declared URL over https", () => {
    const urls = Object.fromEntries(CommunityLinks.links().map((link) => [link.id, link.url]));

    assert.equal(urls.wiki, Constants.MODULE_WIKI_URL);
    assert.equal(urls.patreon, Constants.PATREON_URL);
    assert.equal(urls.discord, Constants.DISCORD_URL);
    for (const [id, url] of Object.entries(urls)) {
      assert.match(url, /^https:\/\//, `${id} is not an https URL`);
    }
  });

  test("every link carries an icon and a resolvable label", () => {
    for (const link of CommunityLinks.links()) {
      assert.match(link.icon, /^fa[sb] fa-/, `${link.id} has no Font Awesome icon`);
      assert.ok(link.label.length > 0, `${link.id} has no label`);
      assert.ok(link.tooltip.length > 0, `${link.id} has no tooltip`);
    }
  });

  test("opening an outbound link returns its URL and hands it to the browser once", () => {
    const opened = [];
    globalThis.window = { open: (...args) => opened.push(args) };

    assert.equal(CommunityLinks.open("discord"), Constants.DISCORD_URL);
    assert.equal(opened.length, 1);
    assert.deepEqual(opened[0], [Constants.DISCORD_URL, "_blank", "noopener"]);
  });

  test("the Patreon entry goes straight to the campaign page", () => {
    const opened = [];
    globalThis.window = { open: (...args) => opened.push(args) };

    assert.equal(CommunityLinks.open("patreon"), Constants.PATREON_URL);
    assert.deepEqual(opened, [[Constants.PATREON_URL, "_blank", "noopener"]]);
  });

  test("an unknown link id opens nothing instead of throwing", () => {
    const opened = [];
    globalThis.window = { open: (...args) => opened.push(args) };

    assert.equal(CommunityLinks.open("myspace"), null);
    assert.equal(opened.length, 0);
  });

  test("injecting without a settings root is a no-op", () => {
    assert.equal(CommunityLinks.inject(null), null);
    assert.equal(CommunityLinks.inject(undefined), null);
    assert.equal(CommunityLinks.inject({}), null);
  });

  test("a two-line note follows the strip: Patreon and the wiki, then Discord for feedback", () => {
    // Untranslated keys fall back to the English text.
    const [patreon, discord] = CommunityLinks.noteLines();
    assert.match(patreon, /^Enjoying this module\?.*Patreon.*wiki\.$/);
    assert.match(discord, /^Have a suggestion or found a bug\?.*Discord channel\.$/);
  });

  test("every footer string is translated in English and Brazilian Portuguese", () => {
    const keys = [
      ...CommunityLinks.definitions().flatMap((link) => [link.labelKey, link.hintKey]),
      "SCSockets.Settings.CommunityLinks.Aria",
      "SCSockets.Settings.CommunityLinks.NotePatreon",
      "SCSockets.Settings.CommunityLinks.NoteDiscord"
    ];
    for (const code of ["en", "pt-BR"]) {
      const lang = readLang(code);
      for (const key of keys) {
        assert.ok(typeof lang[key] === "string" && lang[key].length > 0, `${code} is missing ${key}`);
      }
    }
  });

  test("the footer is injected once into this module's section only: divider strip, then the note", () => {
    globalThis.document = { createElement: (tag) => new FakeElement(tag) };
    const { root, own, other } = buildSettingsRoot();

    const strip = CommunityLinks.inject(root);
    assert.ok(strip);
    assert.equal(CommunityLinks.inject(root), null, "a second render must not add another footer");

    assert.equal(other.children.length, 0);
    assert.deepEqual(own.children.map((child) => child.className), [
      "sc-sockets-community-links",
      "sc-sockets-community-note"
    ]);
    assert.deepEqual(strip.children.map((button) => button.dataset.scSocketsLink), ["wiki", "patreon", "discord"]);
    assert.deepEqual(strip.children.map((button) => button.children[0].className), [
      "fas fa-hat-wizard",
      "fas fa-heart",
      "fab fa-discord"
    ]);
    assert.ok(strip.children.every((button) => button.type === "button"), "buttons must not submit the form");
    assert.equal(own.children[1].children.length, 2);
  });

  test("clicking a footer button opens its link without letting the click reach the settings form", () => {
    globalThis.document = { createElement: (tag) => new FakeElement(tag) };
    const opened = [];
    globalThis.window = { open: (...args) => opened.push(args) };
    const { root } = buildSettingsRoot();
    const strip = CommunityLinks.inject(root);

    const calls = [];
    strip.children[0].listeners.click({
      preventDefault: () => calls.push("preventDefault"),
      stopPropagation: () => calls.push("stopPropagation")
    });

    assert.deepEqual(calls.sort(), ["preventDefault", "stopPropagation"]);
    assert.deepEqual(opened, [[Constants.MODULE_WIKI_URL, "_blank", "noopener"]]);
  });
});
