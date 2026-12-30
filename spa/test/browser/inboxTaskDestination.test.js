import { expandInboxGroup, groupInboxBy, inboxTaskSelector, projectGroup } from "./inboxGrouping.mjs";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { savedLayoutModules, standSavedLayout } from "./hostedChatShell.mjs";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { app: "src/app.js", cache: "src/core/localCache.js",
  tracker: "src/core/trackerCache.js", feed: "src/core/taskFeed.js", inbox: "src/core/inboxView.js",
  contexts: "src/core/deviceContexts.js", host: "src/core/conversationHost.js",
  opener: "src/core/inboxOpener.js", ...savedLayoutModules };
const session = await useLayoutSession([], [Object.values(modules)]);

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

// Both groupings open a watched task's conversation beside the page.
const TASK_PAGE = { assigned: "#/device/inbox-device/project/p1/tasks/assigned",
  unassigned: "#/device/inbox-device/project/p1/tasks/unassigned" };
const currentTask = page => page.locator('#inbox-list button[data-conversation-key][aria-current="page"]');

async function open(page, row, id) {
  await row.locator(".conversation-name").click();
  await page.waitForFunction(id => window.__taskChats.at(-1) === id, id);
  return page.evaluate(() => ({ hash: location.hash, shown: document.querySelector("#conversation-host").dataset.conversation,
    discussion: document.querySelector("#task-chat [data-stub-task]")?.dataset.stubTask }));
}

const opened = id => ({ hash: "#/inbox", shown: "task", discussion: id });

it.each(["inbox", "projects"])("opens assigned and unassigned cached %s tasks and marks only the clicked row current", async grouping => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountLayout(page, body, { basePath });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(standSavedLayout, { preferred: "two" });
    await page.evaluate(async () => {
      const { app, cache, tracker, feed, inbox, contexts, host, opener } = window.__layoutModules;
      const deviceId = "inbox-device";
      const projectId = "p1";
      const projectKey = `${deviceId}/${projectId}`;
      const now = new Date().toISOString();
      const project = { id: projectId, project_id: projectId, deviceId, projectKey, name: "Build", entity_id: "project-run" };
      const workspace = { id: "w1", project_id: projectId, deviceId, projectKey, workspaceKey: `${deviceId}/w1`,
        name: "Task workspace", entity_id: "workspace-run", status: "ready", managed: true, directories: [] };
      const tasks = [
        { id: "assigned", number: 1, title: "Assigned task", assignee: { kind: "agent", agent_id: "a1" },
          identities: { a1: { agent_id: "a1", available: true, workspace_id: "w1", name: "Worker" } } },
        { id: "unassigned", number: 2, title: "Unassigned task", assignee: null, identities: {} },
      ].map((task) => ({ ...task, project_id: projectId, state: "open", status: "in_progress", watched: true,
        body: "", labels: [], priority: "none", attachments: [], trackers: [],
        links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
        created_at: now, updated_at: now }));
      app.App.devices = [{ id: deviceId, name: "Fixture machine" }];
      app.App.route = { name: "inbox" };
      app.App.gated = false;
      app.App.deviceFilter = null;
      await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
      await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, [workspace]);
      await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], runs: [] });
      await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(tasks, []));
      for (const task of tasks) await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task, []));
      history.replaceState(null, "", "#/inbox");
      // A machine the reader is connected to, and a discussion standing in for
      // the task chat (another slice's module): what the host mounts, and where.
      contexts.adoptDeviceSession({ deviceId, call: async () => ({}), close() {}, peer() {}, onCarrier() {}, onPush() {} });
      window.__taskChats = [];
      host.initConversationHost({ mountTaskChat(element, { taskId, onOpenInProject }) {
        window.__taskChats.push(taskId);
        element.innerHTML = `<p data-stub-task="${taskId}">Discussion</p>
          <button type="button" data-stub-open>Open in project</button>`;
        element.querySelector("[data-stub-open]").onclick = () => onOpenInProject({ name: "trackerTask", deviceId, projectId, taskId });
        return { setHeader() {}, focusComposer() {}, feedMoved() {}, visibilityChanged() {}, dispose() { element.innerHTML = ""; } };
      } });
      // The shell normally mounts the opener so it hides when the Inbox is docked.
      opener.mountInboxOpener(document.querySelector("#inbox-open"));
      app.initRouter();
      inbox.mountInboxList();
      await feed.startFeed();
    });
    if (grouping === "projects") {
      await groupInboxBy(page, grouping);
      await expandInboxGroup(projectGroup(page, "inbox-device/p1"));
    } else {
      for (const id of ["idle", "working"]) await expandInboxGroup(page.locator(`[data-inbox-group="${id}"]`));
    }
    const task = id => page.locator(`${inboxTaskSelector(id)} button[data-conversation-key]`);
    const assigned = task("assigned");
    const unassigned = task("unassigned");
    expect(await open(page, assigned, "assigned")).toEqual(opened("assigned"));
    expect(await currentTask(page).getAttribute("data-conversation-key")).toBe(await assigned.getAttribute("data-conversation-key"));
    expect(await open(page, unassigned, "unassigned")).toEqual(opened("unassigned"));
    expect(await currentTask(page).getAttribute("data-conversation-key")).toBe(await unassigned.getAttribute("data-conversation-key"));
    // Open in project is what takes the page to the discussion's task.
    await page.locator("#task-chat [data-stub-open]").click();
    await page.waitForFunction((hash) => location.hash === hash, TASK_PAGE.unassigned);
    expect(await currentTask(page).getAttribute("data-conversation-key")).toBe(await unassigned.getAttribute("data-conversation-key"));
  }, { width: 1320, height: 840 });
}, 60_000);
