import { expect, it } from "vitest";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";
import { flowTerminalShim, openFlowAgent } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { update, voiceFixture, voiceModules } from "./voiceControlsFixture.mjs";

const modules = { ...voiceModules, ring: "src/connectionStatus.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim], chatOverviewModuleGroups(modules).map(Object.values));

it("keeps the same device status on the phone over the page, conversation and Inbox", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await voiceFixture(page, basePath, modules);
    await page.evaluate(() => window.__layoutModules.ring.mountConnectionStatus());
    await update(page, { enabled: false });
    const status = page.locator("#connection-status-button");
    const original = await status.boundingBox();
    await status.evaluate(node => { window.__originalPhoneStatus = node; });
    await openFlowAgent(page, "project-pin");
    expect(await status.boundingBox()).toEqual(original);
    expect(await status.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return node === window.__originalPhoneStatus && node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
    await status.click();
    await page.getByRole("group", { name: "Devices and settings" }).waitFor();
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.__layoutModules.layout.revealFace("list"));
    expect(await status.boundingBox()).toEqual(original);
    await status.click();
    await page.getByRole("group", { name: "Devices and settings" }).waitFor();
  }, { width: 390, height: 700, hasTouch: true });
}, 40_000);
