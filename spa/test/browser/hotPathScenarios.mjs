import { agentMenuRow, openAgentsMenu, standToolbar } from "./agentsMenuAccess.mjs";
import { chatOverviewModuleGroups } from "./chatOverviewSeed.mjs";
import { settled } from "./chatMenuSeed.mjs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";
import { clearFlowPage, flowTerminalShim, mountProjectFlow, projectFlowModules } from "./projectWorkspaceFlowFixture.mjs";
import { pushReplayPlugin } from "./pushReplayHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { installHotPathMetrics, openProbe } from "./hotPathMetrics.mjs";

const modules = {
  ...projectFlowModules, tracker: "src/core/trackerCache.js", sync: "src/core/cacheSync.js",
};
export const interactionGroups = chatOverviewModuleGroups(modules).map(Object.values);
export const interactionPlugins = [deviceShim, flowTerminalShim, pushReplayPlugin()];

function instrumentRenders() {
  const targets = new Map([["inboxView", "paintInbox"], ["agentCanvas", "paint"]]);
  return {
    name: "hot-path-render-spans",
    transform(code, id) {
      if (id.endsWith("/src/core/pushQueue.js")) return instrumentQueue(code);
      for (const [module, name] of targets) {
        if (!id.endsWith(`/src/core/${module}.js`)) continue;
        const declaration = `function ${name}() {`;
        if (!code.includes(declaration)) throw new Error("Missing render timing hook");
        return code.replace(declaration, `${declaration}
          return window.__hotPath ? window.__hotPath.render("${module}", hotPathOriginal) : hotPathOriginal();
        } function hotPathOriginal() {`);
      }
      return null;
    },
  };
}
function instrumentQueue(code) {
  return code
    .replace("trackedJobs.add(job);", "window.__hotPath?.enqueued(job); trackedJobs.add(job);")
    .replace("async function run(job) {", "async function run(job) { const measuringFrom = window.__hotPath?.applying(job);")
    .replace("job.resolve?.(result);", `if (measuringFrom !== undefined) window.__hotPath.record("push.apply", measuringFrom);
      job.resolve?.(result);`);
}

interactionPlugins.push(instrumentRenders());

