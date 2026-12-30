import { searchInputSelector, searchRowSelector } from "./globalSearchPage.mjs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadBrowserModules, openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, mountNavigationBreadcrumbs, navigationFixtureModules, panelSearchSelector, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";
const consoleModules = { consoleFold: "src/core/consoleFold.js" };
let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [navigationFixtureModules(), navigationFixtureModules(true), consoleModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });
async function activate(page, selector, method) {
  const control = page.locator(selector);
  if (method === "touch") await control.tap();
  else if (method === "mouse") await control.click();
  else { await control.focus(); await page.keyboard.press("Enter"); }
}
it("B1 project_crumb_goes_up", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath);
    expect(await page.locator('[data-project-return]').count()).toBe(1);
    await page.waitForFunction(() => document.querySelector("[data-project-return]")?.getAttribute("href")?.includes("README.md"));
    const target = await page.locator("[data-project-return]").evaluate((link) => window.__layoutModules.router.routeFromHash(link.getAttribute("href")));
    expect(target).toMatchObject({ name: "project", projectId: "build", tab: "files", file: "README.md" });
    await page.locator('[data-project-return]').click();
    await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
    expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ name: "project", projectId: "build", tab: "files", file: "README.md" });
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
it.each(["touch", "mouse", "keyboard"])("B2 siblings_two_activations_and_search_focus %s", async (method) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { inboxHeader: true });
    await showPanelSearch(page);
    for (const selector of [panelSearchSelector, '[data-select="agents"]']) {
      await activate(page, selector, method);
      expect(await page.evaluate(() => window.__navigationHarness.focusInGesture)).toBe(true);
      const [field, panel] = selector === panelSearchSelector ? [searchInputSelector, ".inbox-search-panel"] : [".tb-filter", ".tbmenu"];
      expect(await page.locator(field).evaluate((element) => document.activeElement === element)).toBe(true);
      await page.keyboard.press("Escape");
      await page.waitForSelector(panel, { state: "hidden" });
      expect(await page.locator(selector).evaluate((button) => document.activeElement === button)).toBe(true);
      if (selector === panelSearchSelector && await page.locator("#inbox-open").isVisible()) {
        // A phone's open Inbox covers its opener, so its own X closes it (#236).
        await page.locator(method === "touch" ? "#inbox-header [data-panel-close]" : "#inbox-open").click();
      }
    }
    await activate(page, '[data-select="agents"]', method);
    await page.locator(".tb-filter").fill("Sibling");
    await page.locator('[data-workspace="nav-device/sibling"]').click();
    await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
    expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ name: "workspace", workspaceId: "sibling" });
  }, { width: method === "touch" ? 390 : 1280, height: 844, hasTouch: method === "touch" });
}, 30_000);
it("B3 task_route_host", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { kind: "workspaceTask" });
    expect(await page.locator(".tb-breadcrumbs ol li").count()).toBe(2);
    expect(await page.locator(".task-page-marks").textContent()).toContain("#542");
    expect(await page.locator("#toolbar [data-tasks-parent], #toolbar .tb-leaf").count()).toBe(0);
    await page.locator("[data-tasks-parent]").click({ timeout: 5000 });
    await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
    expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ name: "workspace", workspaceId: "current", tab: "tasks" });
  }, { width: 320, height: 740, hasTouch: true });
}, 30_000);
for (const width of [1280, 390, 320]) for (const theme of ["light", "dark"]) {
  it(`B4 intrinsic_project_width_and_long_names ${width}px ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      for (const longNames of [false, true]) {
        await mountNavigationBreadcrumbs(page, basePath, { longNames, theme });
        const dimensions = await page.evaluate(() => {
          const rect = (selector) => { const element = document.querySelector(selector); if (!element) return null; const { x, y, width, height, right, bottom } = element.getBoundingClientRect(); return { x, y, width, height, right, bottom }; };
          const project = document.querySelector("[data-project-return]");
          const range = document.createRange(); range.selectNodeContents(project);
          return { toolbar: rect("#toolbar"), project: rect("[data-project-return]"), textWidth: range.getBoundingClientRect().width, workspace: rect(".tb-workspace-link"), agents: rect('[data-select="agents"]'), caret: rect(".tb-sel .tb-caret"), lock: rect("[data-workspace-lock]"), viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth, padding: getComputedStyle(project).paddingLeft };
        });
        expect(dimensions.toolbar.height, JSON.stringify(dimensions)).toBe(44);
        expect(dimensions.project.height).toBe(44);
        expect(dimensions.padding).toBe("0px");
        // Beside a workspace a phone shows the project as its icon alone.
        if (width < 560) expect(dimensions.project.width).toBe(width === 320 ? 32 : 44);
        else if (!longNames) expect(dimensions.project.width - dimensions.textWidth).toBeLessThanOrEqual(14);
        expect(dimensions.workspace.height).toBe(44); expect(dimensions.lock.height).toBe(44);
        expect(dimensions.workspace.width).toBeGreaterThanOrEqual(44); expect(dimensions.lock.width).toBe(width === 320 ? 36 : 44);
        expect(dimensions.caret.width).toBeGreaterThan(0);
        expect(dimensions.workspace.right).toBeLessThanOrEqual(dimensions.agents.x);
        expect(dimensions.agents.height).toBe(44);
        expect(dimensions.agents.width).toBeGreaterThanOrEqual(44);
        expect(dimensions.agents.right).toBeLessThanOrEqual(dimensions.lock.x);
        expect(dimensions.lock.right).toBeLessThanOrEqual(dimensions.toolbar.right);
        expect(dimensions.scrollWidth).toBeLessThanOrEqual(width);
      }
    }, { width, height: width === 1280 ? 800 : 844, hasTouch: width < 900 });
  }, 45_000);
}

it.each(["projectTask", "branch"])("B3 task_route_host preserves %s ancestry and current leaf", async (kind) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { kind });
    if (kind === "projectTask") {
      expect(await page.locator(".tb-breadcrumbs ol li").count()).toBe(1);
      expect(await page.locator(".task-page-head [data-tasks-parent]").count()).toBe(1);
      await page.locator("[data-tasks-parent]").click({ timeout: 5000 });
      await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
      expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ name: "project", projectId: "build", tab: "tasks" });
    } else {
      const leaf = page.locator(".tb-leaf");
      expect(await leaf.getAttribute("href")).toBe(await page.evaluate(() => location.hash));
      expect(await leaf.getAttribute("aria-current")).toBe("page");
      expect(await leaf.textContent()).toBe("build/navigation-evidence");
      await leaf.click();
      expect(await page.evaluate(() => window.__navigationHarness.navigations)).toEqual([]);
    }
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it.each(["workspace", "workspaceTask"])("B4 overlay offsets follow measured %s toolbar height", async (kind) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { kind });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect((await page.locator("#toolbar").boundingBox()).height).toBe(44);
    // Above phone width the floating panel hangs under the toolbar once it has
    // opened; a phone's covers it (phoneInboxPanelLayout.test.js). This
    // fixture mounts no inbox shell, so nothing is wired to the opener and the
    // layout controller opens the panel itself.
    await page.setViewportSize({ width: 560, height: 740 });
    await page.evaluate(() => window.__layoutModules.layout.setPanelOpen(true));
    await page.waitForFunction(() => document.body.classList.contains("panel-open") && !document.querySelector("#side-panel").getAnimations().length);
    const panel = await page.evaluate(() => ({ toolbarBottom: document.querySelector("#toolbar").getBoundingClientRect().bottom, overlayTop: document.querySelector("#side-panel").getBoundingClientRect().top, shown: getComputedStyle(document.querySelector("#side-panel")).visibility }));
    expect(panel.shown).toBe("visible");
    expect(panel.overlayTop, JSON.stringify(panel)).toBeGreaterThanOrEqual(panel.toolbarBottom);
    expect(panel.overlayTop - panel.toolbarBottom, JSON.stringify(panel)).toBeLessThanOrEqual(8);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.body.classList.contains("panel-open"));
    await loadBrowserModules(page, consoleModules, basePath);
    await page.evaluate(() => {
      const consoleRegion = document.querySelector("#console-region");
      consoleRegion.innerHTML = '<div class="console"><div class="console-head"></div><div class="console-body">Offline console geometry probe</div></div>';
      consoleRegion.dataset.size = "full";
      // The phone drawer keeps its own open size when the region collapses.
      window.__layoutModules.consoleFold.revealConsoleBody(consoleRegion.querySelector(".console-body"), "full");
    });
    const toolbarBottom = await page.locator("#toolbar").evaluate(node => node.getBoundingClientRect().bottom);
    const consoleRegion = page.locator("#console-region");
    expect((await consoleRegion.boundingBox()).y).toBeCloseTo(toolbarBottom, 0);
    await page.setViewportSize({ width: 320, height: 740 });
    const phoneConsole = page.locator("#phone-bottom-bar .console-body");
    await phoneConsole.waitFor();
    const { y, height } = await phoneConsole.boundingBox();
    expect(y).toBe(0);
    expect(y + height).toBe((await page.locator("#phone-bottom-bar").boundingBox()).y);
  }, { width: 320, height: 740, hasTouch: true });
}, 30_000);

it("B4 duplicate project names expose their cached device qualifier", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { duplicateNames: true, inboxHeader: true });
    const project = page.locator("[data-project-return]");
    expect(await project.getAttribute("aria-label")).toContain("Workshop");
    expect(await page.locator("[data-project-return] + .chat-head-device").textContent()).toBe("Workshop");
    await (await showPanelSearch(page)).tap();
    expect(await page.locator(searchRowSelector("project", "second-device/build")).textContent()).toContain("Laptop");
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("B2 search and workspace rows stay reachable after the touch keyboard reduces the viewport", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath);
    await page.locator('[data-select="agents"]').tap();
    await page.setViewportSize({ width: 390, height: 360 });
    await page.locator(".tb-filter").fill("Sibling");
    const bounds = await page.evaluate(() => {
      const box = (selector) => { const { top, bottom, height } = document.querySelector(selector).getBoundingClientRect(); return { top, bottom, height }; };
      return { search: box(".tb-filter"), menu: box(".tbmenu"), list: box(".tbmenu-list"), viewport: innerHeight };
    });
    expect(bounds.search.top).toBeGreaterThanOrEqual(0);
    expect(bounds.menu.bottom).toBeLessThanOrEqual(bounds.viewport);
    expect(bounds.list.height).toBeGreaterThan(30);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
    expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ workspaceId: "sibling" });
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("B3 branch verb remains reachable beside the current branch breadcrumb", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { kind: "branch" });
    await page.evaluate(() => {
      window.__branchVerb = 0;
      window.__layoutModules.toolbar.setToolbarVerb((host) => {
        host.innerHTML = '<button class="btn" id="branch-verb">Done</button>';
        host.querySelector("button").onclick = () => { window.__branchVerb++; };
      });
    });
    await page.locator("#branch-verb").tap();
    expect(await page.evaluate(() => window.__branchVerb)).toBe(1);
    expect(await page.locator(".tb-leaf").getAttribute("aria-current")).toBe("page");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  }, { width: 320, height: 740, hasTouch: true });
}, 30_000);


it.each([280, 240])("B4 constrained %spx toolbar wraps only when controls need another row", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { longNames: true });
    const dimensions = await page.evaluate(() => {
      const rect = (element) => { const { x, y, width, height, right, bottom } = element.getBoundingClientRect(); return { x, y, width, height, right, bottom }; };
      return { toolbar: rect(document.querySelector("#toolbar")),
        controls: [...document.querySelectorAll(".tb-project, .tb-workspace-link, .tb-sel, [data-workspace-lock], .tb-workspace-actions")].map((control) => ({ selector: control.className, ...rect(control) })),
        scrollWidth: document.documentElement.scrollWidth };
    });
    expect(dimensions.toolbar.height, JSON.stringify(dimensions)).toBeGreaterThan(44);
    for (const control of dimensions.controls) {
      expect(control.x, JSON.stringify(dimensions)).toBeGreaterThanOrEqual(dimensions.toolbar.x);
      expect(control.right, JSON.stringify(dimensions)).toBeLessThanOrEqual(dimensions.toolbar.right);
    }
    for (let index = 0; index < dimensions.controls.length - 1; index++) {
      const left = dimensions.controls[index]; const right = dimensions.controls[index + 1];
      const overlaps = left.right > right.x && right.right > left.x && left.bottom > right.y && right.bottom > left.y;
      expect(overlaps, JSON.stringify(dimensions)).toBe(false);
    }
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(width);
  }, { width, height: 740, hasTouch: true });
}, 30_000);

it.each(["light", "dark"])("B4 docked_inbox_resize_keeps_ordinary_toolbar_one_row %s", async (theme) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationBreadcrumbs(page, basePath, { longNames: true, theme, layout: "one" });
    expect(await page.locator("body").evaluate((body) => body.dataset.layout)).toBe("one");
    expect((await page.locator("#toolbar").boundingBox()).height).toBe(44);
    await page.setViewportSize({ width: 320, height: 740 });
    await page.waitForFunction(() => document.body.dataset.layout === "workspace" && !document.getAnimations().length);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const dimensions = await page.evaluate(() => {
      const rect = (selector) => {
        const { x, y, width, height, right, bottom } = document.querySelector(selector).getBoundingClientRect();
        return { x, y, width, height, right, bottom };
      };
      return { head: rect("#view-head"), toolbar: rect("#toolbar"), workspace: rect(".tb-workspace-link"), agents: rect('[data-select="agents"]'), caret: rect(".tb-sel .tb-caret"), lock: rect("[data-workspace-lock]"), toolbarHeight: getComputedStyle(document.querySelector("#view")).getPropertyValue("--toolbar-h").trim(), layout: [document.body.dataset.layoutPref, document.body.dataset.layout], scrollWidth: document.documentElement.scrollWidth };
    });
    // The preference is kept; the width alone puts the panel away.
    expect(dimensions.layout).toEqual(["one", "workspace"]);
    // The page has the whole width between the gaps: no rail strip stands beside it.
    expect(dimensions.head.width).toBe(300);
    expect(dimensions.toolbar.height, JSON.stringify(dimensions)).toBe(44);
    expect(dimensions.toolbarHeight).toBe("44px");
    expect(dimensions.workspace.height).toBe(44);
    expect(dimensions.workspace.width).toBeGreaterThanOrEqual(44);
    expect(dimensions.lock.width).toBe(36);
    expect(dimensions.lock.height).toBe(44);
    expect(dimensions.caret.width).toBeGreaterThan(0);
    for (const control of [dimensions.caret, dimensions.lock]) {
      expect(control.x).toBeGreaterThanOrEqual(dimensions.toolbar.x);
      expect(control.right).toBeLessThanOrEqual(dimensions.toolbar.right);
      expect(control.y).toBeGreaterThanOrEqual(dimensions.toolbar.y);
      expect(control.bottom).toBeLessThanOrEqual(dimensions.toolbar.bottom);
    }
    expect(dimensions.caret.right).toBeLessThanOrEqual(dimensions.agents.right);
    expect(dimensions.workspace.right).toBeLessThanOrEqual(dimensions.agents.x);
    expect(dimensions.agents.height).toBe(44);
    expect(dimensions.agents.width).toBeGreaterThanOrEqual(44);
    expect(dimensions.agents.right).toBeLessThanOrEqual(dimensions.lock.x);
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(320);
  }, { width: 1280, height: 800 });
}, 30_000);
