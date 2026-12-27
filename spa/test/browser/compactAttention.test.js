import { expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { columns, task } from "../trackerWireFixture.js";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const modules = {
  rail: "src/core/agentRail.js", menu: "src/core/agentMenuView.js", sheet: "src/core/taskSubtaskSheet.js",
  cache: "src/core/alertCache.js", store: "src/core/alertStore.js",
};
const phone = { width: 320, height: 640, hasTouch: true, moduleGroups: [Object.values(modules)] };

it("keeps both halves in a rail face, the agent menu and each sub-task tab at 320px", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, '<div id="faces"></div><div class="tbmenu"></div>', { basePath,
      styles: `@import url("${basePath}src/styles/tasks.css"); .tbmenu { top:48px; }` });
    await loadBrowserModules(page, modules, basePath);
    const filters = ["open", "done", "closed", "later"];
    const tasks = filters.map((id, index) => task({ id, number: index + 1, title: "Very long name ".repeat(20) }));
    const alerts = [alertOf(), ...tasks.map(({ id, number }) => alertOf({ kind: "update",
      source: { kind: "task", task_id: id, number, comment_id: "tc-1" }, place: { project_id: "proj-1", task_ids: [id] } }))];
    await page.evaluate(async ({ tasks, alerts }) => {
      const { rail, menu, cache, store } = window.__layoutModules;
      const place = { deviceId: "device", projectId: "proj-1" };
      const name = tasks[0].title;
      await cache.rememberAlertSupport(place.deviceId, { alerts: { v1: true } });
      await cache.writeOpenAlerts(place.deviceId, { alerts, revision: 1 });
      await store.loadAlerts([place.deviceId]);
      const face = { type: "agent", id: "agent-1", title: name, pattern: 1, asks: 1, unread: 1234 };
      document.querySelector("#faces").innerHTML = rail.bubbleHtml(face);
      const agent = { ...place, agentId: face.id, key: face.id, standing: { state: "idle" }, route: { name: "project", ...place },
        name, unreadCount: face.unread };
      const model = { projectAgents: [agent], active: [], finished: [] };
      document.querySelector(".tbmenu").innerHTML = menu.agentMenuEntries(model, {})[0].html;
    }, { alerts, tasks });
    const face = page.locator(".rail-bubble");
    const pill = face.locator(".rail-count");
    expect(await pill.textContent()).toBe("?99+");
    expect(await face.getAttribute("aria-label")).toContain("1 question, 1234 unread");
    expect(await pill.evaluate((badge) => {
      const outer = badge.parentElement.getBoundingClientRect(), inner = badge.getBoundingClientRect();
      return inner.left >= outer.left && inner.right <= outer.right && badge.scrollWidth <= badge.clientWidth + 1;
    })).toBe(true);
    const menu = page.locator(".tb-agent-row");
    expect(await menu.getAttribute("aria-label")).toContain("1 question, 1234 unread");
    expect(await menu.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);

    await page.evaluate(({ tasks, columns }) => {
      document.body.innerHTML = "<button>Show all</button>";
      const { sheet } = window.__layoutModules;
      const place = { deviceId: "device", projectId: "proj-1" };
      const dialog = sheet.openSubtaskSheet({ place, opener: document.querySelector("button"), draft: "" });
      const byId = (value) => Object.fromEntries(tasks.map((row) => [row.id, value(row)]));
      dialog.sync({ lists: byId((row) => [row]), nested: byId(() => []), columns, asks: [], pending: new Set(),
        unreadByChild: new Map(tasks.map(({ id }) => [id, { total: 1234, own: 1234 }])), reviewsHtml: "", message: "" });
    }, { columns: columns(), tasks });
    const tabs = page.getByRole("tablist");
    expect(await tabs.locator(".task-unread").allTextContents()).toEqual(filters.map(() => "!99+"));
    expect(await tabs.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
    const later = page.getByRole("tab", { name: "Later 1, 1 update, 1234 unread" });
    await later.tap();
    expect(await later.getAttribute("aria-selected")).toBe("true");
  }, phone);
}, 30_000);
