import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const longName = "Release readiness checks";

async function mountDashboard(page, basePath) {
  await mountLayout(page, '<main id="tasks"></main>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block;padding:12px} main{max-width:760px;margin:auto}`,
  });
  await loadBrowserModules(page, {
    model: "src/core/trackerDashboardModel.js", render: "src/core/trackerDashboardRender.js",
  }, basePath);
  await page.evaluate((longName) => {
    const { model, render } = window.__layoutModules;
    const projectKey = "dev/build";
    const workspaces = ["Alert snooze", "Releases", "Web", "Desktop"].map((name, i) => ({ projectKey, entity_id: String(i), name }));
    const items = ["Alert snooze", longName, "Reviewer", "Reviewer"].map((name, i) => ({
      projectKey, entity_id: String(i), agents: [{ id: "a" + i, name, working: i < 2, provider: i % 2 ? "claude" : "codex" }],
    }));
    const task = (number, title, agent_id) => ({
      id: String(number), number, title, status: "ready", assignee: agent_id ? { kind: "agent", agent_id } : null,
    });
    const tasks = [
      task(748, "Snooze a single alert", "a0"),
      task(747, "Prepare the release"),
      { ...task(749, "Check release notes", "a1"), links: { parent_task_id: "747" } },
      task(746, "Check keyboard navigation", "a2"),
      { ...task(745, "Review menu spacing", "a3"), dependencies: { blocked: true } },
    ];
    const sections = model.dashboardSections(tasks, {
      feed: { items, workspaces }, projectKey, subtaskSupport: { listSubtasks: true },
      activityByAgent: { a1: "Checking links" },
    });
    const paint = (dashboardTab) => render.paintTaskDashboard(document.querySelector("main"), sections, {
      dashboardTab, href: task => "#" + task.id, onDashboardTab: paint,
    });
    paint("needsYou");
  }, longName);
  await page.locator('[data-dashboard-tab="active"]').click();
  await page.mouse.move(0, 0);
}

for (const [width, theme] of [[390, "dark"], [1440, "light"], [320, "dark"], [320, "light"]]) {
  it(`identifies each Active holder at ${width}px in ${theme} mode`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountDashboard(page, basePath);
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await captureLayout(page, `workers-${width}-${theme}.png`);
      const row = (number) => page.locator(`[data-task="${number}"] .task-dashboard-link`);
      expect(await page.getByRole("link", {
        name: "#748 Snooze a single alert Working · Agent Alert snooze", exact: true,
      }).count()).toBe(1);
      expect(await row(748).locator('[data-harness-icon="codex"]').count()).toBe(1);
      expect(await row(747).ariaSnapshot()).toContain(`Sub-task #749 · Working · Agent ${longName} · Checking links`);
      expect(await row(747).locator('[data-harness-icon="claude"]').count()).toBe(1);
      expect(await row(746).ariaSnapshot()).toContain("Assigned · Agent Reviewer · Workspace Web · Ready");
      expect(await row(745).ariaSnapshot()).toContain("Blocked · Agent Reviewer · Workspace Desktop · Ready");
      expect(await page.locator(".task-dashboard-link").evaluateAll(links =>
        links.every(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth))).toBe(true);
      expect(await row(746).locator(".task-dashboard-name").evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
      if (width === 320) {
        const name = row(747).locator(".task-dashboard-name");
        expect(await name.evaluate(el => el.clientWidth > 24 && el.scrollWidth > el.clientWidth &&
          getComputedStyle(el).textOverflow === "ellipsis")).toBe(true);
      }
      await row(748).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL(/#748$/);
    }, { width, height: 580 });
  }, 30_000);
}
