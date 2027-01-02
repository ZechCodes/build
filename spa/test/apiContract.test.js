// The SPA half of the contract: the same fixtures/api/v1/ the bridge's
// api_contract.rs test reads. One fixture, two consumers — fixtures hold shapes and advertised names to the bridge and the client.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compare, parse, satisfies } from "../src/core/bridgeApi/semver.js";
import { SPA_API_RANGE } from "../src/core/bridgeApi/index.js";
import * as v1 from "../src/core/bridgeApi/v1/index.js";

const fixtureDirectory = fileURLToPath(new URL("../../fixtures/api/v1/", import.meta.url));
const versionsPath = fileURLToPath(new URL("../../fixtures/api/versions.json", import.meta.url));
const apiDirectory = fileURLToPath(new URL("../../fixtures/api/", import.meta.url));
const bridgeApiSourcePath = fileURLToPath(new URL("../../bridge/src/api/mod.rs", import.meta.url));

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const versions = readJson(versionsPath);

const fixtureNames = readdirSync(fixtureDirectory)
  .filter((name) => name.endsWith(".json"))
  .sort();
const fixtures = fixtureNames.map((name) => ({ name, body: readJson(fixtureDirectory + name) }));
const methodFixtures = fixtures.filter(({ body }) => typeof body.method === "string");

// The events fixture is the one file in the directory that names no method:
// one example per push the bridge sends on a session.
const eventExamples = fixtures
  .filter(({ body }) => Array.isArray(body.events))
  .flatMap(({ name, body }) => body.events.map((event, index) => ({ where: `${name}[${index}]`, event })));