async function extendFlow(shape) {
  const { app, cache, tracker, sync, contexts, router, directory } = window.__layoutModules;
  const device = "flow-device";
  const project = "p";
  const entity = "project-owner";
  const held = window.__flowDevices[device];
  const now = new Date().toISOString();
  const tasks = Array.from({ length: shape.board }, (_, index) => ({
    id: `fixture-task-${index}`, number: index + 1, title: `Synthetic task ${index}`,
    body: "Synthetic task body", project_id: project, state: "open", status: "in_progress",
    assignee: { kind: "user" }, watched: false, created_at: now, updated_at: now,
  }));
  const timeline = Array.from({ length: shape.comments }, (_, index) => ({
    type: "comment", id: `fixture-comment-${index}`, author: { kind: "user" },
    body: `Synthetic comment ${index}\n\n${"A paragraph of fixture prose. ".repeat(12)}`, created_at: now,
  }));
  const details = { task: tasks[0], timeline };
  const message = (sequence, body, role = "agent") => ({
    type: "message", data: { id: `message-${sequence}`, sequence, role, body, created_at: now },
  });
  const agents = held.roster.agents;
  const agent = agents.find((one) => one.id === "project-sibling");
  agent.thread_id = "fixture-thread";
  agent.thread_generation_revision = 1;
  const messages = Array.from({ length: shape.history }, (_, index) =>
    message(index + 1, `History ${index + 1}\n\n${"Synthetic conversational text. ".repeat(8)}`));
  const threadAddress = { deviceId: device, entityId: entity, kind: "thread", sub: agent.conversation_id };
  const thread = () => ({ items: messages, thread_id: agent.thread_id, thread_generation_revision: 1,
    deliveredSequence: messages.length, thread_total: messages.length, has_more: false });
  if (window.__seedTaskBoard) await window.__seedTaskBoard(tasks, device, project);
  else {
    await tracker.writeTasksRecord(device, project, tracker.tasksRecord(tasks, []));
    await tracker.writeTaskRecord(device, project, tasks[0].id, details);
  }
  await cache.writeCached(threadAddress, thread());
  await cache.writeCached({ deviceId: device, entityId: entity, kind: "project-agents" }, held.roster);
  const projectRow = { kind: "project", entity_id: entity, project_id: project, agents };
  await cache.writeCached({ deviceId: device, entityId: entity, kind: "row" }, projectRow);
  const childRow = (await cache.readCached({ deviceId: device, entityId: "child-owner", kind: "row" })).value;
  const offscreen = Array.from({ length: shape.streams - 1 }, (_, index) => ({
    entity: `stream-owner-${index}`, agent: `stream-agent-${index}`, sequence: 0,
  }));
  const backgroundAddress = (one) => ({ deviceId: device, entityId: one.entity, kind: "thread", sub: one.agent });
  await Promise.all(offscreen.map((one) => cache.writeCached(backgroundAddress(one), {
    items: [], thread_id: one.agent, thread_generation_revision: 1, deliveredSequence: 0,
  })));
  const backgroundRows = offscreen.map((one) => ({
    kind: "branch", run_id: one.entity, entity_id: one.entity, project_id: project, state: "building",
    branch: "synthetic-background", last_activity: now, agents: [{
      id: one.agent, conversation_id: one.agent, thread_id: one.agent, thread_generation_revision: 1,
      state: "live", working: true, watched: false, unread_count: 0,
    }],
  }));
  await Promise.all(backgroundRows.map((row) =>
    cache.writeCached({ deviceId: device, entityId: row.entity_id, kind: "row" }, row)));
  const board = { items: [projectRow, childRow, ...backgroundRows], runs: backgroundRows, plans: [] };
  await cache.writeCached({ deviceId: device, entityId: "", kind: "feed" }, board);
  const oldCall = window.__flowCall;
  const source = held.record.sources[0];
  const projectDirectory = directory.directoryCacheId({ project_id: project, source_id: source.id, source_path: source.path });
  const status = held.statuses.get(source.id);
  const changed = { ...status.files[0], content_key: "profile-diff-version", added: shape.lines, deleted: 1 };
  const newStatus = { ...status, status_key: "profile-diff-status", files: [changed] };
  held.statuses.set(source.id, newStatus);
  await cache.writeCached({ deviceId: device, entityId: projectDirectory, kind: "status" }, newStatus);
  const patchHeader = [
    "diff --git a/README.md b/README.md", "--- a/README.md", "+++ b/README.md",
    `@@ -1 +1,${shape.lines} @@`, "-Old synthetic line",
  ];
  const patch = [...patchHeader, ...Array.from({ length: shape.lines }, (_, index) => `+Synthetic diff line ${index}.`), ""].join("\n");
  const overrides = {
    "board.list": () => board,
    "project.list": (_params, deviceId) => ({ projects: [window.__flowDevices[deviceId].record] }),
    "project.get": (_params, deviceId) => window.__flowDevices[deviceId].record,
    "workspace.list": (_params, deviceId) => ({ workspaces: [window.__flowDevices[deviceId].child] }),
    "tasks.list": () => ({ tasks, total: tasks.length, has_more: false }),
    "tasks.columns": () => ({ columns: [] }),
    "tasks.get": ({ task_id }) => task_id === tasks[0].id ? details
      : { task: tasks.find((task) => task.id === task_id), timeline: [] },
    "thread.page": ({ after_sequence, before_sequence, limit }) => ({
      ...thread(), items: messages.filter((item) => item.data.sequence > (after_sequence || 0)
        && item.data.sequence < (before_sequence || Infinity)).slice(-(limit || messages.length)),
    }),
    "thread.post": (params) => {
      messages.push(message(messages.length + 1, params.body, "user"));
      return { entity_id: entity, agent_id: agent.id, conversation_id: agent.conversation_id,
        thread_id: agent.thread_id, posted_sequence: messages.length, operation_status: "delivered" };
    },
    "git.diff": (params) => params.workspace_id ? oldCall(device, "git.diff", params) : { patch, files: [{ ...changed, patch, truncated: false }] },
    "fs.tree": ({ path }) => ({ path, entries: [
      { name: "README.md", kind: "file", size: held.files.get("code").length },
      ...Array.from({ length: shape.files - 1 }, (_, index) => ({ name: `source-${index}.js`, kind: "file", size: 128 })),
    ] }),
  };
  held.files.set("code", ["# Synthetic file", "", ...Array.from({ length: shape.lines },
    (_, index) => `Synthetic file line ${index}.`)].join("\n"));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const measured = new Set(["board.list", "project.list", "workspace.list", "agent.list", "tasks.list", "tasks.get", "tasks.columns", "thread.page", "thread.post",
    "thread.list", "git.diff", "git.log", "git.status", "fs.tree", "fs.read", "workspace.get", "term.input"]);
  window.__flowCall = async (deviceId, method, params = {}) => {
    const start = performance.now();
    try {
      const make = overrides[method];
      if (typeof window.__hotTrip === "function") await window.__hotTrip(method);
      else if (make) await sleep(12);
      return await (make ? make(params, deviceId) : oldCall(deviceId, method, params));
    } finally {
      if (measured.has(method)) window.__hotPath.record(`mock.${method}`, start);
    }
  };
  // The replay replaces registration and delivery only. The real sync
  // subscription feeds the real queue, cache, and mounted conversation.
  const context = contexts.knownDeviceContext(device);
  const stats = { pendingAppliers: 0, peakAppliers: 0 };
  window.__pushReplay = { context, stats, watchers: [] };
  await sync.startPushReplay();
  const watcher = window.__pushReplay.watchers.find((item) => item.id === "s-inbox");
  const backgroundBatch = () => offscreen.map((background) => {
    const sequence = ++background.sequence;
    return { entity_id: background.entity, thread: [{ agent_id: background.agent, conversation_id: background.agent,
      thread_id: background.agent, thread_generation_revision: 1, since_sequence: sequence - 1,
      last_sequence: sequence, thread_total: sequence, items: [message(sequence, "Background output")] }] };
  });
  window.__hotBackground = () => {
    let producing = true;
    const delivery = (async () => {
      while (producing) {
        await watcher.onChanges(backgroundBatch());
        await sleep(60);
      }
    })();
    return () => { producing = false; return delivery; };
  };
  window.__verifyBackground = async () => {
    const values = await Promise.all(offscreen.map((one) => cache.readCached(backgroundAddress(one))));
    return values.every((record, index) => record?.value?.deliveredSequence === offscreen[index].sequence);
  };
  const targetCacheKey = [device, entity, "thread", agent.conversation_id].join("|");
  window.__hotStream = async (index) => {
    const received = messages.length + 1;
    const row = message(received, `Stream marker ${index}`);
    messages.push(row);
    const tip = { agent_id: agent.id, conversation_id: agent.conversation_id, thread_id: agent.thread_id,
      thread_generation_revision: 1, since_sequence: received - 1, last_sequence: received,
      thread_total: received, items: [row] };
    const batch = backgroundBatch();
    batch.push({ entity_id: entity, thread: [tip] });
    const start = performance.now();
    let committed = false;
    window.__hotPath.watchCommit((record, key) => {
      if (key !== targetCacheKey || record.value?.deliveredSequence !== received) return null;
      return () => {
        if (committed) return;
        committed = true;
        window.__hotPath.record("stream.receiptToCache", start);
      };
    });
    window.__hotPath.record("stream.receipt", start, start);
    await watcher.onChanges(batch);
  };
  window.history.replaceState(null, "", router.hashFromRoute({ ...app.App.route, tab: shape.tab || "tasks" }));
  app.App.viewDispose?.();
  app.App.viewDispose = null;
  app.initRouter();
  await app.render();
}

