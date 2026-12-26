import { expect, it } from "vitest";
import { groupedInboxModules, mountGroupedInbox } from "./groupedInboxSeed.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession([], [Object.values(groupedInboxModules)]);

const openGroups = page => page.locator(".inbox-open > [data-inbox-group]")
  .evaluateAll(nodes => nodes.map(section => section.dataset.inboxGroup));

async function observeFirstPaint(page) {
  await page.addInitScript(() => {
    const first = new MutationObserver(() => {
      if (!document.querySelector(".conversation-heading")) return;
      window.firstOpen = [...document.querySelectorAll(".inbox-open > [data-inbox-group]")]
        .map(section => section.dataset.inboxGroup);
      first.disconnect();
    });
    first.observe(document, { childList: true, subtree: true });
  });
}

it("keeps the final heading click when reload starts in the same turn", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, false);
    await observeFirstPaint(page);
    await Promise.all([
      page.waitForEvent("load"),
      page.evaluate(() => {
        document.querySelector("[data-inbox-group=working] .conversation-heading").click();
        document.querySelector("[data-inbox-group=idle] .conversation-heading").click();
        document.querySelector("[data-inbox-group=unread] .conversation-heading").click();
        location.reload();
      }),
    ]);
    await mountGroupedInbox(page, basePath, false);
    expect(await page.evaluate(() => window.firstOpen)).toEqual(["working", "idle"]);
  });
}, 30_000);

it("restores status groups on first paint and merges clicks from separate tabs without moving either list", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountGroupedInbox(page, basePath, false);
    const other = await page.context().newPage();
    await other.goto(page.url());
    await mountGroupedInbox(other, basePath, false);
    for (const group of ["working", "idle", "unread"]) {
      await page.locator(`[data-inbox-group=${group}] .conversation-heading`).click();
    }
    await other.locator("[data-inbox-group=done] .conversation-heading").click();
    expect(await openGroups(page)).toEqual(["working", "idle"]);
    expect(await openGroups(other)).toEqual(["unread", "done"]);

    const fresh = await page.context().newPage();
    for (const tab of [page, fresh]) {
      await observeFirstPaint(tab);
      if (tab === page) await tab.reload();
      else await tab.goto(page.url());
      await mountGroupedInbox(tab, basePath, false);
      expect(await tab.evaluate(() => window.firstOpen)).toEqual(["working", "idle", "done"]);
      expect(await openGroups(tab)).toEqual(["working", "idle", "done"]);
    }
  });
}, 30_000);
