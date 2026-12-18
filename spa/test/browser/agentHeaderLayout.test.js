import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { agentHeaderModuleGroups, mountAgentHeader } from "./agentHeaderSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: agentHeaderModuleGroups });
}, 30_000);
afterAll(async () => { await session?.close(); });

// The chat's head on a phone (#1661): the conversation is a face of the panel
// that floats under the toolbar's inbox button, so its head starts with Back
// and carries the layout menu. The right rail's pin, and the alignment of its
// harness glyph under the inbox button, went with the rail.
for (const kind of ["project", "workspace"]) for (const directory of [true, false]) for (const inset of [0, 20]) {
  it(`keeps the ${kind} chat's head in the floating panel on a phone, directory ${directory}, safe area ${inset}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath, { kind });
      expect(await page.locator(".rail-head .pinbtn").count()).toBe(0);
      if (!directory) await page.locator("#dir-rail").evaluate((rail) => rail.replaceChildren());
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: inset } });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const facts = await page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const reachable = (selector) => {
          const element = document.querySelector(selector);
          const box = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        };
        const within = (inner, outer) => inner.left >= outer.left && inner.right <= outer.right
          && inner.top >= outer.top && inner.bottom <= outer.bottom;
        const panel = rect("#side-panel");
        return {
          layout: document.body.dataset.layout, face: document.body.dataset.panelFace,
          open: document.body.classList.contains("panel-open"),
          inbox: rect("#inbox-open svg").left, panelLeft: panel.left, panelRight: panel.right,
          toolbarBottom: rect("#toolbar").bottom, panelTop: panel.top,
          headInPanel: within(rect(".rail-head"), panel),
          harnessInHead: within(rect(".rail-head .rail-harness-icon svg"), rect(".rail-head")),
          reachable: ["#inbox-open", ".rail-head [data-chat-back]", ".rail-head [data-chat-layout-menu]", "#railinput"].map(reachable),
          order: [rect(".rail-head [data-chat-back]").right <= rect(".rail-head .chat-head-crumbs").left,
            rect(".rail-head .chat-head-crumbs").right <= rect(".rail-head [data-chat-layout-menu]").left,
            rect(".rail-head .chat-head-bar").bottom <= rect(".rail-head .rail-who").top],
          overflow: document.documentElement.scrollWidth > innerWidth,
          // Back joined a head that was already full: the name keeps room to
          // be read, and no control is pushed out past the head's end.
          name: rect(".rail-head .rail-who-name").width,
          controlsInHead: [...document.querySelectorAll(".rail-head > :not([hidden])")]
            .every((control) => within(control.getBoundingClientRect(), rect(".rail-head"))),
        };
      });
      expect(facts).toMatchObject({ layout: "workspace", face: "detail", open: true });
      expect(facts.name).toBeGreaterThanOrEqual(40);
      expect(facts.controlsInHead).toBe(true);
      expect(facts.inbox).toBe(21.5 + (directory ? 0 : inset));
      expect(facts.panelLeft).toBeGreaterThanOrEqual(inset);
      expect(facts.panelRight).toBeLessThanOrEqual(390);
      expect(facts.panelTop).toBeGreaterThanOrEqual(facts.toolbarBottom);
      expect(facts.headInPanel).toBe(true);
      expect(facts.harnessInHead).toBe(true);
      expect(facts.reachable).toEqual([true, true, true, true]);
      expect(facts.order).toEqual([true, true, true]);
      expect(facts.overflow).toBe(false);
      expect(await page.locator(".rail-head .agent-model-badge").count()).toBe(0);
    }, { width: 390, height: 844 });
  }, 30_000);
}

for (const width of [761, 1280]) {
  it(`retains main's 16px desktop inset for conversation and Agents overview at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountAgentHeader(page, basePath);
      const inset = () => page.locator(".rail-head").evaluate((head) => parseFloat(getComputedStyle(head).paddingLeft));
      expect(await inset()).toBe(16);
      // The page's own way to its agents; the old strip's overview bubble is gone.
      await page.locator("#agents-open").click();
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
