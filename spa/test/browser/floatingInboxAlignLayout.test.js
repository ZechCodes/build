import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { savedLayoutModules, standSavedLayout } from "./hostedChatShell.mjs";

// Where the side panel floats (#1667): a card hung under the toolbar's inbox
// button, sharing the button's clearance from the frame, the safe area and a
// standing directory rail. The card took the place of the inbox popover and
// its hover peek; it points at nothing, so the caret those drew is gone.

const shellMarkup = readFileSync(resolve("index.html"), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];

let session;
beforeAll(async () => { session = await openLayoutSession(); });
afterAll(async () => { await session?.close(); });

const layouts = [
  { width: 390, directory: false },
  { width: 1280, directory: true },
  { width: 390, directory: true },
  { width: 1280, directory: false },
];

async function mountFloatingInbox(page, basePath, { directory, inset }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: inset } });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, shellMarkup, { basePath });
  await loadBrowserModules(page, { directory: "src/core/directoryRail.js", ...savedLayoutModules }, basePath);
  if (directory) {
    await page.evaluate(() => {
      const { paintDirectoryRail, PROJECT_TABS } = window.__layoutModules.directory;
      paintDirectoryRail(document.querySelector("#dir-rail"), {
        tabs: PROJECT_TABS, active: "tasks", onSelect: () => {}, sidebar: false,
      });
    });
  }
  await page.evaluate(standSavedLayout, { preferred: "workspace", open: true });
  await settle(page);
  await expect(page.locator("#inbox-rail").isVisible()).resolves.toBe(true);
}

const settle = (page) => page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

const geometry = (page) => page.evaluate(() => {
  const card = document.querySelector("#side-panel").getBoundingClientRect();
  const toggle = document.querySelector("#inbox-open").getBoundingClientRect();
  const controls = document.querySelector("#global-controls").getBoundingClientRect();
  return {
    layout: document.body.dataset.layout, open: document.body.classList.contains("panel-open"),
    moving: document.querySelector("#side-panel").getAnimations().length,
    toggle: toggle.left + toggle.width / 2, toggleBottom: toggle.bottom,
    controlsLeft: controls.left, controlsBottom: controls.bottom,
    card: { left: card.left, top: card.top, width: card.width, height: card.height },
  };
});

async function expectCardHung(page, label) {
  const measured = await geometry(page);
  expect(measured, label).toMatchObject({ layout: "workspace", open: true, moving: 0 });
  // Under the opener and the toolbar's row (the controls span its height),
  // never over them.
  expect.soft(measured.card.top, `${label}, below the opener`).toBeGreaterThanOrEqual(measured.toggleBottom);
  expect.soft(measured.card.top, `${label}, below the toolbar's row`).toBeGreaterThanOrEqual(measured.controlsBottom);
  expect.soft(measured.card.top - measured.controlsBottom, `${label}, close under the toolbar's row`).toBeLessThanOrEqual(12);
  // The opener stands over the card, inside its corner radius' reach.
  expect.soft(measured.toggle, `${label}, opener over the card`).toBeGreaterThan(measured.card.left);
  expect.soft(measured.toggle, `${label}, opener over the card`).toBeLessThan(measured.card.left + measured.card.width);
  // The card's absolute offset is 12px, relative to its grid column. The
  // controls' --region-gap offset pays the same shell padding already.
  expect.soft(measured.card.left - measured.controlsLeft, `${label}, shared card/controls offset`).toBe(12);
  expect.soft(measured.card.left + measured.card.width, `${label}, inside the viewport`)
    .toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  return measured;
}

for (const layout of layouts) {
  for (const inset of [0, 20]) {
    const label = `${layout.width}px ${layout.directory ? "with" : "without"} directory rail, safe-area ${inset}px`;
    it(`hangs the floating inbox under its opener at ${label}`, async () => {
      await session.withPage(async ({ page, basePath }) => {
        await mountFloatingInbox(page, basePath, { ...layout, inset });
        const hung = await expectCardHung(page, label);
        const safeArea = layout.directory ? 0 : inset;
        expect(hung.card.left).toBe(22 + safeArea);
        expect(hung.toggle).toBe(30 + safeArea);
        await captureLayout(page, `floating-inbox-${layout.width}-${layout.directory ? "rail" : "no-rail"}-${inset}.png`);
      }, { width: layout.width, height: 820 });
    });
  }
}

it("follows shared geometry changes and removal of the standing directory rail", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountFloatingInbox(page, basePath, { directory: true, inset: 20 });
    await page.evaluate(() => {
      document.querySelector("#shell").style.setProperty("--region-gap", "14px");
      document.documentElement.style.setProperty("--dir-rail", "48px");
      document.documentElement.style.setProperty("--inbox-toggle", "32px");
    });
    await settle(page);
    const withRail = await expectCardHung(page, "changed shared sizes, with rail");
    await page.evaluate(() => document.querySelector("#dir-rail").replaceChildren());
    await settle(page);
    const withoutRail = await expectCardHung(page, "changed shared sizes, without rail");
    expect(withoutRail.card).toEqual({ ...withRail.card, left: withRail.card.left + 20 });
    expect(withoutRail.toggle - withRail.toggle).toBe(20);
  }, { width: 1280, height: 820 });
});
