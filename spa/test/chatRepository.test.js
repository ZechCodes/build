import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createChatRepository } from "../src/core/chatRepository.js";

const address = (over = {}) => ({
  entityId: "run-1",
  agentId: "agent-1",
  conversationId: "conversation-1",
  ...over,
});

const createRepository = (call = vi.fn(async () => ({}))) => {
  let operation = 0;
  return createChatRepository({
    scope: { accountId: "account-1", deviceId: "device-1" },
    call,
    createOperationId: () => `operation-${++operation}`,
  });
};

/** A greeting that names message context, and one that names post operations
 *  beside the status verb the repository reads from its metadata. */
const CONTEXT_GREETING = { api_version: "3.24.0", capabilities: ["messages.context"], message_context: { version: 1 } };
const OPERATIONS_GREETING = {
  api_version: "3.24.0",
  capabilities: ["threads.postOperations"],
  thread_post_operations: { version: 1, status_method: "thread.operation" },
};

const operationContract = JSON.parse(readFileSync(resolve("../fixtures/api/v1/thread.post.json"), "utf8")).operations;

const REPLY = { message_id: "message-1", author: "Agent", excerpt: "Earlier text", sequence: 2 };
const REPLIES_GREETING = { api_version: "3.75.0", capabilities: ["thread.replies"] };

describe("chat replies", () => {
  it("keeps the target with its conversation draft and captures only its ID for the wire", async () => {
    const values = new Map();
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const call = vi.fn(async () => ({}));
    const options = { scope: { key: "reply-device" }, call, storage };
    const first = createChatRepository(options);
    const controller = first.controller(address());
    const selection = { ...REPLY };
    controller.writeDraft({ reply: selection });
    selection.excerpt = "changed elsewhere";
    controller.writeDraft({ body: "replying now" });
    expect(first.controller(address({ agentId: "agent-2", conversationId: "conversation-2" })).readDraft().reply).toBeNull();

    const reopened = createChatRepository(options);
    reopened.configureCapabilities(REPLIES_GREETING);
    const restored = reopened.controller(address());
    expect(restored.canReply()).toBe(true);
    expect(restored.readDraft()).toMatchObject({ body: "replying now", reply: REPLY });
    const submission = restored.captureSubmission();
    expect(submission.message.reply_to).toEqual(REPLY);
    expect(restored.readDraft()).toMatchObject({ body: "", reply: null });
    await restored.post(submission);
    expect(call).toHaveBeenCalledWith("thread.post", expect.objectContaining({ body: "replying now", reply_to: REPLY.message_id }),
      expect.objectContaining({ draft: expect.objectContaining({ reply: REPLY }) }));
  });

  it("takes the reply with a recording and keeps the typed words", async () => {
    const repository = createRepository();
    repository.configureCapabilities(REPLIES_GREETING);
    const controller = repository.controller(address());
    controller.writeDraft({ body: "typed", reply: REPLY });
    const recording = controller.captureSubmission({ body: "", attachments: [{ path: "recording.webm" }] }, { standalone: true });

    expect(recording.message.reply_to).toEqual(REPLY);
    expect(controller.readDraft()).toMatchObject({ body: "typed", reply: null });
  });

  it("leaves a selected reply alone when sending a suggested option", () => {
    const repository = createRepository();
    repository.configureCapabilities(REPLIES_GREETING);
    const controller = repository.controller(address());
    controller.writeDraft({ body: "typed", reply: REPLY });
    const submission = controller.captureSubmission({ option_reply: { message_id: "suggestion-id", option_ids: ["accept"] } });

    expect(submission.message.reply_to).toBeUndefined();
    expect(controller.readDraft().reply).toEqual(REPLY);
  });

  it("refuses to dispatch a captured reply after the destination loses support", async () => {
    const call = vi.fn(async () => ({}));
    const repository = createRepository(call);
    repository.configureCapabilities(REPLIES_GREETING);
    const controller = repository.controller(address());
    controller.writeDraft({ body: "quoted reply", reply: REPLY });
    const submission = controller.captureSubmission();
    repository.configureCapabilities({ api_version: "3.73.0", capabilities: [] });

    await expect(controller.post(submission)).rejects.toThrow("This bridge cannot send replies");
    expect(call).not.toHaveBeenCalled();
    expect(controller.restoreRejected(submission, new Error("replies unavailable"))).toBe("restored");
    expect(controller.readDraft()).toMatchObject({ body: "quoted reply", reply: REPLY });
  });

  it("carries unsent words to a different thread generation", async () => {
    const repository = createRepository();
    repository.configureCapabilities(REPLIES_GREETING);
    const owner = { agentId: "reply-agent", conversationId: "reply-repair" };
    const previous = address({ ...owner, threadId: "old-thread", threadGenerationRevision: 1 });
    const current = address({ ...owner, threadId: "new-thread", threadGenerationRevision: 2 });
    repository.controller(previous).writeDraft({ body: "keep these words", reply: REPLY });

    repository.observeThreadGeneration(current.conversationId, current.threadId, current.threadGenerationRevision);

    await vi.waitFor(() => expect(repository.controller(current).readDraft()).toMatchObject({ body: "keep these words", reply: null }));
  });
});

