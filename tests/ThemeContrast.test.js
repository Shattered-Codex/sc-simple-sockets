import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { ModuleSettings } from "../scripts/core/settings/ModuleSettings.js";

// The UI themes of the module's windows (css/sc-themes.css): every theme passes WCAG AA on the
// colour pairs the module's CSS draws, and SC Verdant stays the release look but for its AA fixes.

const css = (file) => readFileSync(new URL(`../css/${file}`, import.meta.url), "utf8");

const TOKENS = [
  "scheme", "bg", "bg-1", "bg-2", "bg-3", "bg-hover", "border", "border-soft", "border-strong",
  "text", "text-dim", "text-mute", "text-on-acc", "accent", "accent-hover", "accent-dim",
  "danger", "warn", "success", "info"
];

/** @returns {Map<string, {selector: string, tokens: Record<string, string>}>} */
function readThemes() {
  const themes = new Map();
  const source = css("sc-themes.css").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const [, selector, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const id = selector.match(/\[data-sc-sockets-theme="([^"]+)"\]/)?.[1];
    assert.ok(id, `a block without a theme id: ${selector.trim()}`);
    const tokens = {};
    for (const [, name, value] of body.matchAll(/--sct-([a-z0-9-]+):\s*([^;]+);/g)) tokens[name] = value.trim();
    themes.set(id, { selector: selector.trim(), tokens });
  }
  return themes;
}