describe("the v1 adapter against fixtures/api/v1", () => {
  it("recognizes a dynamic catalog only when the device advertises it", () => {
    const hello = readJson(fixtureDirectory + "session.hello.json").result;
    const { dynamic_catalog: dynamic, result } = readJson(fixtureDirectory + "models.list.json");
    expect(dynamic.params).toEqual({ include_dynamic: true });
    expect(dynamic.since).toBe("3.82.0");
    expect(dynamic.advertised).toBe(false);
    expect(v1.capabilitiesOf(hello).models.dynamicCatalog).toBe(false);
    expect(v1.capabilitiesOf({ ...hello, capabilities: [...hello.capabilities, dynamic.capability] }).models.dynamicCatalog).toBe(true);
    expect(v1.capabilitiesOf({ api_version: "3.81.0", capabilities: hello.capabilities }).models.dynamicCatalog).toBe(false);
    expect(v1.parseResult("models.list", result)).not.toHaveProperty("dynamic_harnesses");
    const expanded = { ...result, dynamic_harnesses: dynamic.dynamic_harnesses };
    expect(v1.parseResult("models.list", expanded)).toEqual(expanded);
    expect(expanded.dynamic_harnesses[0].providers[0].models[0].id).toBe("mock/org/mock:model");
  });

  it("preserves the explicit dynamic catalog overflow on an opted-in read", () => {
    const { dynamic_catalog: dynamic, result } = readJson(fixtureDirectory + "models.list.json");
    expect(dynamic.max_offer_bytes).toBe(512 * 1024);
    const overflow = { ...result, dynamic_harnesses: [dynamic.oversized_offer] };
    expect(v1.parseResult("models.list", overflow).dynamic_harnesses).toEqual([
      { id: "pi_rpc", label: "Pi", discovery: { state: "error", code: "catalog_too_large" }, providers: [] },
    ]);
  });

  it("offers snooze only with alerts and both operations", () => {
    const greeting = readJson(fixtureDirectory + "session.hello.json").result;
    expect(v1.capabilitiesOf(greeting).alerts).toEqual({ v1: true, snooze: true });
    for (const missing of ["alerts.v1", "alerts.snooze", "alerts.unsnooze"]) {
      const capabilities = greeting.capabilities.filter((name) => name !== missing);
      expect(v1.capabilitiesOf({ ...greeting, capabilities }).alerts.snooze).toBe(false);
    }
  });

  it("requires both operations before offering workspace suspension to a newer client", () => {
    const greeting = readJson(fixtureDirectory + "session.hello.json").result;
    const verbs = ["workspace.suspend", "workspace.resume"];
    expect(v1.capabilitiesOf(greeting).workspaces.suspends).toBe(true);
    expect(v1.capabilitiesOf(greeting).workspaces.setAutoSuspend).toBe(true);
    const previousCapabilities = greeting.capabilities.filter(verb => verb !== "workspace.set_auto_suspend");
    expect(v1.capabilitiesOf({ ...greeting, capabilities: previousCapabilities }).workspaces.setAutoSuspend).toBe(false);
    for (const omitted of verbs) {
      const capabilities = greeting.capabilities.filter((verb) => verb !== omitted);
      expect(v1.capabilitiesOf({ ...greeting, capabilities }).workspaces.suspends).toBe(false);
    }
    const archived = readJson(fixtureDirectory + "workspace.list.json").examples.find(({ result }) =>
      result.workspaces?.some(workspace => workspace.status === "suspended"));
    const row = v1.parseResult("workspace.list", archived.result).workspaces[0];
    expect(row).toMatchObject({ status: "suspended", workspace_id: "ws-3f2a91c4", entity_id: "run-8c41d2f0" });
  });

  it("retains device roster and pooled directory session facts in the current wire release", () => {
    expect(versions.current).toBe("3.97.0");
    const snapshot = methodFixtures.find(({ body }) => body.method === "sync.snapshot").body;
    const example = snapshot.examples.find((entry) => entry.since === "3.34.0");
    expect(example.params.scope).toEqual({ kind: "device" });
    const records = example.result.records;
    expect(records.filter((record) => record.kind === "agent").every((record) => !Object.hasOwn(record.row, "project_role"))).toBe(true);
    expect(records.find((record) => record.kind === "identity").row).toMatchObject({ agent_id: "agent-2", project_role: "coordinator" });
    expect(records.find((record) => record.kind === "owner_session").row).toMatchObject({
      owner_id: "owner-1", pinned_agent_id: "agent-2", session_started_ms: 1800000000000, last_activity_ms: 1800000060000,
    });
    expect(records.find((record) => record.kind === "project_session").row).toMatchObject({
      project_id: "proj-1", session_started_ms: 1800000000000, last_activity_ms: 1800000060000,
    });
    expect(v1.parseResult("sync.snapshot", example.result)).toEqual(example.result);
  });

  it("advertises management in 3.49 after registering the verbs in 3.48", () => {
    const greeting = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    expect(greeting.result.capabilities).toContain("secrets.management");
    expect(greeting.result.api_version).toBe(versions.current);
    expect(greeting.secret_management).toEqual({ since: "3.49.0", capabilities: ["secrets.management"] });
    for (const method of ["secrets.inventory", "secrets.edit"]) {
      expect(greeting.result.capabilities).toContain(method);
      expect(greeting.result.ack_confirm_methods).not.toContain(method);
      expect(methodFixtures.find(({ body }) => body.method === method)?.body.since).toBe("3.48.0");
    }
    expect(v1.capabilitiesOf(greeting.result).secrets.management).toBe(true);
  });

  it("advertises the immediate failed-message dismissal write in 3.52", () => {
    const hello = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    const greeting = hello.result;
    expect(hello.failed_message_dismissal).toEqual({ since: "3.52.0", capabilities: ["threads.dismissFailed"] });
    expect(methodFixtures.find(({ body }) => body.method === "thread.dismiss_failed").body.since).toBe("3.52.0");
    expect(greeting.capabilities).toContain("thread.dismiss_failed");
    expect(greeting.ack_confirm_methods).not.toContain("thread.dismiss_failed");
    expect(v1.capabilitiesOf(greeting).threads.dismissFailed).toBe(true);
    expect(v1.capabilitiesOf({ ...greeting, capabilities: [] }).threads.dismissFailed).toBe(false);
  });

  it("retains 3.50 stall capabilities and adds task asks in 3.51", () => {
    const greeting = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    expect(greeting.task_stalls).toEqual({ since: "3.50.0", capabilities: ["tasks.stalled", "project.set_task_stall_thresholds"] });
    expect(greeting.task_asks).toEqual({ since: "3.51.0", capabilities: ["tasks.asks"] });
    expect(greeting.result.capabilities).toEqual(expect.arrayContaining([...greeting.task_stalls.capabilities, "tasks.asks", "tasks.dismiss_ask"]));
    expect(methodFixtures.find(({ body }) => body.method === "tasks.dismiss_ask").body.since).toBe("3.51.0");
    expect(v1.capabilitiesOf(greeting.result).tasks.asks).toBe(true);
  });

  it("announces terminal WebSocket implementation support independently of the wire minor", () => {
    const greeting = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    expect(greeting.terminal_websocket).toEqual({ since: "3.42.0", capabilities: ["term.websocket"] });
    expect(v1.supportsTerminalWebSocket(greeting.result)).toBe(true);
    const { api_version } = greeting.result;
    expect(v1.supportsTerminalWebSocket({ api_version, capabilities: [] })).toBe(false);
    expect(v1.supportsTerminalWebSocket({ api_version: "4.0.0", capabilities: ["term.websocket"] })).toBe(false);
  });

  it("announces terminal source selectors independently of Git and Files", () => {
    const greeting = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    expect(greeting.result.capabilities).toContain("term.projectSources");
    expect(v1.capabilitiesOf(greeting.result).term.projectSources).toBe(true);
    for (const method of ["term.create", "term.list", "term.attach", "term.close"]) {
      const fixture = methodFixtures.find(({ body }) => body.method === method)?.body;
      expect(fixture.project_sources).toMatchObject({
        since: "3.21.0", capability: "term.projectSources",
        params: ["project_id", "source_id", "source_path"], plain_folder: "supported",
        refused_with: { moved: "conflict", foreign_terminal: "not_found" },
      });
      expect(fixture.params.source_id).toBeUndefined();
      expect(fixture.examples[0].params.source_id).toBe("source-2");
    }
  });

  it("announces PR mutations and their shared feature while retaining Snapshot verbs", () => {
    const greeting = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    expect(greeting.result.api_version).toBe(versions.current);
    expect(greeting.result.capabilities).toContain("unread.watchScoped");
    expect(greeting.result.capabilities).toContain("tasks.review.pullRequests");
    expect(greeting.result.capabilities).not.toContain("tasks.pullRequests");
    for (const verb of ["open", "push", "update", "merge", "close", "reopen", "refresh"]) {
      const method = `tasks.review.${verb}`;
      expect(greeting.result.capabilities).toContain(method);
      const fixture = methodFixtures.find(({ body }) => body.method === method)?.body;
      expect(fixture?.since, method).toBe("3.15.0");
    }
    for (const verb of ["snapshot", "get", "diff", "act", "complete"]) {
      expect(greeting.result.capabilities).toContain(`tasks.review.${verb}`);
    }
  });

  it("gates every PR verb independently of its shared feature and Snapshot verbs", () => {
    const greeting = methodFixtures.find(({ body }) => body.method === "session.hello").body.result;
    expect(v1.capabilitiesOf(greeting).reviews.pullRequests).toBe(true);
    for (const verb of ["open", "push", "update", "merge", "close", "reopen", "refresh"]) {
      expect(v1.capabilitiesOf(greeting).reviews[verb], verb).toBe(true);
      const isolated = { api_version: "3.24.0", capabilities: [`tasks.review.${verb}`] };
      expect(v1.capabilitiesOf(isolated).reviews[verb], verb).toBe(true);
      expect(v1.capabilitiesOf(isolated).reviews.pullRequests).toBe(false);
      expect(v1.capabilitiesOf(isolated).reviews.act).toBe(false);
    }
    const independentlyOffered = { api_version: "3.24.0", capabilities: ["tasks.review.get", "tasks.review.act"] };
    expect(v1.capabilitiesOf(independentlyOffered).reviews).toMatchObject({ get: true, act: true, pullRequests: false, open: false });
    const incorrect = { api_version: "3.24.0", capabilities: ["tasks.pullRequests"] };
    expect(v1.capabilitiesOf(incorrect).reviews.pullRequests).toBe(false);
  });

  it("keeps PR summaries additive on task, feed and workspace reads", () => {
    const summaryOf = {
      "tasks.get": ({ task }) => task?.review_summary,
      "tasks.list": ({ tasks }) => tasks?.[0]?.review_summary,
      "board.list": ({ items }) => items?.[0]?.review_summary,
      "workspace.get": ({ active_review }) => active_review,
      "workspace.list": ({ workspaces }) => workspaces?.[0]?.active_review,
    };
    for (const [method, summary] of Object.entries(summaryOf)) {
      const fixture = methodFixtures.find(({ body }) => body.method === method).body;
      expect(summary(fixture.result), method).toBeUndefined();
      const example = fixture.examples?.find(({ result }) => summary(result));
      expect(summary(example?.result || {}), method).toMatchObject({
        status: "open", latest_published_snapshot_id: "snapshot-1",
      });
      expect(v1.parseResult(method, example.result)).toEqual(example.result);
    }
  });

  it("preserves PR sync failures, partial integration and failed publication after merge", () => {
    const read = (verb) => methodFixtures.find(({ body }) => body.method === `tasks.review.${verb}`).body;
    expect(read("get").result.review).not.toHaveProperty("mode");
    const refresh = read("refresh");
    expect(refresh.examples[0].result.sync[1]).toMatchObject({ health: "unavailable", error: expect.any(String) });
    expect(refresh.examples[1].result.review.pull_request.status).toBe("closed");
    const push = read("push");
    expect(push.examples[0].result.sources.map(({ status }) => status)).toEqual(["published", "failed"]);
    expect(push.examples[1].params.sources[0]).toMatchObject({ force_with_lease: true, expected_received_head: expect.any(String) });
    const merge = read("merge");
    expect(merge.examples[0].result.review.actions.map(({ status }) => status)).toEqual(["succeeded", "failed"]);
    expect(merge.examples[0].result.review.actions[1].steps[1]).toEqual({
      kind: "push", branch: "main", remote: "origin", status: "pending",
    });
    expect(merge.examples[1].result.review.pull_request.status).toBe("merged");
    expect(merge.examples[1].result.merge_intents[0].state).toBe("failed");
  });

  it("keeps structured PR refusal details when normalizing wire errors", () => {
    for (const verb of ["open", "push", "update", "merge", "close", "reopen", "refresh"]) {
      const fixture = methodFixtures.find(({ body }) => body.method === `tasks.review.${verb}`).body;
      expect(fixture.refusals?.length, verb).toBeGreaterThan(0);
      for (const { reply } of fixture.refusals) {
        expect(fixture.errors).toContain(reply.error_code);
        const error = v1.normalizeError(reply);
        expect(error.code).toBe(reply.error_code);
        expect(error.retryable).toBe(reply.error_code === "busy");
        expect(error.details).toEqual(reply.details);
        expect(error.details).toMatchObject({ reason: expect.any(String), recovery: expect.any(String) });
      }
    }
  });

  it.each([
    ["open", {
      id: 405, ok: false,
      error: "dedicated review branch already exists for task: task-1",
      error_code: "conflict", retryable: false,
      details: {
        reason: "branch_collision", workspace_id: "workspace-1", directory_id: "dir-api",
        recovery: "Restore the selected workspace and source placement, then retry the same request_id to resume or read its published result.",
      },
    }],
    ["merge", {
      id: 405, ok: false,
      error: "A rebase of main is in progress in /sources/api.",
      error_code: "busy", retryable: true,
      details: {
        reason: "git_operation", task_id: "task-1", snapshot_id: "snapshot-1", directory_id: "dir-api",
        recovery: "Read tasks.review.get and retry the saved merge plan after resolving its reported failure.",
      },
    }],
    ["reopen", {
      id: 405, ok: false,
      error: "Only Closed unmerged PRs can reopen",
      error_code: "conflict", retryable: false,
      details: {
        reason: "conflict", task_id: "task-1", recovery: "Open a new PR after merge.",
      },
    }],
  ])("requires the production %s refusal and its recovery details", (verb, reply) => {
    const fixture = methodFixtures.find(({ body }) => body.method === `tasks.review.${verb}`).body;
    const refusal = fixture.refusals.find(({ reply: candidate }) => candidate.error === reply.error);
    expect(refusal?.reply).toEqual(reply);
    expect(v1.normalizeError(refusal.reply)).toMatchObject({
      code: reply.error_code, retryable: reply.retryable, details: reply.details,
    });
    if (verb === "reopen") {
      expect(refusal.review_status).toBe("merged");
      expect(refusal.params.expected_version).toBe(7);
    }
  });

  it("records Git mid-operation as a failed merge step while preserving partial results", () => {
    const fixture = methodFixtures.find(({ body }) => body.method === "tasks.review.merge").body;
    const result = fixture.examples.find(({ result: candidate }) =>
      candidate.review.actions[1]?.steps[0]?.error === "A rebase of main is in progress in /sources/ui.")?.result;
    expect(result?.review.pull_request.status).toBe("open");
    expect(result.review.actions[0].status).toBe("succeeded");
    expect(result.review.actions[1]).toMatchObject({
      directory_id: "dir-ui", status: "failed", steps: [
        { kind: "merge", status: "failed", branch: "main", error: expect.any(String) },
        { kind: "push", branch: "main", remote: "origin", status: "pending" },
      ],
    });
    expect(result.merge_intents[0].state).toBe("failed");
    expect(v1.parseResult("tasks.review.merge", result)).toEqual(result);
  });

  it("keeps review snapshots and Git actions independently gated", () => {
    for (const verb of ["snapshot", "get", "diff", "complete"]) {
      const fixture = methodFixtures.find(({ body }) => body.method === `tasks.review.${verb}`).body;
      expect(fixture.since).toBe("3.6.0");
    }
    const action = methodFixtures.find(({ body }) => body.method === "tasks.review.act").body;
    expect(action.since).toBe("3.8.0");
    expect(action.params.sources[0].merge.branch).toBe("main");
    const fixture = methodFixtures.find(({ body }) => body.method === "tasks.review.diff").body;
    expect(fixture.result.files_truncated).toBe(false);
    expect(fixture.examples.some(({ params }) => params.mode === "tree")).toBe(true);
    const { result } = fixture.examples.find(({ params }) => params.mode === "blob");
    expect(result.editable).toBe(false);
    expect(result.range.version).toMatch(/^[0-9a-f]{40}$/);
    expect(v1.ERROR_CODES).toContain("stale_version");
  });

  it("preserves the earlier task secret detail read release", () => {
    const hello = methodFixtures.find(({ body }) => body.method === "session.hello").body;
    const detail = methodFixtures.find(({ body }) => body.method === "tasks.secretDetail").body;
    expect(detail.since).toBe("3.45.0");
    expect(hello.result.capabilities).toContain("tasks.secretDetail");
    expect(detail.result.task.secrets[0]).toMatchObject({ scope: "project" });
    expect(detail.result.timeline.find((entry) => entry.type === "comment").secrets).toEqual([]);
  });

  it("advertises task secret attachments at their feature minor", () => {
    const hello = readJson(apiDirectory + "v1/session.hello.json");
    expect(hello.task_secret_attachments).toEqual({
      since: "3.46.0", capabilities: ["tasks.secretAttachments"],
    });
    expect(hello.result.capabilities).toContain("tasks.secretAttachments");
  });

  it("finds fixtures at all", () => {
    expect(methodFixtures.length).toBeGreaterThan(100);
  });

  it("declares a range that admits versions.json's current", () => {
    expect(satisfies(versions.current, v1.range)).toBe(true);
    expect(versions.supported_majors).toContain(v1.major);
  });

  /**
   * The gate, not the adapter.
   *
   * `SPA_API_RANGE` is what this build declares in `session.hello` and what
   * decides whether a bridge is served at all; `v1.range` is one adapter's own
   * claim. They are written separately, so the check above can pass while the
   * gate has drifted — and a bridge outside the gate is not a degraded client,
   * it is a dark one.
   *
   * Nothing on either side of the wire can see this by itself: the BRIDGE
   * decides the number and the CLIENT decides what the number costs. The shared
   * fixture is the one place both are visible, which is why the assertion lives
   * here and reads `versions.current` rather than naming a version — a copy of
   * the other side's constant would be worse than no test at all.
   *
   * This is what would have caught the tracker's 1.2.0 → 1.3.0 renumber if it
   * had gone the other way, on the side that knows the range, in a suite
   * instead of on a deploy.
   */
  it("gates on a range that admits versions.json's current too", () => {
    expect(satisfies(versions.current, SPA_API_RANGE)).toBe(true);
  });

  it("names each fixture after the method inside it", () => {
    for (const { name, body } of methodFixtures) {
      expect(`${body.method}.json`).toBe(name);
    }
  });

  it("parses every fixture's result without throwing", () => {
    for (const { name, body } of methodFixtures) {
      expect(body, `${name} has no result`).toHaveProperty("result");
      expect(() => v1.parseResult(body.method, body.result), name).not.toThrow();
    }
  });

  // A fixture's further examples (a paged `tasks.list`, #85) are results
  // like any other.
  it("parses every further example's result without throwing", () => {
    const examples = methodFixtures.flatMap(({ name, body }) =>
      (body.examples || []).map((example, index) => ({ where: `${name} examples[${index}]`, method: body.method, example })));
    expect(examples.length).toBeGreaterThan(0);
    for (const { where, method, example } of examples) {
      expect(example, where).toHaveProperty("params");
      expect(example, where).toHaveProperty("result");
      expect(() => v1.parseResult(method, example.result), where).not.toThrow();
    }
  });

  // The verb arrived under its own name at 2.0.0 (#190); its paging fields
  // keep the release they first shipped in, under the verb's old name.
  it("dates the tasks.list paging fields at 1.25.0 while keeping the renamed verb's arrival", () => {
    const listing = methodFixtures.find(({ body }) => body.method === "tasks.list").body;
    expect(listing.since).toBe("2.0.0");
    expect(listing.paging).toEqual({
      since: "1.25.0",
      params: ["limit", "cursor"],
      fields: ["next_cursor"],
    });
  });

  it("dates the body ranges at 1.26.0 on each body read, keeping each verb's own arrival (#95)", () => {
    const arrivals = { "fs.read": "1.0.0", "git.diff": "1.0.0", "git.show": "1.0.0", "git.changeset_diff": "1.4.0" };
    for (const [method, since] of Object.entries(arrivals)) {
      const fixture = methodFixtures.find(({ body }) => body.method === method).body;
      expect(fixture.since, method).toBe(since);
      expect(fixture.ranges, method).toEqual({ since: "1.26.0", params: ["range"], fields: ["range"] });
      expect(fixture.examples.some((example) => example.params.range), method).toBe(true);
    }
  });

  it("was introduced within this adapter's major or carried into it, no later than current", () => {
    // The adapter's floor is where it stops serving OLD bridges; a verb that
    // predates the floor is still one it speaks — one a 1.x minor added and
    // 2.0.0 kept is a 2.x verb. What must hold is that no verb is from a
    // major this adapter does not speak yet.
    for (const { name, body } of methodFixtures) {
      expect(Number(String(body.since).split(".")[0]), `${name} since ${body.since}`).toBeLessThanOrEqual(v1.major);
      expect(compare(body.since, versions.current), `${name} since ${body.since}`).toBeLessThanOrEqual(0);
    }
  });

  it("recognizes stale task secret references", () => {
    const { body: fixture } = methodFixtures.find(({ body }) => body.method === "tasks.update");
    expect(v1.ERROR_CODES).toContain("stale_secret_refs");
    expect(fixture.errors).toContain("stale_secret_refs");
  });

  it("refuses with codes the adapter knows", () => {
    for (const { name, body } of methodFixtures) {
      for (const code of body.errors || []) {
        expect(v1.ERROR_CODES, `${name} refuses with ${code}`).toContain(code);
      }
    }
  });

  it("parses every event example the fixtures carry", () => {
    // Never vacuous: the examples exist, and every one of them parses.
    expect(eventExamples.length).toBeGreaterThan(0);
    for (const { where, event } of eventExamples) {
      expect(v1.parseEvent(event), where).not.toBe(null);
    }
  });
});

