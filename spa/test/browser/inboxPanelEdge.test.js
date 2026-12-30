import { groupInboxBy } from "./inboxGrouping.mjs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountSidePanel, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups() }); });
afterAll(async () => { await session?.close(); });

const geometry = (page) => page.evaluate(() => {
  const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
  const rail = rect("#inbox-rail");
  const panel = rect("#side-panel");
  const view = rect("#view");
  return {
    left: rail.left, width: rail.width, top: rail.top, bottom: innerHeight - rail.bottom,
    panelLeft: panel.left, panelGap: view.left - panel.right,
    detailGap: rect("#conversation-host").left - rail.right,
    right: innerWidth - view.right,
    controlInset: rect("#inbox-header .inbox-view-toggle").left - rail.left,
    leftCorners: ["#side-panel", "#inbox-rail"].flatMap((selector) => {
      const style = getComputedStyle(document.querySelector(selector));
      return [style.borderTopLeftRadius, style.borderBottomLeftRadius];
    }),
  };
});

for (const { preferred, width, railWidth } of [
  { preferred: "one", width: 1000, railWidth: 340 },
  { preferred: "two", width: 1400, railWidth: 294 },
]) {
  it(`makes the docked ${preferred}-column Inbox and Projects flush`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountSidePanel(page, basePath, { preferred, motion: "reduce" });
      await page.locator("#inbox-list .conversation-row").first().waitFor({ state: "attached" });
      await captureLayout(page, `inbox-edge-${preferred}.png`);
      const inbox = await geometry(page);
      expect.soft(inbox).toMatchObject({ left: 0, width: railWidth, top: 10, bottom: 10,
        panelGap: 10, right: 10, controlInset: 10, leftCorners: ["0px", "0px", "0px", "0px"] });
      if (preferred === "two") expect.soft(inbox.detailGap).toBe(10);

      await groupInboxBy(page, "projects");
      await page.locator('#inbox-list[data-view="projects"]').waitFor({ state: "visible" });
      await captureLayout(page, `inbox-edge-projects-${preferred}.png`);
      expect(await geometry(page)).toEqual(inbox);
    }, { width, height: 820 });
  });
}

// Above phone width: a phone's Inbox fills the screen (phoneInboxPanelLayout.test.js).
it("makes the narrow Inbox flush while keeping controls clear of the safe area and the workspace fixed", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 20 } });
    await mountSidePanel(page, basePath, { preferred: "workspace", motion: "reduce" });
    const opener = page.locator("#inbox-open");
    const view = page.locator("#view");
    const closed = await view.boundingBox();
    expect(closed.x).toBe(10);

    await opener.click();
    await page.locator("#inbox-rail").waitFor({ state: "visible" });
    await captureLayout(page, "inbox-edge-narrow.png");
    expect.soft(await geometry(page)).toMatchObject({ panelLeft: 0, left: 1, width: 470, top: 59, bottom: 3,
      controlInset: 30, right: 10, leftCorners: ["0px", "0px", "0px", "0px"] });
    expect(await view.boundingBox()).toEqual(closed);

    await opener.click();
    await page.locator("#inbox-rail").waitFor({ state: "hidden" });
    expect(await view.boundingBox()).toEqual(closed);
  }, { width: 600, height: 820 });
});
