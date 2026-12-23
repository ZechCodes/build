// Nearby subtask additions in a real browser (#385): the five a coordinator
// files in a row read as one line in the task chat and on the task page, on a
// phone and on a desktop, and every number still opens its own task.

import { afterAll, beforeAll, expect, it } from "vitest";
import { comment as wireComment, event as wireEvent, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { chat: "src/core/taskChat.js", page: "src/core/trackerTaskPage.js", tracker: "src/core/trackerCache.js",
  contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js" };
const PLACE = { deviceId: "additions-device", projectId: "additions-project", taskId: "additions-task" };
const NUMBERS = [1891, 1892, 1893, 1894, 1895];
const at = (minute, second) => new Date(2026, 11, 23, 15, minute, second).toISOString();
const id = (prefix, number) => `${prefix}-01M37FGQD48628P29BG1A4${String(number).padStart(4, "0")}`;
const added = (number, stamp) => wireEvent({
  id: id("te", number), task_id: PLACE.taskId, at: stamp, actor: { kind: "build" }, kind: "subtask_added",
  payload: { task_id: `child-${number}`, number, later: false },
});
const TIMELINE = [
  wireComment({ id: id("tc", 1), task_id: PLACE.taskId, created_at: at(27, 0), body: "Splitting this into five pieces." }),
  ...NUMBERS.map((number, index) => added(number, at(index < 2 ? 28 : 29, 5 + index * 8))),
  wireComment({ id: id("tc", 9000), task_id: PLACE.taskId, created_at: at(41, 0), body: "All five are filed and ready to start." }),
];
const record = (timeline) => ({
  task: wireTask({ id: PLACE.taskId, project_id: PLACE.projectId, number: 1890, title: "Plan the inbox work",
    status: "in_progress", read_through: id("tc", 9000), unread_count: 0 }),
  timeline,
});

const SURFACES = {
  chat: { row: ".task-chat-event", text: ".task-chat-event-text", time: ".task-chat-time" },
  page: { row: ".task-entry.task-event", text: ".task-event-text", time: ".task-when" },
};
const VIEWPORTS = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
const CASES = Object.keys(SURFACES).flatMap((surface) => Object.keys(VIEWPORTS).map((viewport) => [surface, viewport]));

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

async function open(page, basePath, surface, opening = record(TIMELINE)) {
  await mountLayout(page, '<div id="host"></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css");
      html,body{height:100%;margin:0} body{display:block}
      #host{height:100vh;overflow:auto;box-sizing:border-box} #host[data-surface="chat"]{display:flex;flex-direction:column;overflow:hidden}
      #host[data-surface="page"]{padding:12px}`,
  });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ surface, place, record }) => {
    document.documentElement.dataset.theme = "dark";
    document.body.dataset.layout = "workspace";
    document.body.dataset.panelFace = "detail";
    const { chat, page: taskPage, tracker, contexts, events } = window.__layoutModules;
    // Reads are marked only on a bridge whose greeting carries watching.
    window.__calls = [];
    const call = (method, params) => {
      window.__calls.push({ method, params });
      if (method === "session.hello") return Promise.resolve({ api_version: "3.43.0", capabilities: ["tasks.watching"], push_events: false });
      return method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({});
    };
    const context = contexts.adoptDeviceSession({ deviceId: place.deviceId, call, close() {} });
    const authority = contexts.greetingInFlight(context);
    await events.greetBridge(call, { deviceId: place.deviceId, isCurrent: authority.current, install(selection) {
      const adapter = selection.create(call);
      contexts.adoptBridgeSelection(context, selection, adapter, authority);
      return adapter;
    } });
    window.__write = (next) => tracker.writeTaskRecord(place.deviceId, place.projectId, place.taskId, next);
    await window.__write(record);
    const host = document.querySelector("#host");
    host.dataset.surface = surface;
    const projectKey = `${place.deviceId}|${place.projectId}`;
    const options = {
      ...place, projectKey, header: "single", backLabel: "Inbox", navigate() {},
      callRpc: context.rpc,
      feed: () => ({ projects: [{ id: place.projectId, project_id: place.projectId, deviceId: place.deviceId, projectKey, name: "Build" }], workspaces: [], items: [] }),
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    };
    ({ chat: chat.mountTaskChat, page: taskPage.mountTaskPage })[surface](host, options);
  }, { surface, place: PLACE, record: opening });
}

it.each(CASES)("reads five additions as one linked line in the %s on a %s", async (surface, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.setViewportSize(VIEWPORTS[viewport]);
    await open(page, basePath, surface);
    const { row, text, time } = SURFACES[surface];
    const line = page.locator(row);
    await line.first().waitFor();
    await captureLayout(page, `subtask-additions-${surface}-${viewport}.png`);

    expect(await line.count()).toBe(1);
    expect((await line.locator(text).innerText()).trim()).toBe("#1891, #1892, #1893, #1894, and #1895 added as subtasks");
    expect(await line.locator(time).count()).toBe(1);
    const fit = await line.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect();
      const links = [...element.querySelectorAll("a")].map((link) => link.getBoundingClientRect());
      return { inside: links.every((box) => box.width > 0 && box.left >= left && box.right <= right), sideways: document.documentElement.scrollWidth > innerWidth };
    });
    expect(fit).toEqual({ inside: true, sideways: false });

    // A sixth lands: the same line takes it, and each number opens its task.
    const next = record([...TIMELINE.slice(0, -1), added(1896, at(29, 50)), TIMELINE.at(-1)]);
    await page.evaluate((record) => window.__write(record), next);
    await line.getByRole("link", { name: "#1896" }).waitFor();
    expect(await line.count()).toBe(1);
    for (const number of [1891, 1893, 1896]) {
      await line.getByRole("link", { name: `#${number}` }).click();
      expect(new URL(page.url()).hash).toBe(`#/device/${PLACE.deviceId}/project/${PLACE.projectId}/tasks/child-${number}`);
    }
  });
}, 30_000);

it.each(Object.keys(SURFACES))("reads through the last addition of a line in the %s", async (surface) => {
  await session.withPage(async ({ page, basePath }) => {
    const opening = record(TIMELINE.slice(0, -1));
    Object.assign(opening.task, { read_through: id("tc", 0), unread_count: 1, watched: true });
    await open(page, basePath, surface, opening);
    await page.locator(SURFACES[surface].row).waitFor();
    const readThrough = () => page.evaluate(() => window.__calls.filter((call) => call.method === "tasks.read_through").at(-1)?.params.event_id);
    await expect.poll(readThrough, { timeout: 8_000 }).toBe(id("te", 1895));
  });
}, 30_000);