// ------------------------------------------------------ when a verb arrived ---

// A new verb filed at the minor it shipped under, not the one it bumped to,
// passes the `since <= current` check above: `tasks.assign` went out saying
// 1.2.0 under a 1.3.0 wire. What catches it is the previous minor's verb list,
// generated from git once (`node scripts/api-verbs-manifest.mjs`) and checked
// in as fixtures/api/verbs-<minor>.json, so nothing here reads history.

const SEMVER = /^\d+\.\d+\.\d+$/;
const RUST_API_VERSION = /^pub const API_VERSION: &str = "([^"]*)";$/m;

/** The version a verb added anywhere in `version`'s release declares: 1.24.0
 *  for 1.24.x, because a patch changes nothing on the wire. */
function releaseOf(version) {
  const { major, minor } = parse(version);
  return `${major}.${minor}.0`;
}

/** Every version a fixture's `since` states, top-level or on a section inside
 *  it (`changes.subscribe`'s `refusal`). Timestamps and commits named `since`
 *  are result data, not versions, and do not match. */
function declaredSinces(value, into = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) declaredSinces(item, into);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "since" && typeof item === "string" && SEMVER.test(item)) into.add(item);
      else declaredSinces(item, into);
    }
  }
  return into;
}

/** (a) Every verb with a fixture now and none at the manifest's minor must say
 *  it arrived in the current release. */
