import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";
import { assertEdgeInput, mainCornerMisses, mountChevron } from "./chevronHitTargetHarness.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [Object.values(navigationFixtureModules(true)), ["src/core/agentRail.js"]],
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

for (const width of [390, 1280]) for (const pinned of [false, true]) for (const badge of [false, true])
  for (const deviceScaleFactor of [1, 2]) for (const input of ["touch", "mouse"]) {
  const expectedHeaderEdges = width === 390 && pinned && input === "touch" ? mainCornerMisses : [];
  const behavior = expectedHeaderEdges.length ? "matches the main baseline" : "opens from every corner and edge";
  it(`${behavior} with ${input} at ${width}px, pinned ${pinned}, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountChevron(page, basePath, { pinned, badge });
      expect(await page.evaluate(() => devicePixelRatio)).toBe(deviceScaleFactor);
      expect(await page.locator(".rail-head .pinbtn").getAttribute("aria-pressed")).toBe(String(pinned));
      await assertEdgeInput(page, switcher, input, expectedHeaderEdges);
    }, { width, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}
