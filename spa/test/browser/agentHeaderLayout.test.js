import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { agentHeaderModuleGroups, mountAgentHeader } from "./agentHeaderSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: agentHeaderModuleGroups });
}, 30_000);
afterAll(async () => { await session?.close(); });

for (const kind of ["project", "workspace"]) for (const pinned of [undefined, true]) {
  for (const directory of [true, false]) for (const inset of [0, 20]) {
    it(`aligns ${kind} phone glyphs, ${pinned ? "pinned" : "default unpinned"}, directory ${directory}, safe area ${inset}px`, async () => {
      await session.withPage(async ({ page, basePath }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await mountAgentHeader(page, basePath, { kind, pinned });
        expect(await page.locator(".rail-head .pinbtn").getAttribute("aria-pressed")).toBe(String(!!pinned));
        expect(await page.locator("#agent-rail").evaluate((rail) => rail.classList.contains("rail-popover"))).toBe(!pinned);
        if (!directory) await page.locator("#dir-rail").evaluate((rail) => rail.replaceChildren());
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: inset } });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const positions = await page.evaluate(() => ({
          inbox: document.querySelector("#inbox-open svg").getBoundingClientRect().left,
          harness: document.querySelector(".rail-head .rail-harness-icon svg").getBoundingClientRect().left,
          overflow: document.documentElement.scrollWidth > innerWidth,
        }));
        expect(positions.inbox).toBe(21.5 + (directory ? 0 : inset));
        expect(positions.harness).toBeCloseTo(positions.inbox, 1);
        expect(positions.overflow).toBe(false);
        expect(await page.locator(".rail-head .agent-model-badge").count()).toBe(0);
      }, { width: 390, height: 844 });
    }, 30_000);
  }
}

for (const width of [761, 1280]) {
  it(`retains main's 16px desktop inset for conversation and Agents overview at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath);
      const inset = () => page.locator(".rail-head").evaluate((head) => parseFloat(getComputedStyle(head).paddingLeft));
      expect(await inset()).toBe(16);
      await page.locator('[data-bubble="overview"]').click();
      await page.locator(".rail-overview-list").waitFor();
      expect(await inset()).toBe(16);
    }, { width, height: 844 });
  }, 30_000);
}

for (const width of [320, 390, 1280]) for (const directory of [true, false]) for (const inset of [0, 20]) {
  it(`keeps Inbox, workspace and Jump reachable at ${width}px, directory ${directory}, safe area ${inset}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath);
      if (!directory) await page.locator("#dir-rail").evaluate((rail) => rail.replaceChildren());
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: inset } });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const controls = page.locator('#inbox-open, [data-select="workspace"], [data-select="project"]');
      const hits = await controls.evaluateAll((nodes) => nodes.map((element) => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height, hits: element.contains(
          document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) };
      }));
      expect(hits).toHaveLength(3);
      expect(hits.every((control) => control.hits)).toBe(true);
      expect(hits.slice(1).every((control) => control.width >= 44 && control.height === 44)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }, { width, height: 844 });
  }, 30_000);
}
