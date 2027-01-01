import { afterAll, beforeAll, expect, it } from "vitest";
import { waitForAsync } from "./asyncPageWait.mjs";
import { captureLayout, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { SHELL_STYLES, settled } from "./chatMenuSeed.mjs";
import { hostedShellHtml } from "./hostedChatShell.mjs";
import { agentMenuRow, openAgentChat, openAgentsMenu, standToolbar } from "./agentsMenuAccess.mjs";
import { awaitFlowAgent, clearFlowPage, flowAgents } from "./projectWorkspaceFlowFixture.mjs";

let session;
const workspaceAgentModules = {
  contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js",
  scope: "src/core/cacheScope.js", shell: "src/core/shell.js", viewing: "src/core/viewingContext.js",
  router: "src/core/router.js", rosterCache: "src/core/projectAgentsCache.js",
  sync: "src/core/cacheSync.js", visible: "src/core/syncVisibleScopes.js",
  // The page as it ships since #1667: the inbox shell starts the layout, the
  // conversation host. The toolbar holds the Agents menu.
  toolbar: "src/core/toolbar.js",
  inboxShell: "src/core/inboxShell.js",
};
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: chatOverviewModuleGroups(workspaceAgentModules).map(Object.values) }); });
afterAll(async () => { await session?.close(); });

const NAMES = { "project-pin": "Build coordinator", "project-worker": "Project worker", "workspace-agent": "Workspace editor" };
const HEAD_NAME = ".rail-who-name";
const INPUT = ".thread-composer textarea";
const VIEWPORTS = [{ width: 390, height: 844 }, { width: 1280, height: 900 }];

// This fixture has no real bridge, pairing or account. The replica and the
// device repository are production objects; only RPC answers are stood in.
async function seedProjectWorkers({ scoped = false, activity = false } = {}) {
  const { app, cache, contexts, events, feed, inboxShell, merge, router, shell, sync } = window.__layoutModules;
  const deviceId = "workers-device";
  const projectId = "workers-project";
  const entityId = "project-owner";
  app.App.devices = [{ id: deviceId, name: "Fixture computer" }];
  app.App.selectedDeviceId = deviceId;
  app.App.route = { name: "project", deviceId, projectId, tab: "changes" };
  const agent = (id, name, projectRole) => ({
    id, name, topic: name, ordinal: projectRole === "coordinator" ? 1 : 2,
    project_role: projectRole, conversation_id: `conversation-${id}`, provider: "codex",
    state: "live", working: false, watched: true, unread_count: 0,
    ...(scoped ? { thread_id: `thread-${id}`, thread_generation_revision: 1, has_terminal: true } : {}),
  });
  const pin = agent("project-pin", "Build coordinator", "coordinator");
  const worker = agent("project-worker", "Project worker", "worker");
  const own = agent("workspace-agent", "Workspace editor", null);
  const workspaceOwner = { id: "workers-workspace", project_id: projectId, entity_id: "workspace-owner", name: "Workspace" };
  if (activity) {
    pin.turn_open = false;
    for (const [child, seconds] of [[worker, 90], [own, 30]]) {
      Object.assign(child, { created_by: pin.id, watched: false, working: true, turn_open: true,
        working_time: { since: new Date(Date.now() - seconds * 1000).toISOString() } });
    }
  }
  window.__workspaceDigest = own;
  window.__workerRoster = { entity_id: entityId, pinned_agent_id: pin.id, agents: [worker, pin] };
  window.__workerCalls = [];
  const provider = scoped ? "claude_adk" : "codex";
  const catalog = { default_provider: provider, providers: [{ id: provider, models: [], efforts: [] }] };
  const messageItems = [];
  const createdWorker = () => window.__workerRoster.agents.find(({ id }) => id === "created-worker");
  const syncReply = (revision) => ({ status: "ok", scope: { kind: "device" },
    incarnation: "journal", bridge_epoch: "epoch", cursor: `workers-${revision}`, watermark: revision, head: revision });
  const record = (kind, key, row, revision = "1") => ({ kind, key, row, revision });
  const agentRecords = (digest, revision, owner = entityId, workspaceId = null) => {
    // The device journal owns durable identities. Full RPC digests also
    // carry runtime fields that are absent from a first journal projection.
    const { id, ordinal, provider, name, topic, conversation_id, thread_id, thread_generation_revision, project_role,
      created_by, watched } = digest;
    return [
      record("agent", id, { id, ordinal, provider, name, topic, conversation_id, thread_id,
        thread_generation_revision, owner_id: owner, project_id: projectId, workspace_id: workspaceId, created_by, watched }, revision),
      record("identity", id, { agent_id: id, ordinal, name, provider, project_role }, revision),
    ];
  };
  window.__workerCall = async (method, params) => {
    window.__workerCalls.push({ method, params });
    if (method === "session.hello") return { api_version: scoped ? "3.49.0" : "3.24.0", push_events: scoped,
      ...(scoped ? { bridge_epoch: "epoch" } : {}), capabilities: window.__legacyWorkers ? [] : ["agents.projectWorkers", "tasks.assignProjectAgent",
        ...(scoped ? ["bridge.epoch", "changes.subscriptions", "sync.device", "sync.projectTasks", "sync.task"] : []),
        ...(activity ? ["agents.createdBy"] : [])] };
    if (method === "models.list") return window.__workerCatalog || catalog;
    if (method === "agent.list") return window.__workerRoster;
    if (activity && method === "board.list") return { items: [], runs: [
      { run_id: entityId, project_id: projectId, agents: [pin] },
      { run_id: "workspace-owner", project_id: projectId, agents: [window.__workspaceDigest] },
    ] };
    if (method === "agent.add") {
      if (scoped) await new Promise((resolve) => { window.__finishWorkerAdd = resolve; });
      const created = { ...agent("created-worker", params.name, "worker"), provider: params.provider,
        ...(scoped ? { has_terminal: false, state: "idle" } : {}) };
      window.__workerRoster = { ...window.__workerRoster, agents: [...window.__workerRoster.agents, created] };
      return { entity_id: entityId, agent: created };
    }
    if (method === "thread.post") {
      if (scoped && params.agent_id === "created-worker") messageItems.push({ type: "message",
        data: { id: "first-message", sequence: 1, role: "user", body: params.body } });
      return { entity_id: params.entity_id, agent_id: params.agent_id,
        conversation_id: params.conversation_id, posted_sequence: scoped ? 1 : 2 };
    }
    if (method === "agent.start") return { agent_id: params.agent_id };
    if (scoped && method === "agent.attach") throw new Error(`agent:${params.agent_id} has no terminal`);
    if (method === "sync.snapshot") return { ...syncReply("1"), records: [
      record("project", projectId, { id: projectId, project_id: projectId, name: "Build", path: "/fixture" }),
      record("owner_session", entityId, { owner_id: entityId, project_id: projectId, pinned_agent_id: pin.id }),
      ...agentRecords(pin, "1"), ...agentRecords(worker, "1"),
      ...(activity ? [
        record("workspace", workspaceOwner.id, workspaceOwner),
        record("owner_session", "workspace-owner", { owner_id: "workspace-owner", project_id: projectId, workspace_id: workspaceOwner.id }),
        ...agentRecords(own, "1", "workspace-owner", workspaceOwner.id),
      ] : []),
    ] };
    if (method === "sync.changes") {
      const created = createdWorker();
      return { ...syncReply(created ? "2" : "1"),
        changes: created && params.cursor === "workers-1" ? agentRecords(created, "2") : [] };
    }
    if (scoped && method === "thread.page" && params.agent_id === "created-worker") {
      return { thread_id: createdWorker().thread_id, thread_generation_revision: 1, items: messageItems,
        thread_last_sequence: messageItems.length, thread_total: messageItems.length, has_more: false };
    }
    return { items: [] };
  };
  await cache.writeCached({ deviceId, entityId: "", kind: "project-agents-support" },
    { projectWorkers: true, assignProjectAgent: true });
  if (activity) await cache.writeCached({ deviceId, entityId: "", kind: "agent-lineage-support" }, { namesMakers: true });
  await cache.writeCached({ deviceId, entityId, kind: "project-agents" }, window.__workerRoster);
  // Legacy rows and lists retain only the pin. The full roster is a separate
  // replica, intentionally ordered worker-first to expose first-agent aliases.
  await cache.writeCached({ deviceId, entityId, kind: "row" },
    merge.stampRow({ kind: "project", entity_id: entityId, project_id: projectId, agents: [pin] }, deviceId));
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" },
    [merge.stampProject({ id: projectId, project_id: projectId, entity_id: entityId, name: "Build", agents: [pin] }, deviceId)]);
  await cache.writeCached({ deviceId, entityId: "workspace-owner", kind: "row" }, merge.stampRow({
    kind: "workspace", entity_id: "workspace-owner", workspace_id: "workers-workspace", project_id: projectId, agents: [own],
  }, deviceId));
  await cache.writeCached({ deviceId, entityId: "", kind: "workspaces" }, [merge.stampWorkspace(workspaceOwner, deviceId)]);
  for (const held of [pin, worker]) {
    await cache.writeCached({ deviceId, entityId, kind: "thread", sub: held.conversation_id }, { items: [
      { type: "message", data: { sequence: 1, role: "agent", body: `Cached ${held.name} conversation`,
        created_at: "2026-10-12T18:00:00Z" } },
    ] });
  }
  await feed.startFeed();
  window.__greetWorkers = async (legacy = false) => {
    window.__legacyWorkers = legacy;
    const epoch = { bridge_epoch: "epoch", journal_incarnation: "journal" };
    const adopted = contexts.adoptDeviceSession({ deviceId, call: window.__workerCall,
      ...(scoped ? { bridgeEpoch: { current: () => epoch } } : {}),
      close() {}, peer() {}, onCarrier() {}, onPush() {} });
    await events.greetBridge(window.__workerCall, { deviceId, install: (selection) => {
      const adapter = selection.create(window.__workerCall);
      contexts.adoptBridgeSelection(adopted, selection, adapter);
      return adapter;
    } });
  };
  // The page moves the way the router moves it: the route, its URL, then the
  // shell and the page's Agents button standing on it.
  window.__standRoute = (route) => {
    app.App.route = route;
    history.replaceState(null, "", router.hashFromRoute(route));
    shell.standShell(route);
    inboxShell.inboxRouteChanged();
  };
  app.App.gated = false;
  await inboxShell.initInboxRail();
  window.__standRoute(app.App.route);
  if (scoped) {
    sync.startCacheSync();
    window.__pushWorkerReply = (body) => {
      const { id, conversation_id, thread_id } = createdWorker();
      const item = { type: "message", data: { id: "first-reply", sequence: 2, role: "agent", body } };
      messageItems.push(item);
      return events.dispatchChangeEvent({ type: "changes", subscription_id: "s-thread",
        items: [{ entity_id: entityId, thread: [{ agent_id: id, conversation_id, thread_id,
          thread_generation_revision: 1, since_sequence: 1, last_sequence: 2, items: [item] }] }] }, deviceId);
    };
  }
}

