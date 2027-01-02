// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBDatabase, IDBFactory, IDBKeyRange, forceCloseDatabase } from "fake-indexeddb";
import { called, painted, waitForStep } from "./waits.js";
import { applySettings } from "./composerSettingsControl.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const feedSubscribers = new Set();
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (listener) => {
    feedSubscribers.add(listener);
    listener({ items: [], projects: [] });
    return () => feedSubscribers.delete(listener);
  },
  refreshFeed: async () => [],
  dropFeedDevice: () => {},
  startFeed: () => {},
  stopFeed: () => {},
}));
vi.mock("../src/core/inboxView.js", () => ({ markSeen: async () => {} }));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({
  notifyError: (...args) => notifyError(...args),
}));
vi.mock("../src/core/surfaceTabs.js", () => ({ mountAgentTab: () => ({ dispose() {} }) }));
vi.mock("../src/core/agentCanvas.js", () => ({
  createPatternRenderer: () => ({
    destroy() {},
    isWorking: () => false,
    setDimmed() {},
    setInk() {},
    setWorking() {},
  }),
}));

const { resetApplication } = await import("../src/app.js");
const { adoptBridgeSelection, adoptDeviceSession, canAnswer, contextFor, setContextOffline } = await import("../src/core/deviceContexts.js");
const { createAgentSelection } = await import("../src/core/agentSelection.js");
const { mountAgentRail, resetAgentRailMemory } = await import("../src/core/agentRail.js");
const { resetChangeEvents } = await import("../src/core/changeEvents.js");
const { resetOptimistic } = await import("../src/core/optimistic.js");
const { createChatRepository } = await import("../src/core/chatRepository.js");
const cache = await import("../src/core/localCache.js");
const { wipeCache } = cache;
const routes = await import("../src/core/cachedRows.js");
const { pushRailThreadItems, writeRailWorkItem } = await import("./railCacheFixture.js");

const CATALOG = {
  default_provider: "claude_adk",
  providers: [{
    id: "claude_adk",
    label: "Claude Code",
    models: [
      { id: "claude-opus-5", label: "Claude Opus 5", supports_effort: true },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", supports_effort: false },
    ],
    efforts: ["low", "high"],
  }],
};

/** The head says the topic the agent named its work with, so these cases give
 *  each fixture agent one — that name is how they pin which conversation the
 *  panel is open on. */
const TOPICS = { "agent-a": "Fix login redirect", "agent-b": "Polish the rail" };

const agent = (id, ordinal, over = {}) => ({
  id,
  ordinal,
  topic: TOPICS[id] || "",
  conversation_id: `conversation-${id}`,
  provider: "claude_adk",
  state: "live",
  unread_count: 0,
  working: false,
  ...over,
});

const branchPayload = () => ({
  kind: "branch",
  project_id: "project-1",
  branch: "build/isolation",
  run_id: "run-1",
  worktree_id: "worktree-1",
  agents: [agent("agent-a", 1), agent("agent-b", 2)],
  run: { run_id: "run-1", thread: { items: [], sessions: [] } },
});

