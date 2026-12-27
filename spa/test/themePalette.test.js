// The approved neutral palettes (#1661): the exact values, the names older
// rules still read, and the contrast every text and status colour keeps on the
// grounds it is drawn on. Both themes are held to the same list.

import { describe, expect, it } from "vitest";
import { contrast, themeTokens } from "./themeTokens.js";

const APPROVED = {
  light: {
    "--app": "#f4f4f4", "--inbox": "#fafafa", "--chat": "#ffffff", "--raised": "#ffffff",
    "--input": "#f5f5f5", "--line": "#dedede", "--hover": "#ededed", "--text": "#202020",
    "--secondary": "#606060", "--accent": "#00684f", "--mint": "#5affc2", "--on-mint": "#131313",
    "--selected": "#e0f8ee", "--selected-border": "#94d7bc", "--selected-text": "#005940",
  },
  dark: {
    "--app": "#131313", "--inbox": "#191919", "--chat": "#1c1c1c", "--raised": "#232323",
    "--input": "#242424", "--line": "#313131", "--hover": "#2a2a2a", "--text": "#f0f0f0",
    "--secondary": "#a1a1a1", "--accent": "#5affc2", "--mint": "#5affc2", "--on-mint": "#131313",
    "--selected": "#20362e", "--selected-border": "#345044", "--selected-text": "#8affd4",
  },
};

// The names existing rules read, and the approved token each one now means.
const LEGACY = {
  "--bg": "--app", "--panel": "--chat", "--shell-chrome": "--app", "--shell-chrome-dim": "--secondary",
  "--ink": "--text", "--ink2": "--secondary", "--row-hover": "--hover",
  "--accent-fill": "--mint", "--accent-ink": "--on-mint", "--accent-soft": "--selected",
};

// Surfaces, text and lines carry no hue at all: red, green and blue are equal.
const NEUTRAL = [
  "--app", "--inbox", "--chat", "--raised", "--input", "--line", "--hover", "--text", "--secondary",
  "--bg", "--panel", "--panel2", "--shell-chrome", "--shell-chrome-dim", "--ink", "--ink2", "--dim",
  "--line2", "--line3", "--row-hover", "--code-bg", "--hunk-bg", "--pop-bg", "--pop-ink",
  "--term-bg", "--term-fg",
];

const GROUNDS = ["--app", "--inbox", "--chat", "--raised", "--input", "--hover"];
const STATUS = ["--green", "--red", "--amber", "--violet"];

const tokens = themeTokens();
const themes = ["light", "dark"];

describe("approved palette", () => {
  it.each(themes)("defines every approved token with its approved value in %s", (theme) => {
    for (const [name, value] of Object.entries(APPROVED[theme])) expect(tokens[theme][name], name).toBe(value);
  });

  it.each(themes)("resolves the names existing rules read to the approved palette in %s", (theme) => {
    for (const [legacy, approved] of Object.entries(LEGACY))
      expect(tokens[theme][legacy], legacy).toBe(APPROVED[theme][approved]);
  });

  it.each(themes)("keeps every surface, text and line token a true grey in %s", (theme) => {
    for (const name of NEUTRAL) {
      const value = tokens[theme][name];
      expect(value, name).toMatch(/^#[0-9a-f]{6}$/);
      const [red, green, blue] = value.slice(1).match(/../g);
      expect(red === green && green === blue, `${name} ${value}`).toBe(true);
    }
  });

  it.each(themes)("draws scrims and shadows in black, not a tinted ink, in %s", (theme) => {
    for (const name of ["--scrim", "--shadow", "--shadow-soft"])
      expect(tokens[theme][name], name).toMatch(/^rgba\(0,0,0,\.\d+\)$/);
  });
});

describe("palette contrast", () => {
  const ratio = (theme, foreground, background) => contrast(tokens[theme][foreground], tokens[theme][background]);

  it.each(themes)("keeps text, second-line text and dim text at AA on every ground in %s", (theme) => {
    for (const ground of [...GROUNDS, "--panel2", "--selected"])
      for (const ink of ["--text", "--secondary", "--dim"])
        expect(ratio(theme, ink, ground), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(themes)("keeps mint readable as a foreground and under dark ink as a fill in %s", (theme) => {
    for (const ground of [...GROUNDS, "--panel2", "--selected"])
      expect(ratio(theme, "--accent", ground), `--accent on ${ground}`).toBeGreaterThanOrEqual(4.5);
    expect(ratio(theme, "--on-mint", "--mint")).toBeGreaterThanOrEqual(7);
    expect(ratio(theme, "--selected-text", "--selected")).toBeGreaterThanOrEqual(7);
  });

  it.each(themes)("keeps update ink at AA and the fill distinct even in greyscale in %s", (theme) => {
    expect(tokens[theme]["--update"]).toMatch(/^#[0-9a-f]{6}$/);
    expect(ratio(theme, "--on-update", "--update")).toBeGreaterThanOrEqual(4.5);
    for (const fill of ["--mint", "--ask"])
      expect(ratio(theme, "--update", fill), fill).toBeGreaterThanOrEqual(1.5);
  });

  it.each(themes)("keeps status colours at AA on the grounds they are read on in %s", (theme) => {
    for (const ground of ["--app", "--inbox", "--chat", "--raised", "--input", "--code-bg"])
      for (const status of STATUS)
        expect(ratio(theme, status, ground), `${status} on ${ground}`).toBeGreaterThanOrEqual(4.5);
  });

  it.each(themes)("keeps warning, error, success and diff colours distinct from each other and from mint in %s", (theme) => {
    const distinct = ["--accent", "--green", "--red", "--amber", "--violet", "--add-ink", "--del-ink"]
      .map((name) => tokens[theme][name]);
    expect(new Set(distinct).size).toBe(distinct.length);
    expect(ratio(theme, "--add-ink", "--green-bg")).toBeGreaterThanOrEqual(4.5);
    expect(ratio(theme, "--del-ink", "--red-bg")).toBeGreaterThanOrEqual(4.5);
  });

  it.each(themes)("keeps ink readable on the inverted popover and the terminal in %s", (theme) => {
    expect(ratio(theme, "--pop-ink", "--pop-bg")).toBeGreaterThanOrEqual(7);
    expect(ratio(theme, "--pop-warn", "--pop-bg")).toBeGreaterThanOrEqual(4.5);
    expect(ratio(theme, "--term-fg", "--term-bg")).toBeGreaterThanOrEqual(7);
  });
});