function newVerbsFiledAtTheWrongMinor({ methodFixtures, manifest, current }) {
  // Legacy methods appear in the historical capability inventory, without a typed v1 entry.
  const before = new Set([...manifest.verbs, ...manifest.capabilities]);
  const release = releaseOf(current);
  return methodFixtures
    .filter(({ body }) => !before.has(body.method) && body.since !== release)
    .map(({ body }) => `${body.method} is new since ${manifest.api_version} but says since ${body.since}, not ${release}`);
}

/** (b) The number the bridge speaks, the number the fixtures call current, and
 *  the number the greeting fixture reports are one number. */
function versionDisagreements({ versions, hello, bridgeSource }) {
  const bridge = RUST_API_VERSION.exec(bridgeSource)?.[1];
  const problems = [];
  if (bridge === undefined) problems.push("bridge/src/api/mod.rs declares no `pub const API_VERSION: &str`");
  else if (bridge !== versions.current) problems.push(`the bridge's API_VERSION is ${bridge}, versions.json says ${versions.current}`);
  if (hello.result.api_version !== versions.current) {
    problems.push(`session.hello reports ${hello.result.api_version}, versions.json says ${versions.current}`);
  }
  return problems;
}

/** (c) A capability the greeting announces declares when it arrived: one with
 *  a fixture of its own carries the current release if the previous minor did
 *  not announce it and an older one if it did; one without (a feature, a
 *  legacy verb) that is new needs some fixture, or section of one, declaring
 *  the current release. */
