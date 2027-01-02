import { describe, expect, it, vi } from "vitest";
import { compare, parse, satisfies } from "../src/core/bridgeApi/semver.js";
import { ApiError, normalizeError, selectAdapter } from "../src/core/bridgeApi/index.js";
import * as v1 from "../src/core/bridgeApi/v1/index.js";

/** A supported bridge greeting: every feature it has, by name. */
const ALL_FEATURES = [
  "changes.subscriptions", "requests.priority", "errors.codes", "diffs.perFile",
  "tasks.attachments", "tasks.watching", "tasks.context", "conversations.settings",
  "tasks.asks", "tasks.dismiss_ask",
];

it("gates paged task reads, directory reads and file hints independently", () => {
  const flags = (capabilities) => v1.capabilitiesOf({ api_version: "3.35.0", capabilities });
  const capable = flags(["tasks.timelinePaged", "fs.treePaged", "changes.filesHints"]);
  expect(capable.tasks.timelinePaged).toBe(true);
  expect(capable.fs.treePaged).toBe(true);
  expect(capable.changes.filesHints).toBe(true);
  const legacy = flags([]);
  expect(legacy.tasks.timelinePaged).toBe(false);
  expect(legacy.fs.treePaged).toBe(false);
  expect(legacy.changes.filesHints).toBe(false);
});

const greetingV1 = (over = {}) => ({
  api_version: "3.24.0",
  capabilities: ALL_FEATURES,
  push_events: true,
  events: ["changes"],
  changes: {
    subscriptions: true,
    mode: "subscriptions",
    kinds: ["state", "thread", "git", "files"],
    batch_ms: { min: 1000, max: 600000 },
  },
  ...over,
});

it("recognizes inbox message facts only when advertised", () => {
  expect(v1.capabilitiesOf({ api_version: "3.56.0", capabilities: ["inbox.messageFacts"] }).inbox.messageFacts).toBe(true);
  expect(v1.capabilitiesOf(null).inbox.messageFacts).toBe(false);
});