async function mountWorkers(page, basePath, options) {
  page.setDefaultTimeout(5000);
  const markup = hostedShellHtml({ toolbar: "Build / Project workspace", root: "<h1>Build</h1><p>Project changes</p>",
    conversation: "none" });
  await mountLayout(page, markup, { basePath, styles: SHELL_STYLES });
  await loadChatOverviewModules(page, basePath, workspaceAgentModules);
  await page.evaluate(seedProjectWorkers, options);
  await standToolbar(page);
}

const headNamed = (page, name) => page.locator(HEAD_NAME).getByText(name, { exact: true });

async function openChat(page, agentId) {
  await openAgentChat(page, agentId);
  await headNamed(page, NAMES[agentId]).waitFor();
  await settled(page);
}

/** The project's new-agent form. Nothing on the page opens it since the strip's
 *  Add bubble went; its link (`?newAgent=1`) still does. */
async function followNewAgentLink(page) {
  await page.evaluate(() => window.__standRoute({ ...window.__layoutModules.app.App.route,
    agent: undefined, agentView: undefined, newAgent: true }));
  await headNamed(page, "New agent").waitFor();
}

const writeRoster = (page, change) => page.evaluate(async (change) => {
  const { cache } = window.__layoutModules;
  window.__workerRoster.agents = window.__workerRoster.agents.map((agent) => ({ ...agent, ...change,
    working: Boolean(change.workingAgent) && agent.id === change.workingAgent }));
  await cache.writeCached({ deviceId: "workers-device", entityId: "project-owner", kind: "project-agents" },
    window.__workerRoster);
}, change);
// The menu says an agent's news in its row's accessible name.
it("keeps an agent's status and unread news current on its row while the Agents menu is open", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    await openAgentsMenu(page);
    const says = (agentId, label) => expect.poll(() => agentMenuRow(page, agentId).getAttribute("aria-label")).toBe(label);
    await writeRoster(page, { unread_count: 2, unread_reason: "done", workingAgent: "project-worker" });
    await says("project-worker", "Project worker, working, 2 unread");
    await says("project-pin", "Build coordinator, idle, 2 unread");
    await writeRoster(page, { unread_count: 0 });
    await says("project-worker", "Project worker, idle");
    await says("project-pin", "Build coordinator, idle");
  });
});

async function openProjectStartupError(page, error) {
  await writeRoster(page, { provider: "claude_adk", has_terminal: false, state: "exited", start_error: error });
  await openChat(page, "project-worker");

  const status = page.locator("#rail-start-error[role=status]");
  await status.waitFor();
  const dismiss = page.locator("#notices .notice-x").first();
  if (await dismiss.isVisible()) {
    await dismiss.click();
    await dismiss.waitFor({ state: "hidden" });
  }
  return status;
}