function capabilitiesAtTheWrongMinor({ capabilities, fixtures, manifest, current }) {
  const release = releaseOf(current);
  const announcedBefore = new Set(manifest.capabilities);
  const byMethod = new Map(
    fixtures.filter(({ body }) => typeof body.method === "string").map(({ body }) => [body.method, body]),
  );
  const declaredNow = declaredSinces(fixtures.map(({ body }) => body));
  const problems = [];
  for (const capability of capabilities) {
    const fixture = byMethod.get(capability);
    const isNew = !announcedBefore.has(capability);
    if (fixture && isNew && fixture.since !== release) {
      problems.push(`${capability} is announced since ${release} but its fixture says since ${fixture.since}`);
    } else if (fixture && !isNew && compare(fixture.since, release) >= 0) {
      problems.push(`${capability} was announced at ${manifest.api_version} but its fixture says since ${fixture.since}`);
    } else if (!fixture && isNew && !declaredNow.has(release)) {
      problems.push(`${capability} is new at ${release} and no fixture declares since ${release}`);
    }
  }
  return problems;
}

const current = parse(versions.current);
const manifestNames = readdirSync(apiDirectory).filter((name) => /^verbs-.*\.json$/.test(name));
const manifest = manifestNames.length === 1 ? readJson(apiDirectory + manifestNames[0]) : null;

/** Minors given to a change that has not landed. Take one off once it has its
 *  manifest. `api_contract.rs` has the same list. */
const HELD_MINORS = [];
const onlyHeldBetween = (was, now) => Array.from({ length: now.minor - was.minor - 1 }, (_, index) => `${now.major}.${was.minor + 1 + index}`)
  .every((minor) => HELD_MINORS.includes(minor));

/** Whether `previous` is the release right before `current`: the minor before
 *  it, or for a new major's first minor, any release of the major before — or,
 *  for a later patch of that first minor, its own first release. A held minor
 *  is stepped over. */
function directlyPrecedes(previous, current_) {
  const [was, now] = [parse(previous), parse(current_)];
  if (now.minor !== 0) return was.major === now.major && was.minor < now.minor && onlyHeldBetween(was, now);
  const firstRelease = was.major === now.major && was.minor === 0 && was.patch < now.patch;
  return was.major + 1 === now.major || firstRelease;
}
const hello = fixtures.find(({ name }) => name === "session.hello.json").body;

