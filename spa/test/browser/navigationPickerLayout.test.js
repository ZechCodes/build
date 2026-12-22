import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession, loadBrowserModules } from "./layoutHarness.mjs";
import { navigationAppShim, navigationFixtureModules, panelSearchSelector, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker, navigationPickerModules, tickNavigationPicker } from "./navigationPickerSeed.mjs";
async function openPicker(page, scope) {
  const trigger = scope === "global" ? await showPanelSearch(page) : page.locator('[data-select="workspace"]');
  await trigger.click();
}

let session;
const realRouterModules = { realApp: "src/app.js?navigation-real-router" };
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [navigationFixtureModules(), navigationFixtureModules(true), navigationPickerModules, realRouterModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });
const grouped = '.tbmenu-list a[data-destination]:not([data-visit])';

async function mountRealNavigationPicker(page, basePath) {
  await mountNavigationPicker(page, basePath, { observeHash: false });
  await page.evaluate(() => { window.__realRouterBaseModules = window.__layoutModules; });
  await loadBrowserModules(page, realRouterModules, basePath);
  await page.evaluate(() => {
    Object.assign(window.__layoutModules, window.__realRouterBaseModules);
    const { realApp, app, toolbar } = window.__layoutModules;
    app.App.gated = true;
    realApp.initRouter();
    // Delegate before the fixture guard, so production go owns the decision,
    // attempt arbitration and commit. This promise counts accepted outcomes.
    window.__navigationHarness.go = (next, options) => {
      window.__pendingPickerNavigation = Promise.resolve(realApp.go(next, options)).then((accepted) => {
        // Gating skips live surfaces. Repaint the cached toolbar as renderPage
        // normally does, only after production go actually commits.
        if (accepted) toolbar.toolbarRouteChanged();
        return accepted;
      });
      return window.__pendingPickerNavigation;
    };
  });
}

