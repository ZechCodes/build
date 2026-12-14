import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { agentHeaderModuleGroups } from "./agentHeaderSeed.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { assertEdgeInput, mountJump } from "./chevronHitTargetHarness.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: agentHeaderModuleGroups,
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

for (const width of [390, 1280]) for (const pinned of [false, true]) for (const badge of [false, true])
  for (const deviceScaleFactor of [1, 2]) for (const input of ["touch", "mouse"]) {
  it(`opens Jump from every corner and edge with ${input} at ${width}px, pinned ${pinned}, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountJump(page, basePath, { pinned, badge });
      expect(await page.evaluate(() => devicePixelRatio)).toBe(deviceScaleFactor);
      expect(await page.locator(".rail-head .pinbtn").getAttribute("aria-pressed")).toBe(String(pinned));
      await assertEdgeInput(page, switcher, input, width === 390 && pinned && input === "touch");
    }, { width, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}
