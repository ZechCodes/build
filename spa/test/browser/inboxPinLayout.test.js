// Both Inbox layouts and the controls share one cached choice, including
// while a whole conversation's notifications are quiet.
import { expect, it } from "vitest";
import { columns, comment, task } from "../trackerWireFixture.js";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { groupInboxBy, inboxTaskSelector } from "./inboxGrouping.mjs";
import { actionsAreReachable, revealActions, rowAction } from "./inboxRowPress.mjs";
import { mountSidePanel, sidePanelModuleGroups, SIDE_PANEL_DEVICE as deviceId, SIDE_PANEL_PROJECT as projectId } from "./sidePanelSeed.mjs";

const modules = { tracker: "src/core/trackerCache.js", alerts: "src/core/alertCache.js", themes: "src/core/theme.js" };
const session = await useLayoutSession([], sidePanelModuleGroups(modules));
const pinned = '#inbox-list [data-inbox-group="pinned"]';
const taskId = "task-842";
const sizes = [{ width: 1440, height: 900, hasTouch: false }, { width: 390, height: 844, hasTouch: true }];

async function seed(page, basePath) {
  await mountSidePanel(page, basePath, { preferred: "one", motion: "reduce", modules });
  const active = task({ id: taskId, project_id: projectId, number: 842, title: "Release checklist",
    body: "Review the changes on desktop and mobile before publishing the release notes.",
    status: "in_progress", watched: true, level: "messages", unread_count: 2,
    inbox_pinned_at: "2026-12-30T12:25:00.000000000Z" });
  const quiet = task({ id: "task-843", project_id: projectId, number: 843, title: "Update the project guide",
    status: "in_review", watched: true, level: "messages", unread_count: 5, snooze: { until: null },
    inbox_pinned_at: "2026-12-30T12:26:00.000000000Z" });
  const entries = [comment({ task_id: taskId, body: "The desktop checklist is ready. Please include the mobile screenshots." })];
  await page.evaluate(async ({ deviceId, projectId, active, quiet, entries, columns }) => {
    const { cache, tracker, alerts, layout } = window.__layoutModules;
    const entityId = "panel-project-run";
    await alerts.rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await cache.writeCached({ deviceId, entityId: "", kind: "device-method-support" }, { methods: ["inbox.pin", "agent.rename", "inbox.snooze", "inbox.completeChat"] });
    const address = { deviceId, entityId, kind: "row" };
    const row = (await cache.readCached(address)).value;
    const [lead, reviewer] = row.agents;
    Object.assign(lead, { name: "Build", topic: "Release planning", level: "messages", inbox_pinned_at: "2026-12-30T12:24:00.000000000Z" });
    Object.assign(reviewer, { name: "Reviewer", topic: "Mobile layout", level: "messages" });
    await cache.writeCached(address, row);
    const bodies = ["What remains for the release?", "The desktop checks passed. The mobile review is next.", "Keep the checklist handy."];
    await cache.writeCached({ deviceId, entityId, kind: "thread", sub: lead.id }, {
      items: bodies.map((body, index) => ({ type: "message", data: { sequence: index + 1, role: index === 1 ? "agent" : "user",
        body, created_at: new Date().toISOString(), delivery_status: "seen" } })), deliveredSequence: 3,
    });
    await tracker.writeTaskRecord(deviceId, projectId, active.id, tracker.taskRecord(active, entries));
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([active, quiet], columns));
    layout.revealFace("list", { still: true });
  }, { deviceId, projectId, active, quiet, entries, columns: columns() });
}

for (const viewport of sizes) {
  it(`keeps pins visible and snoozes quiet across Inbox surfaces at ${viewport.width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(6000);
      await seed(page, basePath);
      const capture = async (name) => {
        for (const theme of ["light", "dark"]) {
          await page.evaluate(value => window.__layoutModules.themes.applyTheme(value), theme);
          await page.evaluate(() => document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))));
          await captureLayout(page, `pins-${viewport.width}-${theme}-${name}.png`);
        }
      };
      const rows = page.locator(`${pinned} .conversation-row`);
      const quiet = page.locator(`${pinned} ${inboxTaskSelector("task-843")}`);
      const taskRow = page.locator(`${pinned} ${inboxTaskSelector(taskId)}`);
      for (const face of ["inbox", "projects"]) {
        await groupInboxBy(page, face);
        await quiet.getByText("zzz", { exact: true }).waitFor();
        expect(await rows.count()).toBe(3);
        // Pins occupy the top of the list, so even the first heading needs a divider.
        const first = page.locator(".inbox-open > section[data-inbox-group]:visible").first();
        expect.soft(await first.evaluate(node => getComputedStyle(node).borderTopWidth)).toBe("1px");
        expect(await rows.nth(1).innerText()).toContain("Release checklist");
        expect(await quiet.locator(".conversation-count").count()).toBe(0);
        expect(await page.locator(`#inbox-list ${inboxTaskSelector("task-843")}`).count()).toBe(1);
        await page.mouse.move(0, 0);
        await capture(face);
      }
      const agentRow = rows.first();
      const press = (target) => viewport.hasTouch ? target.tap() : target.click();
      await revealActions(page, agentRow, viewport);
      await rowAction(agentRow, "rename").waitFor();
      expect(await actionsAreReachable(agentRow)).toBe(true);
      const actions = await agentRow.locator("[data-row-action]").evaluateAll(nodes => nodes.map(node => node.dataset.rowAction));
      expect(actions[actions.indexOf("unpin") + 1]).toBe("rename");
      await capture("rename");
      await press(rowAction(agentRow, "rename"));
      const editor = page.getByRole("dialog", { name: "Edit agent" });
      expect(await editor.getByRole("textbox", { name: "Name" }).inputValue()).toBe("Build");
      await press(editor.getByRole("button", { name: "Cancel" }));
      await editor.waitFor({ state: "detached" });
      await revealActions(page, taskRow, viewport);
      expect(await actionsAreReachable(taskRow)).toBe(true);
      await rowAction(taskRow, "unpin").waitFor();
      await capture("row");
      await page.mouse.move(0, 0);
      await press(agentRow.locator(".conversation-name"));
      const head = page.locator("#conversation-host [data-inbox-pin]:visible");
      await head.waitFor();
      expect(await head.getAttribute("aria-pressed")).toBe("true");
      await capture("agent");
      await page.getByRole("button", { name: /^Back to Inbox/ }).click();
      await taskRow.locator("button[data-conversation-key]").click({ position: { x: 20, y: 14 } });
      await page.locator("#conversation-host .task-chat-header [data-inbox-pin]").waitFor();
      expect(await head.getAttribute("aria-pressed")).toBe("true");
      await capture("task");
      await page.getByRole("button", { name: /^Back to Inbox/ }).click();
      if (viewport.hasTouch) await page.locator("#inbox-header").getByRole("button", { name: "Close Inbox" }).click();
      await page.evaluate(hash => { location.hash = hash; }, `#/device/${deviceId}/project/${projectId}/tasks/${taskId}`);
      const menu = page.locator('[data-task-more-menu]:visible').last();
      await menu.locator("[data-task-more]").click();
      const option = menu.locator('[data-action="inbox-pin"]');
      await option.waitFor();
      expect((await option.innerText()).trim()).toBe("Unpin");
      await capture("menu");
    }, viewport);
  }, 45_000);
}