for (const scope of ["global", "local"]) for (const outcome of ["removed", "finished", "live", "cancelled"]) {
  it(`P2 real_go_revalidates_picker_target_at_commit ${scope} ${outcome}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountRealNavigationPicker(page, basePath);
      await page.evaluate(() => {
        window.__layoutModules.app.App.routeLeaveGuard = () => new Promise((resolve) => { window.__allowPickerLeave = resolve; });
      });
      const before = await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        const { app, ui, visits } = window.__layoutModules;
        return { route: app.App.route, hash: location.hash, entries: history.length,
          visits: (await ui.readUiRecord(visits.navigationVisitAddress))?.value,
          page: document.querySelector("#root").innerHTML };
      });
      const key = scope === "global" ? "away-device/release" : "nav-device/sibling";
      await openPicker(page, scope);
      if (scope === "global") await page.locator(".tb-filter").fill("Café 文");
      const link = page.locator(`${scope === "global" ? grouped : ".tbmenu-list a"}[data-workspace="${key}"]`);
      const targetHash = await link.getAttribute("href");
      await link.click();
      await page.waitForFunction(() => typeof window.__allowPickerLeave === "function");
      if (outcome === "removed" || outcome === "finished") {
        await page.evaluate(async ({ key, outcome }) => {
          const { cache } = window.__layoutModules;
          const [deviceId, workspaceId] = key.split("/");
          const address = { deviceId, entityId: "", kind: "workspaces" };
          const rows = (await cache.readCached(address)).value;
          const next = outcome === "removed" ? rows.filter((row) => row.id !== workspaceId)
            : rows.map((row) => row.id === workspaceId ? { ...row, status: "finished" } : row);
          await cache.writeCached(address, next);
          // Await the cache follower, using the same authoritative catalog
          // shown by the reopened picker, before resolving the pending leave.
        }, { key, outcome });
        await openPicker(page, scope);
        if (scope === "global") await page.locator(".tb-filter").fill("Café 文");
        await page.waitForFunction((key) => !document.querySelector(`.tbmenu-list [data-workspace="${key}"]`), key);
        await page.keyboard.press("Escape");
      }
      const accepted = await page.evaluate(async (outcome) => {
        window.__allowPickerLeave(outcome !== "cancelled");
        return await window.__pendingPickerNavigation;
      }, outcome);
      if (outcome === "live") {
        expect(accepted).toBe(true);
        expect(await page.evaluate(() => history.length)).toBe(before.entries + 1);
        expect(await page.evaluate(() => location.hash)).toBe(targetHash);
        expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({
          name: "workspace", deviceId: key.split("/")[0], workspaceId: key.split("/")[1],
        });
        const previousAt = before.visits.find((row) => row.kind === "workspace" && row.key === key)?.at || 0;
        await page.waitForFunction(async ({ key, previousAt }) => {
          const { ui, visits } = window.__layoutModules;
          const rows = (await ui.readUiRecord(visits.navigationVisitAddress))?.value || [];
          return rows.find((row) => row.kind === "workspace" && row.key === key)?.at > previousAt;
        }, { key, previousAt });
        expect(await page.evaluate(async (key) => {
          const { ui, visits } = window.__layoutModules;
          return (await ui.readUiRecord(visits.navigationVisitAddress)).value.filter((row) => row.kind === "workspace" && row.key === key).length;
        }, key)).toBe(1);
      } else {
        expect(accepted).toBe(false);
        const after = await page.evaluate(async () => {
          const { app, ui, visits } = window.__layoutModules;
          return { route: app.App.route, hash: location.hash, entries: history.length,
            visits: (await ui.readUiRecord(visits.navigationVisitAddress))?.value,
            page: document.querySelector("#root").innerHTML };
        });
        expect(after).toEqual(before);
        if (outcome !== "cancelled") {
          expect(await page.locator(".notice-summary").textContent()).toContain("no longer available");
        } else {
          const disclosure = page.locator("#hosted-transport-notice");
          expect(await disclosure.getAttribute("hidden")).not.toBeNull();
          expect(await disclosure.evaluate((element) => element.matches(".notice"))).toBe(false);
          expect(await page.locator(".notice").count()).toBe(0);
        }
      }
    }, { width: 390, height: 844, hasTouch: true });
  }, 30_000);
}

it.each(["global", "local sibling"])("P1 production_router_adds_one_entry_and_restores_exact_route_on_Back_and_Forward %s", async (scope) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath, { observeHash: false });
    await page.evaluate(() => { window.__realRouterBaseModules = window.__layoutModules; });
    // The query bypasses the fixture's app.js resolver. Actual go/initRouter
    // execute; gating prevents mounting a live surface or creating a session.
    await loadBrowserModules(page, realRouterModules, basePath);
    await page.evaluate(() => {
      Object.assign(window.__layoutModules, window.__realRouterBaseModules);
      const { realApp, app } = window.__layoutModules;
      app.App.gated = true;
      realApp.initRouter();
      window.__navigationHarness.navigate = function(next, options) { this.navigations.push(next); return realApp.go(next, options); };
    });
    const before = await page.evaluate(() => ({ hash: location.hash, entries: history.length }));
    await openPicker(page, scope);
    if (scope === "global") await page.locator(".tb-filter").fill("Café 文");
    const destination = page.locator(scope === "global" ? `${grouped}[data-workspace="away-device/release"]` : '[data-workspace="nav-device/sibling"]');
    const hash = await destination.getAttribute("href");
    await destination.click();
    await page.waitForFunction((hash) => location.hash === hash, hash);
    expect(await page.evaluate(() => history.length)).toBe(before.entries + 1);
    await page.goBack();
    await page.waitForFunction(() => window.__layoutModules.app.App.route.workspaceId === "current");
    expect(await page.evaluate(() => location.hash)).toBe(before.hash);
    await page.goForward();
    await page.waitForFunction((hash) => location.hash === hash, hash);
    expect(await page.evaluate(() => window.__navigationHarness.navigations.length)).toBe(1);
  }, { width: 390, height: 844, hasTouch: true });
}, 40_000);

for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
  it(`P1 searches_directly_across_projects ${width} ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath, { theme });
      const history = await page.evaluate(() => window.history.length);
      await (await showPanelSearch(page)).click();
      expect(await page.locator(".tbmenu-head, .tb-picker [data-menu-close]").count()).toBe(0);
      await page.locator(".tb-filter").fill("Café 文");
      await page.locator(`${grouped}[data-workspace="away-device/release"]`).click();
      await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
      expect(await page.evaluate(() => window.__navigationHarness.navigations[0])).toMatchObject({ name: "workspace", deviceId: "away-device", projectId: "docs", workspaceId: "release", tab: "changes" });
      expect(await page.evaluate(() => window.history.length)).toBe(history + 1);
      expect(await page.locator(".tbmenu").count()).toBe(0);
      await page.goBack();
      await page.waitForFunction(() => window.__layoutModules.app.App.route.workspaceId === "current");
      expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toMatchObject({ file: "README.md", line: 12 });
      await page.goForward();
      await page.waitForFunction(() => window.__layoutModules.app.App.route.workspaceId === "release");
    }, { width, height: width === 1280 ? 800 : 844, hasTouch: width < 900 });
  }, 40_000);
}
it("P2 colliding_devices_and_names", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await (await showPanelSearch(page)).click();
    await page.locator(".tb-filter").fill("Build navigation-plan Laptop");
    expect(await page.locator(grouped).count()).toBe(1);
    expect(await page.locator(grouped).getAttribute("data-workspace")).toBe("away-device/current");
    expect(await page.locator(grouped).textContent()).toContain("Laptop");
    await page.locator(".tb-filter").fill("Café 文");
    expect(await page.locator(grouped).getAttribute("data-workspace")).toBe("away-device/release");
    expect(await page.locator("[data-visit]").count()).toBe(0);
    await page.locator(".tb-filter").fill("no such xyz123");
    expect(await page.locator(".tbmenu-list").textContent()).toContain("No matching projects or workspaces");
  });
}, 30_000);
it("P3 cache_tick_preserves_input", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await (await showPanelSearch(page)).click();
    await page.locator(".tb-filter").fill("Docs");
    const before = await page.evaluate(() => {
      const field = document.querySelector(".tb-filter"); field.setSelectionRange(1, 3);
      const list = document.querySelector(".tbmenu-list"); list.scrollTop = 70;
      window.__pickerField = field;
      return { order: [...list.children].map((row) => row.dataset.key), scroll: list.scrollTop };
    });
    await tickNavigationPicker(page);
    await page.waitForFunction(() => document.querySelector('[data-workspace="away-device/new"]'));
    const after = await page.evaluate(() => ({ fieldSame: document.querySelector(".tb-filter") === window.__pickerField,
      focused: document.activeElement === window.__pickerField, value: window.__pickerField.value,
      selection: [window.__pickerField.selectionStart, window.__pickerField.selectionEnd],
      scroll: document.querySelector(".tbmenu-list").scrollTop,
      order: [...document.querySelector(".tbmenu-list").children].map((row) => row.dataset.key) }));
    expect(after).toMatchObject({ fieldSame: true, focused: true, value: "Docs", selection: [1, 3], scroll: before.scroll });
    expect(after.order.filter((key) => before.order.includes(key))).toEqual(before.order);
    await page.evaluate(async () => window.__layoutModules.ui.writeUiRecord({ deviceId: "", entityId: "", kind: "ui-menu", sub: "toolbar:jump" }, { open: false }));
    expect(await page.locator(".tbmenu").count()).toBe(1);
    await page.locator('[data-workspace="away-device/release"]').focus();
    await tickNavigationPicker(page, { remove: true });
    await page.waitForFunction(() => !document.querySelector('[data-workspace="away-device/release"]'));
    expect(await page.evaluate(() => document.activeElement.matches(".tb-filter"))).toBe(true);
    expect(await page.evaluate(() => window.__navigationHarness.navigations)).toEqual([]);
  }, { width: 390, height: 844, hasTouch: true });
}, 40_000);
for (const method of ["touch", "mouse", "keyboard"]) for (const width of [1280, 390, 320]) {
  it(`P4 both_switchers_focus_search_on_touch_mouse_keyboard ${method} ${width}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath);
      await page.evaluate(() => document.querySelectorAll("[data-select], [data-inbox-jump]").forEach((control) => control.addEventListener("click", () => {
        window.__pickerGestureFocus = document.activeElement.matches(".tb-filter");
      })));
      for (const selector of [panelSearchSelector, '[data-select="workspace"]']) {
        const trigger = selector === panelSearchSelector ? await showPanelSearch(page) : page.locator(selector);
        if (method === "touch") await trigger.tap();
        else if (method === "mouse") await trigger.click();
        else { await trigger.focus(); await page.keyboard.press("Enter"); }
        expect(await page.evaluate(() => window.__pickerGestureFocus)).toBe(true);
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.querySelector(".tbmenu").contains(document.activeElement))).toBe(true);
        await page.keyboard.press("Escape");
        expect(await trigger.evaluate((button) => document.activeElement === button)).toBe(true);
        if (selector === panelSearchSelector && await page.locator("#inbox-open").isVisible()) {
          // A phone's open Inbox covers its opener, so its own X closes it (#236).
          await page.locator(width <= 520 ? "#inbox-header [data-panel-close]" : "#inbox-open").click();
        }
      }
      await page.keyboard.press("Control+k");
      expect(await page.locator(".tb-filter").evaluate((field) => document.activeElement === field)).toBe(true);
      await page.locator(".tb-filter").fill("Café 文");
      await page.keyboard.press("ArrowDown");
      expect(await page.evaluate(() => document.activeElement.dataset.workspace)).toBe("away-device/release");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
      await page.waitForFunction(() => Boolean(document.activeElement?.closest("#root")));
    }, { width, height: width === 1280 ? 800 : width === 320 ? 740 : 844, hasTouch: true });
  }, 40_000);
}
it.each([
  { name: "docked Inbox", width: 1280, layout: "one", face: "list", open: false, searchVisible: true },
  { name: "floating Inbox", width: 390, layout: "workspace", face: "list", open: true, searchVisible: true },
  { name: "collapsed panel", width: 390, layout: "workspace", face: "list", open: false, searchVisible: false },
  { name: "floating chat", width: 390, layout: "workspace", face: "detail", open: true, searchVisible: false },
  { name: "docked chat", width: 1280, layout: "one", face: "detail", open: false, searchVisible: false },
])("opens and focuses Jump with the $name", async ({ name, width, layout, face, open, searchVisible }) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountNavigationPicker(page, basePath, { layout });
    const panelState = () => page.evaluate(() => {
      const { layout } = window.__layoutModules;
      return [layout.layoutState().face, document.body.classList.contains("panel-open")];
    });
    await page.evaluate(({ face, open }) => {
      const { layout } = window.__layoutModules;
      layout.revealFace(face, { still: true });
      layout.setPanelOpen(open);
    }, { face, open });
    expect(await panelState()).toEqual([face, open]);
    const search = page.locator(panelSearchSelector);
    expect(await search.isVisible()).toBe(searchVisible);
    const workspace = page.locator('[data-select="workspace"]');
    await workspace.focus();

    for (const shortcut of ["Control+k", "Meta+k"]) {
      await page.keyboard.press(shortcut);
      const field = page.locator('.tb-picker[data-list="projects"] .tb-filter');
      expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
      expect(await panelState()).toEqual([face, open]);
      await field.fill("Café 文");
      expect(await page.locator(grouped).textContent()).toContain("Café 文 release-notes");
      if (shortcut === "Control+k") await captureLayout(page, `panel-jump-${name.toLowerCase().replaceAll(" ", "-")}.png`);
      await page.keyboard.press("Escape");
      expect(await panelState()).toEqual([face, open]);
      expect(await (searchVisible ? search : workspace).evaluate((element) => document.activeElement === element)).toBe(true);
    }
  }, { width, height: 800, hasTouch: width < 900 });
}, 40_000);

it("P4 shortcut leaves editable terminal composition and other modal keys alone; modified links remain native", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    const stolen = await page.evaluate(() => {
      const probes = ['<input>', '<textarea>', '<div contenteditable="true" tabindex="0"></div>', '<div class="xterm" tabindex="0"></div>', '<div class="cm-editor" tabindex="0"></div>', '<div class="term-screen" tabindex="0"></div>', '<div class="console-pane" tabindex="0"></div>'];
      return probes.map((html) => {
        const host = document.createElement("div"); host.innerHTML = html; document.body.append(host); const node = host.firstChild; node.focus();
        const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }); node.dispatchEvent(event); host.remove(); return event.defaultPrevented;
      });
    });
    expect(stolen).toEqual([false, false, false, false, false, false, false]);
    expect(await page.locator(".tbmenu").count()).toBe(0);
    await page.evaluate(() => {
      const modal = document.createElement("div"); modal.setAttribute("role", "dialog"); document.body.append(modal);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); modal.remove();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, isComposing: true, bubbles: true }));
    });
    expect(await page.locator(".tbmenu").count()).toBe(0);
    await (await showPanelSearch(page)).click();
    await page.locator(".tb-filter").fill("Café 文");
    const intercepted = await page.locator(`${grouped}[data-workspace="away-device/release"]`).evaluate((link) => {
      const event = new MouseEvent("click", { ctrlKey: true, button: 0, bubbles: true, cancelable: true }); link.dispatchEvent(event); return event.defaultPrevented;
    });
    expect(intercepted).toBe(false);
    expect(await page.locator(".tbmenu").count()).toBe(1);
  });
}, 30_000);
for (const width of [390, 320]) for (const theme of ["light", "dark"]) {
  it(`P4 keyboard_reduced_visual_viewport ${width} ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath, { theme });
      await (await showPanelSearch(page)).tap();
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, "height", { configurable: true, value: 300 });
        Object.defineProperty(visualViewport, "offsetTop", { configurable: true, value: 40 });
        visualViewport.dispatchEvent(new Event("resize"));
      });
      for (const selector of [".tb-filter", ".tbmenu-list"]) {
        const box = await page.locator(selector).boundingBox();
        expect(box.y).toBeGreaterThanOrEqual(40); expect(box.y + box.height).toBeLessThanOrEqual(340);
        expect(box.height).toBeGreaterThanOrEqual(selector === ".tb-filter" ? 28 : 32);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }, { width, height: 844, hasTouch: true });
  }, 30_000);
}
it("P5 visit_history_not_quiet_recent survives toolbar remount and excludes face/cache/Current changes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    const read = () => page.evaluate(async () => (await window.__layoutModules.ui.readUiRecord(window.__layoutModules.visits.navigationVisitAddress)).value);
    const before = await read();
    await page.evaluate(() => { const { app, toolbar } = window.__layoutModules; app.App.route = { ...app.App.route, tab: "tasks", taskId: "t" }; toolbar.toolbarRouteChanged(); });
    await tickNavigationPicker(page);
    expect(await read()).toEqual(before);
    await (await showPanelSearch(page)).click();
    await page.locator(".tb-filter").fill("navigation-plan Workshop");
    const shortcut = page.locator('[data-workspace="nav-device/current"]');
    await shortcut.click();
    expect(await page.evaluate(() => window.__navigationHarness.navigations)).toEqual([]);
    expect(await read()).toEqual(before);
    await page.evaluate(async () => { const { toolbar } = window.__layoutModules; await toolbar.stopToolbar(); await toolbar.initToolbar(); });
    expect(await read()).toEqual(before);
    await page.evaluate(async () => { const { toolbar, visits, ui } = window.__layoutModules; await toolbar.stopToolbar(); visits.resetNavigationVisits(); await ui.wipeUiRecords(); });
    expect(await page.evaluate(async () => window.__layoutModules.ui.readUiRecord(window.__layoutModules.visits.navigationVisitAddress))).toBeUndefined();
  });
}, 40_000);

