// The full task page over one long cached task, on a bridge that records each
// comment and answers it when the test says so.
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

function threadRecord() {
  const task = structuredClone(answer.result.task);
  Object.assign(task, { number: 1434, title: "Keep the comment composer in reach",
    body: "Make it easy to reply while reading a long task.", watched: false, read_through: null,
    created_at: "2026-12-10T16:00:00Z" });
  Object.assign(task.identities[task.assignee.agent_id], { name: "Morgan", workspace_name: "" });
  return { task, timeline: Array.from({ length: 18 }, (_, i) => ({
    type: "comment", id: `bar-${i}`, author: i % 2 ? task.assignee : { kind: "user" },
    body: [
      "I checked this on a narrow screen. The writing area needs to stay within reach.",
      "The bottom of the task still needs space for the last comment.",
      "I’m checking how long drafts wrap and how the reading position holds up.",
    ][i % 3],
    created_at: `2026-12-10T16:${String(i).padStart(2, "0")}:00Z`,
  })) };
}

/** The task page on `page`. `window.__floatingBar.sent` holds every comment
 *  sent; `accept()` answers the last one. */
export async function mountTask(page, basePath, savedDraft = "") {
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date("2026-12-10T16:30:00Z"));
  await mountLayout(page, '<div id="shell"><div id="view"><header id="toolbar">Build · Task</header><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div></main></div></div></div>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css");
      @import url("${basePath}src/styles/surfaces.css");`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", ui: "src/core/localUiState.js",
    reading: "src/core/taskTimelineReading.js",
  }, basePath);
  await page.evaluate(async ({ record, savedDraft }) => {
    const { cache, taskPage, ui } = window.__layoutModules;
    const { project_id: projectId, id: taskId } = record.task;
    const deviceId = "floating-bar-device";
    const publish = () => cache.writeTaskRecord(deviceId, projectId, taskId, structuredClone(record));
    const comment = (id, body, author = { kind: "user" }) => ({
      type: "comment", id, body, author, created_at: "2026-12-10T16:25:00Z",
    });
    const sent = [];
    let acceptSend;
    const callRpc = (method, params) => {
      if (method === "tasks.get") return Promise.resolve(structuredClone(record));
      if (method !== "tasks.comment") return new Promise(() => {});
      sent.push(params);
      return new Promise((resolve) => { acceptSend = () => {
        record.timeline.push(comment("bar-sent", params.body));
        resolve({});
      }; });
    };
    await cache.writeTasksRecord(deviceId, projectId, { tasks: [record.task], columns: [] });
    await publish();
    if (savedDraft) {
      const address = ui.uiAddress({ deviceId, entityId: taskId, view: "tracker-task", kind: "draft", sub: projectId });
      await ui.updateUiState(address, () => ({ body: savedDraft }));
    }
    const mounted = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      deviceId, projectId, taskId, projectKey: `${deviceId}|${projectId}`, callRpc,
      feed: () => ({ projects: [], workspaces: [], items: [] }), catalog: () => ({ providers: [] }),
      refreshCatalog: async () => ({ providers: [] }), navigate() {},
    });
    window.__floatingBar = { record, publish, sent, accept: () => acceptSend(), mounted,
      push: async () => {
        record.timeline.push(comment("bar-pushed", "I verified the last comment clears the bar.", record.task.assignee));
        await publish();
      },
    };
  }, { record: threadRecord(), savedDraft });
  await page.locator("#comment-bar-17").waitFor();
  await page.evaluate(() => document.fonts.ready);
}