// WCAG 2.x relative luminance and contrast ratio.
const rgb = (hex) => {
  // Anything but #rrggbb would turn the ratio into NaN, which no "< min" check ever catches.
  assert.match(String(hex), /^#[0-9a-f]{6}$/i, `not a colour: ${hex}`);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
};
const channel = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const luminance = (hex) => { const [r, g, b] = rgb(hex).map(channel); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
// The module's "soft" fills: the colour at #22 alpha over the surface under it.
const soft = (color, ground) => {
  const a = 34 / 255; const [c, g] = [rgb(color), rgb(ground)];
  return "#" + c.map((v, i) => Math.round(v * a + g[i] * (1 - a)).toString(16).padStart(2, "0")).join("");
};

// [what the pair is, foreground, grounds, minimum]: text 4.5:1 (1.4.3), field edges 3:1 (1.4.11).
const PAIRS = [
  ["text", (t) => t.text, (t) => [t.bg, t["bg-1"], t["bg-2"], t["bg-3"], t["bg-hover"]], 4.5],
  ["secondary text, and placeholders on bg-3 fields", (t) => t["text-dim"], (t) => [t.bg, t["bg-1"], t["bg-2"], t["bg-3"], t["bg-hover"]], 4.5],
  ["hints and dialog placeholders", (t) => t["text-mute"], (t) => [t.bg, t["bg-1"], t["bg-2"]], 4.5],
  ["accent text, active tab and chips", (t) => t.accent, (t) => [t.bg, t["bg-1"], t["bg-2"], soft(t.accent, t.bg), soft(t.accent, t["bg-1"])], 4.5],
  ["primary button", (t) => t["text-on-acc"], (t) => [t.accent, t["accent-hover"]], 4.5],
  ["primary button hover (accent-dim)", (t) => t.text, (t) => [t["accent-dim"]], 4.5],
  ["text on a selected row", (t) => t.text, (t) => [soft(t.accent, t.bg), soft(t.accent, t["bg-1"])], 4.5],
  ...["danger", "warn", "success", "info"].map((name) =>
    [name, (t) => t[name], (t) => [t.bg, t["bg-1"], t["bg-2"], soft(t[name], t.bg)], 4.5]),
  // Window titles and header buttons: the theme's own colour on a light theme, Foundry's light-1 otherwise.
  ["window title", (t) => (t["header-text"] === "initial" ? "#f7f3e8" : t["header-text"]), (t) => [t.bg, t["bg-1"], t["bg-2"]], 4.5],
  ["field edge", (t) => t["border-strong"], (t) => [t.bg, t["bg-1"]], 3],
  ["focus ring (accent)", (t) => t.accent, (t) => [t.bg, t["bg-1"], t["bg-3"]], 3]
];

describe("UI themes: tokens and WCAG AA contrast", () => {
  const themes = readThemes();

  test("sc-themes.css holds exactly the 17 SC themes of the setting, each previewable from the settings select", () => {
    assert.deepEqual([...themes.keys()], [...ModuleSettings.UI_THEMES]);
    assert.ok(!themes.has(ModuleSettings.UI_THEME_FOUNDRY), "Foundry default has no tokens: it is no attribute at all");
    for (const [id, { selector }] of themes) {
      assert.ok(selector.includes(`[data-sc-sockets-theme="${id}"]`), `${id}: the <body> attribute`);
      assert.ok(selector.includes(`.sc-config-theme:has(select[name="uiTheme"] option[value="${id}"]:checked)`), `${id}: the preview`);
    }
  });

  test("every theme sets every token, colours as #rrggbb", () => {
    for (const [id, { tokens }] of themes) {
      // The window title: a light theme sets its own colour (Foundry's light-1 is made for its dark header);
      // a dark theme resets it to "initial", so a dark preview never inherits a light theme's title colour.
      assert.deepEqual(Object.keys(tokens).sort(), [...TOKENS, "header-text"].sort(), id);
      if (tokens.scheme === "dark") assert.equal(tokens["header-text"], "initial", `${id}: header-text resets`);
      assert.match(tokens.scheme, /^(dark|light)$/, `${id} scheme`);
      // Only a dark theme's header-text may be "initial" (checked above); every other token is a colour.
      const colours = Object.keys(tokens).filter((n) => n !== "scheme" && !(n === "header-text" && tokens.scheme === "dark"));
      for (const name of colours) assert.match(tokens[name], /^#[0-9a-f]{6}$/, `${id} --sct-${name}`);
    }
  });

  test("each theme's color-scheme matches its ground, so native controls and lists follow it", () => {
    for (const [id, { tokens }] of themes) {
      assert.equal(tokens.scheme, luminance(tokens.bg) > 0.5 ? "light" : "dark", id);
    }
  });

  test("in an SC theme the settings selects draw their options on the theme, whatever Foundry's client theme", () => {
    // Foundry's --color-select-option-bg is near white on its light theme; the option text is the theme's.
    // Gated like the rest of the window, so "Foundry default" keeps Foundry's own lists.
    const gate = ':where(:has(select[name="uiTheme"] option:checked:not([value="foundry"])), body[data-sc-sockets-theme] :not(:has(select[name="uiTheme"])))';
    const source = css("settings-config.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel.includes(".sc-select :is(option, optgroup)"));
    assert.ok(rule, "a rule for the select options");
    assert.equal(rule[1].trim(), `.sc-config-theme${gate} .sc-config .sc-select :is(option, optgroup)`);
    assert.match(rule[2], /background:\s*var\(--sc-bg-2\);/);
    assert.match(rule[2], /color:\s*var\(--sc-text\);/);
    for (const [id, { tokens }] of themes) assert.ok(contrast(tokens.text, tokens["bg-2"]) >= 4.5, `${id}: option text`);
  });

  test("every theme passes WCAG AA on the pairs the module draws", () => {
    const failures = [];
    for (const [id, { tokens }] of themes) {
      for (const [label, fg, grounds, min] of PAIRS) {
        for (const ground of grounds(tokens)) {
          const ratio = contrast(fg(tokens), ground);
          if (ratio < min) failures.push(`${id}: ${label} ${fg(tokens)} on ${ground} = ${ratio.toFixed(2)} < ${min}`);
        }
      }
    }
    assert.deepEqual(failures, []);
  });

  test("the high-contrast themes reach AAA (7:1) for text", () => {
    for (const id of ["hc-dark", "hc-light"]) {
      const t = themes.get(id).tokens;
      for (const ground of [t.bg, t["bg-1"], t["bg-2"], t["bg-3"]]) {
        for (const name of ["text", "text-dim", "text-mute"]) {
          assert.ok(contrast(t[name], ground) >= 7, `${id} ${name} on ${ground}`);
        }
      }
    }
  });

  test("SC Verdant, the default, is the release look: only its AA fixes differ", () => {
    // Release values (2.0.28 settings window, dialogs of this branch), except the four AA fixes:
    // text-mute #6b7480, border-strong #4a5560, danger #e2675c / #c94f4f and info #4a8cd1.
    assert.deepEqual(themes.get("verdant").tokens, {
      scheme: "dark", bg: "#15181a", "bg-1": "#1b1f22", "bg-2": "#232830", "bg-3": "#2c333b", "bg-hover": "#2f3741",
      border: "#2e353d", "border-soft": "#232a32", "border-strong": "#606b76",
      text: "#e6e8ea", "text-dim": "#9aa3ad", "text-mute": "#87909c", "text-on-acc": "#06231a",
      accent: "#1fa971", "accent-hover": "#26c084", "accent-dim": "#14573e",
      danger: "#e26b60", warn: "#d09b3c", success: "#4ab87a", info: "#5893d1",
      // Not a colour: the title keeps Foundry's light-1, as in the release.
      "header-text": "initial"
    });
  });

  test("every theme token a window reads falls back to SC Verdant: without sc-themes.css no window is transparent", () => {
    // A world not relaunched since the module gained sc-themes.css (or a failed load) has no --sct-*
    // at all; the gated rules would then paint nothing (the settings window seen see-through in a preview).
    const verdant = themes.get("verdant").tokens;
    const missing = [];
    for (const file of ["sc-theme.css", "settings-config.css", "socket-slot-config.css"]) {
      const source = css(file).replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, name, fallback] of source.matchAll(/var\(--sct-([a-z0-9-]+)(?:,\s*([^()]+?|var\([^()]*\)))?\)/g)) {
        if (name === "header-text") {
          if (fallback?.trim() !== "var(--color-light-1)") missing.push(`${file}: --sct-header-text falls back to ${fallback}`);
        } else if (fallback?.trim() !== verdant[name]) {
          missing.push(`${file}: --sct-${name} falls back to ${fallback ?? "nothing"}, not Verdant's ${verdant[name]}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });

  test("the settings window's background and header are painted in an SC theme, saved or previewed", () => {
    // The gate covers both scopes: the theme previewed in the window's select, and the saved one on <body>.
    const gate = ':where(:has(select[name="uiTheme"] option:checked:not([value="foundry"])), body[data-sc-sockets-theme] :not(:has(select[name="uiTheme"])))';
    const source = css("settings-config.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim(), body }));
    const rule = (selector) => rules.find((r) => r.sel === selector);
    const tokens = rule(`.sc-config-theme${gate}`);
    assert.ok(tokens, "the SC token block of the window");
    for (const name of ["bg", "bg-1", "bg-2", "border", "text"]) {
      assert.match(tokens.body, new RegExp(`--sc-${name}:\\s*var\\(--sct-${name}, #[0-9a-f]{6}\\)`), `--sc-${name}`);
    }
    assert.match(rule(`.sc-config-theme${gate}.application`)?.body ?? "", /background:\s*var\(--sc-bg\)/, "the window");
    assert.match(rule(`.sc-config-theme${gate}.application .window-header`)?.body ?? "", /background:\s*var\(--sc-bg-2\)/, "its header");
    assert.match(rule(`.sc-config-theme${gate} .window-content`)?.body ?? "", /background:\s*var\(--sc-bg\)/, "its content");
  });

  test("with Foundry default (no attribute) the shared window rules do not apply: each sits behind the theme gate", () => {
    const rules = css("sc-theme.css").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{[^{}]*\}/g);
    const ungated = [];
    for (const [, selector] of rules) {
      const sel = selector.trim();
      const isTokenBlock = /^:is\([^)]*\)\s*$/.test(sel) || sel.includes(".theme-light");
      if (isTokenBlock) continue;
      for (const part of sel.split(/,(?![^(]*\))/)) {
        if (!part.trim().startsWith(":where(body[data-sc-sockets-theme])")) ungated.push(part.trim());
      }
    }
    assert.deepEqual(ungated, []);
  });
});

// "Foundry default": no SC theme, and the module's windows read Foundry's palette (foundry2.css, v13/v14).
// The tokens the module picks there (accent, its hover, the text on it, the level colours used as text)
// must also hold 4.5:1, on Foundry's dark window and on its light parchment, with either client theme.
describe("UI themes: the Foundry default layer", () => {
  const PALETTE = {
    "--color-warm-1": "#ee9b3a", "--color-warm-2": "#c9593f", "--color-warm-3": "#5d142b",
    "--color-cool-5": "#0b0a13", "--color-light-1": "#f7f3e8",
    "--color-level-error": "#ce0707", "--color-level-warning": "#ee9b3a",
    "--color-level-success": "#26b231", "--color-level-info": "#59a1f6"
  };
  const NAMED = { white: "#ffffff", black: "#000000" };
  const CLIENTS = {
    // Foundry's text and window grounds: cool-5 at 90% (over black and over white), and parchment.jpg
    // from its darkest 2% to its lightest 2% (#d3d1c4–#e1dfd3), and its option lists (#f7f3e8).
    dark: { text: "#efe6d8", grounds: ["#0b0a13", "#23222b"] },
    light: { text: "#222222", grounds: ["#d3d1c4", "#e1dfd3", "#f7f3e8"] }
  };
  const mixHex = (a, b, t) => { const [x, y] = [rgb(a), rgb(b)]; return "#" + x.map((v, i) => Math.round(v * t + y[i] * (1 - t)).toString(16).padStart(2, "0")).join(""); };
  /** The value of a Foundry-layer token: var(--color-x), or color-mix(in srgb, var(--color-x) N%, white|black). */
  function evaluate(value) {
    const plain = value.match(/^var\((--color-[a-z0-9-]+)\)$/);
    if (plain) return PALETTE[plain[1]];
    const mixed = value.match(/^color-mix\(in srgb, var\((--color-[a-z0-9-]+)\) ([\d.]+)%, (white|black)\)$/);
    if (mixed) return mixHex(PALETTE[mixed[1]], NAMED[mixed[3]], Number(mixed[2]) / 100);
    return null;
  }
  function layers(file, root, prefix) {
    const source = css(file).replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim(), body }));
    const read = (rule) => Object.fromEntries([...rule.body.matchAll(new RegExp(`${prefix}([a-z0-9-]+):\\s*([^;]+);`, "g"))].map(([, k, v]) => [k, v.trim()]));
    const base = read(rules.find((r) => r.sel === root));
    const light = { ...base, ...read(rules.find((r) => r.sel.includes(".theme-light") && r.sel.includes(root.replace(/^:is\(|\)$/g, "").split(",")[0]))) };
    return { dark: base, light };
  }
  const FILES = [
    ["sc-theme.css", ":is(.sc-sockets-gem-choice-dialog, .sc-sockets-gem-event-step-dialog, .sc-sockets-gem-macro-editor, .sc-sockets-dialog, .sc-sockets-scma-picker)", "--sc-sockets-gc-"],
    ["settings-config.css", ".sc-config-theme", "--sc-"],
    ["socket-slot-config.css", ".socket-slot-config-app", "--slotcfg-"]
  ];

  for (const [file, root, prefix] of FILES) {
    test(`${file}: accent, its hover and the level colours read on Foundry's dark and light windows`, () => {
      const failures = [];
      const check = (label, fg, bg, min = 4.5) => { const r = contrast(fg, bg); if (r < min) failures.push(`${label}: ${fg} on ${bg} = ${r.toFixed(2)}`); };
      for (const [client, tokens] of Object.entries(layers(file, root, prefix))) {
        const { text, grounds } = CLIENTS[client];
        const t = Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, evaluate(v)]).filter(([, v]) => v));
        for (const name of ["accent", "accent-dim", "text-on-acc"]) assert.ok(t[name], `${file} ${client}: ${prefix}${name} is a Foundry colour`);
        check(`${client} primary button`, t["text-on-acc"], t.accent);
        if (t["accent-hover"]) check(`${client} primary hover (accent-hover)`, t["text-on-acc"], t["accent-hover"]);
        check(`${client} primary hover (accent-dim, Foundry's text)`, text, t["accent-dim"]);
        for (const ground of grounds) {
          for (const name of ["accent", "danger", "warn", "success", "info"].filter((n) => t[n])) {
            check(`${client} ${name} text`, t[name], ground);
            check(`${client} ${name} on its soft fill`, t[name], mixHex(t[name], ground, 34 / 255));
          }
        }
      }
      assert.deepEqual(failures, [], file);
    });
  }
});