it("shows and clears a cached project-agent startup pause at phone width", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    const error = "The selected model is unavailable. Automatic restarts paused after three unconfirmed session ends. Send another message to retry.";
    const calls = await page.evaluate(() => window.__workerCalls.length);
    const status = await openProjectStartupError(page, error);
    expect(await status.innerText()).toBe(error);
    expect(await status.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = [...range.getClientRects()];
      return lines.length > 1 && lines.every((line) =>
        line.left >= 0 && line.right <= innerWidth && line.top >= 0 && line.bottom <= innerHeight);
    })).toBe(true);
    expect(await page.locator(INPUT).isVisible()).toBe(true);
    await captureLayout(page, "1788-project-start-paused-phone.png");

    await writeRoster(page, { state: "live", start_error: null });
    await status.waitFor({ state: "hidden" });
    expect(await page.evaluate(() => window.__workerCalls.length)).toBe(calls);
  }, { width: 390, height: 844, hasTouch: true });
});

it("keeps the startup error readable over a scrolled-up project chat at phone width", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    await page.evaluate(async () => {
      await window.__layoutModules.cache.writeCached({
        deviceId: "workers-device", entityId: "project-owner", kind: "thread", sub: "conversation-project-worker",
      }, {
        items: Array.from({ length: 30 }, (_, index) => ({
          type: "message",
          data: { sequence: index + 1, role: "agent", created_at: "2026-10-12T18:00:00Z",
            body: `Update ${index + 1}. ${"This is an earlier message in the project conversation. ".repeat(5)}` },
        })),
      });
    });
    const status = await openProjectStartupError(page,
      "Automatic restarts paused after three unconfirmed session ends. Send another message to retry.");
    const chat = page.locator("#rail-body");
    await chat.getByText("Update 30.", { exact: false }).waitFor({ state: "attached" });
    await chat.evaluate((node) => { node.scrollTop = 240; });
    const layout = await status.evaluate((node) => {
      const body = document.querySelector("#rail-body");
      const banner = node.getBoundingClientRect();
      const overlapsText = [...body.querySelectorAll(".thread-message")].some((message) => {
        const range = document.createRange();
        range.selectNodeContents(message);
        return [...range.getClientRects()].some((line) =>
          line.bottom > banner.top && line.top < banner.bottom && line.width > 0);
      });
      return {
        scrolledUp: body.scrollTop < body.scrollHeight - body.clientHeight - 100,
        overlapsText,
        background: getComputedStyle(node).backgroundColor,
      };
    });
    expect(layout.scrolledUp).toBe(true);
    expect(layout.overlapsText).toBe(true);
    await captureLayout(page, "1788-footer-scrolled-phone.png");
    expect(layout.background).not.toBe("rgba(0, 0, 0, 0)");
  }, { width: 390, height: 844, hasTouch: true });
});

it("keeps the message box on screen with a 2,000-character startup error at phone width", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    const error = "The selected model could not start the provider session. ".repeat(40).slice(0, 1_950)
      + " End of startup error.".padEnd(50, ".");
    expect(error).toHaveLength(2_000);
    const status = await openProjectStartupError(page, error);
    expect(await status.textContent()).toBe(error);
    const composerFits = await page.locator(INPUT).evaluate((node) => {
      const box = node.getBoundingClientRect();
      const send = document.querySelector("#railsend").getBoundingClientRect();
      return [box, send].every((rect) => rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight);
    });
    await captureLayout(page, "1788-footer-long-error-phone.png");
    expect(composerFits).toBe(true);
    expect(await status.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
    })).toBe(true);
  }, { width: 390, height: 844, hasTouch: true });
});

it("updates visible parent and child clocks while both child conversations stay closed", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath, { scoped: true, activity: true });
    await openChat(page, "project-pin");
    await page.locator('[data-floating-panel="subagents"]').click();
    const parentClock = page.locator(".rail-status-working .rail-status-text");
    const clock = (id) => page.locator(`[data-build-agent="${id}"] [data-running-since]`);
    const workerClock = clock("project-worker");
    const workspaceClock = clock("workspace-agent");
    await Promise.all([parentClock.waitFor(), workerClock.waitFor(), workspaceClock.waitFor()]);
    await captureLayout(page, "1627-clocks-running.png");

    await page.evaluate(async () => {
      const { events, sync } = window.__layoutModules;
      const [worker, pin] = window.__workerRoster.agents;
      window.__workerRoster.agents = [{ ...worker, working: false, turn_open: false, working_time: null }, pin];
      await window.__greetWorkers();
      await sync.syncDevice("workers-device", "connection");
      return events.dispatchChangeEvent({ type: "changes", subscription_id: "s-inbox",
        items: [{ entity_id: "project-owner", state: { kind: "branch", run_id: "project-owner", agents: [pin] } }] }, "workers-device");
    });
    await workerClock.waitFor({ state: "detached" });
    expect(await workspaceClock.isVisible()).toBe(true);
    expect(await parentClock.isVisible()).toBe(true);
    await captureLayout(page, "1627-one-child-running.png");

    await page.evaluate(async () => {
      const { events } = window.__layoutModules;
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      window.__workspaceDigest = { ...window.__workspaceDigest, working: false, turn_open: false, working_time: null };
      return events.dispatchChangeEvent({ type: "changes", subscription_id: "s-inbox",
        items: [{ entity_id: "board", state: { revision: 4 } }] }, "workers-device");
    });
    await waitForAsync(page, async () => {
      const record = await window.__layoutModules.cache.readCached({ deviceId: "workers-device",
        entityId: "workspace-owner", kind: "row" });
      return document.hidden && record?.value.agents[0]?.working === false;
    });
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await workspaceClock.waitFor({ state: "detached" });
    await parentClock.waitFor({ state: "hidden" });
    expect(await page.locator("#rail-panel").getAttribute("data-conversation")).toBe("project-owner:project-pin:thread-project-pin");
    expect(await page.evaluate(() => window.__workerCalls.filter(({ method, params }) =>
      method.startsWith("thread.") && (params.agent_id === "project-worker" || params.agent_id === "workspace-agent")))).toEqual([]);
    await captureLayout(page, "1627-clocks-cleared.png");
  });
}, 40_000);

it("says a workspace agent's unread news on its Agents menu row", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    await page.evaluate(async () => {
      const { app, cache } = window.__layoutModules;
      const address = { deviceId: "workers-device", entityId: "workspace-owner", kind: "row" };
      const row = (await cache.readCached(address)).value;
      await cache.writeCached(address, { ...row, agents: row.agents.map((agent) => ({ ...agent,
        unread_count: 2, unread_reason: "blocked",
      })) });
      window.__standRoute({ ...app.App.route, name: "workspace", workspaceId: "workers-workspace" });
    });
    await openAgentsMenu(page);
    await expect.poll(() => agentMenuRow(page, "workspace-agent").getAttribute("aria-label")).toBe("Workspace editor, idle, 2 unread");
  });
});