describe("semver", () => {
  it("parses a full version", () => {
    expect(parse("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: "" });
  });

  it("fills the parts a short version omits", () => {
    expect(parse("2")).toEqual({ major: 2, minor: 0, patch: 0, prerelease: "" });
    expect(parse("1.4")).toEqual({ major: 1, minor: 4, patch: 0, prerelease: "" });
  });

  it("keeps a prerelease tag aside and drops build metadata", () => {
    expect(parse("1.2.3-rc.1+abc")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: "rc.1" });
  });

  it("returns null for what is not a version", () => {
    expect(parse("")).toBe(null);
    expect(parse("v-one")).toBe(null);
    expect(parse(null)).toBe(null);
    expect(parse({ major: 1 })).toBe(null);
  });

  it("orders by major, then minor, then patch", () => {
    expect(compare("1.0.0", "1.0.0")).toBe(0);
    expect(compare("1.0.0", "1.1.0")).toBe(-1);
    expect(compare("2.0.0", "1.9.9")).toBe(1);
    expect(compare("1.0.1", "1.0.0")).toBe(1);
  });

  it("sorts a prerelease below its release", () => {
    expect(compare("1.1.0-rc.1", "1.1.0")).toBe(-1);
    expect(compare("1.1.0", "1.1.0-rc.1")).toBe(1);
  });

  it("satisfies a two-comparator range", () => {
    const range = ">=1.0.0 <2.0.0";
    expect(satisfies("1.0.0", range)).toBe(true);
    expect(satisfies("1.1.0", range)).toBe(true);
    expect(satisfies("1.99.7", range)).toBe(true);
    expect(satisfies("2.0.0", range)).toBe(false);
    expect(satisfies("0.0.0", range)).toBe(false);
  });

  it("understands the other comparators, a bare version, and *", () => {
    expect(satisfies("1.2.3", "*")).toBe(true);
    expect(satisfies("1.2.3", "1.2.3")).toBe(true);
    expect(satisfies("1.2.4", "=1.2.3")).toBe(false);
    expect(satisfies("1.2.3", "<=1.2.3 >1.0.0")).toBe(true);
  });

  it("is false, never a throw, for junk on either side", () => {
    expect(satisfies("nope", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfies("1.0.0", "")).toBe(false);
    expect(satisfies("1.0.0", ">=banana")).toBe(false);
  });
});

describe("adapter selection", () => {
  it("enables lean activity only by its capability name", () => {
    for (const capabilities of [[], ["threads.leanActivity"], ["thread.page"]]) {
      const flags = v1.capabilitiesOf({ api_version: "3.24.0", capabilities });
      expect(flags.threads.leanActivity).toBe(capabilities.includes("threads.leanActivity"));
    }
  });

  it("only enables conversation reset when the bridge advertises its named capability", () => {
    const capabilities = (named) => selectAdapter(greetingV1({ capabilities: named })).create(vi.fn()).capabilities;
    expect(capabilities(["conversation.reset"]).conversations.reset).toBe(true);
    expect(capabilities(["conversations.settings"]).conversations.reset).toBe(false);
  });

  it("a supported bridge greeting enables each capability it names", () => {
    const selected = selectAdapter(greetingV1({
      api_version: "3.52.0", capabilities: [...ALL_FEATURES, "threads.dismissFailed"],
    }));
    expect(selected.major).toBe(3);
    expect(selected.create(vi.fn()).capabilities).toEqual({
      writes: { epoch: false, ackConfirmMethods: [] },
      connections: { setup: false },
      // The kinds come through as the greeting states them: a caller asks
      // whether this bridge carries the one it is about to name, because every
      // kind in one subscribe shares that call's fate.
      changes: { subscriptions: true, filesHints: false, kinds: ["state", "thread", "git", "files"], projectSources: false },
      git: { projectSources: false, showPaths: false },
      term: { projectSources: false },
      fs: { treePaged: false, projectSources: false, projectSourcePath: false, uploads: false, largeUploads: false, createDirectory: false, createFile: false },
      requests: { priority: true },
      models: { dynamicCatalog: false },
      rtc: { clientLanCache: false },
      errors: { codes: true },
      diffs: { perFile: true },
      bodies: { pages: false, mediaRawPages: false },
      sync: { device: false, projectTasks: false, task: false },
      reviews: { snapshotRetired: false, reject: false, author: false, verdictDelivery: false, retryDelivery: false, commits: false, commit: false, since: false, anchorCommit: false, forTask: false, taskChoices: false, linkedTaskChoices: false, get: false, snapshot: false, diff: false, complete: false, act: false, comments: false,
      pullRequests: false, open: false, push: false, update: false, merge: false, close: false, reopen: false, refresh: false },
      tasks: { commentReads: false, asks: true, timelinePaged: false, detailV2: false, attachments: true, watching: true, context: true, doneSinceLeft: false, commentUserNotifies: false, listPaged: false, listSummaries: false, filterChoices: false, counts: false, lookup: false, file: false, listWatched: false, listAttention: false, listLinkedWorkspace: false, listTracked: false, listReviewMode: false, listOrder: false, listReadiness: false, listExcludeAssignee: false, bodyPrecondition: false, waitingOn: false, waitingOnReviewApproval: false, subtasks: false, secretAttachments: false, listSubtasks: false, assignProjectAgent: false },
      compaction: { harnessThresholds: false, harnessDefault: false },
      secrets: { attachments: false, sealedUpload: false, metadataEvents: false, environmentScope: false, management: false },
      conversations: { settings: true, reset: false },
      github: { repos: false },
      icons: { v1: false },
      spaces: { v1: false },
      inbox: { messageFacts: false, pin: false },
      messages: { context: false },
      threads: { postOperations: false, attachmentChunks: false, leanActivity: false, dismissFailed: true, userMessages: false, replies: false },
      branches: { finishDelete: false },
      push: { registerKey: false, revokeKey: false },
      agents: { createdBy: false, projectWorkers: false, projectWorkerSurfaces: false, rename: false },
      alerts: { v1: false, snooze: false },
      projects: { updateSource: false, syncBase: false, syncBasePath: false },
      environments: { list: false, createProject: false, projectOnly: false, create: false, addedSources: false, archive: false, projectRename: false, environmentRename: false, secrets: false, deleteEnvironment: false, deleteProject: false, deletePreview: false },
      workspaces: { measureSizes: false, setLocked: false, setAutoSuspend: false, suspends: false },
      webhooks: { v1: false },
      rift: { install: false },
    });
  });

  // A greeting's kind list rides through whole, whatever is on it. The list
  // has already grown twice — `terminals` from main, `tasks` with the tracker
  // — so nothing reads its length or its order, and a caller asks it whether
  // the one kind it is about to subscribe to is there.
  //
  // Whether the version a bridge reports is one this build serves at all is
  // not asserted here: that is a question about the shared contract fixture,
  // and naming a version in this file would be a copy of the bridge's own
  // constant. apiContract.test.js reads `versions.json` and asks it there.
  it("carries a greeting's kinds through, however many there are", () => {
    const selected = selectAdapter(greetingV1({
      changes: { subscriptions: true, kinds: ["state", "thread", "git", "files", "terminals", "tasks"] },
    }));
    expect(selected.create(vi.fn()).capabilities.changes.kinds).toContain("tasks");
  });

  it("a 4.x bridge against this SPA: the app is the one to update", () => {
    expect(selectAdapter({ api_version: "4.0.0" })).toEqual({ unsupported: "app", version: "4.0.0" });
  });

  // A 1.x bridge still names tasks the old way, on every verb and feature name
  // (#190). It is not a degraded client; it is a gate.
  it("a 1.x bridge against this SPA: the bridge is the one to update", () => {
    for (const version of ["1.30.0", "1.2.0", "1.0.0"]) {
      expect(selectAdapter(greetingV1({ api_version: version }))).toEqual({ unsupported: "bridge", version });
    }
  });


});

describe("named capabilities", () => {
  it("gates each durable sync scope by its exact advertised name", () => {
    const flags = (capabilities) => v1.capabilitiesOf({ api_version: "3.33.0", capabilities }).sync;
    expect(flags(["sync.projectTasks", "sync.task"])).toEqual({ device: false, projectTasks: true, task: true });
    expect(flags(["sync.device"])).toEqual({ device: true, projectTasks: false, task: false });
    expect(flags(["sync.head", "sync.snapshot", "sync.changes"])).toEqual({ device: false, projectTasks: false, task: false });
  });

  it("gates attachment chunks and raw media pages by their announced names", () => {
    const offered = selectAdapter({ api_version: "3.24.0", capabilities: ["thread.attachmentChunks", "fs.mediaRawPages"] })
      .create(async () => ({})).capabilities;
    expect(offered.threads.attachmentChunks).toBe(true);
    expect(offered.bodies.mediaRawPages).toBe(true);
    const older = selectAdapter({ api_version: "3.24.0", capabilities: ["bodies.pages"] })
      .create(async () => ({})).capabilities;
    expect(older.threads.attachmentChunks).toBe(false);
    expect(older.bodies.mediaRawPages).toBe(false);
  });
  const features = [
    "changes.subscriptions", "requests.priority", "errors.codes", "diffs.perFile",
    "tasks.attachments", "tasks.watching", "tasks.context", "conversations.settings",
    "messages.context", "threads.postOperations",
  ];
  const flags = (greeting) => {
    const capabilities = selectAdapter(greeting).create(async () => ({})).capabilities;
    return features.filter((name) => {
      const [group, feature] = name.split(".");
      return capabilities[group][feature];
    });
  };
  const namedGreeting = (capabilities) => ({
    api_version: "3.24.0", capabilities,
    // Old fields cannot override the list, in either direction.
    changes: { subscriptions: true, kinds: ["tasks"] },
    requests: { priority: true }, errors: { codes: true },
    tasks: { attachments: true, watching: true },
  });

  it("rejects non-string API versions before accepting legacy flags or names", () => {
    const malformedVersions = [2, ["2.0.0"], true, {}, { toString: () => "2.0.0" }];
    for (const api_version of malformedVersions) {
      for (const capabilities of [undefined, features]) {
        const greeting = { ...namedGreeting(capabilities), api_version };
        if (capabilities === undefined) delete greeting.capabilities;
        const selected = selectAdapter(greeting);
        expect(selected.version).toBe("0.0.0");
        expect(selected.unsupported).toBe("bridge");
        expect(v1.capabilitiesOf(greeting)).toEqual(v1.capabilitiesOf(null));
      }
    }
  });

  it.each(features)("switches %s on and off independently", (feature) => {
    expect(flags(namedGreeting([feature]))).toEqual([feature]);
    expect(flags(namedGreeting(features.filter((name) => name !== feature))))
      .toEqual(features.filter((name) => name !== feature));
  });

  it("uses names even when legacy booleans deny a feature", () => {
    expect(flags({
      ...namedGreeting(features),
      changes: { subscriptions: false }, requests: { priority: false },
      errors: { codes: false }, tasks: { attachments: false, watching: false, context: false, doneSinceLeft: false, commentUserNotifies: false, listPaged: false, bodyPrecondition: false, waitingOn: false, assignProjectAgent: false },
    })).toEqual(features);
  });

  it("ignores unknown names and malformed list members", () => {
    expect(flags(namedGreeting(["future.feature", null, 10, {}, "tasks.attachments"])))
      .toEqual(["tasks.attachments"]);
  });

  it("claims nothing off an absent, empty or malformed list, whatever the old fields say", () => {
    for (const version of ["3.24.0", "3.24.1", "3.99.0"]) {
      for (const capabilities of [undefined, [], null, {}, "tasks.attachments"]) {
        const greeting = { ...namedGreeting(capabilities), api_version: version };
        if (capabilities === undefined) delete greeting.capabilities;
        expect(flags(greeting)).toEqual([]);
      }
    }
  });

  it("keeps kind metadata and push events separate from feature flags", () => {
    const greeting = { ...namedGreeting(["changes.subscriptions"]), events: ["changes", "future.event"] };
    const adapter = selectAdapter(greeting).create(async () => ({}));
    expect(adapter.capabilities.changes.kinds).toEqual(["tasks"]);
    expect(adapter.events).toEqual(greeting.events);
    expect(v1.capabilitiesOf(namedGreeting([])).changes.kinds).toEqual([]);
  });
});

describe("the adapter", () => {
  // The complete set of existing request shapes widened by #358. Keep the
  // legacy fields explicit: revision addresses already selected an agent.
  const generationRequests = [
    ["thread.attach", { entity_id: "entity", filename: "paste.png", content_b64: "aW1hZ2U=" }, { agent_id: "agent", thread_id: "generation" }],
    ["thread.attachment", { entity_id: "entity", path: "paste.png", offset: 0, length: 1024 }, { agent_id: "agent", conversation_id: "conversation", thread_id: "generation" }],
    ["thread.revision", { entity_id: "entity", revision_id: "revision", agent_id: "non-primary-agent", conversation_id: "conversation" }, { thread_id: "generation" }],
    ["thread.page", { entity_id: "entity", agent_id: "agent", after_sequence: 12, limit: 50 }, { thread_id: "generation" }],
    ["thread.activity", { entity_id: "entity", agent_id: "agent", from_sequence: 1, through_sequence: 12, limit: 200 }, { thread_id: "generation" }],
    ["thread.post", { entity_id: "entity", agent_id: "agent", conversation_id: "conversation", body: "Hello", attachments: [], choice_revision: 2, operation_id: "operation" }, { thread_id: "generation" }],
    ["agent.start", { id: "entity", agent_id: "agent" }, { thread_id: "generation" }],
    ["agent.interrupt", { entity_id: "entity", agent_id: "agent", conversation_id: "conversation" }, { thread_id: "generation" }],
    ["agent.choose", { entity_id: "entity", agent_id: "agent", model: "model", effort: "high", expected_choice_revision: 2 }, { thread_id: "generation" }],
    ["entity.seen", { entity_id: "entity", agent_id: "agent", read_from_sequence: 1, read_through_sequence: 12 }, { thread_id: "generation" }],
    ["conversation.settings", { entity_id: "entity", agent_id: "agent", max_context_tokens: 100000 }, { thread_id: "generation" }],
    ["conversation.watch", { entity_id: "entity", agent_id: "agent" }, { thread_id: "generation" }],
    ["conversation.unwatch", { entity_id: "entity", agent_id: "agent" }, { thread_id: "generation" }],
  ];

  it.each(generationRequests)("a reset-capable greeting preserves generation-aware %s params", async (method, legacy, added) => {
    const call = vi.fn(async () => ({}));
    const adapter = selectAdapter(greetingV1({ api_version: "3.24.0", capabilities: ["conversation.reset"] })).create(call);
    const params = Object.freeze({ ...legacy, ...added });
    await adapter.call(method, params);
    expect(call).toHaveBeenCalledExactlyOnceWith(method, params);
    expect(call.mock.calls[0][1]).toBe(params);
  });

  it("preserves unrelated params and call arity", async () => {
    const call = vi.fn(async () => ({}));
    const adapter = selectAdapter(greetingV1({ api_version: "3.24.0" })).create(call);
    const params = { thread_id: "belongs-to-another-verb", agent_id: "agent" };
    await adapter.call("future.method", params);
    await adapter.call("thread.attach");
    expect(call.mock.calls).toEqual([["future.method", params], ["thread.attach"]]);
    expect(call.mock.calls[0][1]).toBe(params);
  });

  it("declares the coordinated 3.24 adapter range", () => {
    expect(v1.major).toBe(3);
    expect(v1.range).toBe(">=3.24.0 <4.0.0");
    expect(satisfies("3.23.99", v1.range)).toBe(false);
    expect(satisfies("3.24.0", v1.range)).toBe(true);
    expect(satisfies("3.99.0", v1.range)).toBe(true);
    expect(satisfies("4.0.0", v1.range)).toBe(false);
  });

  it("passes a call through and returns its result", async () => {
    const call = vi.fn(async () => ({ items: [] }));
    const adapter = v1.create(call, greetingV1());
    await expect(adapter.call("board.list", {})).resolves.toEqual({ items: [] });
    expect(call).toHaveBeenCalledWith("board.list", {});
  });

  it("names the events the greeting names, and none when it names none", () => {
    expect(v1.create(vi.fn(), greetingV1()).events).toEqual(["changes"]);
    // The legacy pair a push-only bridge was assumed to send went with 3.0.0.
    expect(v1.create(vi.fn(), { api_version: "3.24.0", push_events: true }).events).toEqual([]);
    expect(v1.create(vi.fn(), { api_version: "3.24.0" }).events).toEqual([]);
  });

  it("no longer lists the legacy board.changed / entity.changed pushes", () => {
    expect(v1.EVENT_TYPES).not.toContain("board.changed");
    expect(v1.EVENT_TYPES).not.toContain("entity.changed");
    expect(v1.EVENT_TYPES).toContain("changes");
  });

  it("turns a coded rejection into an ApiError carrying code, retryable and details", async () => {
    const rejection = Object.assign(new Error("queue is full"), {
      error_code: "busy",
      retryable: true,
      details: { depth: 256 },
    });
    const adapter = v1.create(vi.fn(async () => { throw rejection; }), greetingV1());
    const error = await adapter.call("board.list", {}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("busy");
    expect(error.retryable).toBe(true);
    expect(error.details).toEqual({ depth: 256 });
    expect(error.message).toBe("queue is full");
  });

  it("turns an uncoded string error into code unknown, message intact", async () => {
    const adapter = v1.create(vi.fn(async () => { throw new Error("task has no active implementation"); }), {
      api_version: "3.24.0",
    });
    const error = await adapter.call("task.diff", {}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("unknown");
    expect(error.retryable).toBe(false);
    expect(error.details).toEqual({});
    expect(error.message).toBe("task has no active implementation");
  });

  it("throws an ApiError when a raw refusal reply is resolved instead of thrown", async () => {
    const reply = {
      ok: false,
      error: "unknown method: changes.subscribe",
      error_code: "unknown_method",
      retryable: false,
      details: { method: "changes.subscribe" },
      unknown_future_field: 1,
    };
    const adapter = v1.create(vi.fn(async () => reply), greetingV1());
    const error = await adapter.call("changes.subscribe", {}).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe("unknown_method");
    expect(error.details).toEqual({ method: "changes.subscribe" });
  });

  it("leaves an ApiError it is handed alone and never double-wraps", () => {
    const already = new ApiError("not_found", "no such run", { details: { id: "run-7" } });
    expect(normalizeError(already)).toBe(already);
    expect(normalizeError("plain string")).toBeInstanceOf(ApiError);
    expect(normalizeError("plain string").code).toBe("unknown");
    expect(normalizeError(undefined).message).toBe("the call failed");
  });

  it("keeps a timed-out call's own flags reachable on the ApiError", async () => {
    const timedOut = Object.assign(new Error("board.list timed out"), { timedOut: true, uncertain: true });
    const adapter = v1.create(vi.fn(async () => { throw timedOut; }), greetingV1());
    const error = await adapter.call("board.list", {}).catch((e) => e);
    expect(error.timedOut).toBe(true);
    expect(error.uncertain).toBe(true);
    expect(error.cause).toBe(timedOut);
  });

  it("parses a result, ignoring fields it does not know", () => {
    expect(v1.parseResult("git.status", { unchanged: true, from_the_future: 9 })).toEqual({
      unchanged: true,
      from_the_future: 9,
    });
    expect(() => v1.parseResult("git.status", null)).toThrow();
    expect(() => v1.parseResult("git.status", [1, 2])).toThrow();
  });

  it("parses the events it knows and no-ops on the ones it does not", () => {
    const changes = { type: "changes", subscription_id: "s-focus", items: [{ entity_id: "run-7" }] };
    expect(v1.parseEvent(changes)).toEqual(changes);
    expect(v1.parseEvent({ type: "board.changed" })).toBe(null);
    expect(v1.parseEvent({ type: "entity.changed", id: "run-7" })).toBe(null);
    expect(v1.parseEvent({ type: "invented.later", payload: 1 })).toBe(null);
    expect(v1.parseEvent(null)).toBe(null);
    expect(v1.parseEvent({ id: "r1", ok: true })).toBe(null);
  });
});

describe("github.repos", () => {
  it("is on only when the greeting names the verb, never inferred from a minor", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["github.repos"] }).github.repos).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: [] }).github.repos).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).github.repos).toBe(false);
  });
});

