// @vitest-environment jsdom
// What one machine's greeting settles, and where it is written.
//
// Every bridge is greeted on its own session, and what that greeting picked is
// a fact about THAT machine: the adapter its session installed, the API version
// it reported, and which side is behind when no adapter here speaks to it. The
// connection layer hands all three to the device's context, because that is
// what every surface reads to decide whether the machine can be asked anything.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createBridgeEpoch } from "../src/core/bridgeEpoch.js";
import epochGreeting from "../../fixtures/api/v1/writes/epoch-greeting.json";
import secretsGreeting from "../../fixtures/api/v1/session.hello.json";

vi.mock("../src/api.js", () => ({
  fetchGatewayToken: async () => "tok",
  fetchIceServers: async () => [],
  fetchDevices: async () => [],
}));
vi.mock("../src/core/session.js", () => ({
  openSession: async () => {
    throw new Error("no rendezvous in this suite");
  },
}));
vi.mock("../src/core/peerLink.js", () => ({
  openPeerLink: async () => {
    throw new Error("no peer path in jsdom");
  },
}));
vi.mock("../src/terminal/manager.js", () => ({
  followTerminalDevice: () => {},
  resetTerminalManager: () => {},
  terminalDeviceId: () => null,
  terminalManager: () => null,
  subscribeTerminalStatus: () => () => {},
  // Minting a terminal session is the connection layer's (spec rule 5); no
  // suite here opens one.
  provideTerminalSessions: () => {},
}));
vi.mock("../src/core/composeView.js", () => ({ flushCaptures: async () => {} }));

const { resetApplication } = await import("../src/app.js");
const { adoptDeviceSession, canAnswer, contextFor, resetDeviceContexts } = await import(
  "../src/core/deviceContexts.js"
);
const { dispatchChangeEvent, resetChangeEvents, subscriptionsSettledFor } = await import("../src/core/changeEvents.js");
const { greetLiveBridge } = await import("../src/connection.js");
const { createRailChatOwnership } = await import("../src/core/agentRail.js");
const { secretsChangedOn } = await import("../src/core/secretMetadataEvents.js");
const { clearConnectionDiagnosticHistory, connectionDiagnosticHistory } = await import(
  "../src/core/connectionDiagnostics.js"
);

/** A bridge that answers one greeting and installs whatever the selection
 *  picked, exactly as core/session.js does. */
function bridgeAnswering(deviceId, greeting) {
  let installed = null;
  return {
    deviceId,
    call: vi.fn(async (method) => (method === "session.hello" ? greeting : {})),
    installAdapter: vi.fn((selection) => {
      installed = selection.unsupported ? null : selection.create(async () => ({}));
      return installed;
    }),
    adapter: () => installed,
    onPush: vi.fn(() => () => {}),
    onCarrier: vi.fn(),
    peer: vi.fn(),
    close: vi.fn(),
  };
}

const greet = async (deviceId, greeting) => {
  const session = bridgeAnswering(deviceId, greeting);
  const context = adoptDeviceSession(session);
  await greetLiveBridge(context);
  return { context, session };
};

beforeEach(() => {
  resetApplication();
  resetChangeEvents();
  resetDeviceContexts();
});

afterEach(() => {
  resetChangeEvents();
  resetDeviceContexts();
});

