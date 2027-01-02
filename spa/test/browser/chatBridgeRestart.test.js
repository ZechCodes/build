import { expect, it } from "vitest";
import { deviceRecords } from "../fixtures/deviceSync.js";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";
import { captureLayout, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { recordRowMotions, rowMotions } from "./outgoingMotionProbe.mjs";

const modules = {
  ...hostedLayoutModule,
  sync: "src/core/threadSync.js", contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js",
  recovery: "src/core/scopedSyncRuntime.js", store: "src/core/localUiStore.js",
};

const { withPage: withLayoutPage } = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

const message = (body, sequence = 1) => ({ type: "message", data: {
  id: body, sequence, role: "agent", body, created_at: "2026-12-24T01:00:00Z",
} });

const SECRET_CAPABILITIES = ["message_context", "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents"];

async function installFixture({ records, before, version, changed, reverse, ownsSync = true, secretDraft, secretCapabilities = [] }) {
  const { app, cache, contexts, events, recovery, rail, store } = window.__layoutModules;
  const deviceId = "fixture-device";
  const entityId = "owner-1", projectId = "proj-1", workspaceId = "workspace-1";
  const thread = { deviceId, entityId, kind: "thread", sub: "agent-1" };
  const row = { deviceId, entityId, kind: "row" };
  const devices = [{ id: deviceId, name: "Fixture device", status: "online",
    // The synthetic X25519 base point: enough to seal a secret to.
    transport_public_key_b64: "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }];
  Object.assign(app.App, { devices, selectedDeviceId: deviceId, gated: false });
  const calls = [];
  let server;
  const pageGate = Promise.withResolvers();
  const rosterGate = Promise.withResolvers();
  let holdRoster = false;
  let postGate;
  let postError;
  let secretsMade = 0;
  const usesSecrets = secretCapabilities.length > 0;
  function bridgeFor(version, changed) {
    let current = changed ? "thread-2" : "thread-1";
    let revision = changed ? "2" : "1";
    const epoch = { bridge_epoch: version, opening: {} };
    const fresh = () => current === "thread-2" ? records.map((record) => ["agent", "inbox_conversation"].includes(record.kind)
      ? { ...record, revision, row: { ...record.row, thread_id: current, thread_generation_revision: revision } }
      : record) : records;
    const opening = { incarnation: "journal", bridge_epoch: version, status: "ok" };
    let history = changed ? [{ ...before, data: { ...before.data, id: "current", body: "History from current thread" } }] : [before];
    const call = async (method, params = {}) => {
      const request = { version, method, params };
      calls.push(request);
      if (method === "session.hello") return { api_version: version, bridge_epoch: version, push_events: true,
        capabilities: ["bridge.epoch", "sync.device", "sync.projectTasks", "sync.task", "changes.subscriptions", "conversation.reset", ...secretCapabilities,
          ...(version === "3.62.0" ? ["inbox.snooze", "inbox.completeChat"] : [])] };
      // The cached agent still uses Codex TUI. A deliberate clear starts a
      // fresh conversation on the native harness offered by the bridge.
      if (method === "models.list") return { providers: [
        { id: "codex_app_server", installed: true, models: [], efforts: [] },
      ] };
      if (method === "sync.snapshot") return { ...opening, scope: params.scope,
        watermark: revision, cursor: revision, consistency: "leased", lease: { id: "lease", expires_at_ms: Date.now() + 60_000 }, records: fresh() };
      if (method === "sync.changes") {
        if (holdRoster) {
          request.waitedForRoster = true;
          await rosterGate.promise;
        }
        return { ...opening, scope: params.scope, head: revision, cursor: revision,
          changes: params.cursor === revision ? [] : fresh().filter((record) => record.revision === revision) };
      }
      if (method === "conversation.reset") {
        if (params.expected_thread_id !== current) throw new Error("stale thread_id");
        const previous = current;
        current = "thread-2";
        revision = "2";
        history = [];
        const agent = fresh().find(({ kind }) => kind === "agent").row;
        return { agent, agent_id: agent.id, entity_id: entityId, conversation_id: agent.conversation_id,
          previous_thread_id: previous, thread_id: current, thread_generation_revision: revision,
          thread: { thread_id: current, thread_generation_revision: revision, items: [], thread_total: 0 } };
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
        const receivedAt = history.length + 1;
        if (postGate) await postGate.promise;
        if (postError) throw postError;
        return { posted_sequence: receivedAt };
      }
      if (method === "secrets.create") {
        if (params.scope.generation !== current) throw new Error("stale_generation");
        secretsMade += 1;
        return { secret_id: `sec_again_${secretsMade}`, request_id: params.request_id, name: params.name, ttl_seconds: params.ttl_seconds,
          grant: params.grant, scope: params.scope, created_at: 2, attached_at: null, expires_at: null, revoked_at: null,
          revision: 1, status: "staged" };
      }
      if (method === "thread.attach") {
        return { path: `uploads/${params.thread_id}/${params.filename}`, name: params.filename, size: 3, mime: "text/plain" };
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
    if (usesSecrets) contexts.contextFor(deviceId).chatRepository.configureCapabilities({ api_version: version, capabilities: secretCapabilities });
    await recovery.captureScopedSync(deviceId);
  };
  if (!(await cache.readCached(thread))) {
    await cache.writeCached(thread, { thread_id: "thread-1", thread_generation_revision: "1", items: [before],
      deliveredSequence: 1, knownTotalItems: 1, activityDigests: [], olderItemsRemain: false });
  }
  recovery.startScopedSyncRuntime({ ownsLock: () => ownsSync, request: (...[, method, params]) => server.call(method, params) });
  await connect(version, changed);
  if (reverse) {
    holdRoster = true;
    await cache.mergeCachedRecordsTogether([row, thread], ([roster]) => [
      { ...roster.value, agents: roster.value.agents.map((agent) => ({ ...agent, thread_id: "thread-1", thread_generation_revision: "1" })) },
      { thread_id: "thread-2", thread_generation_revision: "2", items: [before], deliveredSequence: 1,
        knownTotalItems: 1, activityDigests: [], olderItemsRemain: false },
    ], { notify: false });
  }
  const { chatRepository, secretMetadataCache, cacheScope } = contexts.contextFor(deviceId);
  if (secretDraft) {
    chatRepository.controller({ entityId, agentId: "agent-1", conversationId: "agent-1", threadId: "thread-1",
      threadGenerationRevision: "1" }).writeDraft(secretDraft);
  }
  const mountedRail = rail.mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "workspace", deviceId, projectId, workspaceId, entityId, openAgentId: "agent-1",
    hosted: true, call: (method, params) => server.call(method, params),
    ...(usesSecrets ? { chatRepository, secretMetadataCache, cacheScope } : {}),
  });
  const heldChat = () => chatRepository.controller({ entityId, agentId: "agent-1", conversationId: "agent-1" });
  window.chatFixture = { calls, connect, releasePage: () => pageGate.resolve(), releaseRoster: () => rosterGate.resolve(),
    async echoSecret(secrets) {
      const { body, operation_id } = calls.find(({ method }) => method === "thread.post").params;
      const data = { id: "sent-secret", sequence: 2, role: "user", body, operation_id, secrets,
        delivery_status: "sent", created_at: new Date().toISOString() };
      await cache.mergeCachedAtomically(thread, held => window.__layoutModules.sync.threadWindow(held, {
        thread_id: "thread-1", thread_last_sequence: 2, thread_total: 2, items: [{ type: "message", data }],
      }));
    },
    blockPosts: () => { postGate = Promise.withResolvers(); },
    releasePosts: () => { postGate?.resolve(); postGate = null; },
    refusePost: () => { postError = new Error("Refused by fixture"); },
    losePostReply: () => {
      postError = Object.assign(new Error("Connection lost after submitting"), { error_code: "scope_ended", uncertain: true });
    },
    async staleTranscript() {
      holdRoster = true;
      mountedRail.dispose();
      await cache.mergeCachedRecordsTogether([thread], ([held]) => [
        { ...held.value, thread_id: "thread-1", thread_generation_revision: "1", retired_thread_ids: undefined },
      ], { notify: false });
    },
    repair: () => {
      rosterGate.resolve();
      return recovery.wakeScopedSync(deviceId);
    },
    pending: async () => ((await cache.readCanonicalCached(thread))?.value?.items || [])
      .filter(({ data }) => data.local_post).map(({ data }) => data.body),
    async savedDraft() {
      const saved = (await store.readUiRecord(chatRepository.draftAddress(heldChat().identity)))?.value;
      return { body: saved?.body, attachments: saved?.attachments.map(({ name, status }) => `${name} ${status}`) };
    },
    heldAttachments: () => heldChat().readAttachments().map(({ name }) => name),
    read: async () => ({
    roster: (await cache.readCached(row))?.value?.agents[0]?.thread_id,
    window: (await cache.readCached(thread))?.value?.thread_id,
    storage: cache.cacheHealth().state,
  }) };
}

async function mountChat(page, basePath, version, changed, reverse = false, ownsSync = true, secrets = {}) {
  await mountLayout(page, shellHtml(), { basePath, styles: SHELL_STYLES });
  await loadChatOverviewModules(page, basePath, modules);
  await page.evaluate(standHostedLayout);
  await page.evaluate(installFixture, { records: deviceRecords(), before: message("Cached history before upgrade"), version, changed, reverse, ownsSync, ...secrets });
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

it.each([1280, 390])("carries a staged send up from the composer once, through the roster's repair, at %i px", async (width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    await recordRowMotions(page);
    await send(page, "Sent during the split");
    const sends = async () => (await rowMotions(page)).filter(({ kind }) => kind === "send").map(({ text }) => text);
    await expect.poll(sends).toEqual([expect.stringContaining("Sent during the split")]);
    await expect.poll(() => posts(page)).toEqual([
      { body: "Sent during the split", thread: "thread-2", staged: true },
    ]);
    await page.evaluate(() => window.chatFixture.releaseRoster());
    await expect.poll(() => page.evaluate(async () => (await window.chatFixture.read()).roster), { timeout: 10_000 }).toBe("thread-2");
    await page.waitForTimeout(300);
    expect(await sends()).toHaveLength(1);
    expect(await page.locator(".thread-items > .user", { hasText: "Sent during the split" }).count()).toBe(1);
  }, { width, height: 844 });
}, 90_000);

it("recovers a saved split cache and draft on a phone-sized page after resuming without reloading", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    expect(await page.evaluate(() => window.chatFixture.read())).toEqual({
      roster: "thread-1", window: "thread-2", storage: "ready",
    });
    await page.locator("#railinput").fill("Sent after the phone resumed");

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    await cdp.detach();

    await page.evaluate(() => window.chatFixture.releaseRoster());
    await expect.poll(() => page.evaluate(async () => (await window.chatFixture.read()).roster)).toBe("thread-2");
    await expect.poll(() => page.getByText("Cached history before upgrade", { exact: true }).isVisible()).toBe(true);
    await expect.poll(() => page.locator("#railinput").inputValue()).toBe("Sent after the phone resumed");
    await page.locator("#railsend").click();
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

const draft = (page) => page.locator("#railinput");
const currentHistory = (page) => page.getByText("History from current thread", { exact: true });
const originalHistory = (page) => page.getByText("Cached history before upgrade", { exact: true });
const deliveryActions = (page) => page.getByRole("group", { name: "Undelivered message actions" });

async function advanceThread(page) {
  await page.evaluate(async () => {
    await window.chatFixture.connect("3.62.0", true);
    window.chatFixture.releasePage();
  });
  await expect.poll(() => currentHistory(page).isVisible()).toBe(true);
}

async function holdPendingSave(page) {
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("build-cache");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = db.transaction("records", "readwrite");
    let keepOpen = true;
    const keepAlive = () => {
      if (keepOpen) transaction.objectStore("records").get("test-transaction-gate").onsuccess = keepAlive;
    };
    keepAlive();
    window.releasePendingSave = () => {
      keepOpen = false;
      transaction.oncomplete = () => db.close();
    };
  });
}

it("carries an unsent draft forward when a stale transcript catches up", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
    await draft(page).fill("Half-typed words");
    await advanceThread(page);
    await expect.poll(() => draft(page).inputValue()).toBe("Half-typed words");
    expect(await posts(page)).toEqual([]);
  });
}, 90_000);

