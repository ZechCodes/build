import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { inboxChatRow, mountSidePanel, SIDE_PANEL_DEVICE, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = { deviceFilter: "src/core/deviceFilter.js" };
const session = await useLayoutSession([], sidePanelModuleGroups(modules));

it("updates the open project chat from the full cached device inventory", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { motion: "reduce", preferred: "two", modules });
    page.setDefaultTimeout(5000);
    await (await inboxChatRow(page)).click();
    const panel = page.locator("#conversation-host .rail-panel");
    const header = panel.locator(".rail-head");
    const device = header.locator(".chat-head-device");
    const composer = panel.locator("#railinput");
    await header.getByText("Project scope").waitFor();
    expect(await device.isVisible()).toBe(false);
    await header.evaluate((node) => { window.__projectChatHeader = node; });
    await composer.fill("Draft for this project");

    const other = { id: "other-device", name: "Studio", status: "online" };
    const replaceDevices = (ownerName, includeOther = true) => page.evaluate(async ({ ownerName, includeOther, other, id }) => {
      const { cache } = window.__layoutModules;
      const devices = [{ id, name: ownerName, status: "offline" }];
      if (includeOther) devices.unshift(other);
      await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    }, { ownerName, includeOther, other, id: SIDE_PANEL_DEVICE });

    await replaceDevices("Workshop Mac");
    await device.getByText("Workshop Mac", { exact: true }).waitFor();
    await page.evaluate(async (id) => {
      await window.__layoutModules.deviceFilter.rememberDeviceFilter(id);
    }, other.id);
    await replaceDevices("Workshop <Mac>");
    await device.getByText("Workshop <Mac>", { exact: true }).waitFor();
    expect(await device.getAttribute("title")).toBe("Workshop <Mac>");
    expect(await header.locator("[data-harness-icon]").count()).toBe(1);
    expect(await header.getByText("Project scope").isVisible()).toBe(true);
    expect(await header.evaluate((node) => node === window.__projectChatHeader)).toBe(true);
    expect(await composer.inputValue()).toBe("Draft for this project");
    await composer.evaluate((node) => node.blur());
    await captureLayout(page, "chat-device-project-desktop.png");

    await replaceDevices("");
    await device.waitFor({ state: "hidden" });
    await replaceDevices("Workshop Mac");
    await device.waitFor();
    await replaceDevices("Workshop Mac", false);
    await device.waitFor({ state: "hidden" });
  }, { width: 1440, height: 820 });
}, 45_000);
