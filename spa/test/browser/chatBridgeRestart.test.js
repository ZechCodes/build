import { expect, it } from "vitest";
import { deviceRecords } from "../fixtures/deviceSync.js";
import { loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";
import { mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const modules = {
  ...hostedLayoutModule,
  contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js",
  recovery: "src/core/scopedSyncRuntime.js",
};

const message = (body, sequence = 1) => ({ type: "message", data: {
  id: body, sequence, role: "agent", body, created_at: "2026-12-24T01:00:00Z",
} });

async function installFixture({ records, before, version, changed, reverse }) {
  const { app, cache, contexts, events, recovery, rail } = window.__layoutModules;
  const deviceId = "fixture-device";
  const entityId = "owner-1", projectId = "proj-1", workspaceId = "workspace-1";
  const thread = { deviceId, entityId, kind: "thread", sub: "agent-1" };
  const row = { deviceId, entityId, kind: "row" };
  const devices = [{ id: deviceId, name: "Fixture device", status: "online" }];
  Object.assign(app.App, { devices, selectedDeviceId: deviceId, gated: false });
  const calls = [];
  let server;
  const pageGate = Promise.withResolvers();
  const rosterGate = Promise.withResolvers();
  let holdRoster = false;
  function bridgeFor(version, changed) {
    const current = changed ? "thread-2" : "thread-1";
    const revision = changed ? "2" : "1";
    const epoch = { bridge_epoch: version, opening: {} };
    const fresh = changed ? records.map((record) => ["agent", "inbox_conversation"].includes(record.kind)
      ? { ...record, revision, row: { ...record.row, thread_id: current, thread_generation_revision: revision } }
      : record) : records;
    const opening = { incarnation: "journal", bridge_epoch: version, status: "ok" };
    const history = changed ? [{ ...before, data: { ...before.data, id: "current", body: "History from current thread" } }] : [before];
    const call = async (method, params = {}) => {
      const request = { version, method, params };
      calls.push(request);
      if (method === "session.hello") return { api_version: version, bridge_epoch: version, push_events: true,
        capabilities: ["bridge.epoch", "sync.device", "sync.projectTasks", "sync.task", "changes.subscriptions",
          ...(version === "3.62.0" ? ["inbox.snooze", "inbox.completeChat"] : [])] };
      if (method === "sync.snapshot") return { ...opening, scope: params.scope,
        watermark: revision, cursor: revision, consistency: "leased", lease: { id: "lease", expires_at_ms: Date.now() + 60_000 }, records: fresh };
      if (method === "sync.changes") {
        if (holdRoster) await rosterGate.promise;
        return { ...opening, scope: params.scope, head: revision, cursor: revision,
          changes: params.cursor === revision ? [] : fresh.filter((record) => record.revision === revision) };
      }
      if (method === "thread.page") {
        if (params.thread_id && params.thread_id !== current) throw new Error("stale thread_id");
        if (changed && version === "3.62.0") await pageGate.promise;
        return { thread_id: current, thread_generation_revision: revision, thread_last_sequence: history.length,
          thread_total: history.length, oldest_sequence: 1, items: history.filter((item) => item.data.sequence > (params.after_sequence || 0)) };
      }
      if (method === "thread.post") {
        if (params.thread_id !== current) throw new Error("stale thread_id");
        const held = (await cache.readCanonicalCached(thread))?.value;
        request.staged = held?.items.some(({ data }) => data.local_post?.attempted
          && data.operation_id === params.operation_id && data.local_post.address.threadId === current);
        return { posted_sequence: history.length + 1 };
      }
      return {};
    };
    return { deviceId, bridgeEpoch: { current: () => epoch }, call, close() {}, peer() {}, onCarrier() {}, onPush() {} };
  }
  const connect = async (version, changed) => {
    server = bridgeFor(version, changed);
    const context = contexts.adoptDeviceSession(server);
    await events.greetBridge(server.call, { deviceId, install(selection) {
      const adapter = selection.create(server.call);
      contexts.adoptBridgeSelection(context, selection, adapter);
      return adapter;
    } });
    await recovery.captureScopedSync(deviceId);
  };
  if (!(await cache.readCached(thread))) {
    await cache.writeCached(thread, { thread_id: "thread-1", thread_generation_revision: "1", items: [before],
      deliveredSequence: 1, knownTotalItems: 1, activityDigests: [], olderItemsRemain: false });
  }
  recovery.startScopedSyncRuntime({ ownsLock: () => true, request: (...[, method, params]) => server.call(method, params) });
  await connect(version, changed);
  if (reverse) {
    holdRoster = true;
    await cache.mergeCachedRecordsTogether([row, thread], ([roster]) => [
      { ...roster.value, agents: roster.value.agents.map((agent) => ({ ...agent, thread_id: "thread-1", thread_generation_revision: "1" })) },
      { thread_id: "thread-2", thread_generation_revision: "2", items: [before], deliveredSequence: 1,
        knownTotalItems: 1, activityDigests: [], olderItemsRemain: false },
    ], { notify: false });
  }
  rail.mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "workspace", deviceId, projectId, workspaceId, entityId, openAgentId: "agent-1",
    hosted: true, call: (method, params) => server.call(method, params),
  });
  window.chatFixture = { calls, connect, releasePage: () => pageGate.resolve(), releaseRoster: () => rosterGate.resolve(),
    read: async () => ({
    roster: (await cache.readCached(row))?.value?.agents[0]?.thread_id,
    window: (await cache.readCached(thread))?.value?.thread_id,
    storage: cache.cacheHealth().state,
  }) };
}

