import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { agentHeaderModuleGroups } from "./agentHeaderSeed.mjs";
import { navigationAppShim } from "./navigationBreadcrumbSeed.mjs";
import { assertCoveredByChat, assertEdgeInput, mountWorkspaceSwitcher } from "./chevronHitTargetHarness.mjs";

// The conversation floats over the page in the Workspace layout (#1667). Open,
// its head lies just under the toolbar, as the pinned rail's did; closed, the
// page is clear, as it was unpinned. A phone's open chat fills the screen
// instead (#1720), so there the switcher is covered until the chat's X.

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: agentHeaderModuleGroups,
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

for (const width of [390, 1280]) for (const panel of ["closed", "open"]) for (const badge of [false, true])
  for (const deviceScaleFactor of [1, 2]) for (const input of ["touch", "mouse"]) {
  it(`opens the workspace picker near each corner and edge with ${input} at ${width}px, conversation ${panel}, badge ${badge}, DPR ${deviceScaleFactor}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const switcher = await mountWorkspaceSwitcher(page, basePath, { panel, badge });
      expect(await page.evaluate(() => devicePixelRatio)).toBe(deviceScaleFactor);
      expect(await page.evaluate(() => ({ layout: document.body.dataset.layout, open: document.body.classList.contains("panel-open") })))
        .toEqual({ layout: "workspace", open: panel === "open" });
      if (width > 520 || panel === "closed") return assertEdgeInput(page, switcher, input, panel);
      await assertCoveredByChat(page, switcher);
      await assertEdgeInput(page, switcher, input, "closed");
    }, { width, height: 844, hasTouch: true, deviceScaleFactor });
  }, 30_000);
}
