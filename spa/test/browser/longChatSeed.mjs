// The production chat over a long synthetic history, only its newest messages
// held: for what goes back to a message (#462) and to an alert's (#538).
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

export const LAYOUTS = [
  { layout: "phone", size: { width: 390, height: 844 } },
  { layout: "desktop", size: { width: 1440, height: 900 } },
];

/** A conversation of `total` messages the user spoke in every `every`th of,
 *  with agents' and Build's messages between, and only the newest 20 held.
 *  `kind` is whose chat it is: the project's agent or a workspace's. */
async function seedLongChat({ total, every, start = 1, capable = true, projectWorkers = false, failing = 0, slow = 0, alerts = null, messages = {}, replies = null, kind = "project" }) {
  const { app: { App }, rail: { mountAgentRail }, cache: { writeCached, mergeCachedAtomically }, events: { greetBridge }, feed: { startFeed } } = window.__layoutModules;
  // This fixture mounts only the rail. Mirror inboxShell.syncOpener on
  // the docked desktop panel, where the global opener is hidden.
  document.querySelector("#inbox-open").hidden = !window.__layoutModules.layout.layoutFloats();
  const deviceId = "mark-device", entityId = "mark-run", projectId = "mark-project", agentId = "mark-agent";
  const workspace = kind === "workspace" ? { workspace_id: "mark-workspace" } : null;
  const at = (sequence) => new Date(Date.UTC(2026, 0, 1) + sequence * 60_000).toISOString();
  const words = (sequence) => {
    const alert = alerts?.find((entry) => entry.source.message_id === `message-${sequence}`);
    if (alert) return { role: "agent", body: alert.text, alert };
    if (replies?.[sequence]) return replies[sequence];
    if (messages[sequence]) return messages[sequence];
    if (sequence % every === 1) return { role: "user", body: `Question ${sequence}` };
    if (sequence % 7 === 0) return { role: "user", from_agent: { id: "a-2" }, body: `Report ${sequence}` };
    if (sequence % 11 === 0) return { role: "user", from_build: true, body: `Notice ${sequence}` };
    return { role: "agent", body: `Reply ${sequence}. ${"Some detail about the work. ".repeat(4)}` };
  };
  const spoken = (last) => Array.from({ length: last - start + 1 }, (_, index) => start + index)
    .map((sequence) => ({ type: "message", data: { id: `m-${sequence}`, sequence, created_at: at(sequence), ...words(sequence) } }));
  let threadId = null, history = spoken(total);
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: capable ? "3.70.0" : "3.69.0",
    capabilities: ["threads.leanActivity", ...(projectWorkers ? ["agents.projectWorkers"] : []),
      ...(replies ? ["thread.replies"] : []), ...(capable ? ["thread.user_messages"] : [])], push_events: false }), { deviceId });
  const writeRow = () => writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind, entity_id: entityId, run_id: entityId, project_id: projectId, ...workspace,
    agents: [{ id: agentId, ordinal: 1, topic: replies ? "Project search" : "Long history", provider: "claude_adk", state: "idle", working: false,
      unread_count: 0, read_through_sequence: total, ...(threadId && { thread_id: threadId }) }],
  });
  await writeRow();
  if (replies) await writeCached({ deviceId, entityId: "", kind: "thread-reply-support", sub: "" }, true);
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: replies ? "Build" : "Build fixture" }]);
  if (workspace) {
    await writeCached({ deviceId, entityId: "", kind: "workspaces", sub: "" }, [
      window.__layoutModules.merge.stampWorkspace({ id: workspace.workspace_id, project_id: projectId, entity_id: entityId, name: "long-history" }, deviceId),
    ]);
  }
  await writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, {
    items: history.slice(-20), deliveredSequence: total, olderItemsRemain: total - start >= 20, knownTotalItems: null, activityDigests: [],
    ...(start > 1 && { historyStartSequence: start }),
  });
  await startFeed();
  if (alerts) {
    const { alerts: { rememberAlertSupport, writeAlerts } } = window.__layoutModules;
    await rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await writeAlerts(deviceId, alerts);
  }
  window.__reads = [];
  window.__failing = failing;
  window.__append = (item) => mergeCachedAtomically({ deviceId, entityId, kind: "thread", sub: agentId },
    (held) => ({ ...held, items: [...held.items, item], deliveredSequence: item.data.sequence }));
  // A reset: the same chat, now another conversation of `last` messages.
  window.__reset = async (last) => {
    threadId = "thread-after-reset";
    total = last;
    history = spoken(last);
    await writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, {
      items: history.slice(-20), thread_id: threadId, deliveredSequence: last, olderItemsRemain: last > 20, knownTotalItems: null, activityDigests: [],
    });
    await writeRow();
  };
  const mount = () => mountAgentRail(document.querySelector("#agent-rail"), {
    kind, deviceId, entityId, projectId, openAgentId: agentId, hosted: true, workspaceId: workspace?.workspace_id,
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method === "thread.user_messages") {
        window.__reads.push({ method, after: params.after_sequence });
        const all = history.filter(({ data }) => data.sequence % every === 1 && data.sequence > params.after_sequence);
        const page = all.slice(0, params.limit), more = all.length > page.length;
        return { thread_id: threadId, messages: page.map(({ data: { id, sequence, created_at } }) => ({ id, sequence, created_at })),
          through_sequence: more ? page.at(-1).data.sequence : total, has_more: more, history_start_sequence: start > 1 ? start : 0 };
      }
      if (method !== "thread.page") return {};
      const { before_sequence: before = Infinity, after_sequence: after = 0, limit = 20 } = params;
      if (before !== Infinity) {
        window.__reads.push({ method, before, limit, at: Date.now() });
        if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
        if (window.__failing-- > 0) throw new Error("fixture read failed");
      }
      const eligible = history.filter(({ data }) => data.sequence < before && data.sequence > after);
      const items = eligible.slice(-limit);
      return { ...(threadId && { thread_id: threadId }), items, thread_last_sequence: total, thread_total: history.length, oldest_sequence: items[0]?.data.sequence,
        has_more: eligible.length > items.length, activity_digests: [], ...(start > 1 && { history_start_sequence: start }) };
    },
  });
  let panel = mount();
  window.__reopenChat = () => {
    panel.dispose();
    panel = mount();
  };
}

export const longChatModules = {
  app: "src/app.js", rail: "src/core/agentRail.js", cache: "src/core/localCache.js",
  events: "src/core/changeEvents.js", feed: "src/core/taskFeed.js", alerts: "src/core/alertCache.js",
  merge: "src/core/feedMerge.js", source: "src/core/alertSource.js", wanted: "src/core/alertWanted.js", ...hostedLayoutModule,
};

/** `before()` runs with the modules loaded and no chat on the page yet. */
export async function mountLongChat(page, basePath, seed, { before = async () => {} } = {}) {
  await mountLayout(page, shellHtml(), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, longChatModules, basePath);
  await page.evaluate(standHostedLayout);
  await before();
  await page.evaluate(seedLongChat, seed);
  await page.waitForSelector("#rail-body .thread-items > [data-key]", { timeout: 8000 });
}

export const readsIn = (page, method) => page.evaluate((wanted) => window.__reads.filter((read) => read.method === wanted), method);
