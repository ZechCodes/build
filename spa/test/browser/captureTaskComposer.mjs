// Capture a task's reply box (#261) on the production task conversation, at
// phone and desktop widths, and fail when anything in it is wider than its
// panel.
// Run from spa/: node test/browser/captureTaskComposer.mjs <directory>
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { comment, task } from "../trackerWireFixture.js";
import { settled } from "./chatMenuSeed.mjs";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");
await mkdir(directory, { recursive: true });

const modules = { chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js", cache: "src/core/localCache.js" };
const TASK = "chat-task";
const AGENT = { kind: "agent", agent_id: "chat-agent" };
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEhgGAm4h2WQAAAABJRU5ErkJggg==", "base64");
const FILES = [["whole page.png", "image/png"], ["trace.json", "application/json"], ["a report with a very long name.pdf", "application/pdf"],
  ["notes.md", "text/markdown"], ["build.zip", "application/zip"], ["composer.js", "text/javascript"], ["counts.csv", "text/csv"], ["log.txt", "text/plain"]]
  .map(([name, mimeType]) => ({ name, mimeType, buffer: PIXEL }));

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
  chat.mountTaskChat(document.querySelector("#task-chat"), {
    deviceId, projectId, projectKey, taskId, feed: () => feed, header: "single", backLabel: "Inbox",
    callRpc: (method, params) => (method === "tasks.get" ? new Promise(() => {})
      : Promise.resolve({ name: params.name, mime: params.mime, size: 70, path: `/store/${params.name}` })),
  });
}

const STYLES = "html, body { height:100%; margin:0; } #conversation-host { display:flex; flex-direction:column; height:100vh; } #task-chat { flex:1 1 auto; min-height:0; }";
const measure = (page) => page.evaluate(() => {
  const form = document.querySelector("[data-task-composer]");
  const edge = document.querySelector("#task-chat").getBoundingClientRect();
  const spilling = [...form.querySelectorAll("*")]
    .filter((item) => item.getClientRects().length && !item.closest(".visually-hidden, .composer-previews, svg"))
    .filter((item) => { const { left, right } = item.getBoundingClientRect(); return right > edge.right + 1 || left < edge.left - 1; })
    .map((item) => item.className || item.tagName);
  const { x, y, width, height } = form.querySelector(".composer").getBoundingClientRect();
  return { composer: [x, y, width, height].map(Math.round), spilling, sideways: document.documentElement.scrollWidth > innerWidth };
});

const session = await openLayoutSession({ moduleGroups: [Object.values(modules)] });
const failures = [];
try {
  await Promise.all([[320, 640], [360, 740], [390, 844], [430, 932], [720, 850]].map(([width, height]) =>
    session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(8000);
      const say = async (state) => {
        await settled(page);
        const read = await measure(page);
        console.log(width, state, JSON.stringify(read));
        if (read.spilling.length || read.sideways) failures.push(`${width} ${state}: ${read.spilling.join(", ") || "scrolls sideways"}`);
        await page.screenshot({ path: join(directory, `task-${width}-${state}.png`) });
      };
      await page.addInitScript(useToneForMicrophone);
      await page.evaluate(useToneForMicrophone);
      await mountLayout(page, '<div id="conversation-host" data-conversation="task"><div id="task-chat"></div></div>', { basePath, styles: STYLES });
      await loadBrowserModules(page, modules, basePath);
      await page.evaluate(standTask, { record, theme: width === 360 ? "light" : "dark" });
      await page.locator(".task-chat-message").first().waitFor();
      await say("rest");
      await page.locator("[data-task-composer] input[type=file]").setInputFiles(FILES);
      await page.locator("[data-task-composer] textarea:visible").first().click();
      await page.keyboard.type("A reply long enough to wrap on a phone, with several files above it.");
      await say("writing");
      await page.locator("[data-task-composer] .composer-mic").click();
      await page.waitForTimeout(1200);
      await say("recording");
      await page.locator("[data-task-chat-send]").click();
      await page.waitForSelector("[data-task-composer] [data-voice=play]");
      await say("review");
    }, { width, height })));
} finally {
  await session.close();
}
if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; }