it("keeps newer words after a send saves across a stale roster and after reload", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    await draft(page).fill("First");
    await holdPendingSave(page);
    try {
      await page.locator("#railsend").click();
      await draft(page).press("End");
      await page.keyboard.insertText(" and more");
    } finally {
      await page.evaluate(() => window.releasePendingSave());
    }
    await expect.poll(() => posts(page)).toEqual([{ body: "First", thread: "thread-2", staged: true }]);
    await page.evaluate(() => window.chatFixture.releaseRoster());
    await expect.poll(async () => (await draft(page).inputValue()).trim()).toBe("and more");
    await page.reload();
    await mountChat(page, basePath, "3.61.0", true);
    await expect.poll(async () => (await draft(page).inputValue()).trim()).toBe("and more");
    expect(await posts(page)).toEqual([]);
  });
}, 90_000);

it("preserves a refused file draft when a stale roster catches up", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", true, true);
    const attachment = page.locator('#agent-rail .composer-chip[data-composer-tip="notes.txt"]');
    const file = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("abc") };
    const picker = page.locator('#agent-rail .composer input[type="file"]');
    await draft(page).fill("See the notes");
    await picker.setInputFiles(file);
    await expect.poll(() => page.evaluate(() => window.chatFixture.calls.some(({ method }) => method === "thread.attach"))).toBe(true);
    await attachment.and(page.locator(".composer-chip.ready")).waitFor({ timeout: 5000 });
    await page.locator("#railsend").click();
    await expect.poll(() => page.getByText("Could not save the pending message", { exact: true }).count()).toBeGreaterThan(0);
    expect(await posts(page)).toEqual([]);
    await page.evaluate(() => window.chatFixture.releaseRoster());
    await expect.poll(() => page.evaluate(async () => (await window.chatFixture.read()).roster)).toBe("thread-2");
    await expect.poll(() => draft(page).inputValue()).toBe("See the notes");
    await expect.poll(() => attachment.getAttribute("aria-label")).toContain("Attach this file again");
    expect(await posts(page)).toEqual([]);
    await attachment.click();
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await attachment.and(page.locator(".composer-chip.ready")).waitFor({ timeout: 5000 });
    await page.locator("#railsend").click();
    await expect.poll(() => page.evaluate(() => window.chatFixture.calls.filter(({ method }) => method === "thread.post")
      .map(({ params }) => [params.body, params.thread_id, params.attachments.map(({ path }) => path)]))).toEqual([
      ["See the notes", "thread-2", ["uploads/thread-2/notes.txt"]],
    ]);
  });
}, 90_000);