describe("when each verb and capability arrived, against the previous minor", () => {
  it("keeps the previous release's manifest and no other", () => {
    expect(manifestNames, "run node scripts/api-verbs-manifest.mjs").toHaveLength(1);
    expect(manifestNames[0]).toBe(`verbs-${releaseOf(manifest.api_version).replace(/\.0$/, "")}.json`);
    expect(directlyPrecedes(manifest.api_version, versions.current), manifest.api_version).toBe(true);
    expect(manifest.verbs.length).toBeGreaterThan(100);
    expect(manifest.capabilities.length).toBeGreaterThan(100);
  });

  it("files every verb new since the previous minor at the current one", () => {
    expect(newVerbsFiledAtTheWrongMinor({ methodFixtures, manifest, current: versions.current })).toEqual([]);
  });

  it("keeps snoozing in 3.62 and filing in 3.64, with Voice capabilities kept out of the static greeting", () => {
    const snoozes = readJson(`${apiDirectory}history/verbs-3.62.json`);
    const voice = readJson(`${apiDirectory}history/verbs-3.63.json`);
    expect(snoozes.api_version).toBe("3.62.0");
    expect(snoozes.capabilities).toEqual(expect.arrayContaining(["inbox.snooze", "inbox.completeChat"]));
    expect(voice.api_version).toBe("3.63.0");
    expect(voice.verbs).toEqual(snoozes.verbs);
    expect(voice.capabilities).toEqual(snoozes.capabilities);
    const filing = readJson(`${apiDirectory}history/verbs-3.64.json`);
    expect(filing.api_version).toBe("3.64.0");
    expect(filing.verbs).toEqual([...voice.verbs, "tasks.file"].sort());
    expect(filing.capabilities).toEqual([...voice.capabilities, "tasks.file"].sort());
    const tools = readJson(`${apiDirectory}history/verbs-3.65.json`);
    expect(tools.api_version).toBe("3.65.0");
    expect(tools.verbs).toEqual(filing.verbs);
    expect(tools.capabilities).toEqual(filing.capabilities);
    const announcements = readJson(`${apiDirectory}history/verbs-3.66.json`);
    expect(announcements.api_version).toBe("3.66.0");
    expect(announcements.verbs).toEqual(tools.verbs);
    expect(announcements.capabilities).toEqual(tools.capabilities);
    const peerVoice = readJson(`${apiDirectory}history/verbs-3.67.json`);
    expect(peerVoice.api_version).toBe("3.67.0");
    expect(peerVoice.verbs).toEqual(announcements.verbs);
    expect(peerVoice.capabilities).toEqual(announcements.capabilities);
    const library = ["project.asset_read", "project.library", "project.page"];
    const pages = readJson(`${apiDirectory}history/verbs-3.68.json`);
    expect(pages.api_version).toBe("3.68.0");
    expect(pages.verbs).toEqual([...peerVoice.verbs, ...library].sort());
    expect(pages.capabilities).toEqual([...peerVoice.capabilities, ...library].sort());
    // 3.69.0 adds alerts and attention levels.
    const alerts = ["alerts.answer", "alerts.clear", "alerts.list", "alerts.v1", "conversation.set_level", "tasks.set_level"];
    const alerting = readJson(`${apiDirectory}history/verbs-3.69.json`);
    expect(alerting.api_version).toBe("3.69.0");
    expect(alerting.verbs).toEqual([...pages.verbs, ...alerts.filter((name) => name !== "alerts.v1")].sort());
    expect(alerting.capabilities).toEqual([...pages.capabilities, ...alerts].sort());
    // 3.70.0 says where the user's own messages are.
    const marks = readJson(`${apiDirectory}history/verbs-3.70.json`);
    expect(marks.api_version).toBe("3.70.0");
    expect(marks.verbs).toEqual([...alerting.verbs, "thread.user_messages"].sort());
    expect(marks.capabilities).toEqual([...alerting.capabilities, "thread.user_messages"].sort());
    // 3.71.0 adds only Voice names, which the static greeting leaves out.
    const voiceNames = readJson(`${apiDirectory}history/verbs-3.71.json`);
    expect(voiceNames.api_version).toBe("3.71.0");
    expect(voiceNames.verbs).toEqual(marks.verbs);
    expect(voiceNames.capabilities).toEqual(marks.capabilities);
    // 3.72.0 turns recordings into text on the device.
    const transcription = ["transcription", ...["cancel", "configure", "settings", "start", "status"].map((name) => `transcription.${name}`)];
    const jobs = readJson(`${apiDirectory}history/verbs-3.72.json`);
    expect(jobs.api_version).toBe("3.72.0");
    expect(jobs.capabilities).toEqual([...voiceNames.capabilities, ...transcription].sort());
    // 3.73.0 installs Build's own transcription engine.
    const engine = ["transcription.engine", ...["cancel", "install", "remove", "status"].map((name) => `transcription.engine_${name}`)];
    const installed = readJson(`${apiDirectory}history/verbs-3.73.json`);
    expect(installed.api_version).toBe("3.73.0");
    expect(installed.capabilities).toEqual([...jobs.capabilities, ...engine].sort());
    // 3.74.0 adds live dictation on the chosen device.
    const live = ["transcription.live", "transcription.live_start", "transcription.live_append", "transcription.live_status", "transcription.live_cancel"];
    const dictation = readJson(`${apiDirectory}history/verbs-3.74.json`);
    expect(dictation.api_version).toBe("3.74.0");
    expect(dictation.capabilities).toEqual([...installed.capabilities, ...live].sort());
    // 3.75.0 adds replies to chat messages.
    const replies = readJson(`${apiDirectory}history/verbs-3.75.json`);
    expect(replies.api_version).toBe("3.75.0");
    expect(replies.capabilities).toEqual([...dictation.capabilities, "thread.replies"].sort());
    // 3.76.0 adds creating a project without a workspace.
    const projectOnly = readJson(`${apiDirectory}history/verbs-3.76.json`);
    expect(projectOnly.api_version).toBe("3.76.0");
    expect(projectOnly.capabilities).toEqual([...replies.capabilities, "project_only_creation"].sort());
    // 3.77.0 adds the preview before a project is deleted.
    const preview = readJson(`${apiDirectory}history/verbs-3.77.json`);
    expect(preview.api_version).toBe("3.77.0");
    expect(preview.capabilities).toEqual([...projectOnly.capabilities, "project.delete_preview", "projects.deletePreview"].sort());
    expect(v1.capabilitiesOf(hello.result).environments.projectOnly).toBe(true);
    // 3.78.0 adds only a Voice name.
    const clock = readJson(`${apiDirectory}history/verbs-3.78.json`);
    expect(clock.api_version).toBe("3.78.0");
    expect(clock.capabilities).toEqual(preview.capabilities);
    const commentReads = readJson(`${apiDirectory}history/verbs-3.79.json`);
    expect(commentReads.api_version).toBe("3.79.0");
    expect(commentReads.capabilities).toEqual([...clock.capabilities, "tasks.commentReads"].sort());
    // 3.80.0 extends page results. 3.81.0 serves the Voice list on a scoped transport.
    const pageFiles = readJson(`${apiDirectory}history/verbs-3.80.json`);
    expect(pageFiles.api_version).toBe("3.80.0");
    expect(pageFiles.capabilities).toEqual(commentReads.capabilities);
    const scopedVoice = readJson(`${apiDirectory}history/verbs-3.81.json`);
    expect(scopedVoice.api_version).toBe("3.81.0");
    const catalog = readJson(`${apiDirectory}history/verbs-3.82.json`);
    expect(catalog.api_version).toBe("3.82.0");
    expect(catalog.verbs).toEqual(scopedVoice.verbs);
    expect(catalog.capabilities).toEqual(scopedVoice.capabilities);
    expect(catalog.verbs).toEqual([...pageFiles.verbs, "voice.services.list"].sort());
    expect(catalog.capabilities).toEqual(pageFiles.capabilities);
    const snooze = readJson(`${apiDirectory}history/verbs-3.84.json`);
    expect(snooze.api_version).toBe("3.84.0");
    expect(snooze.capabilities).toEqual([...catalog.capabilities, "alerts.snooze", "alerts.unsnooze"].sort());
    const uploads = readJson(`${apiDirectory}history/verbs-3.85.json`);
    expect(uploads.api_version).toBe("3.85.0");
    expect(uploads.capabilities).toEqual([...snooze.capabilities, "fs.largeUploads"].sort());
    // 3.86.0 and 3.88.0 add scoped Voice names. 3.89.0 adds fields.
    const voiceLogs = readJson(`${apiDirectory}history/verbs-3.86.json`);
    expect(voiceLogs.api_version).toBe("3.86.0");
    expect(voiceLogs.capabilities).toEqual(uploads.capabilities);
    const workerSurfaces = readJson(`${apiDirectory}history/verbs-3.87.json`);
    expect(workerSurfaces.api_version).toBe("3.87.0");
    expect(workerSurfaces.capabilities).toEqual([...voiceLogs.capabilities, "agents.projectWorkerSurfaces"].sort());
    const approvals = readJson(`${apiDirectory}history/verbs-3.88.json`);
    expect(approvals.api_version).toBe("3.88.0");
    expect(approvals.capabilities).toEqual(workerSurfaces.capabilities);
    const processor = readJson(`${apiDirectory}history/verbs-3.89.json`);
    expect(processor.api_version).toBe("3.89.0");
    expect(processor.capabilities).toEqual(approvals.capabilities);
    expect(processor.verbs).toEqual(approvals.verbs);
    const setup = readJson(`${apiDirectory}history/verbs-3.90.json`);
    expect(setup.api_version).toBe("3.90.0");
    expect(setup.capabilities).toEqual([...processor.capabilities, "connections.setup"].sort());
    expect(setup.verbs).toEqual([...processor.verbs, "connections.setup"].sort());
    const suspension = readJson(`${apiDirectory}history/verbs-3.91.json`);
    expect(suspension.api_version).toBe("3.91.0");
    expect(suspension.capabilities).toEqual([...setup.capabilities, "workspace.resume", "workspace.suspend"].sort());
    expect(suspension.verbs).toEqual([...setup.verbs, "workspace.resume", "workspace.suspend"].sort());
    const pinned = readJson(`${apiDirectory}history/verbs-3.92.json`);
    expect(pinned.api_version).toBe("3.92.0");
    expect(pinned.capabilities).toEqual([...suspension.capabilities, "inbox.pin", "tasks.set_inbox_pin", "conversation.set_inbox_pin"].sort());
    expect(pinned.verbs).toEqual([...suspension.verbs, "tasks.set_inbox_pin", "conversation.set_inbox_pin"].sort());
    const preferences = readJson(`${apiDirectory}history/verbs-3.93.json`);
    expect(preferences.api_version).toBe("3.93.0");
    expect(preferences.capabilities).toEqual([...pinned.capabilities, "workspace.set_auto_suspend"].sort());
    expect(preferences.verbs).toEqual([...pinned.verbs, "workspace.set_auto_suspend"].sort());
    const renamed = readJson(`${apiDirectory}history/verbs-3.94.json`);
    expect(renamed.api_version).toBe("3.94.0");
    expect(renamed.capabilities).toEqual([...preferences.capabilities, "agent.rename"].sort());
    expect(renamed.verbs).toEqual([...preferences.verbs, "agent.rename"].sort());
    const icons = readJson(`${apiDirectory}history/verbs-3.95.json`);
    expect(icons.api_version).toBe("3.95.0");
    expect(icons.capabilities).toEqual([...renamed.capabilities, "icon.list", "icon.read", "icon.set", "icons.v1"].sort());
    expect(icons.verbs).toEqual([...renamed.verbs, "icon.list", "icon.read", "icon.set"].sort());
    expect(manifest.api_version).toBe("3.96.0");
    expect(manifest.capabilities).toEqual([...icons.capabilities, "project.set_space", "space.key_get", "space.key_install", "spaces.v1"].sort());
    expect(manifest.verbs).toEqual([...icons.verbs, "project.set_space", "space.key_get", "space.key_install"].sort());
    expect(hello.result.capabilities).toEqual(manifest.capabilities);
    expect(v1.capabilitiesOf(hello.result).icons.v1).toBe(true);
    expect(v1.capabilitiesOf(hello.result).agents.rename).toBe(true);
    expect(v1.capabilitiesOf(hello.result).inbox.pin).toBe(true);
    expect(v1.capabilitiesOf(hello.result).agents.projectWorkerSurfaces).toBe(true);
    expect(v1.capabilitiesOf(hello.result).fs.largeUploads).toBe(true);
    expect(v1.capabilitiesOf(snooze).fs.largeUploads).toBe(false);
    expect(hello.voice_debug).toMatchObject({ since: "3.86.0", capabilities: ["voice.debug.v1"] });
    expect(hello.result.capabilities).not.toContain("voice.debug.v1");
    expect(hello.result.capabilities).not.toContain("voice.approvals.v1");
  });

  it("speaks the version versions.json calls current, bridge and greeting both", () => {
    const bridgeSource = readFileSync(bridgeApiSourcePath, "utf8");
    expect(versionDisagreements({ versions, hello, bridgeSource })).toEqual([]);
  });

  it("announces each capability with a fixture that declares when it arrived", () => {
    const problems = capabilitiesAtTheWrongMinor({
      capabilities: hello.result.capabilities,
      fixtures,
      manifest,
      current: versions.current,
    });
    expect(problems).toEqual([]);
  });
});