describe("agents.createdBy", () => {
  it("is on only when the greeting names it, never inferred from a minor (#221)", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["agents.createdBy"] }).agents.createdBy).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: [] }).agents.createdBy).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).agents.createdBy).toBe(false);
  });
});

describe("project.update_source", () => {
  it("is on only when the greeting names the verb, never inferred from a minor (#228)", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["project.update_source"] }).projects.updateSource).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: [] }).projects.updateSource).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).projects.updateSource).toBe(false);
  });
});

describe("sources.syncBase", () => {
  it("is on only when the greeting names it, never inferred from a minor (#267)", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["sources.syncBase"] }).projects.syncBase).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: [] }).projects.syncBase).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).projects.syncBase).toBe(false);
  });
});

describe("tasks.listPaged", () => {
  it("is on only when the greeting names it, never inferred from a minor (#85)", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["tasks.listPaged"] }).tasks.listPaged).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["tasks.list"] }).tasks.listPaged).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).tasks.listPaged).toBe(false);
  });
});

describe("bounded task read capabilities", () => {
  it("maps each query capability independently without version inference", () => {
    const names = ["counts", "lookup", "listWatched", "listAttention", "listLinkedWorkspace", "listTracked",
      "listReviewMode", "listOrder", "listReadiness", "listExcludeAssignee"];
    for (const enabled of names) {
      const tasks = v1.capabilitiesOf({ api_version: "3.27.0", capabilities: [`tasks.${enabled}`] }).tasks;
      expect(Object.fromEntries(names.map((name) => [name, tasks[name]]))).toEqual(
        Object.fromEntries(names.map((name) => [name, name === enabled])),
      );
      expect(tasks.listSummaries).toBe(false);
    }
    const tasks = v1.capabilitiesOf({ api_version: "3.99.0", capabilities: ["tasks.listSummaries"] }).tasks;
    expect(Object.fromEntries(names.map((name) => [name, tasks[name]]))).toEqual(Object.fromEntries(names.map((name) => [name, false])));
  });

  it("negotiates summaries independently of legacy paging and filter choices", () => {
    const tasks = (capabilities) => v1.capabilitiesOf({ api_version: "3.26.0", capabilities }).tasks;
    expect(tasks(["tasks.listPaged"])).toMatchObject({ listPaged: true, listSummaries: false, filterChoices: false });
    expect(tasks(["tasks.listSummaries"])).toMatchObject({ listPaged: false, listSummaries: true, filterChoices: false });
    expect(tasks(["tasks.filterChoices"])).toMatchObject({ listSummaries: false, filterChoices: true });
    expect(tasks([])).toMatchObject({ listSummaries: false, filterChoices: false });
  });
});