// The rail settles over the disk: its row, and the conversation in it —
// every record it opens is a turn.
const flush = async () => {
  for (let count = 0; count < 12; count += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const host = () => document.querySelector("#agent-rail");
const input = () => host().querySelector("#railinput");
const bubble = (agentId) => host().querySelector(`[data-bubble="agent"][data-agent="${agentId}"]`);
const addBubble = () => host().querySelector('[data-bubble="add"]');
const writeDraft = (body) => {
  input().value = body;
  input().dispatchEvent(new Event("input", { bubbles: true }));
};

let payload;
let calls;
let rail;
let call;

// The one machine these cases work.
const DEVICE_ID = "device-1";

/** That machine's context: what the rail is handed to write into. */
const device = () => contextFor(DEVICE_ID);

/** Its bridge answers with this from now on. Adopting a session for a device
 *  the registry already holds is that bridge reconnecting, so this is how a
 *  case hands the rail a new transport mid-run. */
// Landed and greeted: a machine is asked for its catalog only once it has said
// which API it speaks.
const bridgeAnswersWith = (answer) =>
  adoptBridgeSelection(adoptDeviceSession({ deviceId: DEVICE_ID, call: answer }), { version: "3.24.0" }, null);

const mountBranch = async ({ repository = device().chatRepository, projectAgent } = {}) => {
  // The work item is read off this machine's disk, so that is where a case
  // puts it before the rail goes up.
  await writeRailWorkItem(payload, { deviceId: DEVICE_ID });
  rail = mountAgentRail(host(), {
    kind: "branch",
    deviceId: DEVICE_ID,
    projectId: "project-1",
    branch: "build/isolation",
    projectAgent,
    autofocusComposer: true,
    cacheScope: device().cacheScope,
    chatRepository: repository,
  });
  return flush();
};

beforeEach(async () => {
  document.body.innerHTML = '<div id="agent-rail"></div>';
  localStorage.clear();
  resetAgentRailMemory();
  resetOptimistic();
  resetChangeEvents();
  feedSubscribers.clear();
  notifyError.mockClear();
  payload = branchPayload();
  calls = [];
  const postedSequences = new Map();
  const postReceipts = new Map();
  call = vi.fn(async (method, params = {}) => {
    calls.push({ method, params });
    if (method === "models.list") return CATALOG;
    if (method === "branch.get") return payload;
    if (method === "task.get") return payload;
    if (method === "thread.post") {
      const conversation = params.conversation_id || params.agent_id;
      const operation = `${conversation}:${params.operation_id}`;
      if (!postReceipts.has(operation)) {
        const sequence = (postedSequences.get(conversation) ?? 6) + 1;
        postedSequences.set(conversation, sequence);
        postReceipts.set(operation, { posted_sequence: sequence });
      }
      return postReceipts.get(operation);
    }
    if (method === "agent.choose") {
      return {
        entity_id: params.entity_id,
        agent_id: params.agent_id,
        model: params.model,
        effort: params.effort,
        choice_revision: params.expected_choice_revision + 1,
      };
    }
    return {};
  });
  bridgeAnswersWith(call);
  await wipeCache();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  rail?.dispose();
  rail = null;
  resetApplication();
  resetChangeEvents();
  vi.useRealTimers();
});

describe("agent rail chat ownership", () => {
  it("shows cached post-ack errors beside the composer with the draft intact, a new-action Retry and Dismiss", async () => {
    let rows = [];
    const listeners = new Set();
    const service = {
      supports: () => true,
      readOperations: () => rows,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      checkAgain: vi.fn(async () => {}),
      dismiss: vi.fn(async (id) => { rows = rows.filter((row) => row.operationId !== id); listeners.forEach((fn) => fn()); }),
    };
    const repository = createChatRepository({ scope: device().cacheScope, call, storage: null, writeOperations: service, createOperationId: () => "new-retry-action" });
    await mountBranch({ repository });
    const focusedInput = input();
    focusedInput.focus();
    const failure = { operationId: "original-accepted-action", state: "failed", effect: "unapplied", error: { message: "Could not save the message" },
      owner: { kind: "chat", entityId: "run-1", agentId: "agent-a", conversationId: "conversation-agent-a" }, draft: { body: "preserved after acknowledgement", attachments: [] } };
    rows = [failure];
    listeners.forEach((fn) => fn());
    await flush();
    expect(input()).toBe(focusedInput);
    expect(document.activeElement).toBe(focusedInput);
    expect(input().value).toBe("preserved after acknowledgement");
    expect(host().querySelector(".chat-recovery-entry").textContent).toContain("Your message wasn’t saved");
    expect(host().querySelector('[data-recovery-action="retry"]').textContent).toBe("Retry");
    writeDraft("a newer thought");
    host().querySelector('[data-recovery-action="retry"]').click();
    await flush();
    expect(calls.find((entry) => entry.method === "thread.post").params).toMatchObject({ operation_id: "new-retry-action", body: failure.draft.body });
    expect(input().value).toBe("a newer thought");
    expect(service.dismiss).toHaveBeenCalledWith(failure.operationId);
    rows = [{ ...failure, effect: "unknown" }];
    listeners.forEach((fn) => fn());
    await flush();
    expect(host().querySelector('[data-recovery-action="retry"]').textContent).toBe("Check again");
    host().querySelector('[data-recovery-action="retry"]').click();
    await flush();
    expect(service.checkAgain).toHaveBeenCalledWith(failure.operationId);
    expect(calls.filter((entry) => entry.method === "thread.post")).toHaveLength(1);
    host().querySelector('[data-recovery-action="dismiss"]').click();
    await flush();
    expect(host().querySelector(".chat-recovery-entry")).toBeNull();
    expect(input().value).toBe("a newer thought");
    repository.dispose();
  });

  it("keeps a named cached conversation mounted through offline and a closed database, then paints later cache writes", async () => {
    payload.run.thread.items = [
      { type: "message", data: { sequence: 1, role: "agent", body: "Cached first reply" } },
    ];
    let openedDb;
    const originalTransaction = IDBDatabase.prototype.transaction;
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (...args) {
      if (this.name === "build-cache") openedDb = this;
      return originalTransaction.apply(this, args);
    });
    const waitForChat = (title, reply) => painted(() =>
      host().querySelector(".rail-who")?.title === title && host().textContent.includes(reply), host());
    try {
      await mountBranch();
      await waitForChat("Fix login redirect", "Cached first reply");
      expect(host().querySelector(".rail-who").title).toBe("Fix login redirect");
      expect(host().textContent).toContain("Cached first reply");
      expect(openedDb).toBeDefined();

      setContextOffline(DEVICE_ID, { offline: true });
      const closed = new Promise((resolve) => openedDb.addEventListener("close", resolve, { once: true }));
      forceCloseDatabase(openedDb);
      await closed;
      await flush();
      expect(canAnswer(device())).toBe(false);
      expect(host().querySelector(".rail-who").title).toBe("Fix login redirect");
      expect(host().textContent).toContain("Cached first reply");

      setContextOffline(DEVICE_ID, { offline: false });
      expect(canAnswer(device())).toBe(true);
      payload.agents[0].topic = "Fixed login redirect";
      payload.run.thread.items.push(
        { type: "message", data: { sequence: 2, role: "agent", body: "Refilled after reconnect" } },
      );
      await writeRailWorkItem(payload, { deviceId: DEVICE_ID });

      await waitForChat("Fixed login redirect", "Refilled after reconnect");
      expect(host().querySelector(".rail-who").title).toBe("Fixed login redirect");
      expect(host().textContent).toContain("Refilled after reconnect");
    } finally {
      transaction.mockRestore();
    }
  });

  it("keeps a late rejection with its original agent and leaves the selected draft and focus alone", async () => {
    let rejectPost;
    let postCount = 0;
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method !== "thread.post") return baseCall(method, params);
      calls.push({ method, params });
      postCount += 1;
      if (postCount > 1) return { posted_sequence: 8 };
      return new Promise((_, reject) => (rejectPost = reject));
    });
    bridgeAnswersWith(call);
    await mountBranch();

    bubble("agent-b").click();
    await flush();
    writeDraft("the original B message");
    host().querySelector("#railsend").click();
    await flush();
    writeDraft("B has a newer draft");

    bubble("agent-a").click();
    await flush();
    writeDraft("A stays in focus");
    const focusedInput = input();
    focusedInput.focus();
    rejectPost(new Error("B refused the message"));
    await flush();

    expect(input()).toBe(focusedInput);
    expect(document.activeElement).toBe(focusedInput);
    expect(input().value).toBe("A stays in focus");
    expect(host().querySelector(".rail-who").getAttribute("title")).toBe("Fix login redirect");

    bubble("agent-b").click();
    await flush();
    expect(input().value).toBe("B has a newer draft");
    expect(host().querySelector(".chat-recovery-entry").textContent).toContain("Message not sent");

    const firstPost = calls.filter((entry) => entry.method === "thread.post")[0];
    host().querySelector(".chat-recovery-entry button").click();
    await flush();
    const posts = calls.filter((entry) => entry.method === "thread.post");
    expect(posts).toHaveLength(2);
    expect(posts[1].params).toMatchObject({
      entity_id: "run-1",
      agent_id: "agent-b",
      conversation_id: "conversation-agent-b",
      body: "the original B message",
      operation_id: firstPost.params.operation_id,
    });
    expect(input().value).toBe("B has a newer draft");
    expect(host().querySelector(".chat-recovery-entry")).toBeNull();
  });

  it("retains controller drafts across remounts and returns to the selected agent composer", async () => {
    await mountBranch();
    bubble("agent-b").click();
    await flush();
    writeDraft("agent B draft");
    addBubble().click();
    await flush();
    writeDraft("new agent draft");

    bubble("agent-b").click();
    await flush();
    expect(input().value).toBe("agent B draft");
    addBubble().click();
    await flush();
    expect(input().value).toBe("new agent draft");

    rail.dispose();
    rail = null;
    document.body.innerHTML = '<div id="agent-rail"></div>';
    await mountBranch();
    expect(input().value).toBe("agent B draft");
    writeDraft("message after returning");
    host().querySelector("#railsend").click();
    await flush();
    expect(calls.filter((entry) => entry.method === "agent.add")).toHaveLength(0);
    expect(calls.filter((entry) => entry.method === "thread.post").at(-1).params).toMatchObject({
      entity_id: "run-1",
      agent_id: "agent-b",
      conversation_id: "conversation-agent-b",
      body: "message after returning",
    });
    bubble("agent-a").click();
    await flush();
    bubble("agent-b").click();
    await flush();
    expect(input().value).toBe("");
  });

  it("restores the remembered conversation and draft without posting during hydration", async () => {
    await mountBranch();
    bubble("agent-b").click();
    await flush();
    writeDraft("agent B draft");
    rail.dispose();
    rail = null;
    document.body.innerHTML = '<div id="agent-rail"></div>';

    // The pin, work item, conversation and draft are separate cached records.
    // Their readbacks may settle together; a remount must still choose agent B
    // before any send and restore the draft against that conversation.
    rail = mountAgentRail(host(), {
      kind: "branch",
      deviceId: DEVICE_ID,
      projectId: "project-1",
      branch: "build/isolation",
      autofocusComposer: true,
      cacheScope: device().cacheScope,
      chatRepository: device().chatRepository,
    });

    await vi.waitFor(() => expect(input()?.value).toBe("agent B draft"));
    expect(host().querySelector("#rail-body").textContent).toContain("No conversation yet.");
    expect(calls.filter((entry) => entry.method === "agent.add")).toHaveLength(0);
    expect(calls.filter((entry) => entry.method === "thread.post")).toHaveLength(0);

    expect(input().disabled).toBe(false);
    writeDraft("send after hydration");
    host().querySelector("#railsend").click();
    await flush();

    expect(calls.filter((entry) => entry.method === "agent.add")).toHaveLength(0);
    expect(calls.find((entry) => entry.method === "thread.post").params).toMatchObject({
      entity_id: "run-1",
      agent_id: "agent-b",
      conversation_id: "conversation-agent-b",
      body: "send after hydration",
    });
  });

  it.for([
    { outcome: "stalled", entityId: "run-1" },
    { outcome: "rejected", entityId: "run-1" },
    { outcome: "stalled alongside", entityId: "run-project" },
  ])("posts both drafts in order when a roster read is $outcome", async ({ outcome, entityId }, { onTestFinished }) => {
    payload = { ...branchPayload(), agents: [] };
    const readRoute = routes.cachedRouteEntry;
    const ownerRead = Promise.withResolvers();
    const releaseOwner = Promise.withResolvers();
    const heldRoute = vi.spyOn(routes, "cachedRouteEntry").mockImplementationOnce(async (...args) => {
      ownerRead.resolve();
      await releaseOwner.promise;
      return readRoute(...args);
    });
    const readCached = cache.readCached;
    const rosterRead = Promise.withResolvers();
    let readingRoster = false;
    const releaseRoster = Promise.withResolvers();
    const heldRoster = vi.spyOn(cache, "readCached").mockImplementation((address, ...args) => {
      if (address?.entityId !== entityId || address.kind !== "row" || readingRoster) {
        return readCached(address, ...args);
      }
      readingRoster = true;
      rosterRead.resolve();
      return releaseRoster.promise;
    });
    onTestFinished(() => {
      releaseOwner.resolve();
      releaseRoster.resolve(null);
      heldRoute.mockRestore();
      heldRoster.mockRestore();
    });
    let resolveAdd;
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method !== "agent.add") return baseCall(method, params);
      calls.push({ method, params });
      return new Promise((resolve) => (resolveAdd = resolve));
    });
    bridgeAnswersWith(call);
    await mountBranch({ projectAgent: entityId === "run-project" ? { projectId: "project-1", entityId } : undefined });
    await waitForStep("the initial cached owner read", ownerRead.promise);

    const provisionalInput = input();
    provisionalInput.focus();
    writeDraft("create this agent");
    host().querySelector("#railsend").click();
    await flush();
    expect(calls.filter(({ method }) => method === "agent.add")).toEqual([]);

    releaseOwner.resolve();
    await waitForStep("the roster read", rosterRead.promise);
    if (outcome === "rejected") releaseRoster.reject(new Error("Could not read the roster"));
    await waitForStep("the agent creation request", called(call, () => Boolean(resolveAdd)));
    expect(calls.find(({ method }) => method === "agent.add").params.entity_id).toBe("run-1");
    writeDraft("send this when ready");

    expect(input()).toBe(provisionalInput);
    expect(document.activeElement).toBe(provisionalInput);
    expect(input().value).toBe("send this when ready");
    host().querySelector("#railsend").click();
    await flush();

    resolveAdd({ entity_id: "run-1", agent: agent("created-agent", 1) });
    // The queued draft can paint from the cache before it reaches the bridge.
    const messages = () => [...host().querySelectorAll(".thread-message")].map((node) => node.textContent);
    await painted(() => messages().some((text) => text.includes("send this when ready")));
    await waitForStep("the queued draft post", called(call, () =>
      calls.some(({ method, params }) => method === "thread.post" && params.body === "send this when ready")));
    expect(calls.filter((entry) => entry.method === "agent.add")).toHaveLength(1);
    expect(calls.filter((entry) => entry.method === "thread.post").map((entry) => entry.params.body)).toEqual([
      "create this agent",
      "send this when ready",
    ]);
    expect(messages().filter((text) => text.includes("create this agent"))).toHaveLength(1);
    expect(messages().filter((text) => text.includes("send this when ready"))).toHaveLength(1);
  });

  it.for(["original draft", "newer draft"])("retries once after the cached owner lookup fails (%s)", async (draft, { onTestFinished }) => {
    payload = { ...branchPayload(), agents: [] };
    const readRoute = routes.cachedRouteEntry;
    const firstRead = Promise.withResolvers();
    const releaseOwner = Promise.withResolvers();
    let available = false;
    const route = vi.spyOn(routes, "cachedRouteEntry")
      .mockImplementation((...args) => available ? readRoute(...args) : Promise.resolve(null))
      .mockImplementationOnce(() => {
        firstRead.resolve();
        return releaseOwner.promise;
      });
    onTestFinished(() => { releaseOwner.resolve(null); route.mockRestore(); });
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method !== "agent.add") return baseCall(method, params);
      calls.push({ method, params });
      return { entity_id: "run-1", agent: agent("created-agent", 1) };
    });
    bridgeAnswersWith(call);
    await mountBranch();
    await waitForStep("the first owner lookup", firstRead.promise);

    writeDraft("keep this message");
    host().querySelector("#railsend").click();
    await flush();
    const newer = draft === "newer draft";
    if (newer) writeDraft("keep this new draft too");
    releaseOwner.reject(new Error("The cache read failed"));
    const retry = await waitForStep("the retry control", painted(() => {
      if (!newer) return input()?.value === "keep this message" && host().querySelector("#railsend");
      const recovery = host().querySelector(".chat-recovery-entry");
      if (!recovery?.textContent.includes("Message not sent") || !recovery.textContent.includes("keep this message")) return null;
      return recovery.querySelector('[data-recovery-action="retry"]');
    }));
    expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "Could not find the work item for this chat");
    const sends = () => calls.filter(({ method }) => method === "agent.add" || method === "thread.post");
    expect(sends()).toEqual([]);

    const readCached = cache.readCached;
    const releaseRoster = Promise.withResolvers();
    const heldRoster = vi.spyOn(cache, "readCached").mockImplementation((address, ...args) =>
      address?.entityId === "run-1" && address.kind === "row" ? releaseRoster.promise : readCached(address, ...args));
    onTestFinished(() => { releaseRoster.resolve(null); heldRoster.mockRestore(); });
    available = true;
    retry.click();
    await waitForStep("the retried send", called(call, () => sends().some(({ method }) => method === "thread.post")));
    expect(sends().map(({ method, params }) => [method, params.entity_id, params.body])).toEqual([
      ["agent.add", "run-1", undefined],
      ["thread.post", "run-1", "keep this message"],
    ]);
    if (newer) expect(input().value).toBe("keep this new draft too");
  });

  it("posts to a branch row that names a task as its owner", async () => {
    payload = { ...branchPayload(), agents: [], run_id: null, run: null, worktree_id: null, task_id: "task-9" };
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method !== "agent.add") return baseCall(method, params);
      calls.push({ method, params });
      return { entity_id: "task-9", agent: agent("created-agent", 1) };
    });
    bridgeAnswersWith(call);
    await mountBranch();
    writeDraft("send to the task");
    host().querySelector("#railsend").click();
    await waitForStep("the send", called(call, () => calls.some(({ method }) => method === "thread.post")));
    expect(calls.find(({ method }) => method === "agent.add").params.entity_id).toBe("task-9");
  });

  it("draws a creation message once when its cached echo arrives before its receipt", async () => {
    payload = { ...branchPayload(), agents: [] };
    let resolvePost;
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method === "agent.add") return { entity_id: "run-1", agent: agent("created-agent", 1) };
      if (method !== "thread.post") return baseCall(method, params);
      calls.push({ method, params });
      return new Promise((resolve) => { resolvePost = resolve; });
    });
    bridgeAnswersWith(call);
    await mountBranch();
    writeDraft("create this agent");
    host().querySelector("#railsend").click();
    await vi.waitFor(() => expect(resolvePost).toBeTypeOf("function"));
    const operationId = calls.find((entry) => entry.method === "thread.post").params.operation_id;
    await pushRailThreadItems("run-1", "conversation-created-agent", [{
      type: "message",
      data: { sequence: 7, role: "user", body: "create this agent", operation_id: operationId },
    }], { deviceId: DEVICE_ID });
    await flush();
    const creationRows = () => [...host().querySelectorAll(".thread-message")]
      .filter((node) => node.textContent.includes("create this agent"));
    expect(creationRows()).toHaveLength(1);

    resolvePost({ posted_sequence: 7 });
    await flush();
    expect(creationRows()).toHaveLength(1);
  });

  it("leaves the selected agent composer alone when another agent finishes creation", async () => {
    let resolveAdd;
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method !== "agent.add") return baseCall(method, params);
      calls.push({ method, params });
      return new Promise((resolve) => (resolveAdd = resolve));
    });
    bridgeAnswersWith(call);
    await mountBranch();

    const add = await waitForStep("the add-agent button", painted(addBubble, host()));
    add.click();
    await waitForStep("the new agent chooser and composer", painted((root) =>
      root.querySelector(".rail-newagent .rail-harness-choice.chosen:not(:disabled)") && input() && !input().disabled, host()));
    writeDraft("create another agent");
    host().querySelector("#railsend").click();
    await waitForStep("agent.add", called(call, () => Boolean(resolveAdd)));
    bubble("agent-b").click();
    await waitForStep("agent B's composer", painted(() =>
      bubble("agent-b")?.classList.contains("active") && input() && !input().disabled, host()));
    writeDraft("agent B stays here");
    const selectedInput = input();
    selectedInput.focus();

    resolveAdd({ entity_id: "run-1", agent: agent("created-agent", 3) });
    // The new bubble is rekeyed before the first post and the call that wakes its agent.
    await waitForStep("agent.start for created-agent", called(call, () =>
      calls.some(({ method, params }) => method === "agent.start" && params.agent_id === "created-agent")));

    expect(input()).toBe(selectedInput);
    expect(document.activeElement).toBe(selectedInput);
    expect(input().value).toBe("agent B stays here");
    expect(bubble("agent-b").classList.contains("active")).toBe(true);
  });

  it("retries an uncertain agent creation with its original creation identity", async () => {
    payload = { ...branchPayload(), agents: [] };
    let creationAttempts = 0;
    const baseCall = call;
    call = vi.fn(async (method, params = {}) => {
      if (method !== "agent.add") return baseCall(method, params);
      calls.push({ method, params });
      creationAttempts += 1;
      if (creationAttempts === 1) {
        throw Object.assign(new Error("connection lost after agent.add"), { uncertain: true });
      }
      return { entity_id: "run-1", agent: agent("created-agent", 1) };
    });
    bridgeAnswersWith(call);
    await mountBranch();

    writeDraft("start the agent");
    host().querySelector("#railsend").click();
    await flush();
    const recovery = host().querySelector(".chat-recovery-entry");
    expect(recovery.textContent).toContain("Agent creation uncertain");
    expect(notifyError).toHaveBeenCalledWith("Could not start the agent", "connection lost after agent.add");
    expect(host().querySelectorAll('[data-bubble="agent"]')).toHaveLength(0);
    notifyError.mockClear();
    expect(recovery.querySelector("button")).not.toBeNull();

    const reconnectedCall = vi.fn(async (method, params = {}) => {
      if (method === "agent.add") {
        calls.push({ method, params });
        return { entity_id: "run-1", agent: agent("created-agent", 1) };
      }
      return baseCall(method, params);
    });
    bridgeAnswersWith(reconnectedCall);
    rail.dispose();
    rail = null;
    document.body.innerHTML = '<div id="agent-rail"></div>';
    await mountBranch();

    host().querySelector(".chat-recovery-entry button").click();
    await flush();

    const adds = calls.filter((entry) => entry.method === "agent.add");
    expect(notifyError.mock.calls).toEqual([]);
    expect(adds).toHaveLength(2);
    expect(adds[1].params.creation_id).toBe(adds[0].params.creation_id);
    expect(calls.find((entry) => entry.method === "thread.post").params).toMatchObject({
      entity_id: "run-1",
      agent_id: "created-agent",
      body: "start the agent",
    });
    expect(reconnectedCall).toHaveBeenCalledWith("thread.post", expect.any(Object), expect.any(Object));
    expect(reconnectedCall).toHaveBeenCalledWith("agent.start", { id: "run-1", agent_id: "created-agent" });
  });

  it("uses the reconnected call for every step of an uncertain creation retry", async () => {
    payload = { ...branchPayload(), agents: [] };
    const originalCall = call;
    const oldMethods = [];
    const oldCall = vi.fn(async (method, params = {}) => {
      oldMethods.push(method);
      if (method === "agent.add") {
        calls.push({ method, params });
        throw Object.assign(new Error("connection lost after agent.add"), { uncertain: true });
      }
      return originalCall(method, params);
    });
    bridgeAnswersWith(oldCall);
    await mountBranch();

    writeDraft("start after reconnect");
    host().querySelector("#railsend").click();
    await flush();
    const firstAdd = calls.find((entry) => entry.method === "agent.add");
    expect(host().querySelector(".chat-recovery-entry button")).not.toBeNull();

    const newMethods = [];
    const newCall = vi.fn(async (method, params = {}) => {
      newMethods.push(method);
      calls.push({ method, params });
      if (method === "agent.add") return { entity_id: "run-1", agent: agent("created-agent", 1) };
      if (method === "thread.post") return { posted_sequence: 9 };
      if (method === "agent.start") return { agent_id: "created-agent" };
      return originalCall(method, params);
    });
    bridgeAnswersWith(newCall);
    host().querySelector(".chat-recovery-entry button").click();
    await flush();

    const retriedAdd = calls.filter((entry) => entry.method === "agent.add").at(-1);
    const retriedPost = calls.filter((entry) => entry.method === "thread.post").at(-1);
    expect(retriedAdd.params.creation_id).toBe(firstAdd.params.creation_id);
    expect(retriedPost.params.operation_id).toBe(firstAdd.params.creation_id.replace(/^creation:/, ""));
    expect(newMethods).toEqual(expect.arrayContaining(["agent.add", "thread.post", "agent.start"]));
    expect(oldMethods.filter((method) => method === "agent.add")).toHaveLength(1);
    expect(oldMethods).not.toContain("thread.post");
    expect(oldMethods).not.toContain("agent.start");
  });

  it("does not reopen a provisional composer when its late failure lands after an agent switch", async () => {
    let rejectCreation;
    const originalCall = call;
    const heldCall = vi.fn(async (method, params = {}) => {
      if (method !== "agent.add") return originalCall(method, params);
      calls.push({ method, params });
      return new Promise((_, reject) => (rejectCreation = reject));
    });
    bridgeAnswersWith(heldCall);
    await mountBranch();

    bubble("agent-b").click();
    await flush();
    addBubble().click();
    await flush();
    writeDraft("make another agent");
    host().querySelector("#railsend").click();
    await flush();

    bubble("agent-b").click();
    await flush();
    writeDraft("agent B remains selected");
    const selectedInput = input();
    rejectCreation(Object.assign(new Error("connection lost after agent.add"), { uncertain: true }));
    await flush();

    expect(input()).toBe(selectedInput);
    expect(input().value).toBe("agent B remains selected");
    expect(host().querySelector(".rail-who").getAttribute("title")).toBe("Polish the rail");
    expect(host().querySelector(".rail-newagent")).toBeNull();
    expect(bubble("agent-b").classList.contains("active")).toBe(true);
  });

  it("uses a task execution context for the picker, post, and shared surface selection", async () => {
    const selection = createAgentSelection();
    payload = {
      kind: "task",
      project_id: "project-1",
      task_id: "task-1",
      agents: [agent("task-agent", 1)],
      thread: {
        items: [
          { type: "message", data: { sequence: 11, role: "agent", body: "already read" } },
          { type: "message", data: { sequence: 12, role: "agent", body: "new implementation reply" } },
        ],
        sessions: [],
      },
      execution_context: {
        entity_id: "run-live",
        agent_id: "execution-agent",
        conversation_id: "conversation-task-agent",
        agent: agent("execution-agent", 1, {
          conversation_id: "conversation-task-agent",
          choice_revision: 0,
          read_through_sequence: 11,
          unread_count: 1,
        }),
      },
    };
    await writeRailWorkItem(payload, { deviceId: DEVICE_ID });
    rail = mountAgentRail(host(), {
      kind: "task",
      deviceId: DEVICE_ID,
      projectId: "project-1",
      taskId: "task-1",
      autofocusComposer: true,
      selection,
      cacheScope: device().cacheScope,
      chatRepository: device().chatRepository,
    });
    await vi.waitFor(() => {
      expect(host().querySelector(".thread-items")?.textContent).toContain("new implementation reply");
    }, { timeout: 5000 });

    const unreadLine = host().querySelector(".thread-unread-line");
    expect(unreadLine).toBeTruthy();
    expect(unreadLine.nextElementSibling.textContent).toContain("new implementation reply");

    applySettings(host(), { model: "claude-opus-5" });
    await flush();
    writeDraft("continue the implementation");
    host().querySelector("#railsend").click();
    await flush();

    expect(calls.find((entry) => entry.method === "agent.choose").params).toMatchObject({
      entity_id: "run-live",
      agent_id: "execution-agent",
    });
    expect(calls.find((entry) => entry.method === "thread.post").params).toMatchObject({
      entity_id: "run-live",
      agent_id: "execution-agent",
      conversation_id: "conversation-task-agent",
    });
    expect(selection.scope()).toEqual({ agent_id: "execution-agent" });
  });
});