const secret = {
  secret_id: "sec_1", request_id: "11111111-1111-4111-8111-111111111111", name: "API_KEY", ttl_seconds: null,
  created_at: 1, attached_at: null, expires_at: null, revoked_at: null, revision: 1, status: "staged",
  grant: { scope: "environment", environment_id: "fixture-device" },
  scope: { owner_id: "owner-1", conversation_id: "agent-1", generation: "thread-1", draft_id: null },
};

async function mountSecretDraft(page, basePath, body, name = secret.name) {
  await mountChat(page, basePath, "3.61.0", false, false, true,
    { secretDraft: { body, secrets: [{ ...secret, name }] }, secretCapabilities: SECRET_CAPABILITIES });
  await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
  await expect.poll(() => page.locator("#agent-rail .secret-chip").count()).toBe(1);
}

const secretToAttachAgain = (page) => page.getByRole("button", { name: "Attach API_KEY again", exact: true });
const removeSecret = async (page) => {
  await secretToAttachAgain(page).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
};
/** The draft's own save clears the hint, so a press just before it is repeated. */
const expectSecretRefusal = (page) => expect.poll(async () => {
  await page.locator("#railsend").click();
  return page.locator("#railhint").textContent();
}).toBe("Attach API_KEY again or remove it.");
const secretPosts = (page) => page.evaluate(() => window.chatFixture.calls.filter(({ method }) => method === "thread.post")
  .map(({ params }) => [params.body, params.thread_id, params.secret_ids || []]));

