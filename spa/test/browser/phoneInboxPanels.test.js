// The filter and search panels over an Inbox that fills a phone (#236): as wide
// as the screen, below the header, and nothing to do with its X.

import { expect, it } from "vitest";
import { openInboxFilters } from "./inboxGrouping.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { inboxChatRow, mountSidePanel, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const session = await useLayoutSession([], sidePanelModuleGroups());

/** A panel fades in even with motion reduced; the picture is of it at rest. */
async function captureAtRest(page, name) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));
  await captureLayout(page, name);
}

const box = (locator) => locator.evaluate((element) => element.getBoundingClientRect().toJSON());

async function openPhoneInbox(page, basePath) {
  page.setDefaultTimeout(6000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountSidePanel(page, basePath);
  await page.locator("#inbox-open").click();
  await inboxChatRow(page);
}

it.each([320, 390])("spans a %spx phone with the filters and then the search", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openPhoneInbox(page, basePath);
    const filters = await openInboxFilters(page);
    const header = await box(page.locator("#inbox-header"));
    expect(await box(filters)).toMatchObject({ left: 0, right: width });
    expect((await box(filters)).top).toBeGreaterThanOrEqual(header.bottom - 1);
    await captureAtRest(page, `phone-inbox-filters-${width}.png`);

    await page.locator("[data-inbox-search]").tap();
    const search = page.getByRole("dialog", { name: "Search" });
    await search.waitFor();
    expect(await filters.isVisible()).toBe(false);
    expect(await box(search)).toMatchObject({ left: 0, right: width });
    await captureAtRest(page, `phone-inbox-search-${width}.png`);

    await page.keyboard.press("Escape");
    await search.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => document.body.classList.contains("panel-open"))).toBe(true);
  }, { width, height: 844, hasTouch: true });
}, 40_000);

it("opens nothing from a mouse resting on the X", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openPhoneInbox(page, basePath);
    await page.locator("#inbox-header [data-panel-close]").hover();
    await page.waitForTimeout(1500);
    expect(await page.locator(".inbox-panel:visible, .global-search:visible, .splitmenu:visible, .layout-menu").count()).toBe(0);
    expect(await page.evaluate(() => document.body.classList.contains("panel-open"))).toBe(true);
  }, { width: 390, height: 844 });
}, 40_000);
