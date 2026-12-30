import answer from "../../../fixtures/api/v1/tasks.get.json" with { type: "json" };
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

/** Mount the real composer of one surface: "task comment", "new task" or
 *  "agent thread". `timeline` is what the task page already holds. */
export async function mountComposer(page, basePath, surface, timeline = [], taskFields = {}) {
  page.setDefaultTimeout(5000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<button id="outside">Outside</button><div id="tabbody"><main id="composer-host" class="task-surface"></main></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css");
      @import url("${basePath}src/styles/surfaces.css");
      body { display:block; } #tabbody { height:80vh; } #composer-host { height:100%; }`,
  });
  await loadBrowserModules(page, {
    composer: "src/core/composer.js",
    thread: "src/core/thread.js",
    secretUi: "src/core/secretComposer.js",
    secretSupport: "src/core/secretSupport.js",
    cache: "src/core/trackerCache.js",
    taskPage: "src/core/trackerTaskPage.js",
    newTask: "src/core/taskComposer.js",
  }, basePath);
  await page.evaluate(async ({ surface, task, timeline }) => {
    const { composer, thread, secretUi, secretSupport, cache, taskPage, newTask } = window.__layoutModules;
    const host = document.querySelector("#composer-host");
    const { project_id: projectId, id: taskId } = task;
    const deviceId = "attach-menu-device";
    // Uploads land; every other read stays unanswered, so the page stands on its cache.
    const callRpc = (method, params) => (method === "tasks.attach"
      ? Promise.resolve({ name: params.filename, path: `/store/${params.filename}`,
        mime: params.filename.endsWith(".png") ? "image/png" : "text/plain", size: 70 })
      : new Promise(() => {}));
    const scope = { deviceId, projectId, callRpc };
    const catalog = { providers: [] };
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="11111111-1111-4111-8111-111111111111">');
    await secretSupport.rememberTaskSecretSupport(deviceId, { tasks: { secretAttachments: true } });

    if (surface === "task comment") {
      await cache.writeTasksRecord(deviceId, projectId, { tasks: [task], columns: [] });
      await cache.writeTaskRecord(deviceId, projectId, taskId, { task, timeline });
      taskPage.mountTaskPage(host, { ...scope, taskId, projectKey: `${deviceId}|${projectId}`,
        feed: () => ({ projects: [], workspaces: [], items: [] }), catalog: () => catalog,
        refreshCatalog: async () => catalog, navigate() {} });
    } else if (surface === "new task") {
      newTask.openTaskComposer(host, { ...scope, catalog, columns: [], options: [] });
    } else {
      host.innerHTML = composer.composerHtml({ inputId: "chat", sendId: "send", hintId: "hint", attachable: true });
      let draft = "";
      thread.wireThreadComposer(host, {
        ids: { input: "chat", send: "send", hint: "hint" },
        readDraft: () => draft,
        writeDraft: (next) => { draft = next; },
        upload: async () => ({}),
        secretAttachable: true,
        secretComposer: secretUi.createSecretComposer({ service: { entries: () => [], stage() {}, remove() {} } }),
      });
    }
  }, { surface, task: { ...answer.result.task, ...taskFields }, timeline });
  await page.locator('.composer-attach [data-action="secret"]').waitFor({ state: "attached" });
}
