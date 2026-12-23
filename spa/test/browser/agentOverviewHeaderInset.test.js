import { openAgentsOverview } from "./openAgentsOverview.mjs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { mountAgentHeader } from "./agentHeaderSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [navigationAppShim] }); }, 30_000);
afterAll(async () => { await session?.close(); });

const overviewHead = (page) => page.evaluate(() => {
  const head = document.querySelector(".rail-head");
  const left = (node) => node.getBoundingClientRect().left;
  const back = head.querySelector("[data-chat-back]");
  return {
    padding: parseFloat(getComputedStyle(head).paddingLeft),
    contentLeft: left(head) + parseFloat(getComputedStyle(head).paddingLeft),
    titleLeft: left(head.querySelector(".rail-who-name")),
    backShown: back.checkVisibility(),
    backRight: back.getBoundingClientRect().right,
    sectionLefts: [...document.querySelectorAll(".rail-overview-section-head h2")].map(left),
  };
});

async function openOverview(page) {
  await openAgentsOverview(page);
  await page.locator(".rail-overview-section-head h2").first().waitFor();
  expect(await page.locator(".rail-head .rail-who-name").textContent()).toBe("Agents");
  expect(await page.locator(".rail-head .rail-harness-icon").count()).toBe(0);
  // The pin went with the right rail (#1661).
  expect(await page.locator(".rail-head .pinbtn").count()).toBe(0);
}

// One panel at a time: Back leads the head, so the title stands after it and
// the section headings keep the head's own 16px content edge.
for (const kind of ["project", "workspace"]) {
  it(`keeps the ${kind} phone Agents headings on the head's content edge, after Back`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath, { kind });
      // The phone chat covers the page (#1720): close it with its X, then
      // ask the page for its agents.
      await page.locator(".rail-head [data-panel-close]").click();
      await openOverview(page);
      const layout = await overviewHead(page);
      expect(layout.padding).toBe(16);
      expect(layout.backShown).toBe(true);
      expect(layout.backRight).toBeLessThanOrEqual(layout.titleLeft);
      expect(layout.sectionLefts.length).toBeGreaterThan(0);
      for (const left of layout.sectionLefts) expect(left).toBeCloseTo(layout.contentLeft, 1);
    }, { width: 390, height: 844, hasTouch: true });
  }, 30_000);
}

// Side by side there is no Back, and the title lines up with the headings as
// it did in the right rail.
for (const kind of ["project", "workspace"]) {
  it(`keeps the ${kind} Agents title aligned with section headings in Two columns`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath, { kind, layout: "two" });
      expect(await page.locator("body").getAttribute("data-layout")).toBe("two");
      await openOverview(page);
      const layout = await overviewHead(page);
      expect(layout.padding).toBe(16);
      expect(layout.backShown).toBe(false);
      expect(layout.titleLeft).toBeCloseTo(layout.contentLeft, 1);
      expect(layout.sectionLefts.length).toBeGreaterThan(0);
      for (const left of layout.sectionLefts) expect(left).toBeCloseTo(layout.titleLeft, 1);
    }, { width: 1440, height: 844 });
  }, 30_000);
}