describe("the arrival checks, on a synthetic violation each", () => {
  it("takes any release of the major before as the one a new major follows", () => {
    expect(directlyPrecedes("1.30.0", "2.0.0")).toBe(true);
    expect(directlyPrecedes("1.29.2", "1.30.0")).toBe(true);
    expect(directlyPrecedes("1.28.0", "1.30.0")).toBe(false);
    expect(directlyPrecedes("1.30.0", "3.0.0")).toBe(false);
    expect(directlyPrecedes("1.30.0", "2.1.0")).toBe(false);
  });

  // Past a new major's first release, its patches are held to that release:
  // the manifest is written from it, as the bridge's contract test requires.
  it("takes a new major's first release as the one its later patches follow", () => {
    expect(directlyPrecedes("2.0.0", "2.0.1")).toBe(true);
    expect(directlyPrecedes("2.0.1", "2.0.1")).toBe(false);
  });

  const previous = { api_version: "1.23.0", verbs: ["a.old"], capabilities: ["a.old", "a.feature"] };
  const fixture = (method, since, extra = {}) => ({ name: `${method}.json`, body: { method, since, ...extra } });

  it("(a) keeps a legacy verb's arrival date when it was already announced", () => {
    const legacy = { ...previous, capabilities: [...previous.capabilities, "term.create"] };
    expect(newVerbsFiledAtTheWrongMinor({
      methodFixtures: [fixture("term.create", "1.0.0")], manifest: legacy, current: "1.24.0",
    })).toEqual([]);
  });

  it("(a) refuses a new verb filed at the previous minor", () => {
    const methodFixtures = [fixture("a.old", "1.0.0"), fixture("a.new", "1.23.0")];
    expect(newVerbsFiledAtTheWrongMinor({ methodFixtures, manifest: previous, current: "1.24.0" })).toEqual([
      "a.new is new since 1.23.0 but says since 1.23.0, not 1.24.0",
    ]);
  });

  it("(a) takes the release, not the patch, as the minor a verb arrived in", () => {
    const methodFixtures = [fixture("a.old", "1.0.0"), fixture("a.new", "1.24.0")];
    expect(newVerbsFiledAtTheWrongMinor({ methodFixtures, manifest: previous, current: "1.24.2" })).toEqual([]);
  });

  it("(b) refuses a bridge constant, or a greeting, that disagrees with versions.json", () => {
    const versions_ = { current: "1.24.0" };
    const agreeing = { result: { api_version: "1.24.0" } };
    const stale = 'pub const API_VERSION: &str = "1.23.0";\n';
    expect(versionDisagreements({ versions: versions_, hello: agreeing, bridgeSource: stale })).toEqual([
      "the bridge's API_VERSION is 1.23.0, versions.json says 1.24.0",
    ]);
    const current_ = 'pub const API_VERSION: &str = "1.24.0";\n';
    expect(
      versionDisagreements({ versions: versions_, hello: { result: { api_version: "1.23.0" } }, bridgeSource: current_ }),
    ).toEqual(["session.hello reports 1.23.0, versions.json says 1.24.0"]);
    expect(versionDisagreements({ versions: versions_, hello: agreeing, bridgeSource: "" })).toEqual([
      "bridge/src/api/mod.rs declares no `pub const API_VERSION: &str`",
    ]);
  });

  it("(c) refuses a capability whose fixture says it arrived at another minor", () => {
    const check = (capabilities, fixtures) =>
      capabilitiesAtTheWrongMinor({ capabilities, fixtures, manifest: previous, current: "1.24.0" });
    expect(check(["a.old", "a.new"], [fixture("a.old", "1.0.0"), fixture("a.new", "1.23.0")])).toEqual([
      "a.new is announced since 1.24.0 but its fixture says since 1.23.0",
    ]);
    expect(check(["a.old"], [fixture("a.old", "1.24.0")])).toEqual([
      "a.old was announced at 1.23.0 but its fixture says since 1.24.0",
    ]);
    expect(check(["a.old", "b.feature"], [fixture("a.old", "1.0.0")])).toEqual([
      "b.feature is new at 1.24.0 and no fixture declares since 1.24.0",
    ]);
    const section = fixture("a.old", "1.0.0", { refusal: { since: "1.24.0" }, result: { since: "2026-09-25T00:00:00Z" } });
    expect(check(["a.old", "a.feature", "b.feature"], [section])).toEqual([]);
  });
});

