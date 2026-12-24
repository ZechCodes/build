import { readFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { savedLayoutModules, standSavedLayout } from "./hostedChatShell.mjs";
import { captureLayout, loadBrowserModules, mountLayout, retainLayoutFixturesForFile, withLayoutPage } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const project = { name: "project", deviceId: "nav-device", projectId: "build", tab: "tasks" };
const workspace = { ...project, name: "workspace", workspaceId: "navigation-refresh", taskId: "task-241" };
const agentsSelector = '[data-select="agents"]';
const workspaceSelector = ".tb-workspace-link";
const actionsSelector = '[data-select="workspace-actions"]';
const workspaceControls = ["[data-project-return]", workspaceSelector, agentsSelector, "[data-workspace-lock]", actionsSelector];
const names = { project: "Build with a very long project name", workspace: "navigation refresh with a very long workspace name" };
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
      route, kind: route.name, project: names.project, label: names.workspace,
      workspaceLock: route.name === "workspace" ? { locked: true } : null,
    });
    if (route.taskId) document.querySelector("#root").innerHTML = `<header style="display:flex;align-items:center;gap:6px;padding:0 10px">
      ${modules.toolbar.toolbarTaskAncestryHtml({ route })}<h1 style="font-size:14px;margin:0">#241 Improve the project switcher</h1></header>`;
  }, { theme, route, names });
}

// At 320px the project's icon, the lock and the actions give up a little of
// their width so the workspace keeps its name.
const minimumWidth = (page, selector) => {
  if (page.viewportSize().width > 320) return 44;
  return selector === "[data-project-return]" ? 32 : 36;
};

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
    expect(control.width, JSON.stringify(boxes)).toBeGreaterThanOrEqual(minimumWidth(page, control.selector));
    expect(control.y).toBe(boxes.bar.y);
    expect(control.hit, JSON.stringify(boxes)).toBe(true);
  }
  for (let i = 1; i < boxes.controls.length; i++) {
    const previous = boxes.controls[i - 1];
    expect(previous.x + previous.width).toBeLessThanOrEqual(boxes.controls[i].x);
  }
  expect(boxes.controls.at(-1).x + boxes.controls.at(-1).width).toBeLessThanOrEqual(boxes.bar.x + boxes.bar.width);
}

it.each([false, true])("keeps the project and Agents control aligned on desktop with the inbox docked = %s", async (docked) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme: "light", docked, route: project, names: { project: "Build" } });
    await checkRow(page, ["[data-project-return]", agentsSelector]);
    expect(await page.locator("#toolbar button").count()).toBe(1);
    expect(await page.locator(".tb-right").isVisible()).toBe(false);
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

it.each(["light", "dark"])("draws the Agents control as its icon and chevron alone, %s", async (theme) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme, route: workspace, names: { project: "Build", workspace: "navigation" } });
    const agents = page.locator(agentsSelector);
    const drawn = () => agents.evaluate((button) => [null, "::before", "::after"].flatMap((pseudo) => {
      const { content, backgroundColor, borderTopWidth, boxShadow } = getComputedStyle(button, pseudo);
      return pseudo && content === "none" ? [] : [{ backgroundColor, borderTopWidth, boxShadow }];
    }));
    // The button and its ::after, which only widens where presses land.
    const nothing = { backgroundColor: "rgba(0, 0, 0, 0)", borderTopWidth: "0px", boxShadow: "none" };
    const bare = [nothing, nothing];
    expect(await drawn()).toEqual(bare);
    await agents.hover();
    expect(await drawn()).toEqual(bare);
    // The hover reaches the styles a frame after the pointer does.
    const accented = () => agents.evaluate((button) => {
      const probe = button.appendChild(button.ownerDocument.createElement("i"));
      probe.style.color = "var(--accent)";
      const accent = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(button).color === accent;
    });
    await expect.poll(accented).toBe(true);
  }, { width: 1280, height: 240 });
}, 30_000);

it("keeps the Agents icon and chevron whole in the mobile toolbar", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme: "light", route: project, names: { project: "Build" } });
    await checkRow(page, ["[data-project-return]", agentsSelector]);
    const agents = page.locator(agentsSelector);
    expect(await agents.innerText()).toBe("");
    expect(await agents.locator("svg").evaluateAll((icons) => icons.map((icon) => icon.getBoundingClientRect().width))).toEqual([18, 14]);
    expect(await agents.evaluate((button) => button.scrollWidth <= button.clientWidth)).toBe(true);
  }, { width: 390, height: 240, hasTouch: true });
}, 30_000);

it("keeps Agents beside a long workspace name on desktop", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme: "dark", route: workspace, names });
    await checkRow(page, workspaceControls);
    await captureLayout(page, "toolbar-desktop-long-names-dark.png");
  }, { width: 1280, height: 240 });
}, 30_000);

it.each([320, 390])("fits a long workspace task in a %i px touch viewport", async (width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountToolbar(page, basePath, { theme: "dark", route: workspace, names });
    const controls = workspaceControls;
    await checkRow(page, controls);
    const projectCrumb = page.locator(controls[0]);
    expect(await projectCrumb.getAttribute("title")).toBe(names.project);
    expect(await page.getByRole("button", { name: `Agents in ${names.project}` }).isVisible()).toBe(true);
    const workspaceCrumb = page.getByRole("link", { name: names.workspace });
    const workspaceName = await workspaceCrumb.locator(".tb-name").evaluate((name) => ({ visible: name.clientWidth, full: name.scrollWidth }));
    expect(workspaceName.visible).toBeGreaterThanOrEqual(width === 320 ? 20 : 45);
    expect(workspaceName.visible).toBeLessThan(workspaceName.full);
    const inbox = await page.locator("#inbox-open").boundingBox();
    expect(inbox.x + inbox.width).toBeLessThanOrEqual((await projectCrumb.boundingBox()).x);
    expect(await page.locator("#toolbar [data-tasks-parent]").count()).toBe(0);
    expect(await page.locator("#root").getByRole("link", { name: "Tasks" }).isVisible()).toBe(true);
    await captureLayout(page, `toolbar-phone-${width}-dark.png`);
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
