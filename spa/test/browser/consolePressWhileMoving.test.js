import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [deviceShim, flowTerminalShim],
    moduleGroups: chatOverviewModuleGroups(projectFlowModules).map(Object.values),
  });
});
afterAll(async () => { await session?.close(); });

const createdTerminals = (page) => page.evaluate(() =>
  window.__flowCalls.filter((call) => call.method === "term.create").length);

async function holdNewTerminal(page) {
  const box = await page.getByRole("button", { name: "New terminal", exact: true }).boundingBox();
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  return point;
}

// The whole opening happens under the held press, so no run depends on
// catching the panel partway through it.
async function openConsoleUnderPress(page) {
  await page.evaluate(() => document.querySelector("#console-toggle").click());
  await page.waitForFunction(() => {
    const region = document.querySelector("#console-region");
    const drawer = region.closest("#phone-bottom-bar") ? region.querySelector(".console-body") : region;
    return region.dataset.size === "half" && drawer.getBoundingClientRect().height > 100 && !drawer.getAnimations().length;
  });
}

for (const width of [390, 1280]) {
  it(`opens one terminal when the panel rises under a held press (${width}px)`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountProjectFlow(page, basePath);
      await clearFlowPage(page);
      await holdNewTerminal(page);
      await openConsoleUnderPress(page);
      await page.mouse.up();
      await page.locator(".project-terminal-screen").waitFor();
      expect(await createdTerminals(page)).toBe(1);
    }, { width, height: 900 });
  });
}

it("still cancels a press the person drags off the button while the panel rises", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath);
    await clearFlowPage(page);
    const point = await holdNewTerminal(page);
    await openConsoleUnderPress(page);
    await page.mouse.move(point.x - 60, point.y);
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await createdTerminals(page)).toBe(0);
  }, { width: 1280, height: 900 });
});