// The bridge echoes frozen refs, not the secret_ids in the post. No separate
// inventory read is available here, including on the first paint after reload.
it.each([390, 1180].flatMap(width => ["light", "dark"].map(theme => ({ width, theme }))))(
  "keeps a secret-only send across acknowledgement, echo and reload ($width $theme)", async ({ width, theme }) => {
    await withLayoutPage(async ({ page, basePath }) => {
      const setTheme = () => page.evaluate(mode => { document.documentElement.dataset.theme = mode; }, theme);
      const chip = page.locator(".thread-message .thread-secret-chip");
      const labels = () => chip.allTextContents().then(values => values.map(value => value.trim()));
      const name = theme === "light" ? "DEPLOY_TOKEN_FOR_THE_STAGING_ENVIRONMENT" : "API_KEY";
      const expected = [`${name} · Environment · No expiry`];
      await mountSecretDraft(page, basePath, "", name);
      await setTheme();
      await page.evaluate(() => window.chatFixture.blockPosts());
      await page.locator("#railsend").click();
      await expect.poll(() => secretPosts(page)).toEqual([["", "thread-1", ["sec_1"]]]);
      expect.soft(await labels(), "sending").toEqual(expected);
      await page.evaluate(() => window.chatFixture.releasePosts());
      await expect.poll(() => page.locator(".delivery-status.queued").count()).toBe(1);
      expect.soft(await labels(), "acknowledged").toEqual(expected);
      await page.evaluate(name => window.chatFixture.echoSecret([
        { secret_id: "sec_1", name, scope: "environment", ttl_seconds: null, expires_at: null },
      ]), name);
      await expect.poll(() => page.locator(".delivery-status.sent").count()).toBe(1);
      expect.soft(await labels(), "bridge echo").toEqual(expected);
      await page.reload();
      await mountChat(page, basePath, "3.62.0", false);
      await setTheme();
      await expect.poll(() => page.locator(".delivery-status.sent").count()).toBe(1);
      expect(await labels(), "reload").toEqual(expected);
      expect(await chip.locator("svg.lucide-lock").isVisible()).toBe(true);
      expect(await chip.locator("button").count()).toBe(0);
      expect(await chip.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth)).toBe(true);
      await captureLayout(page, `sent-secret-${width}-${theme}.png`);
    }, { width, height: 790 });
  }, 90_000);