const INPUT = "#conversation-host .thread-composer textarea";
const CHANGE = '[data-surface="code"]';
const BOARD = 'a[href*="/tasks/fixture-task-0"]';
const face = (name) => `#dir-rail [data-tab="${name}"]`;
const byText = (selector, text) => ({ selector, text });
const endpoint = (selector) => ({ selector });

async function prepareFace(page, name) {
  const trigger = page.locator("#dir-rail [data-rail-menu]");
  const locator = page.locator(face(name)).filter({ visible: true });
  await trigger.or(locator).filter({ visible: true }).first().waitFor();
  if (await trigger.isVisible()) await trigger.click();
  return locator;
}

async function measureClick(probe, expected, locator) {
  await locator.waitFor({ state: "visible" });
  const touch = await locator.page().evaluate(() => navigator.maxTouchPoints > 0);
  return probe.measure(expected, () => touch ? locator.tap() : locator.click(),
    { input: touch ? "pointerdown" : "click" });
}

function checkProbe(page) {
  return {
    async measure(expected, action) {
      await action();
      await page.waitForFunction((endpoint) => window.__hotPath.observe(endpoint), expected, { timeout: 5000 });
    },
  };
}

export async function runInteractions(page, basePath, cpuRate, shape, collect, { checkOnly = false, prepare, timeout = 4000 } = {}) {
  const probe = checkOnly ? checkProbe(page) : await openProbe(page, cpuRate, timeout);
  await mountProjectFlow(page, basePath, { modules });
  page.setDefaultTimeout(timeout);
  await page.evaluate(installHotPathMetrics, checkOnly);
  if (prepare) await prepare();
  await page.evaluate(extendFlow, shape);
  await standToolbar(page);
  await collect("conversation_open", "Select agent → cached last history message visible", async () => {
    await openAgentsMenu(page);
    return measureClick(probe, byText("#conversation-host .thread-message", `History ${shape.history}`),
      agentMenuRow(page, "project-sibling"));
  });
  await page.locator(INPUT).waitFor();
  await settled(page);
  await collect("send_message", "Send button → synthetic outbound message visible", async () => {
    await page.locator(INPUT).fill("Synthetic outbound marker");
    return measureClick(probe, byText("#conversation-host .thread-message", "Synthetic outbound marker"),
      page.locator("#conversation-host .composer-send"));
  });
  await collect("send_accepted", "Send button → message row uses the mocked bridge's acknowledged sequence", async () => {
    const sentSequence = shape.history + 2;
    await page.locator(INPUT).fill("Synthetic acknowledged marker");
    return measureClick(probe, byText(`#conversation-host .thread-message[data-sequence="${sentSequence}"]`,
      "Synthetic acknowledged marker"), page.locator("#conversation-host .composer-send"));
  });
  for (let index = 0; index < shape.streamBursts; index++) {
    await collect("stream_output", "Push receipt → target output visible through real sync, cache, and chat", () =>
      probe.measure(byText("#conversation-host .thread-message", `Stream marker ${index}`),
        () => page.evaluate((serial) => { void window.__hotStream(serial); }, index), { startLabel: "stream.receipt" }));
  }
  await clearFlowPage(page);
  const background = shape.streams > 1;
  if (background) await page.evaluate(() => { window.__hotStopBackground = window.__hotBackground(); });
  try {
    await browseSurfaces(page, probe, collect);
  } finally {
    if (background) {
      const delivered = await page.evaluate(async () => {
        await window.__hotStopBackground();
        return window.__verifyBackground();
      });
      if (!delivered) throw new Error("Background transcript failed to reach the real cache");
    }
  }
}

