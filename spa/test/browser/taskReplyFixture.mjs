// The production task conversation over one cached task whose agent has a model
// that can listen, for the checks and captures of its reply box (#261, #299).
import { comment, task } from "../trackerWireFixture.js";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

export const taskReplyModules = { chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js", cache: "src/core/localCache.js" };
const TASK = "chat-task";
const AGENT = { kind: "agent", agent_id: "chat-agent" };

const record = {
  task: task({ id: TASK, project_id: "chat-project", number: 1639, title: "Open a task from the inbox", status: "in_progress", assignee: AGENT }),
  timeline: Array.from({ length: 12 }, (_, index) => comment({
    id: `tc-01M37FGQD48628P29BG1A4B${String(index).padStart(3, "0")}`, task_id: TASK,
    created_at: new Date(Date.UTC(2026, 7, 21, 9, index)).toISOString(),
    body: `Note ${index + 1}. The list keeps its place while the reply box grows.`, ...(index % 2 ? { author: AGENT } : {}),
  })),
};

/** Runs in the page: the task conversation over one cached task whose agent
 *  has a model that can listen. */
async function standTask({ record, theme }) {
  const { chat, tracker, cache } = window.__layoutModules;
  const [deviceId, projectId, taskId, projectKey] = ["chat-device", "chat-project", record.task.id, "chat-device|chat-project"];
  document.documentElement.dataset.theme = theme;
  document.body.dataset.layout = "workspace";
  document.body.dataset.panelFace = "detail";
  await tracker.writeTaskRecord(deviceId, projectId, taskId, record);
  await cache.writeCached({ deviceId, entityId: "", kind: "models" }, { default_provider: "codex", providers: [
    { id: "codex", label: "Codex", efforts: [], models: [{ id: "astra", label: "Astra", audio_input: true }] },
  ] });
  const feed = {
    projects: [{ deviceId, projectKey, project_id: projectId, name: "Build" }], workspaces: [],
    items: [{ kind: "branch", projectKey, run_id: "run-1", agents: [{ id: "chat-agent", ordinal: 1, provider: "codex", model: "astra" }] }],
  };
  window.__taskReplies = [];
  chat.mountTaskChat(document.querySelector("#task-chat"), {
    deviceId, projectId, projectKey, taskId, feed: () => feed, header: "single", backLabel: "Inbox",
    callRpc: (method, params) => {
      if (method === "tasks.comment") window.__taskReplies.push(params);
      return method === "tasks.get" ? new Promise(() => {})
        : Promise.resolve({ name: params.name, mime: params.mime, size: 70, path: `/store/${params.name}` });
    },
  });
}

const STYLES = "html, body { height:100%; margin:0; } #conversation-host { display:flex; flex-direction:column; height:100vh; } #task-chat { flex:1 1 auto; min-height:0; }";
/** The task conversation on the page, its first message painted. */
export async function mountTaskReply(page, basePath, { theme }) {
  await mountLayout(page, '<div id="conversation-host" data-conversation="task"><div id="task-chat"></div></div>', { basePath, styles: STYLES });
  await loadBrowserModules(page, taskReplyModules, basePath);
  await page.evaluate(standTask, { record, theme });
  await page.locator(".task-chat-message").first().waitFor();
}