it.each(["Use the key I attached", ""])("asks for a drafted secret again before sending to the current thread (words: %j)", async (body) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountSecretDraft(page, basePath, body);
    await advanceThread(page);
    await expect.poll(() => secretToAttachAgain(page).isVisible()).toBe(true);
    expect(await draft(page).inputValue()).toBe(body);
    await draft(page).press("End");
    await page.keyboard.insertText("!");
    await expectSecretRefusal(page);
    expect(await secretPosts(page)).toEqual([]);
    await removeSecret(page);
    await page.locator("#railsend").click();
    await expect.poll(() => secretPosts(page)).toEqual([[`${body}!`, "thread-2", []]]);
  });
}, 90_000);

it("asks for an old message's secret again when it is edited in the current thread", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountSecretDraft(page, basePath, "Use the key I attached");
    await page.evaluate(() => window.chatFixture.losePostReply());
    await page.locator("#railsend").click();
    await expect.poll(() => page.getByText("Delivery uncertain", { exact: true }).count()).toBeGreaterThan(0);
    expect(await page.locator(".thread-message .thread-secret-chip").innerText()).toContain("API_KEY");
    const original = [["Use the key I attached", "thread-1", ["sec_1"]]];
    expect(await secretPosts(page)).toEqual(original);
    await advanceThread(page);
    await expect.poll(() => page.getByText("Attach API_KEY again to send.", { exact: true }).isVisible()).toBe(true);
    await deliveryActions(page).getByRole("button", { name: "Edit" }).click();
    await expect.poll(() => draft(page).inputValue()).toBe("Use the key I attached");
    await secretToAttachAgain(page).waitFor({ timeout: 5000 });
    await expectSecretRefusal(page);
    expect(await secretPosts(page)).toEqual(original);
    await attachSecret(page);
    await expect.poll(() => secretToAttachAgain(page).count()).toBe(0);
    await page.locator("#railsend").click();
    await expect.poll(() => secretPosts(page)).toEqual([...original, ["Use the key I attached", "thread-2", ["sec_again_1"]]]);
  });
}, 90_000);

