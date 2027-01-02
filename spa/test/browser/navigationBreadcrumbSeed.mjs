import { readFile } from "node:fs/promises";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";
const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
const body = html.match(/<body>([\s\S]*)<\/body>/)[1];

export async function hoverNavigationControl(page, control) {
  await control.hover();
  const element = await control.elementHandle();
  try {
    await page.waitForFunction((target) => target.matches(":hover") &&
      target.getAnimations({ subtree: true }).every((animation) =>
        !(animation instanceof CSSTransition) || animation.playState === "finished"), element, { timeout: 5000 });
  } finally {
    await element.dispose();
  }
}

export const panelSearchSelector = "[data-inbox-search]";

export async function showPanelSearch(page) {
  const search = page.locator(panelSearchSelector);
  if (!await search.isVisible()) await page.locator("#inbox-open").click();
  await search.waitFor({ state: "visible" });
  return search;
}

export function navigationControlAppearance(control) {
  return control.evaluate((element) => {
    const style = getComputedStyle(element);
    const { x, y, width, height } = element.getBoundingClientRect();
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    element.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return {
      colour: style.color, background: style.backgroundColor, shadow: style.boxShadow,
      focusVisible: element.matches(":focus-visible"), outline: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth), outlineColour: style.outlineColor,
      pressed: element.getAttribute("aria-pressed"), accent, bounds: { x, y, width, height },
      icons: [...element.querySelectorAll("svg, .tb-caret")].map((icon) => getComputedStyle(icon).color),
    };
  });
}

// Only app navigation is isolated. Canonical cache, feed, App state, toolbar
// controller/renderers and shell CSS run without a bridge or device session.
export const navigationAppShim = {
  name: "navigation-breadcrumb-app-shim", enforce: "pre",
  resolveId(source) { return /(?:^|\/)app\.js$/.test(source) ? "\0navigation-breadcrumb-app" : null; },
  load(id) {
    if (id !== "\0navigation-breadcrumb-app") return null;
    return `import { App } from '/src/appState.js'; export { App };
      export { openSpace as requestSpace } from '/src/core/spaces.js';
      export function go(route, options = {}) {
        if (window.__navigationHarness.go) return window.__navigationHarness.go(route, options);
        const navigate = () => window.__navigationHarness.navigate(route, options);
        return App.routeLeaveGuard ? Promise.resolve(App.routeLeaveGuard()).then((allowed) => allowed && navigate()) : navigate();
      }
      export function returnAfterProjectDeletion(route) { return go(route, { newEntry: false }); }
      export function replaceChatSelection() {}
      export function setChatAgentView() {}
      export function render() {} export function rememberSelectedDevice() {}
      export function markRoute() {} export function renderUnlessStanding() {} export function unmountView() {}`;
  },
};

export function navigationFixtureModules(inboxHeader = false) {
  return {
    app: "src/appState.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", toolbar: "src/core/toolbar.js",
    router: "src/core/router.js", projectState: "src/core/projectRailState.js", lock: "src/core/workspaceLockSupport.js",
    tracker: "src/core/trackerCache.js", directoryRail: "src/core/directoryRail.js",
    layout: "src/core/layoutController.js", shell: "src/core/shell.js", ui: "src/core/localUiStore.js",
    taskRender: "src/core/trackerTaskRender.js", appearance: "src/core/theme.js", reviewSupport: "src/core/taskReviewSupport.js",
    ...(inboxHeader ? { inbox: "src/core/inboxShell.js", attention: "src/core/inboxAttention.js" } : {}),
  };
}

/**
 * `layout` is the saved layout preference ("workspace", "one" or "two"), put in
 * the store before the real layout controller starts so it is restored as a
 * reload restores it; none leaves the default, One column, which floats below
 * 901px. Without `inboxHeader` the conversation pane holds a stand-in chat and
 * no conversation host runs; with it the real inbox shell mounts and the pane
 * is the host's.
 */
