// One workspace for the conversation head's ⋮ menu (#124) in a real Chromium:
// an agent with surfaces open, on a bridge that carries compaction, and the
// production rail mounted on it with nothing stood in. The capture script
// draws it (captureChatMenu.mjs); the keyboard check drives it
// (chatMenuKeyboardLayout.test.js).
import { hostedLayoutModule, hostedShellHtml, standHostedLayout } from "./hostedChatShell.mjs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

/** The page the chat stands in. The width, not a label, now says whether the
 *  panel docks or floats (core/layoutModel.js), so every caller gets one page. */
export const shellHtml = () => hostedShellHtml({ toolbar: "Build / chat-menu-groups", root: "<h1>chat-menu-groups</h1><p>Changes</p>" });
export const SHELL_STYLES = "#toolbar{padding:12px 20px} #root{padding:24px} #root h1{font-size:20px;margin:0 0 8px}";

/** Runs in the page: `page.evaluate(seedChatMenu, { theme, bigCounts })`.
 *  `bigCounts` puts four-digit counts on the surface rows (the wrap check). */
/** `names` renames the project, the workspace, the agent and the machine they
 *  are on (#203). `others` are the account's other machines: a project names its
 *  own only when there is one (#482). `models` is the machine's catalog, `agentOver` changes the
 *  agent's row and `extraItems` lengthens its transcript (#261). `holdPosts`
 *  leaves each post waiting until `__answerMenuPost(sequence)` takes it (#418).
 *  `levels` is a device that keeps notification levels (#575). */