const NOTES = { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("abc") };
const NEWER = { ...NOTES, name: "newer.txt" };
const fileChip = (page, name = "notes.txt") => page.locator(`#agent-rail .composer-chip[data-composer-tip="${name}"]`);
const pressSend = (page) => page.locator("#railsend").click();
const savedDraft = (page) => page.evaluate(() => window.chatFixture.savedDraft());
const savedAttachments = async (page) => (await savedDraft(page)).attachments;
const sent = (page) => page.evaluate(() => window.chatFixture.calls.filter(({ method }) => method === "thread.post")
  .map(({ params }) => [params.body, params.thread_id, (params.attachments || []).map(({ path }) => path), params.secret_ids || []]));

async function typeMore(page, words) {
  await draft(page).press("End");
  await page.keyboard.insertText(words);
}

async function attachSecret(page) {
  await page.locator("#agent-rail .composer-attach .caret").click();
  await page.locator('[data-action="secret"]').click();
  await page.locator("#secret-key").fill("API_KEY");
  await page.locator("#secret-value").fill("synthetic-browser-value");
  await page.locator("[data-secret-submit]").click();
  await page.locator(".modal-secret").waitFor({ state: "detached" });
}

async function attachFile(page, file = NOTES) {
  await page.locator('#agent-rail .composer input[type="file"]').setInputFiles(file);
  await fileChip(page, file.name).and(page.locator(".ready")).waitFor({ timeout: 5000 });
}

async function removeChip(page, chip) {
  await chip.click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => chip.count()).toBe(0);
}

/** A draft with one attachment that a repair has carried to thread-2. */
const REPAIRED = {
  secret: { chip: secretToAttachAgain, mounted: { secretCapabilities: SECRET_CAPABILITIES },
    begin: (page, basePath) => mountSecretDraft(page, basePath, "Use this") },
  file: { chip: (page) => fileChip(page).and(page.locator(".failed")), mounted: {},
    async begin(page, basePath) {
      await mountChat(page, basePath, "3.61.0", false);
      await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
      await draft(page).fill("Use this");
      await attachFile(page);
    } },
};

async function beginRepaired(kind, page, basePath) {
  await REPAIRED[kind].begin(page, basePath);
  await advanceThread(page);
  const chip = REPAIRED[kind].chip(page);
  await chip.waitFor({ timeout: 5000 });
  return chip;
}

async function reloadChat(page, basePath, version = "3.61.0", changed = true, options = {}) {
  await page.reload();
  await mountChat(page, basePath, version, changed, false, true, options);
  await expect.poll(() => (changed ? currentHistory(page) : originalHistory(page)).isVisible()).toBe(true);
}

it("sends a secret attached again after a repair to the current thread", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const leftBehind = await beginRepaired("secret", page, basePath);
    await attachSecret(page);
    await expect.poll(() => leftBehind.count()).toBe(0);
    await typeMore(page, " now");
    expect(await leftBehind.count()).toBe(0);
    await pressSend(page);
    await expect.poll(() => sent(page)).toEqual([["Use this now", "thread-2", [], ["sec_again_1"]]]);
  });
}, 90_000);

it.each(["secret", "file"])("keeps a %s removed after a repair out of the draft while typing", async (kind) => {
  await withLayoutPage(async ({ page, basePath }) => {
    const chip = await beginRepaired(kind, page, basePath);
    await removeChip(page, chip);
    await typeMore(page, " now");
    await expect.poll(() => savedAttachments(page)).toEqual([]);
    expect(await chip.count()).toBe(0);
    await pressSend(page);
    await expect.poll(() => sent(page)).toEqual([["Use this now", "thread-2", [], []]]);
  });
}, 90_000);

it.each(["secret", "file"])("keeps a %s removed after a repair out of the draft across a reload", async (kind) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await removeChip(page, await beginRepaired(kind, page, basePath));
    await expect.poll(() => savedAttachments(page)).toEqual([]);
    await reloadChat(page, basePath, "3.61.0", true, REPAIRED[kind].mounted);
    await expect.poll(() => draft(page).inputValue()).toBe("Use this");
    expect(await REPAIRED[kind].chip(page).count()).toBe(0);
    await pressSend(page);
    await expect.poll(() => sent(page)).toEqual([["Use this", "thread-2", [], []]]);
  });
}, 90_000);

