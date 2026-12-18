// The approved palettes and the motion tokens as a real browser computes them:
// the unit suite reads the stylesheet as text, this proves the cascade (var()
// aliases, the dark overrides, the reduced-motion block) and the theme module
// following the OS while the preference says System.
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { theme: "src/core/theme.js" };
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

const APPROVED = {
  light: {
    "--app": "#f4f4f4", "--inbox": "#fafafa", "--chat": "#ffffff", "--raised": "#ffffff", "--input": "#f5f5f5",
    "--line": "#dedede", "--hover": "#ededed", "--text": "#202020", "--secondary": "#606060", "--accent": "#00684f",
    "--mint": "#5affc2", "--on-mint": "#131313", "--selected": "#e0f8ee", "--selected-border": "#94d7bc",
    "--selected-text": "#005940",
  },
  dark: {
    "--app": "#131313", "--inbox": "#191919", "--chat": "#1c1c1c", "--raised": "#232323", "--input": "#242424",
    "--line": "#313131", "--hover": "#2a2a2a", "--text": "#f0f0f0", "--secondary": "#a1a1a1", "--accent": "#5affc2",
    "--mint": "#5affc2", "--on-mint": "#131313", "--selected": "#20362e", "--selected-border": "#345044",
    "--selected-text": "#8affd4",
  },
};
const LEGACY = {
  "--bg": "--app", "--panel": "--chat", "--shell-chrome": "--app", "--shell-chrome-dim": "--secondary",
  "--ink": "--text", "--ink2": "--secondary", "--row-hover": "--hover", "--accent-fill": "--mint",
  "--accent-soft": "--selected", "--accent-ink": "--on-mint",
};
const SWATCHES = `<main class="theme-probe">
  <button class="btn primary" type="button">Send</button>
  <button class="btn" type="button">Cancel</button>
  ${Object.keys(APPROVED.light).map((name) => `<i data-token="${name}" style="background:var(${name})"></i>`).join("")}
</main>`;
const SWATCH_STYLES = `.theme-probe { display:flex; flex-wrap:wrap; gap:8px; padding:16px; }
  .theme-probe i { width:48px; height:32px; border:1px solid var(--line); border-radius:6px; }`;

const rgb = (hex) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;

/** Each token as the colour the browser paints with it. */
function paintedTokens(names) {
  const probe = document.body.appendChild(document.createElement("i"));
  const painted = Object.fromEntries(names.map((name) => {
    probe.style.background = `var(${name})`;
    return [name, getComputedStyle(probe).backgroundColor];
  }));
  probe.remove();
  return painted;
}

/** A transition written with the tokens, as the browser resolves it. */
function tokenTransition() {
  const probe = document.body.appendChild(document.createElement("i"));
  probe.style.transition = "opacity var(--motion-panel) var(--motion-ease), color var(--motion-fast) var(--motion-ease)";
  const { transitionDuration, transitionTimingFunction } = getComputedStyle(probe);
  probe.remove();
  return { transitionDuration, transitionTimingFunction };
}

function motionDurations() {
  const root = getComputedStyle(document.documentElement);
  return Object.fromEntries(["--motion-fast", "--motion-panel", "--motion-base", "--motion-slow", "--motion-ease"]
    .map((name) => [name, root.getPropertyValue(name).trim()]));
}

async function mountTheme(page, basePath, theme) {
  await mountLayout(page, SWATCHES, { basePath, styles: SWATCH_STYLES });
  await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
}

for (const theme of ["light", "dark"]) {
  it(`paints the approved ${theme} palette, legacy names included`, async () => {
    await withPage(async ({ page, basePath }) => {
      await mountTheme(page, basePath, theme);
      const approved = APPROVED[theme];
      const painted = await page.evaluate(paintedTokens, [...Object.keys(approved), ...Object.keys(LEGACY)]);
      for (const [name, hex] of Object.entries(approved)) expect(painted[name], name).toBe(rgb(hex));
      for (const [legacy, name] of Object.entries(LEGACY)) expect(painted[legacy], legacy).toBe(rgb(approved[name]));

      const surfaces = await page.evaluate(() => {
        const style = (selector) => getComputedStyle(document.querySelector(selector));
        return {
          ground: style("body").backgroundColor,
          ink: style("body").color,
          fill: style(".btn.primary").backgroundColor,
          fillInk: style(".btn.primary").color,
          scheme: style("html").colorScheme,
        };
      });
      expect(surfaces).toEqual({
        ground: rgb(approved["--app"]), ink: rgb(approved["--text"]),
        fill: rgb(approved["--mint"]), fillInk: rgb(approved["--on-mint"]), scheme: theme,
      });
      await captureLayout(page, `theme-palette-${theme}.png`);
    }, { width: 720, height: 240 });
  }, 30_000);
}

it("keeps the motion tokens at 120ms, 190ms and the shared curve in both themes", async () => {
  await withPage(async ({ page, basePath }) => {
    for (const theme of ["light", "dark"]) {
      await mountTheme(page, basePath, theme);
      expect(await page.evaluate(motionDurations), theme).toMatchObject({
        "--motion-fast": "120ms", "--motion-panel": "190ms", "--motion-ease": "cubic-bezier(.2,0,0,1)",
      });
      expect(await page.evaluate(tokenTransition), theme).toEqual({
        transitionDuration: "0.19s, 0.12s",
        transitionTimingFunction: "cubic-bezier(0.2, 0, 0, 1), cubic-bezier(0.2, 0, 0, 1)",
      });
    }
  }, { width: 720, height: 240 });
}, 30_000);

it("zeroes every motion duration under reduced motion, in both themes", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const theme of ["light", "dark"]) {
      await mountTheme(page, basePath, theme);
      expect(await page.evaluate(motionDurations), theme).toEqual({
        "--motion-fast": "0ms", "--motion-panel": "0ms", "--motion-base": "0ms", "--motion-slow": "0ms",
        "--motion-ease": "cubic-bezier(.2,0,0,1)",
      });
    }
  }, { width: 720, height: 240 });
}, 30_000);

it("follows the OS appearance while the preference is System", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await mountLayout(page, `<meta name="theme-color" content="">${SWATCHES}`, { basePath, styles: SWATCH_STYLES });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(() => {
      const memory = new Map();
      const storage = { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
      window.__themeStorage = storage;
      window.__themeDispose = window.__layoutModules.theme.installTheme({ storage });
    });
    const onScreen = () => page.evaluate(() => ({
      theme: document.documentElement.getAttribute("data-theme"),
      ground: getComputedStyle(document.body).backgroundColor,
      chrome: document.querySelector('meta[name="theme-color"]').content,
    }));
    expect(await onScreen()).toEqual({ theme: "dark", ground: rgb("#131313"), chrome: "#131313" });

    await page.emulateMedia({ colorScheme: "light" });
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
    expect(await onScreen()).toEqual({ theme: "light", ground: rgb("#f4f4f4"), chrome: "#f4f4f4" });

    // An explicit choice stops following the OS.
    await page.evaluate(() => {
      const { saveThemePreference, applyStoredTheme } = window.__layoutModules.theme;
      saveThemePreference("light", window.__themeStorage);
      applyStoredTheme({ storage: window.__themeStorage });
    });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await onScreen()).toEqual({ theme: "light", ground: rgb("#f4f4f4"), chrome: "#f4f4f4" });
    await page.evaluate(() => window.__themeDispose());
  }, { width: 720, height: 240 });
}, 30_000);
