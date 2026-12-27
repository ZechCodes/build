import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { savedLayoutModules, standSavedLayout } from "./hostedChatShell.mjs";

// The toolbar's inbox button stands on the page only where the side panel
// floats (#1667): the Workspace layout, restored here as the saved preference
// so it holds at every width. The agent strip's own grid column is gone.

const shellMarkup = readFileSync(resolve("index.html"), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1]
  .replace('<div id="toolbar"></div>', `<div id="toolbar"><div class="toolbar">
    <button class="tb-sel tb-project" type="button"><span class="tb-name">Build</span></button>
    <button class="tb-sel" type="button">Tasks</button></div></div>`);

const settleLayout = (page) => page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

async function mountCollapsedShell(page, basePath) {
  await mountLayout(page, shellMarkup, { basePath });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await loadBrowserModules(page, { directory: "src/core/directoryRail.js", ...savedLayoutModules }, basePath);
  await page.evaluate(standSavedLayout, { preferred: "workspace" });
  await page.evaluate(() => {
    const { paintDirectoryRail, PROJECT_TABS } = window.__layoutModules.directory;
    paintDirectoryRail(document.querySelector("#dir-rail"), {
      tabs: PROJECT_TABS, active: "tasks", onSelect: () => {}, sidebar: false,
    });
  });
  await settleLayout(page);
  expect(await page.evaluate(() => ({ layout: document.body.dataset.layout, open: document.body.classList.contains("panel-open") })))
    .toEqual({ layout: "workspace", open: false });
}

const geometry = (page) => page.evaluate(() => {
  const box = (selector) => {
    const { x, width, right } = document.querySelector(selector).getBoundingClientRect();
    return { x, width, right, center: x + width / 2 };
  };
  return {
    toggle: box("#inbox-open svg"), slotCenter: box("#view-head").x + parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inbox-open-slot")) / 2,
    button: box("#inbox-open"), badge: box(".inbox-open-count"),
    toolbar: box(".toolbar"), project: box(".tb-project"),
    toolbarPadding: getComputedStyle(document.querySelector(".toolbar")).paddingLeft,
  };
});

function expectAligned({ toggle, slotCenter, button, toolbarPadding, project, toolbar }, clearance = 48, inset = 0) {
  expect(toggle.width).toBeGreaterThan(0);
  expect(Math.abs(toggle.center - slotCenter - inset)).toBeLessThanOrEqual(1);
  expect(toolbarPadding).toBe(`${clearance}px`);
  expect(project.x - toolbar.x).toBe(clearance);
  expect(project.x).toBeGreaterThan(button.right);
}

// Both grid arrangements, and both sides of the docking breakpoint.
for (const width of [1280, 901, 900, 761, 760, 390]) {
  it(`aligns the Workspace layout's inbox toggle with the header's first cell at ${width}px`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountCollapsedShell(page, basePath);
      const beforeBadge = await geometry(page);
      expect(beforeBadge.badge.width).toBe(0);
      await captureLayout(page, `inbox-toggle-collapsed-${width}.png`);
      expectAligned(beforeBadge);

      await page.evaluate(() => {
        document.querySelector("#inbox-open").classList.add("has-attention");
        document.querySelector(".inbox-open-count").textContent = "99+";
      });
      await settleLayout(page);
      const afterBadge = await geometry(page);
      expectAligned(afterBadge);
      expect(afterBadge.project).toEqual(beforeBadge.project);
      expect(afterBadge.badge.right).toBeLessThanOrEqual(afterBadge.project.x);
      expect(await page.locator(".inbox-open-count").isVisible()).toBe(true);
    }, { width, height: 820 });
  });
}

it("keeps the toggle centered when the shared slot and toggle sizes change", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountCollapsedShell(page, basePath);
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--inbox-open-slot", "48px");
      document.documentElement.style.setProperty("--inbox-toggle", "32px");
    });
    await settleLayout(page);
    expectAligned(await geometry(page));
  });
});

it("moves in with the safe area and keeps the toolbar clear of it", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 20 } });
    await mountCollapsedShell(page, basePath);
    expectAligned(await geometry(page), 68, 20);
  }, { width: 390, height: 820 });
});