for (const viewport of VIEWPORTS) {
  it(`paints cached workers before greeting, opens their chats and falls back on downgrade (${viewport.width})`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountWorkers(page, basePath);
      expect(await flowAgents(page)).toEqual(expect.arrayContaining(["project-pin", "project-worker"]));
      expect(await page.evaluate(() => window.__workerCalls)).toEqual([]);
      await openChat(page, "project-worker");
      await page.waitForFunction(() => document.querySelector(".thread-items")?.textContent.includes("Cached Project worker conversation"));
      await openChat(page, "project-pin");
      await page.waitForFunction(() => document.querySelector(".thread-items")?.textContent.includes("Cached Build coordinator conversation"));
      await openChat(page, "project-worker");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
        await settled(page);
        await captureLayout(page, `536-${viewport.width}-${theme}.png`);
      }
      await page.evaluate(() => window.__greetWorkers(true));
      // A bridge without project workers leaves the coordinator alone in the
      // project: its conversation takes the worker's place, and the Agents
      // menu lists no worker.
      await headNamed(page, NAMES["project-pin"]).waitFor();
      await awaitFlowAgent(page, "project-worker", false);
      expect(await flowAgents(page)).toContain("project-pin");
      expect(await page.evaluate(() => window.__workerCalls.some(({ params }) => params?.include_project_workers || params?.project_role))).toBe(false);
    }, viewport);
  }, 40_000);
}

it("names a worker through Add and sends only to each exact project conversation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    await page.evaluate(() => window.__greetWorkers());
    await openChat(page, "project-worker");
    await page.locator(INPUT).fill("Work on the project sources");
    await page.locator(".composer-send").click();
    await page.waitForFunction(() => window.__workerCalls.some(({ method }) => method === "thread.post"));
    const firstPost = await page.evaluate(() => window.__workerCalls.find(({ method }) => method === "thread.post").params);
    expect(firstPost).toMatchObject({ entity_id: "project-owner", agent_id: "project-worker",
      conversation_id: "conversation-project-worker", body: "Work on the project sources" });
    await followNewAgentLink(page);
    expect(await page.locator(".rail-worker-notice").textContent()).toContain("Files, Git index and current branch are shared");
    await page.locator('.rail-harness-picker [data-provider="codex"]').click();
    await page.locator("[data-new-agent-name]").fill("Release helper");
    await page.locator(INPUT).fill("Check the release notes");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await captureLayout(page, "536-add-390-light.png");
    await page.locator(".composer-send").click();
    await page.waitForFunction(() => window.__workerCalls.filter(({ method }) => method === "thread.post").length === 2).catch(async (error) => {
      const details = await page.evaluate(() => ({ calls: window.__workerCalls, text: document.body.textContent.slice(-300),
        head: document.querySelector(".rail-who-name")?.textContent }));
      throw new Error(`${error.message} ${JSON.stringify(details)}`);
    });
    const added = await page.evaluate(() => window.__workerCalls.find(({ method }) => method === "agent.add").params);
    expect(added).toMatchObject({ entity_id: "project-owner", project_role: "worker", name: "Release helper" });
    expect(added.creation_id).toEqual(expect.any(String));
    const createdPost = await page.evaluate(() => window.__workerCalls.filter(({ method }) => method === "thread.post")[1].params);
    expect(createdPost).toMatchObject({ entity_id: "project-owner", agent_id: "created-worker",
      conversation_id: "conversation-created-worker", body: "Check the release notes" });
    expect(createdPost.operation_id).not.toBe(firstPost.operation_id);
    await headNamed(page, "Release helper").waitFor();
    await awaitFlowAgent(page, "created-worker");
  }, { width: 390, height: 844 });
}, 40_000);

it("refreshes a new chat's Opus choices in the open tab and sends the concrete pin", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    const offer = (version, push = true) => page.evaluate(({ version, push }) => {
      window.__workerCatalog = {
        default_provider: "claude_adk",
        providers: [{
          id: "claude_adk", label: "Claude Code", cli_version: "2.1.354", efforts: ["high"],
          models: [
            { id: "opus", label: `Latest Opus (Claude Opus ${version})`, supports_effort: true },
            { id: `claude-opus-${version.replace(".", "-")}`, label: `Claude Opus ${version}`, supports_effort: true },
          ],
        }],
      };
      if (push) {
        window.__layoutModules.events.dispatchChangeEvent({ type: "models.changed" }, "workers-device");
      }
    }, { version, push });
    await offer("5.5", false);
    await page.evaluate(() => window.__greetWorkers());
    await followNewAgentLink(page);
    await page.locator('.rail-harness-choice[data-provider="claude_adk"].chosen').waitFor();

    const settings = page.locator(".composer-model-button");
    const option = (id) => page.locator(".composer-settings:not([inert]) .composer-option", {
      has: page.locator(`input[value="${id}"]`),
    });
    const press = (action) => page.locator(`.composer-settings:not([inert]) [data-settings="${action}"]`).click();
    await settings.click();
    await expect.poll(() => option("opus").textContent()).toContain("Claude Opus 5.5");
    expect(await option("claude-opus-5-6").count()).toBe(0);
    await press("cancel");

    await offer("5.6");
    await settings.click();
    await option("claude-opus-5-6").waitFor();
    expect(await option("opus").textContent()).toContain("Claude Opus 5.6");
    await option("claude-opus-5-6").click();
    await press("apply");

    await offer("5.5");
    await settings.click();
    await expect.poll(() => option("opus").textContent()).toContain("Claude Opus 5.5");
    await press("cancel");
    await page.locator(INPUT).fill("Check the project");
    await page.locator(".composer-send").click();
    await page.waitForFunction(() => window.__workerCalls.some(({ method }) => method === "agent.add"));
    const added = await page.evaluate(() => window.__workerCalls.find(({ method }) => method === "agent.add").params);
    expect(added).toMatchObject({ provider: "claude_adk", model: "claude-opus-5-6" });
  });
}, 40_000);