export async function seedChatMenu({ theme, bigCounts, resetCapable = false, holdSettings = false, settingsDelayMs = 0, olderBridge = false, levels = false, harnessDefaultCapable = false, names = {}, others = [], models = [], agentOver = {}, extraItems = [], holdPosts = false }) {
  document.documentElement.dataset.theme = theme;
  const { App } = window.__layoutModules.app;
  const { mountAgentRail } = window.__layoutModules.rail;
  const { readCached, writeCached } = window.__layoutModules.cache;
  const { startFeed } = window.__layoutModules.feed;
  const { stampWorkspace } = window.__layoutModules.merge;
  const { greetBridge } = window.__layoutModules.events;
  const deviceId = "menu-device";
  const projectId = "menu-project";
  const { project: projectName = "Build", workspace: workspaceName = "chat-menu-groups",
    device: deviceName = "This computer", agent: agentName = "Chat menu design" } = names;
  App.devices = [{ id: deviceId, name: deviceName, status: "online" }, ...others];
  App.selectedDeviceId = deviceId;
  const minute = (at) => new Date(Date.UTC(2026, 8, 24, 1, at)).toISOString();
  const many = (count, make) => Array.from({ length: count }, (_, index) => make(index));
  const shells = bigCounts
    ? many(1024, (index) => ({ id: `sh${index}`, description: `npx vitest run ${index}`, state: "running", tail: [] }))
    : [{ id: "sh1", description: "npx vitest run", state: "running", tail: ["running 388 files"] }];
  const checklist = bigCounts
    ? many(5678, (index) => ({ id: `c${index}`, subject: `Step ${index}`, state: index < 1234 ? "completed" : "pending" }))
    : [
      { id: "c1", subject: "Pick the design", state: "completed" },
      { id: "c2", subject: "Group the menu", state: "in_progress" },
      { id: "c3", subject: "Screenshots", state: "pending" },
    ];
  const agent = {
    id: "menu-agent", name: agentName, topic: "Split chat context menu", ordinal: 1,
    provider: "claude_adk", state: "live", unread_count: 0, working: true, watched: true,
    conversation_id: "conversation-menu-agent",
    ...(resetCapable ? { thread_id: "thread:conversation-menu-agent", thread_generation_revision: 0 } : {}),
    last_context_tokens: 120000, max_context_tokens: null, compact_at_tokens: 200000,
    compaction: { inherited: { tokens: 200000, source: { kind: "device" } },
      configured: { tokens: 200000, source: { kind: "device" } },
      active: { tokens: 200000, source: { kind: "device" }, evidence: "applied_at_start" },
      enforcement: "between_turn", pending_change: false },
    surface_session_generation: "session-one",
    surfaces: {
      shells,
      subagents: [
        { id: "s1", label: "screenshot runner", state: "done" },
        { id: "s2", label: "test writer", state: "running" },
      ],
      checklist,
    },
    ...agentOver,
  };
  if (olderBridge) delete agent.compaction;
  await greetBridge(async () => ({ push_events: false, api_version: "3.24.0", capabilities: ["changes.subscriptions", "requests.priority", "errors.codes", "diffs.perFile", "tasks.context", "tasks.attachments", "tasks.watching", "conversations.settings", ...(resetCapable ? ["conversation.reset"] : []), ...(harnessDefaultCapable ? ["compaction.harnessThresholds", "compaction.harnessDefault"] : [])] }), { deviceId });
  if (levels) await window.__layoutModules.alerts.rememberAlertSupport(deviceId, { alerts: { v1: true } });
  await writeCached({ deviceId, entityId: "menu-run", kind: "row", sub: "" }, {
    kind: "workspace", entity_id: "menu-run", project_id: projectId, workspace_id: "menu-workspace", agents: [agent],
  });
  await writeCached({ deviceId, entityId: "menu-run", kind: "thread", sub: resetCapable || extraItems.length ? agent.conversation_id : agent.id }, {
    ...(resetCapable ? { thread_id: agent.thread_id, thread_generation_revision: 0, deliveredSequence: 2 } : {}), items: [
    { type: "message", data: { id: "m1", sequence: 1, role: "user", body: "Separate the settings from what the agent opened.", created_at: minute(1) } },
    { type: "message", data: { id: "m2", sequence: 2, role: "agent", body: "Reading the menu code now.", created_at: minute(2) } },
    ...extraItems,
  ] });
  if (models.length) {
    await writeCached({ deviceId, entityId: "", kind: "models" }, {
      default_provider: "claude_adk", providers: [{ id: "claude_adk", label: "Claude Code", efforts: ["low", "medium", "high"], models }],
    });
    // The rail reads the list through the machine's context, which offers what
    // the cache holds while the machine is away.
    window.__layoutModules.contexts.knownDeviceContext(deviceId);
  }
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: projectName }]);
  await writeCached({ deviceId, entityId: "", kind: "workspaces", sub: "" }, [
    { id: "menu-workspace", project_id: projectId, entity_id: "menu-run", name: workspaceName },
  ].map((workspace) => stampWorkspace(workspace, deviceId)));
  await startFeed();
  window.__menuSettingsAsked = [];
  window.__menuSettingsAnswered = [];
  window.__conversationResetCalls = [];
  window.__menuPosts = [];
  window.__setMenuTasks = (tasks) => writeCached({ deviceId, entityId: projectId, kind: "tracker-tasks" }, { tasks, columns: [] });
  window.__repaintMenuAgent = async (patch) => {
    const address = { deviceId, entityId: "menu-run", kind: "row", sub: "" };
    const row = (await readCached(address)).value;
    await writeCached(address, { ...row, agents: row.agents.map((held) => held.id === agent.id ? { ...held, ...patch } : held) });
  };
  // The shell stands the hosted rail anew for each place a link names: an
  // agent's conversation, or the form a new one is made in (`?newAgent=1`).
  window.__standMenuRail = (place = { openAgentId: agent.id }) => {
    window.__menuRail?.dispose();
    window.__menuRail = mountAgentRail(document.querySelector("#agent-rail"), {
      kind: "workspace", deviceId, projectId, workspaceId: "menu-workspace", entityId: "menu-run",
      projectName, ...place, hosted: true, call,
    });
  };
  // A harness default has no count to report: the harness decides.
  const effectiveTokens = (limit) => limit === "harness_default" ? null : limit ?? 200000;
  const call = async (method, params) => {
    if (method === "thread.post") window.__menuPosts.push(params);
    if (method === "thread.post" && holdPosts) return new Promise((resolve) => {
      window.__answerMenuPost = (sequence) => resolve({ posted_sequence: sequence, items: [] });
    });
    // The new agent is still being made for as long as the test looks.
    if (method === "agent.add" && holdPosts) return new Promise(() => {});
    if (method === "conversation.settings") {
      window.__menuSettingsAsked.push(params);
      if (holdSettings) await new Promise((resolve, reject) => {
        window.__releaseMenuSettings = resolve;
        window.__refuseMenuSettings = () => reject(new Error("settings refused"));
      });
      if (settingsDelayMs) await new Promise((resolve) => setTimeout(resolve, settingsDelayMs));
      window.__menuSettingsAnswered.push(params);
      return { agent_id: params.agent_id, max_context_tokens: params.max_context_tokens, compact_at_tokens: effectiveTokens(params.max_context_tokens), ...(agent.compaction ? { compaction: { inherited: agent.compaction.inherited } } : {}) };
    }
    if (method === "models.list") return { default_provider: "claude_adk", providers: [{ id: "claude_adk", label: "Claude Code", models, efforts: ["low", "medium", "high"] }] };
    if (method === "conversation.reset" && resetCapable) {
      window.__conversationResetCalls.push(params);
      const threadId = "thread:conversation-menu-agent:browser-reset";
      return { entity_id: params.entity_id, agent_id: agent.id, conversation_id: agent.conversation_id,
        previous_thread_id: agent.thread_id, thread_id: threadId, thread_generation_revision: 1,
        agent: { ...agent, ...params, thread_id: threadId, thread_generation_revision: 1, working: false, state: "idle", topic: null, title: null,
          unread_count: 0, read_through_sequence: 0, start_error: null, last_context_tokens: null, last_context_at: null,
          session_cache_read_tokens: null, surfaces: null, choice_revision: 1 },
        thread: { thread_id: threadId, thread_generation_revision: 1, items: [], thread_total: 0, sessions: [] } };
    }
    return { items: [] };
  };
  window.__standMenuRail();
}