export async function mountNavigationBreadcrumbs(page, basePath, { theme = "light", longNames = false, kind = "workspace", duplicateNames = false, layout = null, observeHash = true, inboxHeader = false } = {}) {
  if (await page.evaluate(() => !!window.__navigationHarness)) {
    await page.evaluate(async () => { await window.__layoutModules.toolbar.stopToolbar(); window.__layoutModules.feed.stopFeed(); });
  }
  await mountLayout(page, body, { basePath, preserveDocument: true });
  await page.evaluate(() => {
    if (!document.querySelector('meta[name="viewport"]')) document.head.prepend(Object.assign(document.createElement("meta"), { name: "viewport", content: "width=device-width, initial-scale=1" }));
  });
  await loadBrowserModules(page, navigationFixtureModules(inboxHeader), basePath);
  await page.evaluate(async ({ theme, longNames, kind, duplicateNames, preferred, observeHash, inboxHeader }) => {
    const { app, cache, feed, toolbar, router, projectState, lock, tracker, directoryRail, taskRender, reviewSupport, appearance, layout, shell, ui } = window.__layoutModules;
    const deviceId = "nav-device";
    appearance.applyTheme(theme);
    // The real controller on this body: a fixture mounted again on the same
    // page starts it afresh.
    layout.disposeLayout();
    if (preferred) await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: preferred });
    await layout.initLayout();
    const projectName = longNames ? "Navigation evidence with an unusually long project name for independent ellipsis!" : "Build";
    const workspaceName = longNames ? "An unusually long workspace name with enough text to stress the narrow toolbar row" : "navigation-plan";
    const projects = [{ id: "build", name: projectName, deviceId, projectKey: `${deviceId}/build`, sources: [{ id: "source", path: "/fixture/build" }] }, { id: "docs", name: "Docs", deviceId, projectKey: `${deviceId}/docs` }];
    const workspace = (id, name) => ({ id, workspace_id: id, project_id: "build", deviceId, projectKey: `${deviceId}/build`, workspaceKey: `${deviceId}/${id}`, name, status: "ready", locked: true, managed: true, directories: [{ id: "source", source_id: "source", name: "Build", is_git: true }] });
    const workspaces = [workspace("current", workspaceName), workspace("sibling", "Sibling workspace")];
    const route = { name: "workspace", deviceId, projectId: "build", workspaceId: "current", tab: "files", sourceId: "source", file: "README.md", line: 12 };
    const routes = { workspace: route, workspaceTask: { ...route, tab: "tasks", taskId: "nav-task" }, projectTask: { name: "trackerTask", deviceId, projectId: "build", taskId: "nav-task" }, branch: { name: "branch", deviceId, projectId: "build", branch: "build/navigation-evidence", tab: "files", file: "README.md" }, project: { name: "project", deviceId, projectId: "build", tab: "files", sourceId: "source", file: "README.md", line: 12 } };
    app.App.devices = [{ id: deviceId, name: "Workshop" }];
    if (duplicateNames) app.App.devices.push({ id: "second-device", name: "Laptop" }); app.App.selectedDeviceId = deviceId; app.App.route = routes[kind];
    location.hash = router.hashFromRoute(app.App.route);
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, projects);
    await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, workspaces);
    await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { projects, workspaces, items: [], runs: [] });
    if (duplicateNames) {
      const other = [{ id: "build", name: projectName, deviceId: "second-device", projectKey: "second-device/build" }];
      await cache.writeCached({ deviceId: "second-device", entityId: "", kind: "projects" }, other);
      await cache.writeCached({ deviceId: "second-device", entityId: "", kind: "workspaces" }, []);
      await cache.writeCached({ deviceId: "second-device", entityId: "", kind: "feed" }, { projects: other, workspaces: [], items: [], runs: [] });
    }
    await lock.rememberWorkspaceLockSupport(deviceId, { workspaces: { setLocked: true } });
    await reviewSupport.rememberReviewSupport(deviceId, { reviews: { pullRequests: true, get: true, open: true } });
    await projectState.rememberProjectRailRoute(routes.project);
    await tracker.writeTaskRecord(deviceId, "build", "nav-task", { task: { id: "nav-task", number: 542, title: "Navigation: one-row breadcrumbs and focused sibling switcher", project_id: "build", assignee: { kind: "agent", workspace_id: "elsewhere" } }, timeline: [] });
    window.__navigationHarness = { navigations: [], focusInGesture: null, navigate(next, { newEntry = true, beforeCommit } = {}) {
      if (beforeCommit?.() === false) return false;
      this.navigations.push(next); app.App.route = next;
      const hash = router.hashFromRoute(next);
      if (newEntry) location.hash = hash; else history.replaceState(null, "", hash);
      // The page stands the shell, which is what opens the chat a route names.
      if (inboxHeader) shell.standShell(next);
      toolbar.toolbarRouteChanged(); return true;
    } };
    if (observeHash && !window.__navigationHashObserver) {
      window.addEventListener("hashchange", () => {
        const modules = window.__layoutModules;
        if (modules.router.hashFromRoute(modules.app.App.route) !== location.hash) {
          window.__navigationHarness.navigate(modules.router.routeFromHash(location.hash));
        }
      });
      window.__navigationHashObserver = true;
    }
    document.querySelector("#inbox-list").innerHTML = '<div style="padding:20px"><strong>Projects</strong><p>Build</p><p>Docs</p></div>';
    const root = document.querySelector("#root");
    const task = { number: 542, title: "Improve workspace switching", state: "open" };
    root.innerHTML = app.App.route.taskId ? taskRender.taskHeadHtml(task, { route: app.App.route })
      : '<div style="padding:20px"><h2>README.md</h2><p>Cached navigation evidence fixture.</p></div>';
    root.onclick = (event) => {
      const tasks = event.target.closest("[data-tasks-parent]");
      if (!tasks) return;
      event.preventDefault();
      window.__navigationHarness.navigate(router.routeFromHash(tasks.getAttribute("href")));
    };
    directoryRail.paintDirectoryRail(document.querySelector("#dir-rail"), { active: "files", onSelect() {} });
    // A stand-in chat in the conversation pane, marked as the host marks an
    // agent's (core/conversationHost.js). The inbox shell brings the real host.
    if (!inboxHeader) {
      document.querySelector("#agent-rail").innerHTML = '<div class="rail-panel" id="rail-panel"><div class="rail-head" style="padding:16px">Conversation</div><div class="rail-body"><p style="padding:16px;min-height:1400px">Cached discussion</p></div><div class="rail-status"><span class="rail-status-lead">Agent working</span></div></div>';
      document.querySelector("#conversation-host").dataset.conversation = "agent";
    }
    await feed.startFeed(); await toolbar.initToolbar();
    // Mount the actual header with filters, layout and creation controls.
    if (inboxHeader) await window.__layoutModules.inbox.initInboxRail();
    document.querySelectorAll("[data-select], [data-inbox-search]").forEach((control) => control.addEventListener("click", () => {
      window.__navigationHarness.focusInGesture = document.activeElement?.matches(".tb-filter, .global-search-input") === true;
    }));
  }, { theme, longNames, kind, duplicateNames, preferred: layout, observeHash, inboxHeader });
  await page.locator(".toolbar").waitFor();
  if (kind === "workspace") await page.locator("[data-workspace-lock]").waitFor();
  await page.evaluate(() => document.fonts.ready);
  if (["workspaceTask", "projectTask"].includes(kind)) {
    await page.waitForFunction(() => {
      const leaf = document.querySelector(".tb-leaf");
      return !leaf || leaf.textContent.includes("542");
    });
  }
}
