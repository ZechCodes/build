import { readFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { savedLayoutModules, standSavedLayout } from "./hostedChatShell.mjs";
import { captureLayout, loadBrowserModules, mountLayout, retainLayoutFixturesForFile, withLayoutPage } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const project = { name: "project", deviceId: "nav-device", projectId: "build", tab: "tasks" };
const workspace = { ...project, name: "workspace", workspaceId: "navigation-refresh", taskId: "task-241" };
const jumpSelector = '[data-select="project"]';
const workspaceSelector = '[data-select="workspace"]';
const actionsSelector = '[data-select="workspace-actions"]';
afterAll(retainLayoutFixturesForFile());

// `docked` saves One column, which docks the inbox from 901px; otherwise the
// saved layout is Workspace and the inbox floats, shut, behind its button.
async function mountToolbar(page, basePath, { theme, docked = false, route, names }) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, body, { basePath, styles: `@import url("${basePath}src/styles/toolbar.css");
    @import url("${basePath}src/styles/workspace-lock.css");` });
  await loadBrowserModules(page, { toolbar: "src/core/toolbarRender.js", theme: "src/core/theme.js",
    ...savedLayoutModules }, basePath);
  await page.evaluate(standSavedLayout, { preferred: docked ? "one" : "workspace" });
  await page.evaluate(({ theme, route, names }) => {
    const modules = window.__layoutModules;
    modules.theme.applyTheme(theme);
    document.querySelector("#toolbar").innerHTML = modules.toolbar.toolbarHtml({
      route, kind: route.name, project: names.project, label: names.workspace, platform: "MacIntel",
      workspaceLock: route.name === "workspace" ? { locked: true } : null,
    });
    if (route.taskId) document.querySelector("#root").innerHTML = `<header style="display:flex;align-items:center;gap:6px;padding:0 10px">
      ${modules.toolbar.toolbarTaskAncestryHtml({ route })}<h1 style="font-size:14px;margin:0">#241 Improve the project switcher</h1></header>`;
  }, { theme, route, names });
}

async function checkRow(page, selectors) {
  const boxes = await page.evaluate((selectors) => {
    const box = (selector) => {
      const element = document.querySelector(selector);
      const { x, y, width, height } = element.getBoundingClientRect();
      return { selector, x, y, width, height, hit: element.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
    };
    return { bar: box("#toolbar"), controls: selectors.map(box), pageWidth: document.documentElement.scrollWidth };
  }, selectors);
  expect(boxes.bar.height).toBe(44);
  expect(boxes.pageWidth).toBeLessThanOrEqual(page.viewportSize().width);
  for (const control of boxes.controls) {
    expect(control.height).toBe(44);
    expect(control.width, JSON.stringify(boxes)).toBeGreaterThanOrEqual(44);
    expect(control.y).toBe(boxes.bar.y);
    expect(control.hit, JSON.stringify(boxes)).toBe(true);
  }
  for (let i = 1; i < boxes.controls.length; i++) {
    const previous = boxes.controls[i - 1];
    expect(previous.x + previous.width).toBeLessThanOrEqual(boxes.controls[i].x);
  }
  const jump = boxes.controls.at(-1);
  expect(boxes.bar.x + boxes.bar.width - (jump.x + jump.width)).toBeLessThanOrEqual(10);
}

it.each([false, true])("keeps the project and Jump aligned on desktop with the inbox docked = %s", async (docked) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme: "light", docked, route: project, names: { project: "Build" } });
    await checkRow(page, ["[data-project-return]", workspaceSelector, jumpSelector]);
    expect(await page.getByRole("button", { name: "Jump", exact: true }).locator("kbd").isVisible()).toBe(true);
    if (docked) {
      // The docked inbox's head is level with the bar. Its layout button's
      // place in that head is windowControlsOverlayLayout's to check.
      const inbox = await page.locator("#inbox-header").boundingBox();
      const bar = await page.locator(".toolbar").boundingBox();
      expect(inbox.y).toBe(bar.y);
      expect(inbox.x + inbox.width).toBeLessThanOrEqual(bar.x);
    }
    if (!docked) await captureLayout(page, "toolbar-desktop-light.png");
  }, { width: 1280, height: 240 });
}, 30_000);

it("keeps Workspaces readable beside the mobile Jump icon", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme: "light", route: project, names: { project: "Build" } });
    await checkRow(page, ["[data-project-return]", workspaceSelector, jumpSelector]);
    const label = page.locator(`${workspaceSelector} .tb-name`);
    expect(await label.textContent()).toBe("Workspaces");
    expect(await label.evaluate((name) => name.scrollWidth <= name.clientWidth)).toBe(true);
    expect(await page.locator(`${jumpSelector} .tb-jump-label`).isVisible()).toBe(false);
  }, { width: 390, height: 240, hasTouch: true });
}, 30_000);

it.each([320, 390])("fits a long workspace task in a %i px touch viewport", async (width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    const names = { project: "Build with a very long project name", workspace: "navigation refresh with a very long workspace name" };
    await mountToolbar(page, basePath, { theme: "dark", route: workspace, names });
    const controls = ["[data-project-return]", workspaceSelector, "[data-workspace-lock]", actionsSelector, jumpSelector];
    await checkRow(page, controls);
    const projectCrumb = page.locator(controls[0]);
    expect(await projectCrumb.getAttribute("title")).toBe(names.project);
    const switcher = page.getByRole("button", { name: `Switch workspace in ${names.project}; current: ${names.workspace}` });
    const workspaceName = await switcher.locator(".tb-name").evaluate((name) => ({ visible: name.clientWidth, full: name.scrollWidth }));
    expect(workspaceName.visible).toBeGreaterThanOrEqual(width === 320 ? 20 : 45);
    expect(workspaceName.visible).toBeLessThan(workspaceName.full);
    const jump = page.getByRole("button", { name: "Jump", exact: true });
    expect(await jump.locator("kbd").isVisible()).toBe(false);
    expect(await jump.locator("svg").isVisible()).toBe(true);
    const inbox = await page.locator("#inbox-open").boundingBox();
    expect(inbox.x + inbox.width).toBeLessThanOrEqual((await projectCrumb.boundingBox()).x);
    expect(await page.locator("#toolbar [data-tasks-parent]").count()).toBe(0);
    expect(await page.locator("#root").getByRole("link", { name: "Tasks" }).isVisible()).toBe(true);
    if (width === 390) await captureLayout(page, "toolbar-phone-dark.png");
    await projectCrumb.focus();
    for (const selector of controls.slice(1)) {
      await page.keyboard.press("Tab");
      const focused = page.locator(selector);
      await expect.poll(() => focused.evaluate((button) => ({
        focusVisible: button.matches(":focus-visible"),
        outlineWidth: getComputedStyle(button).outlineWidth,
      })), { message: selector }).toEqual({ focusVisible: true, outlineWidth: "2px" });
    }
    await page.locator(actionsSelector).evaluate((button) => { button.hidden = true; });
    expect(await page.locator(actionsSelector).isVisible()).toBe(false);
  }, { width, height: 240, hasTouch: true });
}, 30_000);