it("P3 watched_task_badges_update_without_reordering_or_double_counting", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await (await showPanelSearch(page)).click();
    const project = page.locator(`${grouped}[data-project="away-device/docs"]`);
    const before = await page.locator(grouped).evaluateAll((rows) => rows.map((row) => row.dataset.destination));
    await page.evaluate(async () => {
      const { tracker } = window.__layoutModules;
      await tracker.writeTasksRecord("away-device", "docs", tracker.tasksRecord([{ id: "attention", project_id: "docs", watched: true, status: "ready", unread_count: 3, updated_at: "2026-10-12T12:00:00Z" }]));
    });
    await page.waitForFunction(() => document.querySelector('[data-project="away-device/docs"] .badge')?.textContent === "3");
    expect(await project.locator(".badge").textContent()).toBe("3");
    expect(await page.locator(grouped).evaluateAll((rows) => rows.map((row) => row.dataset.destination))).toEqual(before);
    expect(await page.locator(".tb-filter").evaluate((field) => document.activeElement === field)).toBe(true);
  });
}, 30_000);

it("P4 guarded_navigation_focuses_persistent_destination_main_after_acceptance", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await page.evaluate(() => { window.__layoutModules.app.App.routeLeaveGuard = () => new Promise((resolve) => { window.__allowNavigation = resolve; }); });
    await (await showPanelSearch(page)).click();
    await page.locator(".tb-filter").fill("Café 文");
    await page.locator(`${grouped}[data-workspace="away-device/release"]`).click();
    expect(await page.evaluate(() => document.activeElement.id === "root")).toBe(false);
    expect(await page.evaluate(() => window.__navigationHarness.navigations.length)).toBe(0);
    await page.evaluate(() => window.__allowNavigation(false));
    expect(await page.evaluate(() => document.activeElement.id === "root")).toBe(false);
    await (await showPanelSearch(page)).click();
    await page.locator(".tb-filter").fill("Café 文");
    await page.locator(`${grouped}[data-workspace="away-device/release"]`).click();
    await page.evaluate(() => window.__allowNavigation(true));
    await page.waitForFunction(() => document.activeElement.id === "root");
    await page.evaluate(() => { document.querySelector("#root").innerHTML = '<h1>Late cached destination heading</h1>'; });
    expect(await page.evaluate(() => document.activeElement.id)).toBe("root");
  });
}, 30_000);