describe("bodies.pages", () => {
  it("is on only when the greeting names it, never inferred from a minor (#95)", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["bodies.pages"] }).bodies.pages).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.read", "git.diff"] }).bodies.pages).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).bodies.pages).toBe(false);
  });
});

describe("push.registerKey and push.revokeKey", () => {
  it("are each on only when the greeting names them (#200)", () => {
    const push = (capabilities) => v1.capabilitiesOf({ api_version: "3.24.0", capabilities }).push;
    expect(push(["push.registerKey", "push.revokeKey"])).toEqual({ registerKey: true, revokeKey: true });
    expect(push(["push.registerKey"])).toEqual({ registerKey: true, revokeKey: false });
    expect(push(["push.revokeKey"])).toEqual({ registerKey: false, revokeKey: true });
    expect(push(["push"])).toEqual({ registerKey: false, revokeKey: false });
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).push).toEqual({ registerKey: false, revokeKey: false });
  });
});

describe("workspace.measure_sizes", () => {
  it("is on only when the greeting names the verb, never inferred from a minor (#273)", () => {
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["workspace.measure_sizes"] }).workspaces.measureSizes).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: [] }).workspaces.measureSizes).toBe(false);
    expect(v1.capabilitiesOf({ api_version: "3.24.0" }).workspaces.measureSizes).toBe(false);
  });
});