describe("chat controller ownership", () => {
  it("carries typed words and an inactive file to the newly observed generation", async () => {
    const repository = createRepository();
    const previous = address({ threadId: "old-thread", threadGenerationRevision: 1 });
    const current = address({ threadId: "new-thread", threadGenerationRevision: 2 });
    const controller = repository.controller(previous);
    controller.writeDraft({ body: "still composing", attachments: [
      { name: "notes.txt", status: "ready", descriptor: { path: "uploads/notes.txt" } },
    ] });

    repository.observeThreadGeneration(current.conversationId, current.threadId, current.threadGenerationRevision);

    await vi.waitFor(() => expect(repository.controller(current).readDraft()).toMatchObject({
      body: "still composing", attachments: [{ name: "notes.txt", status: "failed", descriptor: null }],
    }));
    repository.dispose();
  });

  it("restores chat drafts and local chat settings after a reload", () => {
    const values = new Map();
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    };
    const options = { scope: { accountId: "account-1", deviceId: "device-1" }, call: vi.fn(), storage };
    const first = createChatRepository(options);
    const controller = first.controller(address());
    controller.writeDraft({ body: "survive reload", attachments: [{ path: "uploads/a.png" }] });
    const provisional = first.provisional("new-agent", { entityId: "run-1", conversationId: "conversation-1" });
    provisional.setProvisionalChoice({ provider: "codex", model: "gpt-5", effort: "high" });
    const view = first.railView("branch:p1:main");
    view.chooseAgent("agent-1");
    view.setPanelMode("console");

    const reloaded = createChatRepository(options);
    expect(reloaded.controller(address()).readDraft()).toMatchObject({
      body: "survive reload",
      attachments: [{ path: "uploads/a.png" }],
    });
    expect(reloaded.railView("branch:p1:main").selectedAgentId()).toBe("agent-1");
    expect(reloaded.railView("branch:p1:main").panelMode()).toBe("console");
    expect(reloaded.provisional("new-agent", {
      entityId: "run-1",
      conversationId: "conversation-1",
    }).choice()).toMatchObject({ provider: "codex", requestedModel: "gpt-5", effort: "high" });
  });

  // Before #448 a rail could be left on the agents overview, and that was saved.
  it("comes back on the chosen agent where the rail was left on the old agents overview", () => {
    const values = new Map();
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const options = { scope: { key: "device-1" }, call: vi.fn(), storage };
    createChatRepository(options).railView("branch:p1:main").chooseAgent("agent-1");
    for (const [key, saved] of values) {
      const state = JSON.parse(saved);
      state.railViews["branch:p1:main"].selectedKind = "overview";
      values.set(key, JSON.stringify(state));
    }

    const view = createChatRepository(options).railView("branch:p1:main");
    expect(view.selectedAgentId()).toBe("agent-1");
    expect(view.panelMode()).toBe("chat");
  });

  it("moves a provisional draft to the durable agent address when creation resolves", () => {
    const values = new Map();
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const options = { scope: { key: "device-1" }, call: vi.fn(), storage };
    const first = createChatRepository(options);
    const provisional = first.provisional("new:branch:p1:main", {
      entityId: "run-1", conversationId: "new:branch:p1:main",
    });
    provisional.writeDraft({ body: "promote me" });
    first.resolveProvisional(provisional, address());

    expect(createChatRepository(options).controller(address()).readDraft().body).toBe("promote me");
  });

  it("gives generated provisional drafts different durable owners", () => {
    const repository = createRepository();
    const first = repository.createProvisional({ entityId: "run-1" });
    const second = repository.createProvisional({ entityId: "run-2" });
    expect(first.identity.draftId).toContain("run-1");
    expect(second.identity.draftId).toContain("run-2");
  });

  it("treats malformed nested storage and a throwing storage implementation as empty", () => {
    const malformed = {
      getItem: () => JSON.stringify({ controllers: "bad", railViews: [] }),
      setItem: vi.fn(),
    };
    expect(createChatRepository({ scope: { key: "one" }, call: vi.fn(), storage: malformed })
      .controller(address()).readDraft().body).toBe("");
    const unavailable = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    const controller = createChatRepository({ scope: { key: "two" }, call: vi.fn(), storage: unavailable }).controller(address());
    expect(() => controller.writeDraft({ body: "still works" })).not.toThrow();
    expect(controller.readDraft().body).toBe("still works");
  });

  it("preserves unrelated chat state written from another tab", () => {
    const values = new Map();
    const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const options = { scope: { key: "shared-device" }, call: vi.fn(), storage };
    const firstTab = createChatRepository(options);
    const secondTab = createChatRepository(options);
    const firstAddress = address({ entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1" });
    const secondAddress = address({ entityId: "run-2", agentId: "agent-2", conversationId: "conversation-2" });

    firstTab.controller(firstAddress).writeDraft({ body: "from first tab" });
    secondTab.controller(secondAddress).writeDraft({ body: "from second tab" });
    firstTab.railView("branch:first").setPanelMode("console");
    secondTab.railView("branch:second").chooseAgent("agent-2");

    const reloaded = createChatRepository(options);
    expect(reloaded.controller(firstAddress).readDraft().body).toBe("from first tab");
    expect(reloaded.controller(secondAddress).readDraft().body).toBe("from second tab");
    expect(reloaded.railView("branch:first").panelMode()).toBe("console");
    expect(reloaded.railView("branch:second").selectedAgentId()).toBe("agent-2");
  });

  it("deep-freezes viewing context at submission and reuses it on retry", async () => {
    const calls = [];
    const context = { version: 1, items: [{ kind: "file", path: "src/a.js" }] };
    const repository = createChatRepository({
      scope: { accountId: "account-1", deviceId: "device-1" },
      call: async (method, params) => { calls.push({ method, params }); return {}; },
      createOperationId: () => "operation-context",
      viewingContext: { snapshot: () => context },
    });
    repository.configureCapabilities(CONTEXT_GREETING);
    const controller = repository.controller(address());
    const submission = controller.captureSubmission({ body: "look", attachments: [] });
    context.items[0].path = "src/later.js";
    await controller.post(submission);
    expect(calls[0].params.viewing_context.items[0].path).toBe("src/a.js");
  });

  it("keeps ordinary messaging compatible when the bridge did not offer message context", async () => {
    const call = vi.fn(async () => ({}));
    const repository = createChatRepository({
      scope: {}, call, viewingContext: { snapshot: () => ({ version: 1, items: [{ kind: "file", path: "a" }] }) },
    });
    const controller = repository.controller(address());
    await controller.post(controller.captureSubmission({ body: "look" }));
    expect(call).toHaveBeenCalledWith("thread.post", expect.not.objectContaining({ viewing_context: expect.anything() }), expect.any(Object));
  });

  it("uses the named capabilities for message context and post operations without legacy metadata", () => {
    const context = { version: 1, items: [{ kind: "file", path: "src/a.js" }] };
    const viewingContext = { snapshot: () => context, setEnabled: vi.fn() };
    const repository = createChatRepository({ scope: {}, call: vi.fn(), viewingContext });

    repository.configureCapabilities({
      api_version: "3.24.0",
      capabilities: ["messages.context", "threads.postOperations"],
    });
    expect(repository.contextualize({ body: "look" }).viewing_context).toEqual(context);
    expect(repository.threadPostOperations()).toEqual({ version: 1, statusMethod: "thread.operation" });
    expect(viewingContext.setEnabled).toHaveBeenLastCalledWith(true);

    repository.configureCapabilities({
      api_version: "3.24.0",
      capabilities: [],
      message_context: { version: 1 },
      thread_post_operations: { version: 1, status_method: "thread.operation" },
    });
    expect(repository.contextualize({ body: "look" })).toEqual({ body: "look" });
    expect(repository.threadPostOperations()).toBeNull();
    expect(viewingContext.setEnabled).toHaveBeenLastCalledWith(false);
  });

  it("treats a missing capabilities list as no chat capabilities", () => {
    const repository = createChatRepository({ scope: {}, call: vi.fn() });
    repository.configureCapabilities({
      api_version: "3.24.0",
      message_context: { version: 1 },
      thread_post_operations: { version: 1, status_method: "thread.operation" },
    });
    expect(repository.threadPostOperations()).toBeNull();
    expect(repository.contextualize({ body: "look", viewing_context: { version: 1, items: [] } }))
      .toEqual({ body: "look" });
  });
  it("returns one private controller per agent while sharing canonical history identity", () => {
    const repository = createRepository();
    const first = repository.controller(address());
    const same = repository.controller(address());
    const second = repository.controller(address({ agentId: "agent-2" }));

    first.writeDraft({ body: "first agent only" });

    expect(same).toBe(first);
    expect(second).not.toBe(first);
    expect(second.readDraft().body).toBe("");
    expect(first.historyIdentity).toBe(second.historyIdentity);
    expect(first.history.threadCache).toBe(second.history.threadCache);
    expect(first.threadState).toBe(second.threadState);
    expect(first.threadState.ownerId).toBe(first.historyIdentity);
    expect(first.identity.agentId).toBe("agent-1");
    expect(second.identity.agentId).toBe("agent-2");
  });

  it("gives every new-agent composition an independent provisional identity", () => {
    const repository = createRepository();
    const first = repository.createProvisional({ entityId: "run-1", conversationId: "conversation-1" });
    const second = repository.createProvisional({ entityId: "run-1", conversationId: "conversation-1" });

    first.writeDraft({ body: "draft one" });

    expect(first.identity.draftId).not.toBe(second.identity.draftId);
    expect(second.readDraft().body).toBe("");
  });

  it("binds a provisional controller once and promotes it to canonical history state", () => {
    const repository = createRepository();
    const controller = repository.createProvisional({ entityId: "run-1", conversationId: "draft-history" });
    const provisionalState = controller.threadState;

    repository.resolveProvisional(controller, address());

    expect(controller.identity).toMatchObject(address());
    expect(controller.threadState).toBe(repository.controller(address()).threadState);
    expect(controller.threadState).not.toBe(provisionalState);
    expect(() => repository.resolveProvisional(controller, address({ agentId: "agent-2" })))
      .toThrow("already bound");
  });

  it("captures destination, call target, settings revision, words, and attachments at submit", async () => {
    const oldCall = vi.fn(async (_method, params) => ({
      operation_id: params.operation_id,
      entity_id: params.entity_id,
      agent_id: params.agent_id,
      posted_sequence: 8,
      operation_status: "queued",
    }));
    const newCall = vi.fn();
    const repository = createRepository(oldCall);
    const controller = repository.controller(address());
    controller.absorbAgent({ model: "one", effort: "high", choice_revision: 7 });
    controller.writeDraft({ body: "ship this", attachments: [{ path: "uploads/a.png", name: "a.png" }] });

    const submission = controller.captureSubmission();
    repository.retarget(newCall);
    repository.controller(address({ agentId: "agent-2" })).writeDraft({ body: "other" });
    await controller.post(submission);

    expect(oldCall).toHaveBeenCalledWith("thread.post", expect.objectContaining({
      operation_id: "operation-1",
      entity_id: "run-1",
      agent_id: "agent-1",
      conversation_id: "conversation-1",
      choice_revision: 7,
      body: "ship this",
      attachments: [{ path: "uploads/a.png", name: "a.png" }],
    }), expect.any(Object));
    expect(newCall).not.toHaveBeenCalled();
  });

  it("restores the original composition after rejection only when no newer draft exists", () => {
    const controller = createRepository().controller(address());
    controller.writeDraft({ body: "original", attachments: [{ path: "one" }] });
    const submission = controller.captureSubmission();

    expect(controller.restoreRejected(submission, new Error("refused"))).toBe("restored");
    expect(controller.readDraft()).toMatchObject({ body: "original", attachments: [{ status: "ready", descriptor: { path: "one" } }] });
    expect(controller.retryableFailures()).toEqual([]);
  });

  it("does not overwrite a newer draft and retains the rejected entry for retry", () => {
    const controller = createRepository().controller(address());
    controller.writeDraft({ body: "original", attachments: [{ path: "one" }] });
    const submission = controller.captureSubmission();
    controller.writeDraft({ body: "newer", attachments: [{ path: "two" }] });

    expect(controller.restoreRejected(submission, new Error("refused"))).toBe("retained");
    expect(controller.readDraft()).toMatchObject({ body: "newer", attachments: [{ path: "two" }] });
    expect(controller.retryableFailures()).toMatchObject([{
      operationId: "operation-1",
      message: { body: "original", attachments: [{ path: "one" }] },
      error: "refused",
    }]);
  });

  it("validates that a receipt belongs to the captured destination", async () => {
    const repository = createRepository(vi.fn(async (_method, params) => ({
      operation_id: params.operation_id,
      entity_id: params.entity_id,
      agent_id: "agent-2",
      posted_sequence: 2,
      operation_status: "queued",
    })));
    const controller = repository.controller(address());
    const submission = controller.captureSubmission({ body: "hello", attachments: [] });

    await expect(controller.post(submission)).rejects.toThrow("different agent");
  });

  it("treats a malformed v1 receipt as uncertain instead of a rejected draft", async () => {
    const repository = createRepository(vi.fn(async (_method, params) => ({
      operation_id: params.operation_id,
      posted_sequence: 2,
      operation_status: "queued",
    })));
    repository.configureCapabilities(OPERATIONS_GREETING);
    const controller = repository.controller(address());
    const submission = controller.captureSubmission({ body: "hello", attachments: [] });

    await expect(controller.post(submission)).rejects.toMatchObject({ uncertain: true });
    expect(controller.readDraft().body).toBe("");
  });

  it("prevents completions from a disposed account/device scope changing controller state", async () => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const repository = createRepository(vi.fn(async (_method, params) => {
      await held;
      return {
        operation_id: params.operation_id,
        entity_id: params.entity_id,
        agent_id: params.agent_id,
        posted_sequence: 4,
        operation_status: "queued",
      };
    }));
    const controller = repository.controller(address());
    const submission = controller.captureSubmission({ body: "old scope", attachments: [] });
    const posting = controller.post(submission);
    repository.dispose();
    release();

    await expect(posting).rejects.toThrow("scope is no longer active");
  });

  it("uses a same-scope reconnect only for explicit retry and status reconciliation", async () => {
    const oldCall = vi.fn(async () => {
      throw Object.assign(new Error("timeout"), { timedOut: true, uncertain: true });
    });
    const newCall = vi.fn(async (method, params) => method === "thread.operation"
      ? {
          operation_id: params.operation_id,
          entity_id: params.entity_id,
          agent_id: params.agent_id,
          conversation_id: "conversation-1",
          choice_revision: 0,
          posted_sequence: 4,
          status: "queued",
        }
      : {
          operation_id: params.operation_id,
          entity_id: params.entity_id,
          agent_id: params.agent_id,
          conversation_id: "conversation-1",
          choice_revision: 0,
          posted_sequence: 4,
          operation_status: "queued",
        });
    const repository = createRepository(oldCall);
    repository.configureCapabilities(OPERATIONS_GREETING);
    const controller = repository.controller(address());
    const submission = controller.captureSubmission({ body: "retry me", attachments: [] });

    await expect(controller.post(submission)).rejects.toThrow("timeout");
    repository.retarget(newCall);
    await expect(controller.operationStatus(submission)).resolves.toMatchObject({ status: "queued" });
    await expect(controller.retry(submission)).resolves.toMatchObject({ operation_id: "operation-1" });
    expect(newCall).toHaveBeenLastCalledWith("thread.post", expect.objectContaining({
      operation_id: "operation-1", agent_id: "agent-1", body: "retry me",
    }), expect.any(Object));
  });

  it("consumes the shared bridge operation fixture", () => {
    expect(operationContract).toMatchObject({
      version: 1,
      post_method: "thread.post",
      status_method: "thread.operation",
      statuses: ["queued", "claimed", "delivered", "uncertain"],
    });
    expect(operationContract.post_receipt_fields).toContain("conversation_id");
    expect(operationContract.status_receipt_fields).toContain("status");
  });

  it("prunes accepted operations instead of retaining a shadow copy of history", async () => {
    const repository = createRepository(vi.fn(async (_method, params) => ({
      operation_id: params.operation_id,
      entity_id: params.entity_id,
      agent_id: params.agent_id,
      conversation_id: "conversation-1",
      choice_revision: 0,
      posted_sequence: 4,
      operation_status: "delivered",
    })));
    repository.configureCapabilities(OPERATIONS_GREETING);
    const controller = repository.controller(address());

    await controller.post(controller.captureSubmission({ body: "done" }));

    expect(controller.recoveries()).toEqual([]);
  });

  it("guards attachment settlement from an older remount after a newer draft", () => {
    const controller = createRepository().controller(address());
    const firstMount = controller.bindDraft();
    firstMount.writeAttachments([{ name: "old", status: "uploading" }]);
    const remount = controller.bindDraft();

    expect(remount.writeAttachments([{ name: "new", status: "ready" }])).toBe(true);
    expect(firstMount.writeAttachments([{ name: "old", status: "ready" }])).toBe(false);
    expect(controller.readAttachments()).toEqual([{ name: "new", status: "ready" }]);
  });

  it("lets a composer change the files it has read, and refuses once newer ones arrive", () => {
    const controller = createRepository().controller(address());
    const composer = controller.bindDraft();
    controller.writeAttachments([{ name: "carried", status: "failed" }]);
    expect(composer.readAttachments()).toEqual([{ name: "carried", status: "failed" }]);
    expect(composer.writeAttachments([{ name: "carried", status: "ready" }])).toBe(true);

    controller.writeAttachments([{ name: "newer", status: "ready" }]);
    expect(composer.writeAttachments([])).toBe(false);
    expect(controller.readAttachments()).toEqual([{ name: "newer", status: "ready" }]);

    expect(composer.readAttachments()).toEqual([{ name: "newer", status: "ready" }]);
    expect(composer.writeAttachments([])).toBe(true);
    expect(controller.readAttachments()).toEqual([]);
  });
});