describe("what a greeting settles on the device it greeted", () => {
  it("refreshes tracked secret metadata through the persistent device context", async () => {
    const greeting = {
      ...secretsGreeting.result,
      capabilities: [...secretsGreeting.result.capabilities,
        "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents"],
    };
    const session = bridgeAnswering("dev-secrets", greeting);
    session.call.mockImplementation(async (method) => method === "session.hello"
      ? greeting : { secrets: [], server_now: 1_800_000_000, next: null });
    const context = adoptDeviceSession(session);
    const ownership = createRailChatOwnership(context.chatRepository, "rail-secrets", () => ({
      entityId: "owner-secrets",
    }), { metadataCache: context.secretMetadataCache, projectId: "project-secrets" });
    ownership.controllerFor({
      id: "agent-secrets", conversation_id: "conversation-secrets", thread_id: "thread-secrets",
      thread_generation_revision: 1,
    });

    await greetLiveBridge(context);

    await vi.waitFor(() => {
      expect(session.call).toHaveBeenCalledWith("secrets.list", {
        scope: { project_id: "project-secrets" }, secret_ids: [], request_ids: [], after: null, limit: 100,
      });
      expect(session.call).toHaveBeenCalledWith("secrets.list", {
        scope: { project_id: "project-secrets", stage: {
          owner_id: "owner-secrets", conversation_id: "conversation-secrets",
          generation: "thread-secrets", draft_id: null,
        } },
        secret_ids: [], request_ids: [], after: null, limit: 100,
      });
    });
    session.call.mockClear();
    secretsChangedOn("dev-secrets", {
      scope: "agent", entity_id: "owner-secrets", conversation_id: "conversation-secrets",
      thread_id: "thread-secrets", generation: "thread-secrets", secret_ids: ["sec_changed"], revision: 2,
    });
    await vi.waitFor(() => expect(session.call).toHaveBeenCalledWith("secrets.list", expect.objectContaining({
      secret_ids: ["sec_changed"],
    })));
    ownership.dispose();
    session.call.mockClear();
    secretsChangedOn("dev-secrets", {
      scope: "project", project_id: "project-secrets", secret_ids: ["sec_changed"], revision: 3,
    });
    await Promise.resolve();
    expect(session.call).not.toHaveBeenCalledWith("secrets.list", expect.anything());
  });

  it("owns environment inventory coverage on the current device greeting", async () => {
    const account = Object.assign(document.createElement("meta"), {
      name: "build-account-id", content: "11111111-1111-4111-8111-111111111111",
    });
    document.head.append(account);
    const coverage = { mode: "environment", environment_id: "env-management" };
    const complete = {
      ...secretsGreeting.result,
      capabilities: [...secretsGreeting.result.capabilities, "secrets.management", "secrets.inventory", "secrets.edit"],
    };
    const deviceId = "dev-management";
    const session = bridgeAnswering(deviceId, complete);
    session.call.mockImplementation(async method => {
      if (method === "session.hello") return complete;
      if (method === "secrets.inventory") return { secrets: [], coverage, basis: "basis", server_now: 100, next: null };
      return {};
    });
    const context = adoptDeviceSession(session);
    const cache = context.secretManagementCache;
    const stop = cache.track(coverage);
    try {
      await expect(context.rpc("secrets.inventory", coverage)).rejects.toMatchObject({ code: "unsupported_feature" });
      await greetLiveBridge(context);
      await subscriptionsSettledFor(deviceId);
      expect(session.call).toHaveBeenCalledWith("changes.subscribe", expect.objectContaining({
        scope: { kind: "environment", id: coverage.environment_id }, kinds: ["secrets.changed"],
      }));
      await vi.waitFor(async () => expect(await cache.read(coverage)).toMatchObject({ coverage, secrets: [] }));
      session.call.mockClear();
      dispatchChangeEvent({ type: "secrets.changed", scope: "environment", environment_id: coverage.environment_id,
        revision: 1, secret_ids: [], truncated: true }, deviceId);
      await vi.waitFor(() => expect(session.call).toHaveBeenCalledWith(
        "secrets.inventory", expect.objectContaining(coverage), expect.any(Object),
      ));
      const downgraded = bridgeAnswering(deviceId, secretsGreeting.result);
      adoptDeviceSession(downgraded);
      await greetLiveBridge(context);
      await vi.waitFor(async () => expect(await cache.read(coverage)).toBeNull());
      expect(downgraded.call).not.toHaveBeenCalledWith("secrets.inventory", expect.anything(), expect.anything());
    } finally {
      stop();
      account.remove();
    }
  });

  it("refuses a secret-bearing send intact when the authoritative greeting lacks support", async () => {
    let finishHello;
    const session = bridgeAnswering("dev-secret-race", {});
    session.call.mockImplementation((method) => method === "session.hello"
      ? new Promise((resolve) => { finishHello = resolve; })
      : Promise.resolve({}));
    const context = adoptDeviceSession(session);
    const controller = context.chatRepository.controller({
      entityId: "owner-race", agentId: "agent-race", conversationId: "conversation-race",
      threadId: "thread-race", threadGenerationRevision: 1,
    });
    const descriptor = {
      secret_id: "sec_race", request_id: "11111111-1111-4111-8111-111111111111", name: "RACE_TOKEN", ttl_seconds: null,
      grant: { scope: "agent", agent_id: "agent-race", conversation_id: "conversation-race", generation: "thread-race" },
      scope: { owner_id: "owner-race", conversation_id: "conversation-race", generation: "thread-race", draft_id: null },
      created_at: 1, attached_at: null, expires_at: null, revoked_at: null, revision: 1, status: "staged",
    };
    controller.writeDraft({ body: "keep all", secrets: [descriptor] });
    const submission = controller.captureSubmission();
    const greeting = greetLiveBridge(context);
    const posting = controller.post(submission);
    await Promise.resolve();
    expect(session.call.mock.calls.some(([method]) => method === "thread.post")).toBe(false);

    finishHello({ api_version: "3.34.0", capabilities: [] });
    await greeting;
    await expect(posting).rejects.toMatchObject({ code: "unknown_method" });
    expect(session.call.mock.calls.some(([method]) => method === "thread.post")).toBe(false);
    expect(controller.restoreRejected(submission, new Error("unsupported"))).toBe("restored");
    expect(controller.readDraft()).toMatchObject({ body: "keep all", secrets: [descriptor] });
  });

  it("releases a secret post after a capable greeting without holding an ordinary post", async () => {
    let finishHello;
    const session = bridgeAnswering("dev-secret-success", {});
    session.call.mockImplementation((method, params) => {
      if (method === "session.hello") return new Promise((resolve) => { finishHello = resolve; });
      if (method === "thread.post") return Promise.resolve({ phase: "ack", operation_id: params.operation_id });
      return Promise.resolve({});
    });
    const context = adoptDeviceSession(session);
    const controller = context.chatRepository.controller({
      entityId: "owner-success", agentId: "agent-success", conversationId: "conversation-success",
      threadId: "thread-success", threadGenerationRevision: 1,
    });
    const descriptor = {
      secret_id: "sec_success", request_id: "11111111-1111-4111-8111-111111111111", name: "SUCCESS_TOKEN", ttl_seconds: null,
      grant: { scope: "agent", agent_id: "agent-success", conversation_id: "conversation-success", generation: "thread-success" },
      scope: { owner_id: "owner-success", conversation_id: "conversation-success", generation: "thread-success", draft_id: null },
      created_at: 1, attached_at: null, expires_at: null, revoked_at: null, revision: 1, status: "staged",
    };
    controller.writeDraft({ body: "secret post", secrets: [descriptor] });
    const secretSubmission = controller.captureSubmission();
    const greeting = greetLiveBridge(context);
    const postingSecret = controller.post(secretSubmission);
    await Promise.resolve();
    expect(session.call.mock.calls.some(([method]) => method === "thread.post")).toBe(false);

    controller.writeDraft({ body: "ordinary post" });
    const ordinarySubmission = controller.captureSubmission();
    await controller.post(ordinarySubmission);
    const postsBeforeGreeting = session.call.mock.calls.filter(([method]) => method === "thread.post");
    expect(postsBeforeGreeting).toHaveLength(1);
    expect(postsBeforeGreeting[0][1]).toMatchObject({
      body: "ordinary post", operation_id: ordinarySubmission.operationId,
    });
    expect(postsBeforeGreeting[0][1]).not.toHaveProperty("secret_ids");

    finishHello({
      ...secretsGreeting.result,
      capabilities: [...secretsGreeting.result.capabilities,
        "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents"],
    });
    await greeting;
    await postingSecret;

    const posts = session.call.mock.calls.filter(([method]) => method === "thread.post");
    expect(posts).toHaveLength(2);
    expect(posts[1][1]).toMatchObject({
      body: "secret post", secret_ids: ["sec_success"], operation_id: secretSubmission.operationId,
    });
  });

  it("establishes the authoritative epoch before installing the adapter", async () => {
    const greeting = epochGreeting.result;
    const session = bridgeAnswering("dev-epoch", greeting);
    const epoch = createBridgeEpoch();
    session.acceptGreeting = (received, options) => epoch.acceptGreeting(received, options);
    const install = session.installAdapter;
    session.installAdapter = vi.fn((...args) => {
      expect(epoch.current()).toMatchObject({ bridge_epoch: greeting.bridge_epoch, journal_incarnation: greeting.journal_incarnation });
      return install(...args);
    });
    const context = adoptDeviceSession(session);
    await greetLiveBridge(context);
    expect(session.installAdapter).toHaveBeenCalledTimes(1);
  });

  it("leaves epoch authority untouched when a newer greeting supersedes its reply", async () => {
    const epoch = createBridgeEpoch();
    let finishOld;
    const session = bridgeAnswering("dev-epoch-race", {});
    session.acceptGreeting = vi.fn((received, options) => epoch.acceptGreeting(received, options));
    session.call.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const context = adoptDeviceSession(session);
    const old = greetLiveBridge(context);
    const greeting = { api_version: "3.24.0", bridge_epoch: "boot-new", journal_incarnation: "journal-A", capabilities: ["bridge.epoch"] };
    session.call.mockImplementation(async (method) => method === "session.hello" ? greeting : {});
    await greetLiveBridge(context);
    finishOld({ ...greeting, bridge_epoch: "boot-old" });
    await old;
    expect(epoch.current().bridge_epoch).toBe("boot-new");
    expect(session.acceptGreeting).toHaveBeenCalledTimes(1);
  });

  it("writes the adapter and the API version onto that machine's context", async () => {
    const { context, session } = await greet("dev-a", { api_version: "3.24.0", push_events: true });
    expect(session.installAdapter).toHaveBeenCalledTimes(1);
    expect(context.adapter).toBe(session.adapter());
    expect(context.apiVersion).toBe("3.24.0");
    expect(context.unsupported).toBe(null);
    expect(canAnswer(context)).toBe(true);
  });

  it("names the side that is behind, and stops that machine answering", async () => {
    const { context } = await greet("dev-b", { api_version: "4.0.0", push_events: true });
    expect(context.adapter).toBe(null);
    expect(context.unsupported).toBe("app");
    expect(canAnswer(context)).toBe(false);
  });

  it("does not release a replacement barrier when an old re-greeting captured none", async () => {
    const { context, session } = await greet("dev-a", { api_version: "3.24.0" });
    let finishOld;
    session.call.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    const oldGreeting = greetLiveBridge(context);

    let finishReplacement;
    const hello = new Promise((resolve) => { finishReplacement = resolve; });
    const replacement = bridgeAnswering("dev-a", hello);
    expect(adoptDeviceSession(replacement)).toBe(context);
    let barrierReleased = false;
    context.greeted.then(() => { barrierReleased = true; });
    const newGreeting = greetLiveBridge(context);

    finishOld({ api_version: "3.24.0" });
    await oldGreeting;

    expect(barrierReleased).toBe(false);
    expect(replacement.installAdapter).not.toHaveBeenCalled();

    finishReplacement({ api_version: "3.24.0" });
    await newGreeting;
    expect(barrierReleased).toBe(true);
    expect(replacement.installAdapter).toHaveBeenCalledTimes(1);
  });
});