it("P4 the local workspace switcher dismisses the floating panel", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await page.locator("#inbox-open").click();
    expect(await page.evaluate(() => [document.body.dataset.layout, document.body.classList.contains("panel-open")])).toEqual(["workspace", true]);
    await page.locator('[data-select="workspace"]').tap();
    expect(await page.evaluate(() => [document.body.dataset.layout, document.body.classList.contains("panel-open")])).toEqual(["workspace", false]);
    expect(await page.locator('.tb-picker[data-list="workspaces"] .tb-filter').evaluate((field) => document.activeElement === field)).toBe(true);
  }, { width: 760, height: 844, hasTouch: true });
}, 30_000);

it("keeps Current on the standing project and reviews the standing workspace after browsing another device", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath, { theme: "dark" });
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const address = { deviceId: "nav-device", entityId: "", kind: "workspaces" };
      const rows = (await cache.readCached(address)).value;
      await cache.writeCached(address, rows.map((row) => row.id === "current"
        ? { ...row, active_review: { task_id: "standing-review", workspace_id: row.id } } : row));
    });
    const before = await page.evaluate(() => ({ hash: location.hash, history: history.length }));
    await page.keyboard.press("Control+k");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => document.activeElement.hasAttribute("data-navigation-browse-project"))).toBe(true);
    expect(await page.locator('[data-project="nav-device/build"]').textContent()).toContain("Current project");
    await captureLayout(page, "1621-desktop-dark-jump.png");
    await page.locator(".tb-filter").evaluate((field) => { window.__beforeBrowseFilter = field; });
    await page.locator('[data-navigation-browse-project="away-device/docs"]').click();
    expect(await page.locator(".tb-filter").evaluate((field) => field === window.__beforeBrowseFilter && field === document.activeElement)).toBe(true);
    expect(await page.locator(".tb-scope strong").textContent()).toBe("Docs · Laptop");
    expect(await page.locator(".tb-picker [data-menu-close]").count()).toBe(0);
    expect(await page.locator('.tbmenu [aria-current="page"]').count()).toBe(0);
    expect(await page.evaluate(() => ({ hash: location.hash, history: history.length }))).toEqual(before);
    await page.locator("[data-projects]").click();
    expect(await page.locator('[data-project="nav-device/build"]').textContent()).toContain("Current project");
    expect(await page.locator('[data-project="away-device/docs"]').textContent()).not.toContain("Current project");
    await page.keyboard.press("Escape");
    await page.locator('[data-select="workspace-actions"]').click();
    await expect.poll(() => page.locator("[data-workspace-review]").textContent()).toBe("View review");
    await captureLayout(page, "1621-desktop-dark-workspace-actions.png");
    await page.locator("[data-workspace-review]").click();
    expect(await page.evaluate(() => window.__navigationHarness.navigations)).toEqual([
      { name: "trackerTask", deviceId: "nav-device", projectId: "build", taskId: "standing-review" },
    ]);
  }, { width: 1280, height: 800 });
}, 40_000);

