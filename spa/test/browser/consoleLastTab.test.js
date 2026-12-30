import { expect, it } from "vitest";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const modules = { ...projectFlowModules, ui: "src/core/localUiState.js", store: "src/core/localUiStore.js", model: "src/core/consoleModel.js" };
const session = await useLayoutSession([deviceShim, flowTerminalShim], chatOverviewModuleGroups(modules).map(Object.values));

async function removeFocusedShell(page) {
  await page.locator(".project-terminal-screen").evaluate(async (screen) => {
    // The fixture replaces the terminal emulator with a plain pre.
    const body = screen.closest(".console-body");
    const animate = body.animate.bind(body);
    body.animate = (frames, options) => {
      if (frames.at(-1).height === "0px") window.__closingHeight = body.getBoundingClientRect().height;
      return animate(frames, options);
    };
    screen.tabIndex = -1;
    screen.focus();
    const { app, cache, directory } = window.__layoutModules;
    const { deviceId, workspaceId, projectId, sourceId } = app.App.route;
    const entityId = workspaceId ? "child-owner" : directory.directoryCacheId({
      project_id: projectId, source_id: sourceId, source_path: "/fixture/code",
    });
    await cache.writeCached({ deviceId, entityId, kind: "terminals" }, { tabs: [] });
  });
  await page.locator(".console-tab").waitFor({ state: "detached" });
}

const savedFold = (page) => page.evaluate(async () => {
  const { app, model, store, ui } = window.__layoutModules;
  const route = app.App.route;
  const entityId = model.consoleKey({ ...route, kind: route.name });
  return (await store.readUiRecord(ui.uiAddress({ deviceId: route.deviceId, entityId, view: "console", kind: "fold" })))?.value;
});

for (const kind of ["project", "workspace"]) {
  it.each([390, 1280])(`collapses the ${kind} console when its focused shell disappears (%i px)`, async (width) => {
    await session.withPage(async ({ page, basePath }) => {
      await mountProjectFlow(page, basePath, { modules });
      if (kind === "workspace") await page.evaluate(() => window.__flowNavigate({
        name: "workspace", deviceId: "flow-device", projectId: "p", workspaceId: "child", tab: "changes", sourceId: "code",
      }));
      await clearFlowPage(page);
      const add = page.getByRole("button", { name: "New terminal", exact: true });
      const size = () => page.locator("#console-region").getAttribute("data-size");
      const reopenSize = width === 390 ? "half" : "full";
      await add.click();
      await page.locator(".project-terminal-screen").waitFor();
      if (reopenSize === "full") await page.locator(".console-grow").click();
      await expect.poll(size).toBe(reopenSize);

      await page.waitForFunction(() => !document.querySelector("#console-region").getAnimations({ subtree: true }).length);
      await removeFocusedShell(page);
      await expect.poll(() => savedFold(page)).toEqual({ size: "collapsed", reopenSize });
      await expect.poll(size).toBe("collapsed");
      await page.locator(".console-body").waitFor({ state: "hidden" });
      if (width === 390) expect(await page.evaluate(() => window.__closingHeight)).toBeGreaterThan(100);
      expect(await page.locator("#console-toggle:focus, .phone-console-count:focus").isVisible()).toBe(true);

      await add.click();
      await page.locator(".project-terminal-screen").waitFor();
      await expect.poll(size).toBe(reopenSize);
    }, { width, height: 900 });
  });
}