// Body preconditions are a named feature, independent of the update verb.
it("gates task body preconditions by capability name", () => {
  expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["tasks.bodyPrecondition"] }).tasks.bodyPrecondition).toBe(true);
  const previous = v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["tasks.update", "fs.projectSources"] });
  expect(previous.tasks.bodyPrecondition).toBe(false);
  expect(previous.fs.projectSources).toBe(true);
});

it("gates project source paths by capability name", () => {
  expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.projectSources", "fs.projectSourcePath"] }).fs.projectSourcePath).toBe(true);
  expect(v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["fs.projectSources"] }).fs.projectSourcePath).toBe(false);
});

// Wire 3.21.0 (#529): project source Git scopes and source-qualified change
// subscriptions are named features of their own, independent of fs.
it("gates project source Git and change subscriptions by capability name", () => {
  const current = v1.capabilitiesOf({
    api_version: "3.24.0",
    capabilities: ["changes.subscriptions", "git.projectSources", "changes.projectSources"],
  });
  expect(current.git.projectSources).toBe(true);
  expect(current.changes.projectSources).toBe(true);
  const previous = v1.capabilitiesOf({ api_version: "3.24.0", capabilities: ["changes.subscriptions", "fs.projectSources"] });
  expect(previous.git.projectSources).toBe(false);
  expect(previous.changes.projectSources).toBe(false);
  expect(previous.fs.projectSources).toBe(true);
});