it("reveals long task ancestry on a narrow touch screen and keeps the conversation position", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath, { theme: "light", longNames: true, kind: "workspaceTask", inboxHeader: false });
    // The conversation stands in the floating panel on a phone. This fixture has
    // a stand-in chat and no inbox shell, so nothing is wired to the opener: the
    // layout controller opens the panel on the conversation.
    const showConversation = () => page.evaluate(async () => {
      const { layout } = window.__layoutModules;
      layout.revealFace("detail", { still: true });
      layout.setPanelOpen(true);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const body = document.querySelector("#conversation-host .rail-body");
      return { open: document.body.classList.contains("panel-open"), shown: getComputedStyle(body).visibility, tall: body.scrollHeight > body.clientHeight };
    });
    expect(await showConversation()).toEqual({ open: true, shown: "visible", tall: true });
    await page.evaluate(() => { document.querySelector(".rail-body").scrollTop = 180; });
    const before = await page.evaluate(() => ({ hash: location.hash, scroll: document.querySelector(".rail-body").scrollTop }));
    expect(before.scroll).toBe(180);
    await page.locator('[data-select="workspace"]').tap();
    expect(await page.evaluate(() => document.body.classList.contains("panel-open"))).toBe(false);
    const names = await page.locator('.tb-workspace-row[aria-current="page"] .mt').evaluateAll((nodes) =>
      nodes.map((node) => ({ text: node.textContent, width: node.clientWidth, contentWidth: node.scrollWidth })));
    expect(names).toHaveLength(1);
    expect(names[0].text).toContain("stress the narrow toolbar row");
    for (const name of names) expect(name.contentWidth).toBeLessThanOrEqual(name.width + 1);
    await captureLayout(page, "1621-phone-light-long-task.png");
    expect(await page.locator('.tb-workspace-row[aria-current="page"] .md').textContent()).toContain("Current");
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, "height", { configurable: true, value: 300 });
      Object.defineProperty(visualViewport, "offsetTop", { configurable: true, value: 32 });
      visualViewport.dispatchEvent(new Event("resize"));
    });
    const reachable = async (selector) => {
      const control = page.locator(selector);
      await control.scrollIntoViewIfNeeded();
      const box = await control.boundingBox();
      expect(box.y).toBeGreaterThanOrEqual(32);
      expect(box.y + box.height).toBeLessThanOrEqual(332);
      expect(await control.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      })).toBe(true);
    };
    await reachable('[data-workspace="nav-device/sibling"]');
    await reachable('[data-create="workspace"]');
    await reachable("[data-manage-workspaces]");
    await captureLayout(page, "1621-phone-light-reduced-viewport.png");
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => ({ hash: location.hash, scroll: document.querySelector(".rail-body").scrollTop }))).toEqual(before);
    expect(await showConversation()).toEqual({ open: true, shown: "visible", tall: true });
    expect(await page.evaluate(() => ({ hash: location.hash, scroll: document.querySelector(".rail-body").scrollTop }))).toEqual(before);
  }, { width: 320, height: 740, hasTouch: true });
}, 40_000);

