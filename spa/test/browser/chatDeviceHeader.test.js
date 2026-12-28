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
    const project = header.getByRole("link", { name: "Go to project Build" });
    await header.locator(".chat-head-project").waitFor();
    expect(await project.count()).toBe(1);
    expect(await header.locator(".rail-who a").count()).toBe(0);
    // A project names its device only on an account with more than one (#482).
    await device.waitFor({ state: "hidden" });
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
      await window.__layoutModules.deviceFilter.rememberDeviceFilter([id]);
    }, other.id);
    await replaceDevices("Workshop <Mac>");
    await device.getByText("Workshop <Mac>", { exact: true }).waitFor();
    expect(await device.getAttribute("title")).toBe("Device: Workshop <Mac>");
    expect(await header.locator("[data-harness-icon]").count()).toBe(1);
    expect(await project.locator("svg.lucide-folders").isVisible()).toBe(true);
    // The chip follows the project's name in the bar; the line under the
    // topic names no device.
    expect(await device.evaluate((node) => node.previousElementSibling?.matches(".chat-head-project"))).toBe(true);
    expect(await header.locator(".rail-who .chat-head-device").count()).toBe(0);
    expect(await header.locator("[data-chat-open-project]").count()).toBe(0);
    expect(await header.evaluate((node) => node === window.__projectChatHeader)).toBe(true);
    expect(await composer.inputValue()).toBe("Draft for this project");
    await composer.evaluate((node) => node.blur());
    await captureLayout(page, "chat-device-project-desktop.png");

    // A device without a name goes by its id.
    await replaceDevices("");
    await device.getByText(SIDE_PANEL_DEVICE, { exact: true }).waitFor();
    await replaceDevices("Studio Mac");
    await device.getByText("Studio Mac", { exact: true }).waitFor();
    await replaceDevices("Studio Mac", false);
    await device.waitFor({ state: "hidden" });
  }, { width: 1440, height: 820 });
}, 45_000);