it("gates project source terminals only by their capability name", () => {
  for (const capabilities of [
    [],
    ["term.projectSources"],
    ["git.projectSources", "fs.projectSources", "changes.projectSources"],
    ["term.create", "term.list", "term.attach", "term.close"],
  ]) {
    const flags = selectAdapter({ api_version: "3.24.0", capabilities }).create(vi.fn()).capabilities;
    expect(flags.term.projectSources).toBe(capabilities.includes("term.projectSources"));
    if (capabilities.includes("term.projectSources")) {
      expect(flags.git.projectSources).toBe(false);
      expect(flags.fs.projectSources).toBe(false);
      expect(flags.changes.projectSources).toBe(false);
    }
  }
});

it("keeps terminal source scopes disabled without a compatible named greeting", () => {
  for (const greeting of [
    null,
    {},
    { api_version: "3.24.0" },
    { api_version: "3.24.0", capabilities: "term.projectSources" },
    { api_version: "3.24.0", capabilities: [] },
    { api_version: "4.0.0", capabilities: ["term.projectSources"] },
    { api_version: 3, capabilities: ["term.projectSources"] },
  ]) {
    expect(v1.capabilitiesOf(greeting).term.projectSources).toBe(false);
  }
});


it("negotiates commit path filtering independently of project source support", () => {
  const current = v1.capabilitiesOf({ api_version: "3.28.0", capabilities: ["git.showPaths"] });
  expect(current.git.showPaths).toBe(true);
  expect(current.git.projectSources).toBe(false);
  expect(v1.capabilitiesOf({ api_version: "3.28.0", capabilities: ["git.projectSources"] }).git.showPaths).toBe(false);
});

