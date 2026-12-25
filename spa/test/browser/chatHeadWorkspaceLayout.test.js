// #203: a workspace agent's hosted head, in a real Chromium at phone and
// desktop widths, with names long enough to crowd it. The bar names the
// project and the machine; the line under the topic names the workspace; the
// ⋮ holds Watch. Nothing may spill out of the head, and both names link to
// their pages.
import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { expectHeadNames, nameTakesPress } from "./headNames.mjs";

const names = {
  project: "Build platform with an unusually long project name",
  workspace: "simplify-chat-navigation-and-show-device-chips-everywhere",
  device: "Studio workstation with a very long machine name",
  agent: "Coordinator for the unusually long project name and its workspaces",
};
const short = { project: "Build", workspace: "chips", device: "Goblin", agent: "Scout" };
const others = [{ id: "other-device", name: "Laptop", status: "online" }];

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
  { width: 320, height: 740, name: "small-phone" },
  { width: 390, height: 844, name: "phone" },
  { width: 1280, height: 800, name: "desktop" },
])("names the project, machine and workspace with long names at $width px", async ({ width, height, name }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChatMenu(page, basePath, `head-${name}`, { theme: "light", bigCounts: false, names, others });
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
    expect(await head.locator("[data-chat-open-project]").count()).toBe(0);
    for (const part of await spill(head)) expect(part).toMatchObject({ inside: true });
    for (const part of await spill(head)) expect(part.width).toBeGreaterThan(0);
    await captureLayout(page, `chat-head-workspace-${name}.png`);
    await expectHeadNames(head, { cut: ["project", "device", "agent", "scope"] });
    expect(await nameTakesPress(scope)).toBe(true);
    expect(await nameTakesPress(project)).toBe(true);

    // This device keeps no levels: the eye stands beside the ⋮, not in it.
    expect(await head.locator(".rail-watch").getAttribute("aria-pressed")).toBe("true");
    await page.locator(CARET).click();
    await head.locator(".rail-surface-menu .splitmenu").waitFor();
    await settled(page);
    expect(await head.locator('.rail-surface-menu .mi[data-action="conversation:watch"]').count()).toBe(0);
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

// A short name beside a long one shows every letter, whichever of the two is
// the long one, and the long one stays readable.
it.each([320, 390].flatMap((width) => [
  { width, name: "short-scope", given: { ...names, project: short.project, workspace: short.workspace },
    whole: ["project", "scope"], cut: ["device", "agent"] },
  { width, name: "short-device", given: { ...names, device: short.device, agent: short.agent },
    whole: ["device", "agent"], cut: ["project", "scope"] },
  { width, name: "all-short", given: short, whole: ["project", "device", "agent", "scope"], cut: [] },
]))("keeps the short names whole at $width px: $name", async ({ width, name, given, whole, cut }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChatMenu(page, basePath, `head-${name}`, { theme: "light", bigCounts: false, names: given, others });
    page.setDefaultTimeout(5000);
    const head = page.locator(".rail-head");
    await head.locator(".chat-head-device").waitFor();
    await captureLayout(page, `chat-head-${width}-${name}.png`);
    await expectHeadNames(head, { whole, cut });
    expect(await nameTakesPress(head.locator("a.chat-head-scope"))).toBe(true);
  }, { width, height: 760 });
}, 45_000);

// The most a phone's bar ever holds (#575): the bell beside the …, with the
// terminal and Done for a workspace's agent, or the way to the project for the
// project's own agent opened from a workspace. That one can never be removed.
it.each([320, 390].flatMap((width) => ["done", "project"].map((extra) => ({ width, extra }))))(
  "fits the bell beside every other control at $width px: $extra", async ({ width, extra }) => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountChatMenu(page, basePath, `head-full-${extra}`, { theme: "light", bigCounts: false, levels: true, names, others,
        agentOver: { has_terminal: true } });
      page.setDefaultTimeout(5000);
      const head = page.locator(".rail-head");
      await head.locator("[data-level-bell]").waitFor();
      if (extra === "project") await head.evaluate((node, name) => {
        const chip = document.createElement("a");
        Object.assign(chip, { className: "rail-project-chip", href: "#", textContent: name });
        node.querySelector(".rail-remove").replaceWith(chip);
      }, names.project);
      await captureLayout(page, `chat-head-full-${extra}-${width}.png`);
      const seen = await head.evaluate((node) => {
        const box = (part) => part.getBoundingClientRect();
        const bar = node.querySelector(".chat-head-bar");
        const controls = [...bar.querySelectorAll("button, a[href]")]
          .filter((part) => part.getClientRects().length && !part.closest(".splitmenu"))
          .map((part) => {
            const { left, right, top, bottom, height } = box(part);
            return { name: part.getAttribute("aria-label") || part.textContent, left, right, height,
              reached: part.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) };
          });
        return { controls, bar: box(bar).height, right: box(node).right, title: box(node.querySelector(".chat-head-title")).width,
          bell: box(node.querySelector("[data-level-bell]")).width, more: box(node.querySelector(".rail-surface-menu .caret")).width,
          project: box(node.querySelector(".chat-head-project")).width,
          sideways: document.documentElement.scrollWidth > innerWidth };
      });
      const said = JSON.stringify(seen);
      expect(seen.controls.map(({ name }) => name).slice(-5), said).toEqual(["TUI",
        extra === "done" ? expect.stringMatching(/^Remove /) : names.project, "Notify me about: Messages & Alerts", "Conversation menu", "Close chat"]);
      for (const [index, control] of seen.controls.entries()) {
        expect(control.reached, `${control.name}: ${said}`).toBe(true);
        expect(control.right).toBeLessThanOrEqual(seen.right + 0.5);
        if (index) expect(control.left, said).toBeGreaterThanOrEqual(seen.controls[index - 1].right - 0.5);
      }
      expect(seen).toMatchObject({ bell: 28, more: 28, sideways: false });
      expect(seen.bar, said).toBeLessThanOrEqual(30); // one line
      // The chip repeats the project's name, so the name before it may shrink
      // to a letter; one of the two is always readable.
      const chip = seen.controls.find(({ name }) => name === names.project);
      expect(Math.max(seen.project, chip ? chip.right - chip.left : 0), said).toBeGreaterThanOrEqual(30);
      expect(seen.title).toBeGreaterThan(width - 60);
    }, { width, height: 740 });
  }, 45_000);