async function createHeadlessWorker(page, basePath, { leaveTuiOpen = true } = {}) {
  await mountWorkers(page, basePath, { scoped: true });
  await page.evaluate(() => window.__greetWorkers());
  await page.waitForFunction(() => window.__workerCalls.some(({ method }) => method === "sync.changes")).catch(async (error) => {
    throw new Error(`${error.message} ${JSON.stringify(await page.evaluate(() => window.__workerCalls))}`);
  });
  await openChat(page, "project-worker");
  if (leaveTuiOpen) {
    await page.locator(".rail-tui").click();
    await page.locator(".rail-body-tui").waitFor();
  }
  await followNewAgentLink(page);
  await page.locator('.rail-harness-choice[data-provider="claude_adk"].chosen').waitFor();
  expect(await page.locator(".rail-tui").count()).toBe(0);
  await page.locator("[data-new-agent-name]").fill("Headless worker");
  await page.locator(INPUT).fill("Check the project");
  await page.evaluate(() => {
    window.__workerPanelBody = document.querySelector("#rail-body");
    window.__workerComposer = document.querySelector("#rail-footer");
    window.__workerSawTerminal = false;
    const terminal = ".rail-tui, .rail-body-tui";
    const observer = new MutationObserver((changes) => {
      window.__workerSawTerminal ||= changes.some(({ addedNodes }) => [...addedNodes].some((node) =>
        node.matches?.(terminal) || node.querySelector?.(terminal)));
    });
    observer.observe(document.querySelector("#rail-panel"), { childList: true, subtree: true });
  });
  await page.locator(".composer-send").click();
  await page.waitForFunction(() => window.__finishWorkerAdd);
  await page.evaluate(() => window.__finishWorkerAdd());
  await page.waitForFunction(() => window.__workerCalls.some(({ method, params }) =>
    method === "agent.start" && params.agent_id === "created-worker"));
  // Wait specifically for the device journal's projection, so the test
  // covers the handoff from the full creation reply to cached membership.
  await waitForAsync(page, async () => {
    const { cache } = window.__layoutModules;
    const record = await cache.readCached({ deviceId: "workers-device", entityId: "project-owner", kind: "project-agents" });
    return record?.value.agents.some(({ id }) => id === "created-worker");
  });
  await headNamed(page, "Headless worker").waitFor();
  await settled(page);
}

it("keeps the same chat face when a headless worker replaces the provisional agent", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await createHeadlessWorker(page, basePath);
    const panel = await page.evaluate(() => ({
      toggle: Boolean(document.querySelector(".rail-tui")),
      tui: Boolean(document.querySelector(".rail-body-tui")),
      sawTerminal: window.__workerSawTerminal,
      sameBody: document.querySelector("#rail-body") === window.__workerPanelBody,
      sameComposer: document.querySelector("#rail-footer") === window.__workerComposer,
      attaches: window.__workerCalls.filter(({ method, params }) =>
        method === "agent.attach" && params.agent_id === "created-worker").length,
    }));
    expect(panel).toEqual({ toggle: false, tui: false, sawTerminal: false, sameBody: true, sameComposer: true, attaches: 0 });
  }, { width: 1280, height: 900 });
}, 40_000);

it.each([true, false])("paints the created worker's reply without choosing it again (remembered TUI: %s)", async (leaveTuiOpen) => {
  await session.withPage(async ({ page, basePath }) => {
    await createHeadlessWorker(page, basePath, { leaveTuiOpen });
    expect(await page.evaluate(() => window.__pushWorkerReply("The worker's live reply"))).toBe(true);
    await page.getByText("The worker's live reply", { exact: true }).waitFor().catch(async (error) => {
      const facts = await page.evaluate(async () => {
        const { cache, visible } = window.__layoutModules;
        const record = await cache.readCached({ deviceId: "workers-device", entityId: "project-owner",
          kind: "thread", sub: "conversation-created-worker" });
        return { reader: visible.visibleSyncThread("workers-device") || null,
          mode: document.querySelector("#rail-panel")?.dataset.body, delivered: record?.value.deliveredSequence };
      });
      throw new Error(`${error.message} ${JSON.stringify(facts)}`);
    });
  }, { width: 1280, height: 900 });
}, 40_000);

it("keeps project task workers and draft, while a named workspace shows its pin and own agents", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    await openChat(page, "project-worker");
    await page.locator(INPUT).fill("Keep this worker draft");
    const sameRail = await page.evaluate(() => {
      const { app } = window.__layoutModules;
      const panel = document.querySelector("#rail-panel");
      const composer = document.querySelector(".thread-composer textarea");
      window.__standRoute({ ...app.App.route, name: "trackerTask", id: "project-task" });
      return panel === document.querySelector("#rail-panel") && composer === document.querySelector(".thread-composer textarea");
    });
    expect(sameRail).toBe(true);
    expect(await page.locator(INPUT).inputValue()).toBe("Keep this worker draft");
    await openChat(page, "project-pin");
    await page.locator(INPUT).fill("Keep the coordinator draft across surfaces");
    await page.evaluate(() => {
      const { app } = window.__layoutModules;
      window.__standRoute({ ...app.App.route, name: "workspace", workspaceId: "workers-workspace" });
    });
    // The chosen conversation stays where it is while the page moves under it.
    expect(await page.locator(INPUT).inputValue()).toBe("Keep the coordinator draft across surfaces");
    // The menu lists the workspace's agents beside the project's.
    expect(await flowAgents(page)).toEqual(expect.arrayContaining(["workspace-agent", "project-pin", "project-worker"]));
    const sameWorkspaceRail = await page.evaluate(() => {
      const { app } = window.__layoutModules;
      const panel = document.querySelector("#rail-panel");
      window.__standRoute({ ...app.App.route, taskId: "workspace-task" });
      return panel === document.querySelector("#rail-panel");
    });
    expect(sameWorkspaceRail).toBe(true);
    expect(await flowAgents(page)).toContain("workspace-agent");
    await openChat(page, "project-pin");
    await page.waitForFunction(() => document.querySelector(".thread-items")?.textContent.includes("Cached Build coordinator conversation"));
    expect(await page.locator(INPUT).inputValue()).toBe("Keep the coordinator draft across surfaces");
    await page.evaluate(() => window.__standRoute({ name: "project", deviceId: "workers-device", projectId: "workers-project", tab: "changes" }));
    await page.waitForFunction(() => document.querySelector(".thread-composer textarea")?.value === "Keep the coordinator draft across surfaces");
    expect(await flowAgents(page)).toContain("project-worker");
    await page.evaluate(() => window.__layoutModules.shell.stopShell());
  }, { width: 1280, height: 900 });
}, 40_000);

const PROJECT_PAGE = { name: "project", deviceId: "workers-device", projectId: "workers-project", tab: "changes" };

// This fixture's bridge offers no message context, which turns the app's shared
// store off. A fresh one stands in, and the shell stands again so that the rail
// it mounts is the one holding it.
const standWithSharedContext = (page) => page.evaluate((route) => {
  const { app, shell, viewing } = window.__layoutModules;
  app.App.viewingContext = viewing.createViewingContext();
  shell.stopShell();
  window.__standRoute(route);
}, PROJECT_PAGE);

const workspaceChips = (page) => page.locator('.thread-composer [data-context-kind="workspace"]').allTextContents();

/** A native navigation to another page: the hash moves, then the app stands on it. */
const movePage = (page, destination) => page.evaluate(async (destination) => {
  const { router } = window.__layoutModules;
  const changed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
  location.hash = router.hashFromRoute(destination);
  await changed;
  window.__standRoute(router.routeFromHash(location.hash));
}, destination);

