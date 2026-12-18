import { expect, it } from "vitest";
import { captureLayout, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const PAGE = "#/inbox";
const devices = [{ id: "goblin", name: "Goblin" }, { id: "beast", name: "the-beast" }];

async function seedProjects({ devices, preferred, path }) {
  const { app, cache, contexts, feed, layout, shell, tracker, ui } = window.__layoutModules;
  const now = new Date().toISOString();
  await cache.writeCached(cache.DEVICES_ADDRESS, devices);
  for (const { id: deviceId, name } of devices) {
    const projectId = "build";
    const entityId = "project-run";
    const projectKey = `${deviceId}/${projectId}`;
    const project = { id: projectId, project_id: projectId, deviceId, projectKey, name: "Build", entity_id: entityId };
    const agent = { id: "coordinator", name: "Coordinator", topic: `Chat on ${name}`, ordinal: 1, provider: "codex", watched: true };
    const row = { kind: "project", project_id: projectId, entity_id: entityId, projectKey, deviceId,
      pinned_agent_id: agent.id, anchor: now, last_activity: now, agents: [agent] };
    const write = (kind, value, entity = "", sub) => cache.writeCached({ deviceId, entityId: entity, kind, sub }, value);
    await write("projects", [project]);
    await write("workspaces", []);
    await write("feed", { items: [row], runs: [row], projects: [project], workspaces: [] });
    await write("row", row, entityId);
    await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `Message from ${name}` } }],
      deliveredSequence: 1 }, entityId, agent.id);
    const task = { id: "same-task", project_id: projectId, number: 13, title: `Task on ${name}`,
      body: "", state: "open", status: "in_progress", watched: true, created_at: now, updated_at: now };
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([task], []));
    await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task, []));
    contexts.knownDeviceContext(deviceId);
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: preferred });
  Object.assign(app.App, { devices, selectedDeviceId: devices[0].id, deviceFilter: null, gated: false });
  history.replaceState(null, "", path);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  app.render();
  window.__layoutModules.inbox.setInboxView("projects");
  if (preferred === "workspace") layout.revealFace("list", { still: true });
}

async function readPage(page) {
  return page.evaluate(() => ({ url: location.href, route: window.__layoutModules.app.App.route }));
}

async function roundTrip(page, row, heading, name, kind, before, split) {
  await row.waitFor();
  if (kind === "agent") await row.click();
  else {
    await row.locator("[data-project-conversation]").focus();
    await page.keyboard.press("Enter");
  }
  await page.locator(`#conversation-host[data-conversation="${kind}"]`).waitFor({ timeout: 4000 });
  expect(await readPage(page)).toEqual(before);
  await heading.waitFor({ timeout: 4000 });
  const up = page.getByRole("button", { name: "Back to Projects" });
  await up.waitFor({ timeout: 4000 });
  expect(await up.locator("svg.lucide-arrow-up").count()).toBe(1);
  if (split) {
    expect(await row.isVisible()).toBe(true);
    expect(await row.getAttribute("aria-current")).toBe("true");
  }
  await captureLayout(page, `projects-${name}-${kind}-${split ? "two" : "narrow"}.png`);
  await up.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.closest('.inbox-entry[aria-current="true"]'));
  expect(await row.evaluate((element) => element === document.activeElement.closest(".inbox-entry"))).toBe(true);
  expect(await readPage(page)).toEqual(before);
  expect(await page.locator("#inbox-list").getAttribute("data-view")).toBe("projects");
}

it.each([
  { preferred: "two", width: 1440, height: 840 },
  { preferred: "workspace", width: 390, height: 760 },
])("returns to the exact Projects row on both devices in $preferred", async ({ preferred, width, height }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountLayout(page, hostedShellHtml({ conversation: "none" }), { basePath });
    await loadChatOverviewModules(page, basePath, { ...sidePanelModules, tracker: "src/core/trackerCache.js",
      inbox: "src/core/inboxView.js" });
    await page.evaluate(seedProjects, { devices, preferred, path: PAGE });
    const before = await readPage(page);
    expect(before.url.endsWith(PAGE)).toBe(true);
    for (const { id, name } of devices) {
      const project = page.locator(`.inbox-project[data-project="${id}/build"]`);
      await project.getByText(name, { exact: true }).waitFor();
      await roundTrip(page, project.locator(".inbox-project-agent"), page.getByText(`Message from ${name}`, { exact: true }),
        id, "agent", before, preferred === "two");
      await roundTrip(page, project.locator('[data-key="tracker_task:same-task"]'),
        page.locator("#task-chat h2").getByText(`Task on ${name}`, { exact: true }), id, "task", before, preferred === "two");
    }
  }, { width, height });
}, 60_000);