async function mountChat(page, basePath, version, changed, reverse = false) {
  await mountLayout(page, shellHtml(), { basePath, styles: SHELL_STYLES });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(standHostedLayout);
  await page.evaluate(installFixture, { records: deviceRecords(), before: message("Cached history before upgrade"), version, changed, reverse });
}

async function send(page, body) {
  const input = page.locator("#railinput");
  await input.fill(body);
  await page.locator("#railsend").click({ timeout: 2500 });
}

const posts = (page) => page.evaluate(() => window.chatFixture.calls.filter(({ method }) => method === "thread.post")
  .map(({ params, staged }) => ({ body: params.body, thread: params.thread_id, staged })));

it("opens chat and sends against a 3.61 bridge from the newer app", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
    await send(page, "Sent to the older bridge");
    await expect.poll(() => posts(page)).toEqual([
      { body: "Sent to the older bridge", thread: "thread-1", staged: true },
    ]);
    await page.evaluate(() => window.chatFixture.connect("3.62.0", false));
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
    await send(page, "Sent after a restart with the same thread");
    await expect.poll(() => posts(page)).toEqual([
      { body: "Sent to the older bridge", thread: "thread-1", staged: true },
      { body: "Sent after a restart with the same thread", thread: "thread-1", staged: true },
    ]);
  });
}, 90_000);

it.each([false, true])("loads history and sends after the missed generation change (fresh page: %s)", async (fresh) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
    if (fresh) {
      await page.reload();
      await mountChat(page, basePath, "3.62.0", true);
    } else {
      await page.evaluate(() => window.chatFixture.connect("3.62.0", true));
    }
    await expect.poll(() => page.evaluate(async () => (await window.chatFixture.read()).roster)).toBe("thread-2");
    await expect.poll(() => page.evaluate(() => window.chatFixture.read())).toEqual({
      roster: "thread-2", window: "thread-2", storage: "ready",
    });
    await send(page, "Sent while the current history was loading");
    await expect.poll(() => posts(page)).toEqual([
      { body: "Sent while the current history was loading", thread: "thread-2", staged: true },
    ]);
    await page.evaluate(() => window.chatFixture.releasePage());
    await expect.poll(() => page.getByText("History from current thread", { exact: true }).isVisible()).toBe(true);
  });
}, 90_000);

it("stages a send against the current cached thread while the displayed roster is stale", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    await send(page, "Sent during the split");
    await expect.poll(() => posts(page)).toEqual([
      { body: "Sent during the split", thread: "thread-2", staged: true },
    ]);
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
    await page.evaluate(() => window.chatFixture.releaseRoster());
  });
}, 90_000);

it("recovers a saved split cache on a phone-sized page after suspension and app reload", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    expect(await page.evaluate(() => window.chatFixture.read())).toEqual({
      roster: "thread-1", window: "thread-2", storage: "ready",
    });

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    await cdp.detach();

    await page.reload();
    await mountChat(page, basePath, "3.62.0", true);
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
    await send(page, "Sent after the phone resumed");
    await expect.poll(() => posts(page)).toEqual([
      { body: "Sent after the phone resumed", thread: "thread-2", staged: true },
    ]);
  }, { width: 390, height: 844 });
}, 90_000);

it("repairs already-cached history from a confirmed journal without a send or push", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    await page.evaluate(() => window.chatFixture.releaseRoster());
    await expect.poll(() => page.evaluate(() => window.chatFixture.read())).toEqual({
      roster: "thread-2", window: "thread-2", storage: "ready",
    });
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
  });
}, 90_000);
