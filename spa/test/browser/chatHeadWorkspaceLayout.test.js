// #203: a workspace agent's hosted head, in a real Chromium at phone and
// desktop widths, with names long enough to crowd it. The bar names the
// project and the machine; the line under the topic names the workspace; the
// ⋮ holds Watch. Nothing may spill out of the head, and both names link to
// their pages.
import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountChatMenu, settled } from "./chatMenuSeed.mjs";

const names = {
  project: "Build platform with an unusually long project name",
  workspace: "simplify-chat-navigation-and-show-device-chips-everywhere",
  device: "Studio workstation with a very long machine name",
  otherDevice: "Laptop",
};

const CARET = ".rail-head .rail-surface-menu .caret";

/** Where each part of the head stands against the head's own box. */
const spill = (head) => head.evaluate((node) => {
  const box = node.getBoundingClientRect();
  return [".chat-head-project", ".chat-head-device", ".rail-surface-menu .caret", ".chat-head-scope"]
    .map((selector) => {
      const part = node.querySelector(selector).getBoundingClientRect();
      return { selector, inside: part.left >= box.left - 0.5 && part.right <= box.right + 0.5, width: part.width };
    });
});

it.each([
  { width: 390, height: 844, name: "phone" },
  { width: 1280, height: 800, name: "desktop" },
])("names the project, machine and workspace with long names at $width px", async ({ width, height, name }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChatMenu(page, basePath, `head-${name}`, { theme: "light", bigCounts: false, names });
    page.setDefaultTimeout(5000);
    const head = page.locator(".rail-head");
    const bar = head.locator(".chat-head-bar");
    const project = bar.locator("a.chat-head-project");
    const device = bar.locator(".chat-head-device");
    const scope = head.locator('.rail-who a.chat-head-scope[data-scope="workspace"]');
    await device.waitFor();
    expect(await project.innerText()).toBe(names.project);
    expect(await device.innerText()).toBe(names.device);
    expect(await device.getAttribute("title")).toBe(`Device: ${names.device}`);
    expect(await scope.innerText()).toBe(names.workspace);
    expect(await scope.locator("svg").count()).toBe(1);
    expect(await head.locator(".rail-who [data-harness-icon]").count()).toBe(1);
    // The bar names no workspace, the line under the topic no machine.
    expect(await bar.getByText(names.workspace).count()).toBe(0);
    expect(await head.locator(".rail-who .chat-head-device").count()).toBe(0);
    expect(await head.locator(".rail-watch, [data-chat-open-project]").count()).toBe(0);
    for (const part of await spill(head)) expect(part).toMatchObject({ inside: true });
    for (const part of await spill(head)) expect(part.width).toBeGreaterThan(0);
    await captureLayout(page, `chat-head-workspace-${name}.png`);

    // Watch now lives in the ⋮, a checkbox item that says it is on.
    await page.locator(CARET).click();
    const watch = head.locator('.rail-surface-menu .mi[data-action="conversation:watch"]');
    await watch.waitFor();
    await settled(page);
    expect(await watch.getAttribute("role")).toBe("menuitemcheckbox");
    expect(await watch.getAttribute("aria-checked")).toBe("true");
    await captureLayout(page, `chat-head-workspace-menu-${name}.png`);
    await page.keyboard.press("Escape");
    await settled(page);

    // Both names are links to their pages.
    for (const link of [scope, project]) {
      const href = await link.getAttribute("href");
      await link.click();
      await page.waitForFunction((wanted) => location.hash === wanted, href);
    }
    expect(await scope.getAttribute("href")).toContain("/workspace/menu-workspace");
    expect(await project.getAttribute("href")).toMatch(/\/project\/menu-project$/);
  }, { width, height });
}, 45_000);
