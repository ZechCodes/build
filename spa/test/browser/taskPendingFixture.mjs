// One cached task on either of its surfaces, on a bridge that answers a comment
// only when the test says so (#417). `window.__pending` drives it: `accept()`
// answers the oldest unanswered comment, `refuse()` fails it, and `land()`
// pushes the comment the bridge recorded for it.
import { comment, task } from "../trackerWireFixture.js";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

const AGENT = { kind: "agent", agent_id: "pending-agent" };
const TASK = "pending-task";
const record = {
  task: task({ id: TASK, project_id: "pending-project", number: 417, title: "Show task messages immediately", status: "in_progress", assignee: AGENT,
    body: "A message should be in the conversation the moment it is sent." }),
  timeline: Array.from({ length: 14 }, (_, index) => comment({
    id: `tc-01M37FGQD48628P29BG1A4B${String(index).padStart(3, "0")}`, task_id: TASK,
    created_at: new Date(Date.UTC(2026, 7, 21, 9, index)).toISOString(),
    body: `Note ${index + 1}. The connection is slow here, so replies take a while to be confirmed.`, ...(index % 2 ? { author: AGENT } : {}),
  })),
};

const SURFACES = {
  chat: {
    html: '<div id="conversation-host" data-conversation="task"><div id="task-chat"></div></div>', host: "#task-chat", row: ".task-chat-message",
    styles: () => "html, body { height:100%; margin:0; } #conversation-host { display:flex; flex-direction:column; height:100vh; } #task-chat { flex:1 1 auto; min-height:0; }",
  },
  page: {
    html: '<div id="shell"><div id="view"><header id="toolbar">Build · Task</header><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div></main></div></div></div>',
    host: "#task-pane", row: ".task-timeline > .task-comment",
    styles: (basePath) => `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/surfaces.css");`,
  },
};

/** Runs in the page. */
async function stand({ record, name, host, row, cold }) {
  const { chat, taskPage, tracker, devices, drafts, store } = window.__layoutModules;
  const [deviceId, projectId, taskId] = ["pending-device", "pending-project", record.task.id];
  if (name === "chat") Object.assign(document.body.dataset, { layout: "workspace", panelFace: "detail" });
  const publish = () => tracker.writeTaskRecord(deviceId, projectId, taskId, structuredClone(record));
  const waiting = [], unlanded = [], sent = [];
  const callRpc = (method, params) => {
    if (method !== "tasks.comment") return new Promise(() => {});
    const landed = { ...structuredClone(record.timeline[0]), body: params.body, author: { kind: "user" },
      id: `tc-01M37FGQD48628P29BG1A4C${String(sent.length).padStart(3, "0")}`, created_at: new Date().toISOString() };
    sent.push(params);
    unlanded.push(landed);
    return new Promise((resolve, reject) => waiting.push({ resolve: () => resolve({ comment: landed }), reject }));
  };
  await tracker.writeTasksRecord(deviceId, projectId, { tasks: [record.task], columns: [] });
  await publish();
  const mount = name === "chat" ? chat.mountTaskChat : taskPage.mountTaskPage;
  const context = cold && devices.knownDeviceContext(deviceId);
  mount(document.querySelector(host), { deviceId, projectId, taskId, projectKey: `${deviceId}|${projectId}`,
    callRpc: cold ? context.rpc : callRpc, header: "single",
    feed: () => ({ projects: [], workspaces: [], items: [] }), catalog: () => ({ providers: [] }),
    refreshCatalog: async () => ({ providers: [] }), navigate() {} });
  const rows = () => [...document.querySelectorAll(row)];
  window.__pending = {
    sent, rows,
    updateReaders(index, readers) { record.timeline[index].readers = readers; return publish(); },
    saved: async () => (await store.readUiRecord(drafts.taskCommentDraftAddress({ deviceId, projectId, taskId })))?.value.body,
    connect() {
      devices.adoptDeviceSession({ deviceId, call: callRpc });
      devices.adoptBridgeSelection(context, { version: "3.27.0" }, { capabilities: {} });
    },
    accept: () => waiting.shift().resolve(),
    refuse: () => waiting.shift().reject(new Error("The device did not answer.")),
    land: () => { record.timeline.push(unlanded.shift()); return publish(); },
    /** Every frame until the returned stop: how many rows, and where the last is. */
    film() {
      const frames = [];
      let running = true;
      const shoot = () => {
        const last = rows().at(-1), shown = last.getBoundingClientRect();
        frames.push({ count: rows().length, top: Math.round(shown.top), opacity: getComputedStyle(last).opacity });
        if (running) requestAnimationFrame(shoot);
      };
      shoot();
      return () => { running = false; return frames; };
    },
  };
}

/** Runs in the page: read down to the end, as a reader about to reply has. */
function readToEnd() {
  for (let part = window.__pending.rows().at(-1); part; part = part.parentElement) part.scrollTop = part.scrollHeight;
}

/** Every movement that ends has ended. */
export const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations()
  .filter((motion) => Number.isFinite(motion.effect.getComputedTiming().endTime))
  .map((motion) => motion.finished.catch(() => {}))));

/** The task `name` ("chat" or "page") on `page`, its messages painted and the
 *  reader at the last one. */
export async function mountPendingTask(page, basePath, name, { cold = false, initial = record } = {}) {
  const { html, host, row, styles } = SURFACES[name];
  page.setDefaultTimeout(5000);
  await mountLayout(page, html, { basePath, styles: styles(basePath) });
  await loadBrowserModules(page, { chat: "src/core/taskChat.js", taskPage: "src/core/trackerTaskPage.js", tracker: "src/core/trackerCache.js",
    receipts: "src/core/commentReadCache.js", devices: "src/core/deviceContexts.js", drafts: "src/core/taskCommentDraft.js", store: "src/core/localUiStore.js" }, basePath);
  await page.evaluate(stand, { record: initial, name, host, row, cold });
  await page.locator(row).nth(initial.timeline.length - 1).waitFor();
  if (cold) return;
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(readToEnd);
  await page.waitForTimeout(100);
}