it("keeps a file attached again after a repair across a reload", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await (await beginRepaired("file", page, basePath)).click();
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await fileChip(page).and(page.locator(".ready")).waitFor({ timeout: 5000 });
    await expect.poll(() => savedAttachments(page)).toEqual(["notes.txt ready"]);
    await reloadChat(page, basePath);
    await fileChip(page).and(page.locator(".ready")).waitFor({ timeout: 5000 });
    await pressSend(page);
    await expect.poll(() => sent(page)).toEqual([["Use this", "thread-2", ["uploads/thread-2/notes.txt"], []]]);
  });
}, 90_000);

async function reloadWithSavedFile(page, basePath) {
  await REPAIRED.file.begin(page, basePath);
  await expect.poll(() => savedAttachments(page)).toEqual(["notes.txt ready"]);
  await reloadChat(page, basePath, "3.61.0", false);
  await fileChip(page).waitFor({ timeout: 5000 });
}

it("does not send a saved file removed after a reload", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await reloadWithSavedFile(page, basePath);
    await removeChip(page, fileChip(page));
    await typeMore(page, " now");
    await expect.poll(() => savedAttachments(page)).toEqual([]);
    expect(await fileChip(page).count()).toBe(0);
    await pressSend(page);
    await expect.poll(() => sent(page)).toEqual([["Use this now", "thread-1", [], []]]);
  });
}, 90_000);

it("keeps a file another tab attached when this tab removes the one it still shows", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const url = page.url();
    await reloadWithSavedFile(page, basePath);
    const other = await page.context().newPage();
    await other.goto(url);
    await mountChat(other, basePath, "3.61.0", false, false, false);
    await fileChip(other).waitFor({ timeout: 5000 });
    await removeChip(other, fileChip(other));
    await attachFile(other, NEWER);
    await expect.poll(() => savedAttachments(page)).toEqual(["newer.txt ready"]);
    await expect.poll(() => page.evaluate(() => window.chatFixture.heldAttachments())).toEqual(["newer.txt"]);

    await page.bringToFront();
    await removeChip(page, fileChip(page));
    await typeMore(page, " now");
    await fileChip(page, "newer.txt").waitFor({ timeout: 5000 });
    await expect.poll(() => savedDraft(page)).toEqual({ body: "Use this now", attachments: ["newer.txt ready"] });
    expect(await fileChip(other, "newer.txt").count()).toBe(1);
  });
}, 90_000);

async function clearConversation(page) {
  await page.locator(".rail-surface-menu .caret").click();
  await page.locator('[data-action="conversation:clear"]').click();
  await page.locator("[data-confirm-ok]").click();
  await page.locator("[data-clear-start]").click();
  await page.locator("[data-clear-start]").waitFor({ state: "detached" });
  expect(await page.evaluate(() => window.chatFixture.calls.find(({ method }) => method === "conversation.reset")?.params))
    .toMatchObject({ provider: "codex_app_server" });
  await expect.poll(() => page.evaluate(() => window.chatFixture.read())).toMatchObject({
    roster: "thread-2", window: "thread-2",
  });
}

it.each(["a missed reset", "a deliberate clear"])("shows an in-flight and a queued send after %s without resending either", async (reset) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
    await page.evaluate(() => window.chatFixture.blockPosts());
    try {
      await send(page, "In-flight words");
      await expect.poll(() => posts(page)).toEqual([{ body: "In-flight words", thread: "thread-1", staged: true }]);
      await send(page, "Queued words");
      await expect.poll(() => page.evaluate(() => window.chatFixture.pending())).toEqual(["In-flight words", "Queued words"]);
      if (reset === "a deliberate clear") {
        await draft(page).fill("Scratch text the user chose to clear");
        await clearConversation(page);
        await expect.poll(() => draft(page).inputValue()).toBe("");
        await expect.poll(() => originalHistory(page).isVisible()).toBe(false);
      } else {
        await advanceThread(page);
      }
      await expect.poll(() => deliveryActions(page).count()).toBe(2);
      await expect.poll(() => page.getByText("Delivery uncertain", { exact: true }).count()).toBeGreaterThan(0);
      await expect.poll(() => page.getByText("Delivery failed", { exact: true }).count()).toBeGreaterThan(0);
      for (const name of ["Edit", "Dismiss"]) {
        expect(await deliveryActions(page).getByRole("button", { name }).count()).toBe(2);
      }
      expect(await deliveryActions(page).getByRole("button", { name: "Retry" }).count()).toBe(0);
    } finally {
      await page.evaluate(() => window.chatFixture.releasePosts());
    }
    expect(await posts(page)).toEqual([{ body: "In-flight words", thread: "thread-1", staged: true }]);
  });
}, 90_000);