for (const viewport of VIEWPORTS) {
  it(`keeps the exact focused pin conversation mounted throughout native hash host changes (${viewport.width})`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountWorkers(page, basePath);
      await page.evaluate(async () => {
        const { cache, merge } = window.__layoutModules;
        await cache.writeCached({ deviceId: "workers-device", entityId: "workspace-b-owner", kind: "row" }, {
          kind: "workspace", entity_id: "workspace-b-owner", workspace_id: "workspace-b", project_id: "workers-project",
          agents: [{ id: "workspace-b-agent", name: "B editor", state: "live", provider: "codex" }],
        });
        const address = { deviceId: "workers-device", entityId: "", kind: "workspaces" };
        const rows = (await cache.readCached(address)).value;
        await cache.writeCached(address, [...rows, merge.stampWorkspace({ id: "workspace-b", project_id: "workers-project",
          entity_id: "workspace-b-owner", name: "Workspace B" }, "workers-device")]);
      });
      await standWithSharedContext(page);
      await openChat(page, "project-pin");
      await page.waitForFunction(() => document.querySelector(".thread-items")?.textContent.includes("Cached Build coordinator"));
      await page.locator(INPUT).fill("Keep my exact mounted draft");
      await page.locator(INPUT).focus();
      await page.evaluate(() => {
        const selectors = [".thread-composer textarea", "#rail-body", ".thread-items"];
        const held = selectors.map((selector) => document.querySelector(selector));
        const failures = [];
        window.__continuity = { failures, samples: 0 };
        const sample = (phase) => {
          window.__continuity.samples++;
          held.forEach((node, index) => {
            const rect = node.getBoundingClientRect();
            if (!node.isConnected || document.querySelector(selectors[index]) !== node || !rect.width || !rect.height ||
              !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
              failures.push(`${phase}: ${selectors[index]} detached, replaced or hidden`);
          });
          if (document.activeElement !== held[0]) failures.push(`${phase}: composer focus lost`);
        };
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            for (const removed of record.removedNodes)
              if (held.some((node) => removed === node || removed.contains?.(node))) failures.push("mutation: held conversation removed");
            if (!record.target.contains?.(held[0])) continue;
            const wasHidden = record.attributeName === "aria-hidden" && record.oldValue === "true"
              || record.attributeName === "inert" && record.oldValue !== null;
            if (wasHidden) failures.push("mutation: held conversation temporarily hidden");
          }
          sample("mutation");
        });
        // The whole side panel: the host and its panel can hide a conversation as well as the rail can.
        observer.observe(document.querySelector("#side-panel"), { subtree: true, childList: true, attributes: true, attributeOldValue: true });
        const focusout = () => failures.push("focusout: composer blurred");
        held[0].addEventListener("focusout", focusout);
        let running = true;
        const frame = () => { if (running) { sample("frame"); requestAnimationFrame(frame); } };
        requestAnimationFrame(frame);
        window.__continuity.sample = sample;
        window.__continuity.stop = () => { running = false; observer.disconnect(); held[0].removeEventListener("focusout", focusout); };
      });
      for (const step of [
        { name: "workspace", workspaceId: "workers-workspace", stamp: "from Workspace" },
        { name: "workspace", workspaceId: "workspace-b", stamp: "from Workspace B" },
        { name: "project", stamp: null },
      ]) {
        await page.evaluate(async (step) => {
          const { router } = window.__layoutModules;
          const destination = { name: step.name, workspaceId: step.workspaceId, deviceId: "workers-device",
            projectId: "workers-project", agent: "project-pin", tab: "changes" };
          const changed = new Promise((resolve) => window.addEventListener("hashchange", resolve, { once: true }));
          location.hash = router.hashFromRoute(destination);
          window.__continuity.sample("synchronous hash assignment");
          await changed;
          // The app router awaits navigation guards before standing the shell.
          // Sample the native event and a frame before that destination render.
          window.__continuity.sample("native hashchange");
          await new Promise(requestAnimationFrame);
          window.__continuity.sample("before destination render");
          window.__standRoute(router.routeFromHash(location.hash));
          window.__continuity.sample("synchronous destination render");
        }, step);
        // What the page shares with the conversation says which page stands:
        // the workspace's name on a workspace, nothing on the project's own.
        await expect.poll(() => workspaceChips(page)).toEqual(step.stamp ? [step.stamp] : []);
        await settled(page);
        expect(await page.locator(INPUT).inputValue()).toBe("Keep my exact mounted draft");
        expect(await page.evaluate(() => window.__continuity.failures)).toEqual([]);
      }
      const state = await page.evaluate(() => { window.__continuity.stop(); return window.__continuity; });
      expect(state.samples).toBeGreaterThan(6);
      expect(state.failures).toEqual([]);
      await page.evaluate(() => window.__greetWorkers());
      await page.locator(".composer-send").click();
      await page.waitForFunction(() => window.__workerCalls.some(({ method }) => method === "thread.post"));
      const posted = await page.evaluate(() => window.__workerCalls.find(({ method }) => method === "thread.post").params);
      expect(posted).toMatchObject({ entity_id: "project-owner", agent_id: "project-pin", conversation_id: "conversation-project-pin",
        body: "Keep my exact mounted draft" });
      expect(posted.viewing_context?.items?.some((item) => item.kind === "workspace") || false).toBe(false);
      await page.evaluate(() => window.__layoutModules.shell.stopShell());
    }, viewport);
  }, 40_000);
}


