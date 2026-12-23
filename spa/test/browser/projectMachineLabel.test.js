import { expect, it } from "vitest";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const modules = { ...projectFlowModules, toolbar: "src/core/toolbar.js", devices: "src/devices.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim], chatOverviewModuleGroups(modules).map(Object.values));
const longDevice = "Goblin remote development machine with a very long display name";
const longProject = "Build project for the application with a very long display name";

function measureHeader(bar) {
  const chip = bar.querySelector(".chat-head-device");
  const project = bar.querySelector(".tb-project .tb-name");
  const control = bar.querySelector('[data-select="workspace"]');
  const controlName = control.querySelector(".tb-name");
  const header = bar.getBoundingClientRect();
  const button = control.getBoundingClientRect();
  const chipBox = chip.getBoundingClientRect();
  const right = bar.querySelector(".tb-right");
  return {
    sameRow: Math.abs((chipBox.top + chipBox.bottom) - (button.top + button.bottom)) < 2,
    buttonFits: button.right <= header.right && button.left >= chipBox.right && controlName.scrollWidth <= controlName.clientWidth,
    buttonHit: control.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)),
    nameTruncates: project.scrollWidth > project.clientWidth && getComputedStyle(project).textOverflow === "ellipsis",
    chipTruncates: chip.scrollWidth > chip.clientWidth && getComputedStyle(chip).textOverflow === "ellipsis",
    chipShowsText: chip.clientWidth > 23,
    rightRoom: header.right - button.right,
    slotEmpty: right.querySelector("#tb-verb").childElementCount === 0,
  };
}

it.each([1280, 375])("keeps the machine and the controls in the project toolbar at %i px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProjectFlow(page, basePath, { modules, greeting: false });
    await page.evaluate(async () => {
      const { app, cache, devices, toolbar } = window.__layoutModules;
      await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices.map(device => ({ ...device, status: "offline" })));
      await devices.readCachedDevices();
      await window.__flowNavigate({ ...app.App.route, tab: "tasks", sourceId: undefined });
      await toolbar.initToolbar();
    });
    await clearFlowPage(page);
    const bar = page.locator("#toolbar .toolbar");
    const chip = bar.locator(".chat-head-device");
    await bar.waitFor();
    await page.locator("#project-pane").waitFor();
    await captureLayout(page, `project-machine-${width}.png`);
    expect(await chip.count()).toBe(1);
    expect(await chip.textContent()).toBe("Fixture computer");
    expect(await chip.getAttribute("title")).toBe("Device: Fixture computer");

    await page.evaluate(async ({ longDevice, longProject }) => {
      const { cache, devices } = window.__layoutModules;
      const address = { deviceId: "flow-device", entityId: "", kind: "projects" };
      const cached = await cache.readCached(address);
      await cache.writeCached(address, cached.value.map(project => ({ ...project, name: longProject })));
      await devices.cacheRenamedDevice("flow-device", longDevice);
    }, { longDevice, longProject });
    await expect.poll(() => bar.locator(".tb-project .tb-name").textContent()).toBe(longProject);
    expect(await chip.getAttribute("title")).toBe(`Device: ${longDevice}`);
    const layout = await bar.evaluate(measureHeader);
    expect(layout).toMatchObject({ sameRow: true, buttonFits: true, buttonHit: true, chipShowsText: true, slotEmpty: true });
    if (width === 375) {
      expect(layout).toMatchObject({ nameTruncates: true, chipTruncates: true });
    } else {
      expect(layout.rightRoom).toBeGreaterThan(150);
    }
    await captureLayout(page, `project-machine-long-${width}.png`);
  }, { width, height: width === 375 ? 812 : 800, hasTouch: width === 375 });
}, 30_000);