// ---- #30: the reconnect settles what the dead path left uncertain -----------

describe("a reconnect's greeting resolving the posts the last session stranded", () => {
  /** What a bridge that keeps a post-operation ledger says in its greeting. */
  const POST_OPERATIONS_GREETING = {
    api_version: "3.24.0",
    capabilities: ["threads.postOperations"],
    thread_post_operations: { version: 1, status_method: "thread.operation" },
  };

  /** A device whose repository is holding one post uncertain, as a path that
   *  died mid-send leaves it. */
  const strandedDevice = async (deviceId = "dev-c") => {
    const first = bridgeAnswering(deviceId, POST_OPERATIONS_GREETING);
    const context = adoptDeviceSession(first);
    await greetLiveBridge(context);
    const controller = context.chatRepository.controller({
      entityId: "run-1",
      agentId: "agent-1",
      conversationId: "conversation-1",
    });
    // The send goes out on a wire that stops carrying: the post is uncertain.
    first.call.mockImplementation(async () => {
      throw Object.assign(new Error("thread.post timed out"), { timedOut: true, uncertain: true, deadline: "path" });
    });
    const submission = controller.captureSubmission({ body: "stranded", attachments: [] });
    await expect(controller.post(submission)).rejects.toThrow("timed out");
    expect(controller.recoveries().map((one) => one.status)).toEqual(["uncertain"]);
    return { context, controller };
  };

  it("asks the operation ledger about it without anybody pressing Check delivery", async () => {
    const { context, controller } = await strandedDevice();
    const asked = [];
    const reconnected = bridgeAnswering("dev-c", POST_OPERATIONS_GREETING);
    reconnected.call.mockImplementation(async (method, params = {}) => {
      asked.push(method);
      if (method === "session.hello") {
        return POST_OPERATIONS_GREETING;
      }
      return {
        operation_id: params.operation_id,
        entity_id: params.entity_id,
        agent_id: params.agent_id,
        conversation_id: "conversation-1",
        choice_revision: 0,
        posted_sequence: 4,
        status: "delivered",
      };
    });
    expect(adoptDeviceSession(reconnected)).toBe(context);

    await greetLiveBridge(context);
    await Promise.resolve(); // the resolution is not awaited by the greeting
    await Promise.resolve();

    expect(asked).toContain("thread.operation");
    expect(controller.recoveries()).toEqual([]);
  });

  it("releases the attachment fetches the dead path ate, and records that it did", async () => {
    const { context } = await strandedDevice("dev-e");
    const { threadState } = context.chatRepository.history("conversation-1");
    threadState.deferAttachment("shots/big.png");
    const reconnected = bridgeAnswering("dev-e", { api_version: "3.24.0" });
    expect(adoptDeviceSession(reconnected)).toBe(context);
    clearConnectionDiagnosticHistory();

    await greetLiveBridge(context);

    expect(threadState.attachmentDeferred("shots/big.png")).toBe(false);
    // A figure still on "loading" after a reconnect has two possible causes —
    // nothing released it, or nothing repainted — and this is what tells them
    // apart in a reader's report.
    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "attachments-released"))
      .toMatchObject([{ connection: "dev-e:attachments", conversations: 1, paths: 1 }]);
  });

  it("says nothing about a reconnect that had no pictures waiting", async () => {
    const { context } = await strandedDevice("dev-f");
    const reconnected = bridgeAnswering("dev-f", { api_version: "3.24.0" });
    expect(adoptDeviceSession(reconnected)).toBe(context);
    clearConnectionDiagnosticHistory();

    await greetLiveBridge(context);

    expect(connectionDiagnosticHistory().filter((entry) => entry.event === "attachments-released")).toEqual([]);
  });

  it("does not hold the app back on it: the greeting settles first", async () => {
    const { context } = await strandedDevice("dev-d");
    let releaseLedger;
    const reconnected = bridgeAnswering("dev-d", {});
    reconnected.call.mockImplementation(async (method) => {
      if (method === "session.hello") {
        return POST_OPERATIONS_GREETING;
      }
      return new Promise((resolve) => { releaseLedger = resolve; });
    });
    expect(adoptDeviceSession(reconnected)).toBe(context);

    // A ledger that never answers must not keep the machine from being usable.
    await greetLiveBridge(context);

    expect(context.apiVersion).toBe("3.24.0");
    expect(canAnswer(context)).toBe(true);
    releaseLedger?.({});
  });
});
