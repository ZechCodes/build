import { afterAll, beforeAll, expect, it } from "vitest";
import { loadBrowserModules, openLayoutSession } from "./layoutHarness.mjs";
import { hoverNavigationControl, mountNavigationBreadcrumbs, navigationAppShim, navigationControlAppearance, navigationFixtureModules, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";

let session;
const splitModules = { split: "src/core/splitButton.js" };
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim], moduleGroups: [navigationFixtureModules(), navigationFixtureModules(true), splitModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

for (const width of [390, 1280]) for (const theme of ["light", "dark"]) {
  it(`toolbar hover changes only ink and preserves keyboard focus ${width}px ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      for (const kind of ["workspace", "projectTask", "branch"]) {
        await mountNavigationBreadcrumbs(page, basePath, { theme, kind });
        if (kind === "branch") {
          await page.evaluate(() => { window.__navigationHoverModules = window.__layoutModules; });
          await loadBrowserModules(page, splitModules, basePath);
          await page.evaluate(() => {
            const { split } = window.__layoutModules;
            window.__layoutModules = window.__navigationHoverModules;
            split.mountSplitButton(document.querySelector("#tb-verb"), {
              options: [{ id: "done", label: "Done" }, { id: "keep", label: "Keep branch" }], variant: "mini", run() {},
            });
          });
        }
        const controls = page.locator('.toolbar button:not(:disabled), .toolbar a[href]');
        for (let index = 0; index < await controls.count(); index++) {
          const control = controls.nth(index);
          await page.mouse.move(0, 0);
          const before = await navigationControlAppearance(control);
          await hoverNavigationControl(page, control);
          const hovered = await navigationControlAppearance(control);
          expect(hovered.colour).toBe(hovered.accent);
          expect(hovered.background).toBe("rgba(0, 0, 0, 0)");
          expect(hovered.background).toBe(before.background);
          expect(hovered.shadow).toBe("none");
          expect(hovered.icons.every((colour) => colour === hovered.accent)).toBe(true);
          expect(hovered.bounds).toEqual(before.bounds);
          await page.mouse.move(0, 0);
          await page.keyboard.press("Tab");
          await control.focus();
          const focused = await navigationControlAppearance(control);
          expect(focused.focusVisible).toBe(true);
          expect(focused.outline).toBe("solid");
          expect(focused.outlineWidth).toBeGreaterThanOrEqual(2);
          expect(focused.outlineColour).toBe(focused.accent);
          expect(focused.background).toBe("rgba(0, 0, 0, 0)");
          expect(focused.bounds).toEqual(before.bounds);
        }
      }
    }, { width, height: 844 });
  }, 45_000);
}

it("keeps the panel search reachable on a phone and returns focus after dismissal", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { inboxHeader: true });
    const search = await showPanelSearch(page);
    expect(await search.locator("svg.lucide-search").count()).toBe(1);
    expect(await search.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    await search.tap();
    await page.locator(".global-search-input").waitFor();
    expect(await search.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Escape");
    expect(await search.evaluate((element) => document.activeElement === element)).toBe(true);
    expect(await page.locator("body.panel-open").count()).toBe(1);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
