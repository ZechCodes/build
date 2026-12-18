import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { savedLayoutModules, standSavedLayout } from "./hostedChatShell.mjs";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

// The grouped Inbox lists watched tasks as conversation rows and marks the
// open one with aria-current; Projects keeps its .inbox-entry rows (#1610).
// An Inbox row opens its discussion in the conversation host and the page
// stays where it is until Open in project is pressed (#1667); a Projects row
// is a page link, as it always was. Side by side (Two columns) the list stays
// in view beside the discussion, so a second row can be pressed.
const TASK_PAGE = { assigned: "#/device/inbox-device/project/p1/tasks/assigned",
  unassigned: "#/device/inbox-device/project/p1/tasks/unassigned" };
const FACES = {
  inbox: {
    layout: "two",
    row: (key) => `#inbox-list .conversation-row[data-kind="task"][data-key="${key}"] button`,
    current: '#inbox-list .conversation-row:has(> button[aria-current="page"])',
    async reveal(page) {
      // Folded groups paint only their counts until opened.
      await page.waitForFunction(() => [...document.querySelectorAll("#inbox-list [data-inbox-group] > button span")]
        .reduce((sum, count) => sum + Number(count.textContent || 0), 0) >= 2);
      const headings = page.locator('#inbox-list [data-inbox-group]:visible > button[aria-expanded="false"]');
      while (await headings.count()) await headings.first().click();
    },
    async open(page, row, id) {
      await row.click();
      await page.waitForFunction((id) => window.__taskChats.at(-1) === id, id);
      // The page behind has not moved.
      return page.evaluate(() => ({ hash: location.hash, shown: document.querySelector("#conversation-host").dataset.conversation,
        discussion: document.querySelector("#task-chat [data-stub-task]")?.dataset.stubTask }));
    },
    opened: (id) => ({ hash: "#/inbox", shown: "task", discussion: id }),
  },
  projects: {
    // The assigned task's link names its agent, whose conversation takes the
    // detail pane: in Two columns the list stays beside it.
    layout: "two",
    row: (key) => `#inbox-list .inbox-entry[data-key="${key}"]`,
    current: "#inbox-list .inbox-entry.active",
    async reveal() {},
    async open(page, row, id) {
      await row.click();
      const destination = id === "assigned"
        ? "#/device/inbox-device/project/p1/workspace/w1/tasks/assigned?agent=a1" : TASK_PAGE.unassigned;
      await page.waitForFunction((hash) => location.hash === hash, destination);
      return { hash: destination };
    },
    opened: (id) => ({ hash: id === "assigned"
      ? "#/device/inbox-device/project/p1/workspace/w1/tasks/assigned?agent=a1" : TASK_PAGE.unassigned }),
  },
};

const currentKeys = (page, face) => page.locator(face.current).evaluateAll((rows) => rows.map((row) => row.dataset.key));

it.each(Object.keys(FACES))("opens assigned and unassigned cached %s tasks and marks only the clicked row current", async (faceName) => {
  const face = FACES[faceName];
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, body, { basePath });
    await loadBrowserModules(page, { app: "src/app.js", cache: "src/core/localCache.js",
      tracker: "src/core/trackerCache.js", feed: "src/core/taskFeed.js", inbox: "src/core/inboxView.js",
      contexts: "src/core/deviceContexts.js", host: "src/core/conversationHost.js", ...savedLayoutModules }, basePath);
    await page.evaluate(standSavedLayout, { preferred: face.layout });
    await page.evaluate(async (faceName) => {
      const { app, cache, tracker, feed, inbox, contexts, host } = window.__layoutModules;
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
      host.initConversationHost({ mountTaskChat(element, { taskId }) {
        window.__taskChats.push(taskId);
        element.innerHTML = `<p data-stub-task="${taskId}">Discussion</p>
          <button type="button" data-chat-open-project>Open in project</button>`;
        return { setHeader() {}, focusComposer() {}, feedMoved() {}, visibilityChanged() {}, dispose() { element.innerHTML = ""; } };
      } });
      app.initRouter();
      inbox.mountInboxList();
      inbox.setInboxView(faceName);
      await feed.startFeed();
    }, faceName);
    await face.reveal(page);
    const assigned = page.locator(face.row("tracker_task:assigned"));
    const unassigned = page.locator(face.row("tracker_task:unassigned"));
    await assigned.waitFor();
    await unassigned.waitFor();
    expect(await face.open(page, assigned, "assigned")).toEqual(face.opened("assigned"));
    expect(await currentKeys(page, face)).toEqual(["tracker_task:assigned"]);
    expect(await face.open(page, unassigned, "unassigned")).toEqual(face.opened("unassigned"));
    expect(await currentKeys(page, face)).toEqual(["tracker_task:unassigned"]);
    if (faceName !== "inbox") return;
    // Open in project is what takes the page to the discussion's task.
    await page.locator("#task-chat [data-chat-open-project]").click();
    await page.waitForFunction((hash) => location.hash === hash, TASK_PAGE.unassigned);
    expect(await currentKeys(page, face)).toEqual(["tracker_task:unassigned"]);
  }, { width: 1320, height: 840 });
}, 60_000);