describe("per-agent model choices", () => {
  it("keeps two agents on the same provider independently configured", () => {
    const repository = createRepository();
    const first = repository.controller(address());
    const second = repository.controller(address({ agentId: "agent-2", conversationId: "conversation-2" }));

    first.absorbAgent({ provider: "codex", model: "gpt-5", effort: "high", choice_revision: 2 });
    second.absorbAgent({ provider: "codex", model: "gpt-5-mini", effort: "low", choice_revision: 9 });

    expect(first.choice()).toMatchObject({ requestedModel: "gpt-5", effort: "high", revision: 2 });
    expect(second.choice()).toMatchObject({ requestedModel: "gpt-5-mini", effort: "low", revision: 9 });
  });

  it("does not let an older snapshot retire a newer local model intent", () => {
    const controller = createRepository().controller(address());
    controller.absorbAgent({ model: "old", effort: "", active_model: "running", active_effort: "medium", choice_revision: 4 });
    const intent = controller.requestChoice({ model: "new", effort: "high" });

    controller.absorbAgent({ model: "old", effort: "", active_model: "running", active_effort: "medium", choice_revision: 4 });

    expect(controller.choice()).toMatchObject({
      requestedModel: "new",
      activeModel: "running",
      activeEffort: "medium",
      effort: "high",
      revision: 4,
      pending: true,
    });
    expect(intent.expectedRevision).toBe(4);
  });

  it("ignores out-of-order choice acknowledgements so the latest intent wins", () => {
    const controller = createRepository().controller(address());
    controller.absorbAgent({ model: "base", effort: "", choice_revision: 1 });
    const first = controller.requestChoice({ model: "first", effort: "low" });
    const second = controller.requestChoice({ model: "second", effort: "high" });

    controller.acknowledgeChoice(second, { agent_id: "agent-1", model: "second", effort: "high", choice_revision: 3 });
    controller.acknowledgeChoice(first, { agent_id: "agent-1", model: "first", effort: "low", choice_revision: 2 });

    expect(controller.choice()).toMatchObject({ requestedModel: "second", effort: "high", revision: 3, pending: false });
  });

  it("does not let a stale matching acknowledgement roll back a newer authoritative digest", () => {
    const controller = createRepository().controller(address());
    controller.absorbAgent({ id: "agent-1", model: "base", effort: "", choice_revision: 1 });
    const intent = controller.requestChoice({ model: "requested", effort: "high" });
    controller.absorbAgent({ id: "agent-1", model: "authoritative", effort: "low", choice_revision: 3 });

    controller.acknowledgeChoice(intent, {
      agent_id: "agent-1", model: "requested", effort: "high", choice_revision: 2,
    });

    expect(controller.choice()).toMatchObject({
      requestedModel: "authoritative", effort: "low", revision: 3, pending: false,
    });
  });
});

