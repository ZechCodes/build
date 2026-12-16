// @vitest-environment jsdom
// The first frame and the browser's own chrome are painted before the bundle
// loads, from colours that are written down four times: the pre-paint script,
// the document's theme-color metas, the install manifest and theme.js. All of
// them have to be the page ground of the theme on screen, or the reader watches
// one colour turn into another.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_KEY, applyTheme, installTheme, terminalTheme } from "../src/core/theme.js";
import { spaFile, themeTokens } from "./themeTokens.js";

const tokens = themeTokens();
const ground = { light: tokens.light["--app"], dark: tokens.dark["--app"] };
const METAS = `
  <meta name="theme-color" content="#abcdef" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#abcdef" media="(prefers-color-scheme: dark)" />`;

const painted = () => ({
  theme: document.documentElement.getAttribute("data-theme"),
  chrome: [...document.querySelectorAll('meta[name="theme-color"]')].map((meta) => meta.content.toLowerCase()),
});

const systemMedia = (matches) => {
  const listeners = new Set();
  return {
    matches,
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    flip(next) {
      this.matches = next;
      listeners.forEach((listener) => listener({ matches: next }));
    },
  };
};

async function boot({ preference, osDark }) {
  localStorage.clear();
  if (preference) localStorage.setItem(THEME_KEY, preference);
  window.matchMedia = () => ({ matches: osDark });
  vi.resetModules();
  await import("../public/theme-boot.js");
  return painted();
}

beforeEach(() => {
  document.documentElement.removeAttribute("data-theme");
  document.head.innerHTML = METAS;
});

describe("first paint", () => {
  it.each([
    ["dark", false, "dark"],
    ["light", true, "light"],
    ["system", true, "dark"],
    ["system", false, "light"],
    [null, true, "dark"],
    [null, false, "light"],
  ])("paints a stored %s preference with the OS dark=%s as %s", async (preference, osDark, theme) => {
    expect(await boot({ preference, osDark })).toEqual({ theme, chrome: [ground[theme], ground[theme]] });
  });

  it.each(["light", "dark"])("hands the %s frame to theme.js without a change of colour", async (theme) => {
    const before = await boot({ preference: theme, osDark: theme !== "dark" });
    applyTheme(theme, document);
    expect(painted()).toEqual(before);
  });

  it("starts the document on each theme's page ground before any script runs", () => {
    const index = spaFile("index.html");
    const metas = index.matchAll(/<meta name="theme-color" content="([^"]+)" media="\(prefers-color-scheme: (light|dark)\)"/g);
    const chrome = Object.fromEntries([...metas].map(([, colour, scheme]) => [scheme, colour.toLowerCase()]));
    expect(chrome).toEqual(ground);
  });

  it("builds a terminal in the stylesheet's own colours before the stylesheet can be read", () => {
    for (const theme of ["light", "dark"])
      expect(terminalTheme(document)).toEqual({ background: tokens[theme]["--term-bg"], foreground: tokens[theme]["--term-fg"] });
  });

  it("installs with the light page ground as its splash and chrome colour", () => {
    const manifest = JSON.parse(spaFile("public/manifest.webmanifest"));
    expect(manifest.background_color.toLowerCase()).toBe(ground.light);
    expect(manifest.theme_color.toLowerCase()).toBe(ground.light);
  });
});

describe("following the OS", () => {
  it("repaints the page ground and the browser chrome each time the OS flips", () => {
    const media = systemMedia(false);
    localStorage.clear();
    const dispose = installTheme({ doc: document, storage: localStorage, media });
    expect(painted()).toEqual({ theme: "light", chrome: [ground.light, ground.light] });
    media.flip(true);
    expect(painted()).toEqual({ theme: "dark", chrome: [ground.dark, ground.dark] });
    media.flip(false);
    expect(painted()).toEqual({ theme: "light", chrome: [ground.light, ground.light] });
    dispose();
    media.flip(true);
    expect(painted().theme).toBe("light");
  });

  it("gives identity badges ink that reads on all twelve hues in both themes", () => {
    for (const theme of ["light", "dark"]) {
      applyTheme(theme, document);
      const style = document.documentElement.style;
      expect(style.getPropertyValue("--badge-ink").toLowerCase()).toBe(theme === "dark" ? tokens.dark["--on-mint"] : "#ffffff");
      expect(new Set(Array.from({ length: 12 }, (_, index) => style.getPropertyValue(`--badge-${index + 1}`))).size).toBe(12);
    }
  });
});
