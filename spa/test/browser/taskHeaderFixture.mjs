import { readFile } from "node:fs/promises";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

const answer = JSON.parse(await readFile(new URL("../../../fixtures/api/v1/tasks.get.json", import.meta.url), "utf8"));
const { result: { columns } } = JSON.parse(await readFile(new URL("../../../fixtures/api/v1/tasks.columns.json", import.meta.url), "utf8"));

export const headerModules = {
  cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", waitingOn: "src/core/taskWaitingOnSupport.js",
  reviewSupport: "src/core/taskReviewSupport.js", subtasks: "src/core/taskSubtaskSupport.js",
  alertCache: "src/core/alertCache.js",
};
export const headerWidths = [390, 1280];
export const headerViewport = (width) => ({ width, height: width === 1280 ? 800 : 844 });

function headerRecord({ longTimeline = false, parent = null, status } = {}) {
  const { task, timeline } = structuredClone(answer.result);
  if (status) {
    task.status = status;
    task.state = status === "closed" ? "closed" : "open";
  }
  task.number = 1432;
  task.read_through = timeline[2].id;
  task.title = "Task header chips + info modal";
  task.body = "Bring the task's status, priority, labels and assignee into the header. Keep the description and discussion on one reading column.";
  task.labels = ["ui", "task page", "mobile"];
  task.dependencies = { blocked: false, waiting_on: [], blocks: [], blocks_count: 0 };
  task.links.branches = [];
  task.links.commits = [];
  task.linked_reviews = [];
  task.parent = parent;
  task.links.parent_task_id = parent?.id ?? null;
  const identity = task.identities[task.assignee.agent_id];
  identity.name = "Header builder";
  identity.workspace_name = "Task header";
  const comment = {
    ...timeline[2], body: "The metadata is now easy to find on the phone. I'll check that the task controls stay open when fresh updates arrive.",
  };
  if (!longTimeline) return { task, timeline: [timeline[0], comment] };
  task.title = "Keep the task header and its actions together while reading a long activity timeline";
  // The header scroll scenarios start at the task description.
  task.read_through = null;
  task.unread_count = 0;
  return { task, timeline: [timeline[0], ...Array.from({ length: 24 }, (_, index) => ({
    ...comment, id: `header-comment-${index.toString().padStart(2, "0")}`,
  }))] };
}

export async function mountTaskHeaderFixture(page, basePath, options = {}) {
  await mountLayout(page, '<main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-header-fixture" class="task-surface"></div></div></main>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css");
      @import url("${basePath}src/styles/surfaces.css");
      html,body{height:100%;margin:0} body{display:block} #tabbody{height:100%}`,
  });
  await loadBrowserModules(page, headerModules, basePath);
  await page.evaluate(async ({ record, commentId, statusColumns, alerts }) => {
    const { cache, taskPage, waitingOn, reviewSupport, subtasks, alertCache } = window.__layoutModules;
    const { task } = record;
    const deviceId = "header-device";
    const projectId = task.project_id;
    const projectKey = `${deviceId}/${projectId}`;
    const identity = task.identities[task.assignee.agent_id];
    const owner = task.links.conversation_ids[0];
    const feed = {
      projects: [{ id: projectId, name: "Build", projectKey }],
      workspaces: [{ id: identity.workspace_id, name: identity.workspace_name, run_id: owner, projectKey }],
      items: [{ run_id: owner, projectKey, agents: [{ id: identity.agent_id, name: identity.name, provider: identity.provider }] }],
    };
    const writeTask = (next) => cache.writeTaskRecord(deviceId, projectId, task.id, next);
    const writes = [];
    async function callRpc(method, params) {
      if (method === "tasks.attach") {
        return { name: params.filename, path: `/store/${params.filename}`, mime: "text/plain", size: 13 };
      }
      if (statusColumns.length && method === "tasks.update") {
        writes.push({ method, params });
        Object.assign(task, { status: params.status, state: "open" });
        return { task: { ...task } };
      }
      if (statusColumns.length && ["tasks.get", "tasks.secretDetail"].includes(method)) return structuredClone(record);
      return new Promise(() => {});
    }
    await cache.writeTasksRecord(deviceId, projectId, { tasks: [task, {
      ...task, id: "task-other-labels", number: 1431, labels: ["accessibility", "layout"],
    }], columns: statusColumns });
    await waitingOn.rememberTaskWaitingOnSupport(deviceId, { tasks: { waitingOn: true } });
    await reviewSupport.rememberReviewSupport(deviceId, { reviews: { forTask: true } });
    if (task.parent) await subtasks.rememberSubtaskSupport(deviceId, { tasks: { subtasks: true } });
    if (alerts) {
      // One open alert on the task, and one that ended under its comment.
      const onTask = (alert) => ({ ...alert, source: { ...alert.source, task_id: task.id }, place: { project_id: projectId, task_ids: [task.id] } });
      task.level = "messages";
      record.timeline.at(-1).alert = onTask(alerts.ended);
      await alertCache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
      await alertCache.writeOpenAlerts(deviceId, { alerts: [onTask(alerts.open)], revision: 1 });
    }
    await writeTask(record);
    window.__taskHeader = {
      writes,
      update(patch) { Object.assign(task, patch); return writeTask(record); },
      view: taskPage.mountTaskPage(document.querySelector("#task-header-fixture"), {
        deviceId, projectId, projectKey, taskId: task.id, commentId, callRpc,
        feed: () => feed, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
        navigate: (route) => { window.__taskHeader.destination = route; },
      }),
    };
  }, { record: headerRecord(options), commentId: options.commentId, statusColumns: options.reopen ? columns : [], alerts: options.alerts || null });
  await page.locator(".task-page-title").waitFor({ timeout: 5000 });
  await page.evaluate(async () => { await document.fonts.ready; });
}