describe("shared durable thread writes", () => {
  const durableHarness = () => {
    let rows = [];
    const listeners = new Set();
    const service = {
      supports: (method) => method === "thread.post",
      readOperations: () => rows,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      checkAgain: vi.fn(async () => {}),
      dismiss: vi.fn(async (id) => { rows = rows.filter((row) => row.operationId !== id); for (const fn of listeners) fn(); }),
    };
    const call = vi.fn(async (_method, params) => ({ phase: "ack", operation_id: params.operation_id }));
    let sequence = 0;
    const repository = createChatRepository({ scope: { accountId: "a", deviceId: "d" }, call, writeOperations: service, storage: null, createOperationId: () => `durable-${++sequence}` });
    const controller = repository.controller(address());
    const publish = (next) => { rows = next; for (const fn of listeners) fn(); };
    return { repository, controller, service, call, publish };
  };
  const failed = (over = {}) => ({ operationId: "old-op", method: "thread.post", state: "failed", effect: "unapplied", error: { message: "Your message wasn't saved" }, owner: { kind: "chat", ...address() }, draft: { body: "my preserved message", attachments: [] }, ...over });

  it("passes the existing identity and draft into the shared store and accepts an ack without a final receipt", async () => {
    const { controller, call } = durableHarness();
    controller.writeDraft({ body: "save exactly once" });
    const submission = controller.captureSubmission();
    expect(await controller.post(submission)).toEqual({ phase: "ack", operation_id: "durable-1" });
    expect(call).toHaveBeenCalledWith("thread.post", expect.objectContaining({ operation_id: "durable-1" }), expect.objectContaining({ operationId: "durable-1", owner: expect.objectContaining({ kind: "chat", ...address() }), draft: expect.objectContaining({ body: "save exactly once" }) }));
    expect(controller.recoveries()).toEqual([]);
  });

  it.each([true, false])("leaves durable uncertainty to the shared status worker when initial support is %s", async (supported) => {
    const { controller, repository, publish, service, call } = durableHarness();
    repository.configureCapabilities(OPERATIONS_GREETING);
    service.supports = () => supported;
    const submission = controller.captureSubmission({ body: "check this once" });
    controller.recordOperationFailure(submission, Object.assign(new Error("missing ack"), { uncertain: true }));
    publish([{ operationId: submission.operationId, state: "accepted", owner: { kind: "chat", ...address() } }]);
    expect(controller.recoveries()).toEqual([]);
    await controller.resolveUncertain();
    expect(call).not.toHaveBeenCalled();
    await controller.operationStatus(submission);
    expect(service.checkAgain).toHaveBeenCalledWith(submission.operationId);
  });

  it("renders a cached post-ack failure and restores its draft without replacing newer text", async () => {
    const { controller, publish } = durableHarness();
    publish([failed()]);
    expect(controller.readDraft().body).toBe("my preserved message");
    expect(controller.recoveries()).toEqual([expect.objectContaining({ operationId: "old-op", status: "rejected", durable: true, canRetry: true, canDismiss: true, body: "my preserved message" })]);
    controller.writeDraft({ body: "a newer thought" });
    publish([failed(), failed({ operationId: "another", draft: { body: "another preserved message" } })]);
    expect(controller.readDraft().body).toBe("a newer thought");
  });

  it("restores and retries a durable reply without clearing a newer target", async () => {
    const { repository, controller, call, publish } = durableHarness();
    repository.configureCapabilities(REPLIES_GREETING);
    publish([failed({ draft: { body: "held reply", attachments: [], reply: REPLY } })]);
    expect(controller.readDraft()).toMatchObject({ body: "held reply", reply: REPLY });

    const newer = { ...REPLY, message_id: "different" };
    controller.writeDraft({ reply: newer });
    await controller.retryOperation("old-op");
    expect(call).toHaveBeenCalledWith("thread.post", expect.objectContaining({ body: "held reply", reply_to: REPLY.message_id }), expect.anything());
    expect(controller.readDraft()).toMatchObject({ body: "held reply", reply: newer });
  });

  it.each(["partial", "unknown"])("checks %s outcomes with their original ID", async (effect) => {
    const { controller, publish, service, call } = durableHarness();
    publish([failed({ effect })]);
    expect(controller.recoveries()[0]).toMatchObject({ status: "uncertain", body: "my preserved message" });
    await controller.retryOperation("old-op");
    expect(service.checkAgain).toHaveBeenCalledWith("old-op");
    expect(call).not.toHaveBeenCalled();
    expect(controller.readDraft().body).toBe("");
  });

  it("keeps a file added to an empty box when a refused recording is retried", async () => {
    const { controller, publish } = durableHarness();
    const added = { name: "notes.txt", path: "/store/notes", mime: "text/plain", size: 4 };
    controller.writeDraft({ body: "", attachments: [{ name: added.name, status: "ready", descriptor: added }] });
    publish([failed({ draft: { body: "", attachments: [{ name: "voice.webm", path: "/store/voice", mime: "audio/webm", size: 5 }] } })]);
    await controller.retryOperation("old-op");
    expect(controller.readDraft().attachments).toHaveLength(1);
    expect(controller.readDraft().attachments[0].descriptor).toMatchObject(added);
  });

  it("retries a terminal refusal as a new action and keeps a newer composer draft", async () => {
    const { controller, publish, call, service } = durableHarness();
    controller.writeDraft({ body: "a newer thought" });
    publish([failed()]);
    await controller.retryOperation("old-op");
    expect(call).toHaveBeenCalledWith("thread.post", expect.objectContaining({ operation_id: "durable-1", body: "my preserved message" }), expect.anything());
    expect(controller.readDraft().body).toBe("a newer thought");
    expect(service.dismiss).toHaveBeenCalledWith("old-op");
  });

  it("dismisses the cached error without deleting the draft", async () => {
    const { controller, publish, service } = durableHarness();
    publish([failed()]);
    await controller.dismissOperation("old-op");
    expect(service.dismiss).toHaveBeenCalledWith("old-op");
    expect(controller.readDraft().body).toBe("my preserved message");
    expect(controller.recoveries()).toEqual([]);
  });
});