it("refuses continuity for workers, unknown identity and unrelated navigation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    // The rail's own answer, asked of a rail this test holds: the shell keeps
    // its rail to itself, so it steps aside and one stands in the host.
    await page.evaluate(() => {
      const { contexts, rail, scope, shell } = window.__layoutModules;
      shell.stopShell();
      window.__mountRail = (openAgentId) => rail.mountAgentRail(document.querySelector("#agent-rail"), {
        kind: "project", deviceId: "workers-device", projectId: "workers-project", entityId: "project-owner",
        hosted: true, openAgentId, cacheScope: scope.scopeFor("workers-device"),
        chatRepository: contexts.knownDeviceContext("workers-device").chatRepository,
      });
      window.__workerRail = window.__mountRail("project-pin");
    });
    await page.locator(INPUT).waitFor({ state: "attached" });
    const decisions = await page.evaluate(() => {
      const { contexts, scope } = window.__layoutModules;
      const context = contexts.knownDeviceContext("workers-device");
      const descriptor = { kind: "workspace", workspaceId: "workers-workspace", deviceId: "workers-device",
        projectId: "workers-project", openAgentId: "project-pin", projectAgent: { projectId: "workers-project" },
        cacheScope: scope.scopeFor("workers-device"), chatRepository: context.chatRepository };
      const textarea = document.querySelector(".thread-composer textarea");
      const results = [
        { openAgentId: null }, { openAgentId: "project-worker" }, { deviceId: "other-device" },
        { projectId: "other-project" }, { chatRepository: {} }, { kind: "branch" },
      ].map((change) => window.__workerRail.retarget({ ...descriptor, ...change }));
      return { results, same: textarea === document.querySelector(".thread-composer textarea") };
    });
    expect(decisions).toEqual({ results: [false, false, false, false, false, false], same: true });
    await page.evaluate(() => {
      window.__workerRail.dispose();
      window.__workerRail = window.__mountRail("project-worker");
    });
    await headNamed(page, NAMES["project-worker"]).waitFor({ state: "attached" });
    expect(await page.evaluate(() => window.__workerRail.retarget({ kind: "project", deviceId: "workers-device",
      projectId: "workers-project", openAgentId: "project-worker",
      chatRepository: window.__layoutModules.contexts.knownDeviceContext("workers-device").chatRepository }))).toBe(false);
    const cold = await page.evaluate(() => {
      const { rail, contexts } = window.__layoutModules;
      const host = document.createElement("aside"); document.body.append(host);
      const repository = contexts.knownDeviceContext("workers-device").chatRepository;
      const mounted = rail.mountAgentRail(host, { kind: "project", deviceId: "workers-device", projectId: "unknown-project",
        entityId: "unknown-owner", openAgentId: "unknown-pin", chatRepository: repository });
      const kept = mounted.retarget({ kind: "project", deviceId: "workers-device", projectId: "unknown-project",
        openAgentId: "unknown-pin", chatRepository: repository });
      mounted.dispose(); host.remove(); return kept;
    });
    expect(cold).toBe(false);
    await page.evaluate(() => window.__workerRail.dispose());
  }, { width: 1280, height: 900 });
}, 40_000);


// An unpinned phone panel used to be dismissed when native navigation left the
// pin. There is no pin now (#1667). The conversation the reader chose stays
// mounted with its draft while the page moves under it: docked it stays in
// view with its focus, floating it gets out of the page's way (#62) and is one
// press from where it was. Over a workspace of its project it says which one.
for (const viewport of VIEWPORTS) {
  it(`keeps the chosen conversation and its draft while the page moves, and says which workspace it moved to (${viewport.width})`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountWorkers(page, basePath);
      await standWithSharedContext(page);
      await openChat(page, "project-pin");
      await page.locator(INPUT).fill("Draft on the pin");
      await page.locator(INPUT).focus();
      await page.evaluate(() => { window.__heldComposer = document.querySelector(".thread-composer textarea"); });
      const facts = () => page.evaluate(() => ({
        same: window.__heldComposer === document.querySelector(".thread-composer textarea"),
        focused: document.activeElement === window.__heldComposer,
        // A docked panel is always out; only the floating one opens and closes.
        open: document.body.dataset.layout !== "workspace" || document.body.classList.contains("panel-open"),
        floats: document.body.dataset.layout === "workspace",
        draft: window.__heldComposer.value,
      }));
      const floats = (await facts()).floats;
      expect(floats).toBe(viewport.width < 901);

      await movePage(page, { ...PROJECT_PAGE, name: "workspace", workspaceId: "workers-workspace" });
      await settled(page);
      expect(await facts()).toEqual({ same: true, focused: !floats, open: !floats, floats, draft: "Draft on the pin" });
      expect(await page.locator(INPUT).isVisible()).toBe(!floats);
      if (floats) {
        await page.locator("#inbox-open").click();
        await page.locator(INPUT).waitFor();
        await settled(page);
        expect(await facts()).toMatchObject({ same: true, open: true, draft: "Draft on the pin" });
      }
      await expect.poll(() => workspaceChips(page)).toEqual(["from Workspace"]);

      await movePage(page, { name: "inbox" });
      await settled(page);
      expect(await facts()).toMatchObject({ same: true, focused: !floats, open: !floats, draft: "Draft on the pin" });
      await expect.poll(() => workspaceChips(page)).toEqual([]);
      await page.evaluate(() => window.__layoutModules.shell.stopShell());
    }, viewport);
  }, 40_000);
}

// Both pages own a browser context/IndexedDB cache. Only RPC is mocked; rail
// and Agents menu discover workers by rereading the production roster replica.
it("discovers a created worker in two independent caches during streaming, including navigation away", async () => {
  await session.withPage(async ({ page: creator, basePath }) => {
    await session.withPage(async ({ page: observer }) => {
      for (const page of [creator, observer]) {
        await mountWorkers(page, basePath);
        await page.evaluate(async () => {
          const original = window.__workerCall;
          window.__listReleases = [];
          window.__workerCall = async (method, params) => {
            if (method === "agent.list") return new Promise((resolve) => window.__listReleases.push(resolve));
            if (method === "agent.add") {
              window.__creating = true;
              await new Promise((resolve) => { window.__finishCreation = resolve; });
            }
            return original(method, params);
          };
          window.__standing = true;
          const { rosterCache } = window.__layoutModules;
          window.__refresh = (rail = false) => rosterCache.syncProjectAgents({
            deviceId: "workers-device", entityId: "project-owner", capabilities: { agents: { projectWorkers: true } },
            call: window.__workerCall, active: () => !rail || window.__standing, background: !rail,
          });
          window.__initialRoster = window.__refresh(true);
          let sequence = 1;
          window.__stream = setInterval(() => {
            void window.__layoutModules.cache.writeCached({ deviceId: "workers-device", entityId: "project-owner",
              kind: "thread", sub: "conversation-project-worker" }, {
              thread_id: "worker-thread", thread_generation_revision: 1,
              items: [{ type: "message", data: { sequence: ++sequence, role: "agent", body: `Streaming ${sequence}` } }],
            });
          }, 15);
        });
        await page.waitForFunction(() => window.__listReleases.length === 1);
        await page.evaluate(() => {
          window.__pushRosters = Array.from({ length: 20 }, () => window.__refresh());
        });
      }
      await creator.evaluate(() => window.__greetWorkers());
      await followNewAgentLink(creator);
      await creator.locator('.rail-harness-picker [data-provider="codex"]').click();
      await creator.locator("[data-new-agent-name]").fill("Streaming discovery");
      await creator.locator(INPUT).fill("Create while navigating");
      await creator.locator(".composer-send").click();
      await creator.waitForFunction(() => window.__creating);
      await creator.evaluate(() => {
        window.__standing = false;
        window.__layoutModules.shell.stopShell();
        window.__layoutModules.app.App.route = { name: "inbox" };
        window.__finishCreation();
      });
      await creator.waitForFunction(() => window.__workerRoster.agents.some((agent) => agent.id === "created-worker"));
      const authoritative = await creator.evaluate(() => ({ ...window.__workerRoster,
        agents: window.__workerRoster.agents.map((agent) => agent.id === "project-worker"
          ? { ...agent, thread_id: "worker-thread", thread_generation_revision: 1 } : agent) }));
      for (const page of [creator, observer]) {
        await page.evaluate(async (roster) => {
          window.__workerRoster = roster;
          window.__listReleases.shift()(roster);
          await window.__initialRoster;
        }, authoritative);
        await page.waitForFunction(() => window.__listReleases.length === 1);
        await page.evaluate(async (roster) => {
          window.__listReleases.shift()(roster);
          await Promise.all(window.__pushRosters);
        }, authoritative);
        if (page === creator) await page.evaluate(() => window.__standRoute(
          { name: "project", deviceId: "workers-device", projectId: "workers-project", tab: "changes" }));
        await awaitFlowAgent(page, "created-worker");
        const facts = await page.evaluate(async () => {
          const { cache, rosterCache } = window.__layoutModules;
          return { roster: await rosterCache.readProjectAgents("workers-device", "project-owner"),
            sequence: (await cache.readCached({ deviceId: "workers-device", entityId: "project-owner",
              kind: "thread", sub: "conversation-project-worker" })).value.items[0].data.sequence,
            queued: window.__listReleases.length };
        });
        expect(facts.roster.agents.some((agent) => agent.id === "created-worker")).toBe(true);
        expect(facts.sequence).toBeGreaterThan(2);
        expect(facts.queued).toBe(0);
        await page.evaluate(() => { clearInterval(window.__stream); window.__layoutModules.shell.stopShell(); });
      }
    }, { width: 390, height: 844 });
  }, { width: 1280, height: 900 });
}, 60_000);