for (const width of [320, 1280]) {
  const hasTouch = width < 900;

  it(`opens at workspace search and dismisses from the navbar at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath, { theme: "dark" });
      const trigger = page.locator('[data-select="workspace"]');
      const menu = page.locator('.tb-picker[data-list="workspaces"]');
      const search = menu.locator(".tb-filter");
      const activate = () => hasTouch ? trigger.tap() : trigger.click();
      const expectClosed = async () => {
        await menu.waitFor({ state: "detached" });
        expect(await trigger.getAttribute("aria-expanded")).toBe("false");
      };

      await activate();
      expect(await search.evaluate((field) => field === document.activeElement)).toBe(true);
      expect(await menu.locator(":scope > :first-child").getAttribute("class")).toBe("tb-search");
      expect(await menu.locator(".tbmenu-head, .tb-scope, [data-menu-close]").count()).toBe(0);
      await menu.locator('[data-create="workspace"]').waitFor();
      await menu.locator("[data-manage-workspaces]").waitFor();
      await captureLayout(page, `navbar-workspace-picker-${width}.png`);

      await activate();
      await expectClosed();
      expect(await trigger.evaluate((control) => control === document.activeElement)).toBe(true);
      await activate();
      await page.locator("#root").click({ position: { x: 12, y: 650 } });
      await expectClosed();
      await activate();
      await page.keyboard.press("Escape");
      await expectClosed();
      expect(await trigger.evaluate((control) => control === document.activeElement)).toBe(true);
      await page.locator("[data-project-return]").click();
      await page.waitForFunction(() => window.__layoutModules.app.App.route.name === "project");
    }, { width, height: 844, hasTouch });
  }, 40_000);

  it(`toggles and switches Inbox popovers at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath, { theme: "dark" });
      const jump = await showPanelSearch(page);
      const create = page.locator("#inbox-add .caret");
      const layout = page.locator("#inbox-header [data-layout-menu]");
      const activate = (control) => hasTouch ? control.tap() : control.click();
      const picker = page.getByRole("dialog", { name: "Jump to project or workspace" });
      const layoutMenu = page.getByRole("menu", { name: "Inbox layout" });

      await activate(jump);
      await picker.waitFor();
      await captureLayout(page, `inbox-jump-${width}.png`);
      await activate(jump);
      await picker.waitFor({ state: "detached" });

      await activate(jump);
      await activate(create);
      await picker.waitFor({ state: "detached" });
      expect(await create.getAttribute("aria-expanded")).toBe("true");
      // A phone's header closes the Inbox where wider ones offer layouts (#236).
      expect(await layout.isVisible()).toBe(!hasTouch);
      if (!hasTouch) {
        await activate(layout);
        expect(await create.getAttribute("aria-expanded")).toBe("false");
        await layoutMenu.waitFor();
        expect(await layoutMenu.locator(".menu-group-title").count()).toBe(0);
        await captureLayout(page, `inbox-layout-popover-${width}.png`);
        await activate(layout);
        await layoutMenu.waitFor({ state: "detached" });

        await activate(layout);
      }
      await activate(jump);
      expect(await create.getAttribute("aria-expanded")).toBe("false");
      await layoutMenu.waitFor({ state: "detached" });
      await picker.waitFor();
      await activate(page.locator("#inbox-header").locator(".inbox-title"));
      await picker.waitFor({ state: "detached" });
      expect(await jump.isVisible()).toBe(true);
    }, { width, height: 844, hasTouch });
  }, 40_000);

  it(`fits the dynamic Create rows at both Inbox edges at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath, { theme: "dark" });
      await showPanelSearch(page);
      await page.evaluate(async () => {
        const { ui } = window.__layoutModules;
        await ui.writeUiRecord({ deviceId: "", entityId: "", kind: "ui-filter", sub: "inbox:face" }, { view: "projects" });
      });
      await page.locator('#inbox-list[data-view="projects"]').waitFor({ state: "attached" });
      await page.emulateMedia({ reducedMotion: "reduce" });
      const opener = page.locator("#inbox-add .caret");
      const menu = page.locator("#inbox-add .splitmenu");
      const activate = () => hasTouch ? opener.tap() : opener.click();

      for (const edge of ["left", "right"]) {
        await opener.evaluate((button, side) => {
          const host = button.closest("#inbox-add");
          host.style.position = "relative";
          host.style.left = "";
          const rail = button.closest("#inbox-rail").getBoundingClientRect();
          const box = button.getBoundingClientRect();
          const delta = side === "left" ? rail.left - box.left : Math.min(innerWidth, rail.right) - box.right;
          host.style.left = `${delta}px`;
        }, edge);
        await activate();
        await menu.waitFor();
        if (edge === "left") {
          await page.evaluate(async () => {
            const { cache } = window.__layoutModules;
            await cache.writeCached({ deviceId: "nav-device", entityId: "", kind: "environment-support" },
              { list: true, create: true, createProject: true, addedSources: true });
          });
        }
        await menu.getByRole("menuitem", { name: "New workspace" }).waitFor();
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        expect(await menu.locator(".mi .mt").allTextContents()).toEqual(["New Agent", "New Task", "New Project", "New workspace"]);
        const geometry = await menu.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const rail = element.closest("#inbox-rail").getBoundingClientRect();
          const labels = [...element.querySelectorAll(".mt")];
          return {
            contained: bounds.left >= Math.max(0, rail.left) && bounds.right <= Math.min(innerWidth, rail.right),
            noScroll: element.scrollWidth === element.clientWidth,
            visible: labels.every((label) => {
              const box = label.getBoundingClientRect();
              return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
            }),
            singleLine: labels.every((label) => {
              const range = document.createRange();
              range.selectNodeContents(label);
              const [line] = range.getClientRects();
              return range.getClientRects().length === 1 && line.left >= bounds.left && line.right <= bounds.right;
            }),
          };
        });
        expect(geometry).toEqual({ contained: true, noScroll: true, visible: true, singleLine: true });
        await captureLayout(page, `inbox-create-${width}-${edge}.png`);
        await activate();
        await menu.waitFor({ state: "hidden" });
      }
    }, { width, height: 844, hasTouch });
  }, 40_000);
}