it("preserves cold workspace legacy-review ownership from get and list", () => {
  for (const method of ["workspace.get", "workspace.list"]) {
    const fixture = methodFixtures.find(({ body }) => body.method === method).body;
    expect(fixture.legacy_reviews.since).toBe("3.31.0");
    expect(fixture.legacy_reviews.capability).toBe("tasks.review.snapshotRetired");
    const result = v1.parseResult(method, fixture.legacy_reviews.result);
    expect(result).toEqual(fixture.legacy_reviews.result);
    expect((method === "workspace.get" ? result : result.workspaces[0]).legacy_review).toBe(true);
  }
});

it("advertises environment scope with the settings and composer consumer", () => {
  const hello = readJson(fixtureDirectory + "session.hello.json").result;
  expect(hello.capabilities).toContain("secrets.environmentScope");
  expect(v1.capabilitiesOf(hello).environments.secrets).toBe(true);
});

it("advertises 3.79 comment readers and carries a matching task subscription patch", () => {
  const result = (method) => methodFixtures.find(({ body }) => body.method === method).body.result;
  const greeting = result("session.hello");
  expect(greeting.api_version).toBe("3.97.0");
  expect(greeting.capabilities).toEqual(expect.arrayContaining(["inbox.pin", "tasks.set_inbox_pin", "conversation.set_inbox_pin"]));
  expect(v1.capabilitiesOf(greeting).tasks.commentReads).toBe(true);
  const comment = result("tasks.get").timeline.find(row => row.type === "comment");
  const covered = result("tasks.secretDetail").timeline.find(row => row.id === comment.id);
  expect(covered.readers).toEqual(comment.readers);
  const change = eventExamples.flatMap(({ event }) => event.items || []).find(item => item.comment_reads);
  expect(change.comment_reads).toEqual([{ task_id: comment.task_id, reader: comment.readers[0], comment_ids: [comment.id] }]);
});