// Runs in the page before the greeting: a task journal behind the two scopes
// an open conversation follows (#2200). The cached whole list is the last
// visit's, and no push ever names the tasks filed after it.
async function seedTaskJournal() {
  const { cache } = window.__layoutModules;
  const project = "workers-project", answer = window.__workerCall, journal = [];
  const row = (number, title, over) => ({ id: `task-${number}`, project_id: project, number, title, state: "open",
    status: "in_progress", assignee: { kind: "agent", agent_id: "project-worker" }, trackers: ["project-worker"],
    updated_at: `2027-01-01T01:4${number}:00Z`, ...over });
  window.__fileTask = (...task) => { journal.push(row(...task)); };
  window.__fileTask(1, "Older tracked task", { assignee: { kind: "user" } });
  await cache.writeCached({ deviceId: "workers-device", entityId: project, kind: "tracker-tasks" }, { tasks: [...journal] });
  const recordsAfter = (seq, { filters }) => journal.map((task, index) => ({ kind: "task", key: task.id, row: task,
    revision: String(index + 1), seq: String(index + 1), operation: "upsert",
    member: filters.tracker_agent_id ? task.trackers.includes(filters.tracker_agent_id)
      : filters.assignees.every(({ agent_id }) => agent_id === task.assignee.agent_id),
  })).filter((record) => Number(record.seq) > seq);
  window.__workerCall = (method, params) => {
    if (params.scope?.kind !== "project_tasks" || !["sync.snapshot", "sync.changes"].includes(method)) return answer(method, params);
    window.__workerCalls.push({ method, params });
    const head = String(journal.length);
    const reply = { status: "ok", scope: params.scope, incarnation: "journal", bridge_epoch: "epoch", cursor: head };
    return Promise.resolve(method === "sync.snapshot"
      ? { ...reply, watermark: head, records: recordsAfter(0, params.scope).filter(({ member }) => member) }
      : { ...reply, head, changes: recordsAfter(Number(params.cursor), params.scope) });
  };
}

it("lists an agent's new task on a phone when its conversation opens and after a reconnect, with no push", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath, { scoped: true });
    expect(page.viewportSize()).toEqual({ width: 390, height: 844 });
    await page.evaluate(seedTaskJournal);
    await page.evaluate(() => window.__greetWorkers());
    await page.waitForFunction(() => window.__workerCalls.some(({ method }) => method === "sync.changes"));
    await page.evaluate(() => window.__fileTask(2, "Assigned before opening"));
    await openChat(page, "project-worker");
    await page.locator('[data-floating-panel="tasks"]').click();
    const listed = (title) => page.locator(".surface-tasks").getByText(title, { exact: true });
    await listed("#1 Older tracked task").waitFor();
    await listed("#2 Assigned before opening").waitFor({ timeout: 2000 });

    await page.evaluate(() => {
      window.__fileTask(3, "Assigned while away");
      return window.__greetWorkers();
    });
    await listed("#3 Assigned while away").waitFor({ timeout: 2000 });
    await captureLayout(page, "2200-tasks-after-reconnect.png");
    const asked = await page.evaluate(() => ({
      whole: window.__workerCalls.filter(({ method }) => method === "tasks.list").length,
      filters: [...new Set(window.__workerCalls.filter(({ params }) => params.scope?.kind === "project_tasks")
        .map(({ params }) => Object.keys(params.scope.filters).join()))].sort(),
    }));
    expect(asked).toEqual({ whole: 0, filters: ["assignees", "tracker_agent_id"] });
  }, { width: 390, height: 844 });
});

it("renames a project worker and the coordinator in their own chats and the Agents menu", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountWorkers(page, basePath);
    await page.evaluate(async () => {
      const call = window.__workerCall;
      window.__workerCall = async (method, params) => {
        const reply = await call(method, params);
        if (method === "session.hello") return { ...reply, api_version: "3.92.0", capabilities: [...reply.capabilities, "agent.rename"] };
        if (method !== "agent.rename") return reply;
        return { agent_id: params.agent_id, name: params.name };
      };
      await window.__greetWorkers();
    });
    for (const [id, name] of [["project-worker", "Release notes"], ["project-pin", "Team lead"]]) {
      await openChat(page, id);
      const rename = page.locator('[data-action="conversation:rename"]');
      await rename.waitFor({ state: "attached" });
      await page.locator(".rail-surface-menu .caret").click();
      await rename.click();
      const field = page.getByRole("dialog", { name: "Edit agent" }).getByRole("textbox");
      expect(await field.inputValue()).toBe(NAMES[id]);
      await field.fill(name);
      await field.press("Enter");
      await field.waitFor({ state: "detached" });
      await headNamed(page, name).waitFor();
      await page.locator(".thread-message.agent .chat-author").filter({ hasText: name }).first().waitFor();
    }
    await openAgentsMenu(page);
    await expect.poll(() => agentMenuRow(page, "project-worker").textContent()).toContain("Release notes");
    expect(await agentMenuRow(page, "project-pin").textContent()).toContain("Team lead");
    expect(await page.evaluate(() => window.__workerCalls.filter(({ method }) => method === "agent.rename").map(({ params }) => params)))
      .toEqual([{ entity_id: "project-owner", agent_id: "project-worker", name: "Release notes" },
        { entity_id: "project-owner", agent_id: "project-pin", name: "Team lead" }]);
  });
}, 30000);
