import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker, navigationPickerModules, seedNavigationAgents } from "./navigationPickerSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [navigationFixtureModules(true), navigationPickerModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

const ROWS = ".tb-agents-heading, .tb-workspace-group, .tb-agent-row";
const FOREGROUND = ["Project agents", "Late arrival", "navigation-plan", "Builder", "busy", "Tester", "Sibling workspace"];
const agentsMenu = (page) => {
  const trigger = page.locator('[data-select="agents"]');
  const popup = page.locator(".tb-picker");
  return {
    trigger, popup,
    filter: popup.locator(".tb-filter"),
    checkbox: popup.locator("[data-background-agents]"),
    names: () => popup.locator(ROWS).evaluateAll((rows) => rows.map((row) => row.querySelector(".mt").textContent)),
    agent: (name) => popup.locator(".tb-agent-row", { has: page.getByText(name, { exact: true }) }),
    openLink: (key) => popup.locator(`[data-workspace="nav-device/${key}"]`),
  };
};
const isFocused = (locator) => locator.evaluate((node) => node === document.activeElement);
const navigations = (page) => page.evaluate(() => window.__navigationHarness.navigations);

const devices = [
  { name: "desktop", width: 1280, height: 800, hasTouch: false },
  { name: "phone", width: 390, height: 844, hasTouch: true },
  { name: "narrow phone", width: 320, height: 740, hasTouch: true },
];
for (const { name, ...viewport } of devices) {
  const activate = (control) => viewport.hasTouch ? control.tap() : control.click();
  const withMenu = (run, { theme = "dark", idle = 0 } = {}) => session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountNavigationPicker(page, basePath, { theme });
    await seedNavigationAgents(page, { idle });
    const menu = agentsMenu(page);
    await activate(menu.trigger);
    await menu.agent("Builder").waitFor();
    await run(page, menu);
  }, viewport);

  it(`lists project agents, the current workspace, then the rest, inside the window on a ${name}`, async () => {
    for (const theme of ["dark", "light"]) await withMenu(async (page, menu) => {
      expect(await isFocused(menu.filter)).toBe(true);
      expect(await menu.names()).toEqual(FOREGROUND);
      const box = await menu.popup.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
      const targets = await menu.popup.locator("[data-workspace], [data-new-agent], .tb-agent-row, label:has([data-background-agents])")
        .evaluateAll((nodes) => nodes.map((node) => ({ text: node.textContent.trim(), ...node.getBoundingClientRect().toJSON() })));
      for (const target of targets) {
        expect(target.height, JSON.stringify(target)).toBeGreaterThanOrEqual(viewport.hasTouch ? 44 : 28);
        expect(target.right, JSON.stringify(target)).toBeLessThanOrEqual(box.x + box.width);
      }
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-${theme}.png`);
    }, { theme });
  }, 60_000);

  it(`shows background agents without moving a group on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      expect(await menu.checkbox.isChecked()).toBe(false);
      await activate(menu.popup.getByText("Show background agents"));
      expect(await menu.names()).toEqual(["Project agents", "Late arrival", "Quiet helper", "navigation-plan", "Builder",
        "busy", "Shade", "Tester", "Sibling workspace", "Ghost"]);
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-background.png`);
      await activate(menu.popup.getByText("Show background agents"));
      expect(await menu.names()).toEqual(FOREGROUND);
    });
  }, 40_000);

  for (const [label, target] of [
    ["Tester", { name: "workspace", workspaceId: "busy", agent: "tester" }],
    ["Late arrival", { name: "project", projectId: "build", agent: "late" }],
  ]) it(`opens ${label} with the owning page on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      await activate(menu.agent(label));
      await menu.popup.waitFor({ state: "detached" });
      await page.waitForFunction(() => window.__layoutModules.layout.layoutState().face === "detail");
      await page.waitForFunction(() => document.activeElement?.closest("#conversation-host"));
      expect(await navigations(page)).toMatchObject([target]);
    });
  }, 40_000);

  it(`opens a workspace whose agents are all hidden on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      await activate(menu.openLink("sibling"));
      await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
      expect((await navigations(page))[0]).toMatchObject({ name: "workspace", workspaceId: "sibling" });
      await page.waitForFunction(() => Boolean(document.activeElement?.closest("#root")));
    });
  }, 40_000);

  it(`takes live updates in place and leads with them next time on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      await menu.agent("Tester").focus();
      const top = (await menu.openLink("busy").boundingBox()).y;
      await seedNavigationAgents(page, { rosters: {
        sibling: [{ id: "ghost", name: "Ghost", ageMinutes: 0, unread_count: 4 }],
      } });
      await menu.agent("Ghost").waitFor();
      expect(await menu.names()).toEqual([...FOREGROUND, "Ghost"]);
      expect(await isFocused(menu.agent("Tester"))).toBe(true);
      expect((await menu.openLink("busy").boundingBox()).y).toBe(top);
      await page.keyboard.press("Escape");
      await menu.popup.waitFor({ state: "detached" });
      expect(await isFocused(menu.trigger)).toBe(true);
      await activate(menu.trigger);
      expect(await menu.names()).toEqual(["Project agents", "Late arrival", "navigation-plan", "Builder", "Sibling workspace", "Ghost", "busy", "Tester"]);
    });
  }, 40_000);

  it(`keeps search, checkbox and workspace controls in reach while a long list scrolls on a ${name}`, async () => {
    await withMenu(async (page, menu) => {
      const list = menu.popup.locator(".tbmenu-list");
      expect(await list.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
      const last = menu.agent("Idle agent 19");
      await last.scrollIntoViewIfNeeded();
      expect(await last.isVisible()).toBe(true);
      for (const control of [menu.filter, menu.checkbox]) {
        const reachable = await control.evaluate((node) => {
          const box = node.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return node === hit || Boolean(node.closest("label")?.contains(hit));
        });
        expect(reachable).toBe(true);
      }
      await menu.popup.locator('[data-create="workspace"]').scrollIntoViewIfNeeded();
      expect(await menu.popup.locator("[data-manage-workspaces]").isVisible()).toBe(true);
      await captureLayout(page, `agents-menu-${name.replace(" ", "-")}-overflow.png`);
    }, { idle: 20 });
  }, 40_000);
}

it("walks, searches and opens with the keyboard alone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await seedNavigationAgents(page);
    const menu = agentsMenu(page);
    await menu.trigger.focus();
    await page.keyboard.press("Enter");
    await menu.agent("Builder").waitFor();
    await page.keyboard.press("ArrowDown");
    expect(await isFocused(menu.agent("Late arrival"))).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(await isFocused(menu.openLink("current"))).toBe(true);
    await menu.filter.focus();
    await page.keyboard.type("ghost");
    expect(await menu.names()).toEqual(["Sibling workspace"]);
    expect(await menu.popup.locator(".tb-none").textContent()).toContain("Show background agents");
    await menu.checkbox.focus();
    await page.keyboard.press("Space");
    expect(await menu.names()).toEqual(["Sibling workspace", "Ghost"]);
    await menu.filter.focus();
    await page.keyboard.press("Enter");
    await menu.popup.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.__layoutModules.layout.layoutState().face === "detail");
    expect(await navigations(page)).toMatchObject([{ name: "workspace", workspaceId: "sibling", agent: "ghost" }]);
  }, { width: 1280, height: 800 });
}, 40_000);