it("keeps a deliberately cleared draft out of the new thread when another tab holds it too", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const scratch = "Scratch text the user chose to clear";
    const url = page.url();
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
    await draft(page).fill(scratch);
    const other = await page.context().newPage();
    await other.goto(url);
    await mountChat(other, basePath, "3.61.0", false, false, false);
    await expect.poll(() => draft(other).inputValue()).toBe(scratch);
    await clearConversation(page);
    await expect.poll(() => draft(other).inputValue()).toBe("");
    expect(await draft(page).inputValue()).toBe("");
    // Words typed after the clear belong to the new thread, in both tabs.
    await draft(other).fill("New words");
    await expect.poll(() => draft(page).inputValue()).toBe("New words");
    await page.reload();
    await mountChat(page, basePath, "3.61.0", true);
    await expect.poll(() => draft(page).inputValue()).toBe("New words");
  });
}, 90_000);

it("keeps a send with uncertain delivery recoverable and inert after the transcript moves", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
    await page.evaluate(() => window.chatFixture.losePostReply());
    await send(page, "Uncertain words");
    await expect.poll(() => page.getByText("Delivery uncertain", { exact: true }).count()).toBeGreaterThan(0);
    await advanceThread(page);
    await expect.poll(() => deliveryActions(page).count()).toBe(1);
    expect(await deliveryActions(page).getByRole("button", { name: "Retry" }).count()).toBe(0);
    await deliveryActions(page).getByRole("button", { name: "Edit" }).click();
    await expect.poll(() => draft(page).inputValue()).toBe("Uncertain words");
    expect(await posts(page)).toEqual([{ body: "Uncertain words", thread: "thread-1", staged: true }]);
  });
}, 90_000);

it("keeps a refused send restored to the composer when the transcript moves", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, "3.61.0", false);
    await expect.poll(() => originalHistory(page).isVisible()).toBe(true);
    await page.evaluate(() => window.chatFixture.refusePost());
    await send(page, "Keep these refused words");
    await expect.poll(() => posts(page)).toEqual([{ body: "Keep these refused words", thread: "thread-1", staged: true }]);
    await expect.poll(() => draft(page).inputValue()).toBe("Keep these refused words");
    await advanceThread(page);
    await expect.poll(() => draft(page).inputValue()).toBe("Keep these refused words");
    expect(await posts(page)).toEqual([{ body: "Keep these refused words", thread: "thread-1", staged: true }]);
  });
}, 90_000);

it("loads history in the second tab when the sync owner repairs its stale transcript", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const url = page.url();
    await mountChat(page, basePath, "3.61.0", true);
    await expect.poll(() => currentHistory(page).isVisible()).toBe(true);
    await page.evaluate(() => window.chatFixture.staleTranscript());
    const other = await page.context().newPage();
    await other.goto(url);
    await mountChat(other, basePath, "3.61.0", true, false, false);
    await expect.poll(() => page.evaluate(() => window.chatFixture.calls.some(({ waitedForRoster }) => waitedForRoster))).toBe(true);
    expect(await other.evaluate(() => window.chatFixture.read())).toMatchObject({ roster: "thread-2", window: "thread-1" });
    expect(await currentHistory(other).isVisible()).toBe(false);
    await page.evaluate(() => window.chatFixture.repair());
    await expect.poll(() => currentHistory(other).isVisible()).toBe(true);
    expect(await other.evaluate(() => window.chatFixture.calls.some(({ method, params }) =>
      method === "thread.page" && params.thread_id === "thread-2"))).toBe(true);
    expect(await posts(other)).toEqual([]);
  });
}, 90_000);