async function browseSurfaces(page, probe, collect) {
  await collect("open_diff", "Changes tab → rendered diff contains synthetic replacement", async () =>
    measureClick(probe, byText(CHANGE, "Synthetic diff line 0."), await prepareFace(page, "changes")));
  await collect("browse_files", "Files tab → Files surface visible", async () =>
    measureClick(probe, endpoint("#project-pane .files"), await prepareFace(page, "files")));
  const fileRow = "[data-root=code] .frow[data-path='README.md']";
  const toggle = page.getByRole("button", { name: "Show files", exact: true });
  if (await toggle.isVisible()) {
    await collect("open_file_tree", "Files drawer button → synthetic file row visible", () =>
      measureClick(probe, endpoint(`.files.drawer-open ${fileRow}`), toggle));
  }
  await collect("open_file", "File double-click → synthetic file content visible", () =>
    probe.measure(byText(".fpbody", "Synthetic file line 0."),
      () => page.locator(fileRow).dblclick(), { input: "click" }));
  await collect("open_board", "Tasks tab → first synthetic task link visible", async () =>
    measureClick(probe, endpoint(BOARD), await prepareFace(page, "tasks")));
  await collect("open_task", "Task link → synthetic comment rendered with task detail", () =>
    measureClick(probe, byText("#task-pane .task-comment-body", "Synthetic comment 0"), page.locator(BOARD).first()));
  await collect("switch_workspace", "Workspace picker row → target workspace's workspace-only rail appears", async () => {
    await openAgentsMenu(page);
    const workspace = page.locator('.tb-picker [data-workspace="flow-device/child"]');
    return measureClick(probe, byText('[data-directory="code"]', "Child Code"), workspace);
  });
}

export async function runTerminal(page, basePath, cpuRate, collect) {
  const probe = await openProbe(page, cpuRate);
  page.setDefaultTimeout(4000);
  await mountLayout(page, '<div id="console"></div>', { basePath,
    styles: "#console { display: flex; height: 300px; width: min(100%, 600px); }" });
  await page.evaluate(installHotPathMetrics);
  await loadBrowserModules(page, { pane: "src/terminal/pane.js" }, basePath);
  await page.evaluate(async () => {
    let deliver;
    let count = 0;
    const host = document.querySelector("#console");
    await window.__layoutModules.pane.mountTerminalPane(host, {
      attach: async ({ onOutput }) => {
        deliver = onOutput;
        await new Promise((resolve) => onOutput("$ ", resolve));
      },
      input: async (data) => {
        const start = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 12));
        window.__hotPath.record("mock.term.input", start);
        await new Promise((resolve) => deliver(data, resolve));
        host.dataset.echo = String(++count);
      },
      resize: async () => {},
    });
  });
  await page.locator("#console .term-screen").focus();
  for (let index = 1; index <= 12; index++) {
    await collect("terminal_typing", "Trusted keystroke → Ghostty echo write callback and next frame", () =>
      probe.measure(endpoint(`#console[data-echo="${index}"] canvas`),
        () => page.keyboard.press("a"), { input: "keydown" }));
  }
}