it("enables snapshot retirement only by the named capability", () => {
  const caps = (capabilities) => v1.capabilitiesOf({ api_version: "3.31.0", capabilities }).reviews;
  expect(caps(["tasks.review.snapshotRetired"]).snapshotRetired).toBe(true);
  expect(caps(["tasks.review.snapshot"]).snapshotRetired).toBe(false);
  expect(caps([]).snapshotRetired).toBe(false);
});

it("requires both API 3.90 or later and the named setup capability", () => {
  const supports = (capabilities, api_version = "3.90.0") => v1.capabilitiesOf({ api_version, capabilities }).connections.setup;
  expect(supports(["connections.setup"], "3.89.0")).toBe(false);
  expect(supports(["connections.setup"], "3.99.0")).toBe(true);
  expect(supports(["connections.setup"])).toBe(true);
  expect(supports(["connections.list"])).toBe(false);
  expect(supports([])).toBe(false);
});

it("offers Rename only with the 3.94 agent.rename capability", () => {
  const supports = (api_version, capabilities) => v1.capabilitiesOf({ api_version, capabilities }).agents.rename;
  expect(supports("3.93.0", ["agent.rename"])).toBe(false);
  expect(supports("3.94.0", [])).toBe(false);
  expect(supports("3.94.0", ["agent.rename"])).toBe(true);
});

it("requires both 3.92 and inbox.pin", () => {
  const pins = (api_version, capabilities) => v1.capabilitiesOf({ api_version, capabilities }).inbox.pin;
  expect(pins("3.91.0", ["inbox.pin"])).toBe(false);
  expect(pins("3.92.0", [])).toBe(false);
  expect(pins("3.92.0", ["inbox.pin"])).toBe(true);
});

it("requires icon reads, saves and invalidation before offering the editor", () => {
  const capabilities = ["icons.v1", "icon.list", "icon.read", "icon.set"];
  const events = ["icons.changed"];
  const supports = (over = {}) => v1.capabilitiesOf(greetingV1({ api_version: "3.95.0", capabilities, events, ...over })).icons.v1;
  expect(supports({ api_version: "3.94.0" })).toBe(false);
  expect(supports()).toBe(true);
  expect(supports({ events: [] })).toBe(false);
  for (const omitted of capabilities) {
    expect(supports({ capabilities: capabilities.filter((name) => name !== omitted) })).toBe(false);
  }
  expect(v1.parseEvent({ type: "icons.changed" })).toEqual({ type: "icons.changed" });
});