/** Every animation on the page has ended, but for the ones that never do. */
export const settled = (page) => page.waitForFunction(() => document.getAnimations()
  .every((animation) => animation.effect?.getTiming().iterations === Infinity), null, { timeout: 5000 });

export const chatMenuModuleGroups = [{ app: "src/app.js" }, {
  rail: "src/core/agentRail.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js",
  merge: "src/core/feedMerge.js", events: "src/core/changeEvents.js", contexts: "src/core/deviceContexts.js",
  alerts: "src/core/alertCache.js", ...hostedLayoutModule,
}];

/** The rail on the page, its menu's controls painted and its motion settled.
 *  Keep the app module handle while the fixture loads the remaining modules. */
export async function mountChatMenu(page, basePath, label, seed, { preserveDocument = false } = {}) {
  await mountLayout(page, shellHtml(label), { basePath, preserveDocument, styles: SHELL_STYLES });
  const [app, menu] = chatMenuModuleGroups;
  await loadBrowserModules(page, app, basePath);
  await page.evaluate(() => { window.__appModule = window.__layoutModules.app; delete window.__layoutModules; });
  await loadBrowserModules(page, menu, basePath);
  await page.evaluate(() => { window.__layoutModules.app = window.__appModule; });
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedChatMenu, seed);
  await page.waitForSelector(".rail-surface-menu .caret", { timeout: 8000 });
  await page.waitForSelector('.rail-surface-menu [role="slider"]', { state: "attached", timeout: 8000 });
  await settled(page);
}

/** The rail on the page, its menu open from the pointer and its motion settled. */
export async function openMenuOn(page, basePath, label, seed) {
  await mountChatMenu(page, basePath, label, seed);
  await page.locator(".rail-surface-menu .caret").click();
  await page.waitForFunction(() => !document.querySelector(".rail-surface-menu .splitmenu").hidden, null, { timeout: 5000 });
  await settled(page);
}
