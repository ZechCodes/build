import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createBridgeHttp } from "../src/bridge-http.mjs";

const mint = (overrides) => ({
  issuer: "https://getbuild.ing",
  account_id: "account",
  device_id: "device",
  origin: "https://bridge.test",
  endpoint_epoch: "epoch",
  family_id: "family",
  access_token: "fixture-device-token",
  expires_at: Math.floor(Date.now() / 1000) + 300,
  scope: "bridge:read bridge:write",
  name: "Bridge",
  fingerprint: "fingerprint",
  ...overrides,
});
const opening = () => ({
  session_id: "session",
  opening_generation: "generation",
  grant_expires_at: new Date(Date.now() + 30000).toISOString(),
  greeting: { capabilities: [], bridge_epoch: "epoch" },
  transport: {
    resource_manifest_version: 1,
    operation_ids: ["listTasks"],
    terminal: "webrtc",
    durable_events: false,
  },
});
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
function harness(t, options = {}) {
  const requests = [];
  const output = [];
  const owner = { generation: 1, alive: true };
  const auth = { generation: 1, accessToken: "fixture-hosted-token" };
  const fetch = async (url, opts) => {
    requests.push({ url, opts });
    if (options.fetch) {
      const result = await options.fetch(url, opts);
      if (result) return result;
    }
    if (url.endsWith("/challenges"))
      return json({
        challenge_id: "challenge",
        nonce: "n".repeat(32),
        issuer: "https://getbuild.ing",
        expires_at: Math.floor(Date.now() / 1000) + 60,
      });
    if (url.endsWith("/.well-known/build-bridge"))
      return json({ proof: "fixture-proof" });
    if (url.endsWith("/complete") || url.endsWith("/http-credentials"))
      return json(mint(options.mint));
    if (url.endsWith("/v1/sessions")) return json(opening(), 201);
    if (url.endsWith("/v1/subscriptions"))
      return json({ subscription_id: "subscription", durable: false }, 201);
    if (opts.method === "DELETE") return new Response(null, { status: 204 });
    return json({ result: { tasks: [] } });
  };
  const bridge = createBridgeHttp({
    fetch,
    getAuth: () => auth,
    isOwnerCurrent: (o) => o.alive,
    send: (o, event) => output.push({ o, event }),
    manifest: options.manifest ?? {
      version: 1,
      operations: [
        {
          method: "tasks.list",
          operationId: "listTasks",
          verb: "POST",
          path: "/v1/projects/{project_id}/task-queries",
          pathParams: ["project_id"],
          queryParams: [],
          body: "remaining",
          responseMaxBytes: 1024,
          scope: "bridge:read",
        },
      ],
    },
  });
  t.after(() => bridge.clear());
  return { bridge, owner, auth, requests, output };
}

test("discovery sends hosted OAuth only to hosted routes; device token remains private", async (t) => {
  const h = harness(t);
  const identity = await h.bridge.discover(h.owner, "https://bridge.test");
  assert.deepEqual(Object.keys(identity).sort(), [
    "deviceId",
    "endpointEpoch",
    "familyId",
    "fingerprint",
    "handle",
    "origin",
  ]);
  assert.equal(JSON.stringify(identity).includes("token"), false);
  assert.equal(
    h.requests[0].opts.headers.Authorization,
    "Bearer fixture-hosted-token",
  );
  assert.equal(h.requests[1].opts.headers.Authorization, undefined);
  assert.equal(
    h.requests[2].opts.headers.Authorization,
    "Bearer fixture-hosted-token",
  );
  await h.bridge.open(h.owner, identity.handle, "1");
  assert.equal(
    h.requests[3].opts.headers.Authorization,
    "Bearer fixture-device-token",
  );
});

test("native saved-address discovery binds the challenge and mint to the original device", async (t) => {
  const h = harness(t, {
    mint: { device_id: "different" },
    fetch: async (url) => {
      if (url.endsWith("/devices/device/http-discovery")) return json({
        challenge_id: "challenge", nonce: "n".repeat(32), issuer: "https://getbuild.ing",
        device_id: "device", expires_at: Math.floor(Date.now() / 1000) + 60,
      });
    },
  });
  await assert.rejects(h.bridge.discoverSaved(h.owner, "https://bridge.test", { deviceId: "device", fingerprint: "fingerprint" }), { code: "binding_mismatch" });
  assert.match(h.requests[0].url, /\/devices\/device\/http-discovery$/);
  assert.equal(h.requests[1].opts.headers.Authorization, undefined);
  assert.equal(h.requests.length, 3);
});

test("native resume checks the fingerprint returned by discovery", async (t) => {
  const h = harness(t);
  const { handle: _handle, ...hint } = await h.bridge.discover(h.owner, "https://bridge.test");
  const resumed = await h.bridge.resume(h.owner, hint);
  assert.equal(resumed.fingerprint, hint.fingerprint);
  await assert.rejects(h.bridge.resume(h.owner, { ...hint, fingerprint: "changed" }), { code: "binding_mismatch" });
});

test("substituted endpoint and account renewal bindings are refused before bridge credentials", async (t) => {
  const h = harness(t, { mint: { origin: "https://other.test" } });
  await assert.rejects(h.bridge.discover(h.owner, "https://bridge.test"), {
    code: "binding_mismatch",
  });
  assert.equal(
    h.requests.some(
      (r) => r.opts.headers.Authorization === "Bearer fixture-device-token",
    ),
    false,
  );
  await assert.rejects(
    h.bridge.resume(h.owner, {
      deviceId: "other",
      origin: "https://bridge.test",
      familyId: "family",
      endpointEpoch: "epoch",
    }),
    { code: "binding_mismatch" },
  );
});

test("handles belong to exact owner and credential generation; late discovery cannot resurrect", async (t) => {
  const h = harness(t);
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await assert.rejects(h.bridge.open({ ...h.owner }, handle, "1"), {
    code: "invalid_handle",
  });
  h.auth.generation++;
  await assert.rejects(h.bridge.open(h.owner, handle, "1"), {
    code: "stale_owner",
  });
  let release;
  const wait = new Promise((resolve) => (release = resolve));
  const late = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/complete")) {
        await wait;
        return json(mint());
      }
    },
  });
  const pending = late.bridge.discover(late.owner, "https://bridge.test");
  await new Promise(setImmediate);
  late.bridge.clear();
  release();
  await assert.rejects(pending, { code: "canceled" });
});

test("request resolver forbids proxy overrides, validates identifiers and preserves typed params", async (t) => {
  const h = harness(t);
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  await assert.rejects(
    h.bridge.request(h.owner, handle, "https://evil.test", {}),
    { code: "unsupported_operation" },
  );
  await assert.rejects(
    h.bridge.request(
      h.owner,
      handle,
      "listTasks",
      { project_id: "p" },
      { headers: { Authorization: "bad" } },
    ),
    { code: "invalid_options" },
  );
  await assert.rejects(
    h.bridge.request(h.owner, handle, "listTasks", { project_id: ".." }),
    { code: "invalid_params" },
  );
  assert.deepEqual(
    await h.bridge.request(h.owner, handle, "listTasks", {
      project_id: "p/a",
      filters: ["open"],
    }),
    { result: { tasks: [] } },
  );
  const last = h.requests.at(-1);
  assert.equal(last.url, "https://bridge.test/v1/projects/p%2Fa/task-queries");
  assert.deepEqual(JSON.parse(last.opts.body), { filters: ["open"] });
  assert.equal(last.opts.headers["X-Build-Session"], "session");
});

test("cancel and signout abort outstanding work and drop late replies", async (t) => {
  let release;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.includes("task-queries"))
        return new Promise((resolve) => (release = resolve));
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const pending = h.bridge.request(
    h.owner,
    handle,
    "listTasks",
    { project_id: "p" },
    { requestId: "request" },
  );
  await new Promise(setImmediate);
  h.bridge.cancel(h.owner, "request");
  assert.equal(h.requests.at(-1).opts.signal.aborted, true);
  release(json({ result: "late" }));
  await assert.rejects(pending, { code: "canceled" });
  h.bridge.clear();
  await assert.rejects(
    h.bridge.request(h.owner, handle, "listTasks", { project_id: "p" }),
    { code: "invalid_handle" },
  );
});

test("authenticated opening must advertise compatible complete manifest and explicit terminal policy", async (t) => {
  for (const transport of [
    undefined,
    {
      resource_manifest_version: 2,
      operation_ids: ["listTasks"],
      terminal: "webrtc",
      durable_events: false,
    },
    {
      resource_manifest_version: 1,
      operation_ids: [],
      terminal: "webrtc",
      durable_events: false,
    },
  ]) {
    const h = harness(t, {
      fetch: async (url) =>
        url.endsWith("/v1/sessions")
          ? json({ ...opening(), transport })
          : undefined,
    });
    const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
    await assert.rejects(h.bridge.open(h.owner, handle, "1"), {
      code: "incompatible_transport",
    });
  }
});

test("desktop opens legacy, read-only and released task detail inventories", async (t) => {
  const current = JSON.parse(readFileSync(new URL("../src/bridge-http-resources.json", import.meta.url)));
  const greeting = JSON.parse(readFileSync(new URL("../../fixtures/api/v1/session.hello.json", import.meta.url))).result;
  const release = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.48.json", import.meta.url)));
  assert.equal(release.api_version, "3.48.0");
  assert.ok(release.capabilities.includes("secrets.inventory"));
  assert.ok(release.capabilities.includes("secrets.edit"));
  assert.ok(!release.capabilities.includes("secrets.management"));
  const stalled = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.50.json", import.meta.url)));
  assert.equal(stalled.api_version, "3.50.0");
  assert.ok(stalled.capabilities.includes("tasks.stalled"));
  assert.ok(!stalled.capabilities.includes("tasks.asks"));
  const predecessor = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.51.json", import.meta.url)));
  assert.equal(predecessor.api_version, "3.51.0");
  assert.ok(predecessor.capabilities.includes("tasks.asks"));
  assert.ok(!predecessor.capabilities.includes("threads.dismissFailed"));
  const dismissal = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.52.json", import.meta.url)));
  assert.equal(dismissal.api_version, "3.52.0");
  assert.ok(dismissal.capabilities.includes("threads.dismissFailed"));
  assert.ok(!dismissal.capabilities.includes("tasks.waitingOnReviewApproval"));
  const approvals = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.53.json", import.meta.url)));
  assert.equal(approvals.api_version, "3.53.0");
  assert.ok(approvals.capabilities.includes("tasks.waitingOnReviewApproval"));
  assert.ok(!approvals.verbs.includes("webhooks.list"));
  const withheld = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.54.json", import.meta.url)));
  assert.equal(withheld.api_version, "3.54.0");
  assert.ok(!withheld.capabilities.includes("webhooks.v1"));
  assert.ok(!withheld.verbs.includes("webhooks.list"));
  const prior = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.55.json", import.meta.url)));
  assert.equal(prior.api_version, "3.55.0");
  assert.ok(!prior.capabilities.includes("inbox.messageFacts"));
  assert.equal(greeting.api_version, "3.96.0");
  assert.ok(greeting.capabilities.includes("icons.v1"));
  const icons = ["icon_list", "icon_read", "icon_set"];
  assert.ok(greeting.capabilities.includes("inbox.pin"));
  const filing = JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.64.json", import.meta.url)));
  assert.equal(filing.api_version, "3.64.0");
  assert.ok(filing.verbs.includes("tasks.file"));
  assert.ok(filing.capabilities.includes("tasks.file"));
  assert.ok(greeting.capabilities.includes("tasks.file"));
  assert.ok(greeting.capabilities.includes("inbox.messageFacts"));
  assert.ok(greeting.capabilities.includes("tasks.waitingOnReviewApproval"));
  assert.ok(greeting.capabilities.includes("webhooks.v1"));
  for (const verb of ["webhooks.list", "webhooks.calls", "webhooks.delete", "webhooks.rotate"])
    assert.ok(greeting.capabilities.includes(verb), verb);
  assert.ok(greeting.capabilities.includes("tasks.stalled"));
  assert.ok(greeting.capabilities.includes("secrets.management"));
  assert.ok(greeting.capabilities.includes("tasks.asks"));
  assert.ok(greeting.capabilities.includes("threads.dismissFailed"));
  assert.ok(release.capabilities.includes("tasks.secretDetail"));
  assert.ok(release.capabilities.includes("tasks.secretAttachments"));
  const operationId = "tasks_secretDetail";
  const optionalOperations = [operationId, "secrets_inventory", "secrets_edit", "project_set_task_stall_thresholds",
    "tasks_dismiss_ask", "thread_dismiss_failed", "tasks_file"];
  const baseline = current.operations.filter((operation) => !optionalOperations.includes(operation.operationId));
  const legacyIds = baseline.map((operation) => operation.operationId);
  const releasedGreeting = { ...greeting, api_version: release.api_version, capabilities: release.capabilities };
  const readGreeting = { ...releasedGreeting, api_version: "3.45.0",
    capabilities: release.capabilities.filter((name) => !["tasks.secretAttachments", "agents.turnOpen", "secrets.inventory", "secrets.edit", "secrets.management"].includes(name)) };
  const legacyGreeting = { ...readGreeting, api_version: "3.44.0",
    capabilities: readGreeting.capabilities.filter((name) => name !== "tasks.secretDetail") };
  for (const [operations, operation_ids, offered] of [
    [current.operations, legacyIds, legacyGreeting],
    [current.operations, current.transport.operation_ids, readGreeting],
    [current.operations, current.transport.operation_ids, releasedGreeting],
    [current.operations, current.transport.operation_ids.filter((id) => !["tasks_dismiss_ask", "thread_dismiss_failed"].includes(id)), stalled],
    [current.operations, current.transport.operation_ids.filter((id) => id !== "thread_dismiss_failed"), predecessor],
    [current.operations, current.transport.operation_ids, filing],
    [current.operations, current.transport.operation_ids.filter(id => ![...icons, "agent_rename", "workspace_set_auto_suspend"].includes(id)),
      JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.92.json", import.meta.url)))],
    [current.operations, current.transport.operation_ids.filter(id => ![...icons, "agent_rename"].includes(id)),
      JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.93.json", import.meta.url)))],
    [current.operations, current.transport.operation_ids.filter(id => !icons.includes(id)),
      JSON.parse(readFileSync(new URL("../../fixtures/api/history/verbs-3.94.json", import.meta.url)))],
    [current.operations, current.transport.operation_ids,
      JSON.parse(readFileSync(new URL("../../fixtures/api/verbs-3.95.json", import.meta.url)))],
    [current.operations, legacyIds, greeting],
    [baseline, current.transport.operation_ids, greeting],
    [current.operations, current.transport.operation_ids, greeting],
  ]) {
    const h = harness(t, {
      manifest: { ...current, operations },
      fetch: async (url) => {
        if (url.endsWith("/v1/sessions")) return json({
          ...opening(), greeting: { ...offered, bridge_epoch: "epoch" },
          transport: { ...current.transport, operation_ids },
        }, 201);
        if (url.includes("/v1/tasks/")) return json({ ok: true, result: {} });
      },
    });
    const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
    await h.bridge.open(h.owner, handle, ">=3 <4");
    await h.bridge.request(h.owner, handle, "tasks_get", { task_id: "task" });
    if (operations === current.operations && operation_ids.includes(operationId)) {
      await h.bridge.request(h.owner, handle, operationId, { task_id: "task", limit: 2 });
      const { url, opts } = h.requests.at(-1);
      assert.ok(url.endsWith("/v1/tasks/task/secret-detail-queries"));
      assert.equal(opts.method, "POST");
      assert.deepEqual(JSON.parse(opts.body), { limit: 2 });
    } else {
      const calls = h.requests.length;
      await assert.rejects(h.bridge.request(h.owner, handle, operationId, { task_id: "task" }), {
        code: "unsupported_operation",
      });
      assert.equal(h.requests.length, calls);
    }
  }
});

test("independent hard expiry prevents late in-flight output and closes handle", async (t) => {
  let release;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/sessions"))
        return json({
          ...opening(),
          grant_expires_at: new Date(Date.now() + 40).toISOString(),
        });
      if (url.includes("task-queries"))
        return new Promise((resolve) => (release = resolve));
      if (url.endsWith("/v1/sessions/session")) return new Promise(() => {});
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const pending = assert.rejects(
    h.bridge.request(h.owner, handle, "listTasks", { project_id: "p" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  release(json({ result: "late" }));
  await pending;
  await assert.rejects(
    h.bridge.request(h.owner, handle, "listTasks", { project_id: "p" }),
    { code: "invalid_handle" },
  );
});

test("stream local flow control bounds unacknowledged events and fences post-overflow output", async (t) => {
  let controller;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions"))
        return json({
          subscription_id: "subscription",
          opening_generation: "generation",
          events_path: "/v1/subscriptions/subscription/events",
        });
      if (url.endsWith("/events"))
        return new Response(
          new ReadableStream({
            start(c) {
              controller = c;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const { stream } = await h.bridge.subscribe(
    h.owner,
    handle,
    {
      kind: "application",
    },
    { requestId: randomUUID() },
  );
  await new Promise(setImmediate);
  const emit = (data) => controller.enqueue(new TextEncoder().encode(data));
  emit(
    'event: hello\ndata: {"durable":false,"subscription_id":"subscription","recovery":"current_state_refresh","opening_generation":"generation","bridge_epoch":"epoch"}\n\n',
  );
  await new Promise(setImmediate);
  h.bridge.ack(h.owner, stream, 1);
  for (let i = 0; i < 129; i++) emit("event: changes\ndata: {}\n\n");
  await new Promise(setImmediate);
  assert.equal(h.output.length, 130);
  assert.equal(h.output.at(-1).event.event, "reset_required");
  assert.equal(h.output.at(-1).event.data.reason, "overflow");
  await assert.rejects(h.bridge.unsubscribe(h.owner, stream), {
    code: "invalid_stream",
  });
});

test("resource calls capture application stream handle and cannot run requires-events before hello", async (t) => {
  let controller;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions"))
        return json({
          subscription_id: "subscription",
          opening_generation: "generation",
        });
      if (url.endsWith("/events"))
        return new Response(
          new ReadableStream({
            start(c) {
              controller = c;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const { stream } = await h.bridge.subscribe(
    h.owner,
    handle,
    {
      kind: "application",
    },
    { requestId: randomUUID() },
  );
  await new Promise(setImmediate);
  controller.enqueue(
    new TextEncoder().encode(
      'event: hello\ndata: {"durable":false,"subscription_id":"subscription","recovery":"current_state_refresh","opening_generation":"generation","bridge_epoch":"epoch"}\n\n',
    ),
  );
  await new Promise(setImmediate);
  await h.bridge.request(h.owner, handle, "listTasks", { project_id: "p" });
  assert.equal(
    h.requests.at(-1).opts.headers["X-Build-Subscription"],
    "subscription",
  );
  h.bridge.ack(h.owner, stream, 1);
});

test("stream reconnect POST retains predecessor after exact unsubscribe and does not rewrite requests", async (t) => {
  let counter = 0;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions"))
        return json({
          subscription_id: `sub${++counter}`,
          opening_generation: "generation",
        });
      if (url.endsWith("/events"))
        return new Response(new ReadableStream({ start() {} }), {
          headers: { "content-type": "text/event-stream" },
        });
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const first = await h.bridge.subscribe(
    h.owner,
    handle,
    {
      kind: "application",
    },
    { requestId: randomUUID() },
  );
  await new Promise(setImmediate);
  await h.bridge.unsubscribe(h.owner, first.stream);
  await h.bridge.subscribe(
    h.owner,
    handle,
    { kind: "application" },
    { requestId: randomUUID() },
  );
  const posts = h.requests.filter((r) => r.url.endsWith("/v1/subscriptions"));
  assert.equal(posts[0].opts.headers["X-Build-Subscription"], undefined);
  assert.equal(posts[1].opts.headers["X-Build-Subscription"], "sub1");
});

test("creation response loss retires opening rather than replaying application POST", async (t) => {
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions")) throw new Error("lost");
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  await assert.rejects(
    h.bridge.subscribe(
      h.owner,
      handle,
      { kind: "application" },
      { requestId: randomUUID() },
    ),
  );
  await assert.rejects(
    h.bridge.subscribe(
      h.owner,
      handle,
      { kind: "application" },
      { requestId: randomUUID() },
    ),
    { code: "invalid_handle" },
  );
  assert.equal(
    h.requests.filter((r) => r.url.endsWith("/v1/subscriptions")).length,
    1,
  );
});

test("pending reads and writes reserve bounded aggregate response bytes; metadata stays finite", async (t) => {
  let release;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.includes("task-queries"))
        return new Promise((resolve) => (release = resolve));
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const pending = h.bridge.request(
    h.owner,
    handle,
    "listTasks",
    { project_id: "p" },
    {
      requestId: "pending",
      priority: "background",
      write: {
        operation_id: "00000000-0000-4000-8000-000000000001",
        after: [],
      },
    },
  );
  await new Promise(setImmediate);
  const request = h.requests.at(-1);
  assert.equal(request.opts.headers["X-Build-Priority"], "background");
  assert.equal(
    request.opts.headers["Idempotency-Key"],
    "00000000-0000-4000-8000-000000000001",
  );
  assert.equal(request.opts.headers["X-Build-After"], "[]");
  await assert.rejects(
    h.bridge.request(
      h.owner,
      handle,
      "listTasks",
      { project_id: "p" },
      { priority: "user" },
    ),
    { code: "invalid_options" },
  );
  h.bridge.cancel(h.owner, "pending");
  const errorCheck = assert.rejects(
    pending,
    (error) => error.code === "canceled" && error.uncertain === true,
  );
  release(json({ result: "late" }));
  await errorCheck;
});

test("abandoned tokens are fenced first, logged out once, and cannot resurrect offline", async (t) => {
  const h = harness(t, {
    fetch: async (url, opts) => {
      if (url.endsWith("/api/bridge-http/logout"))
        throw new Error("offline");
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  const retiring = h.bridge.revoke(["fixture-old-hosted-token", "fixture-older-hosted-token"]);
  await assert.rejects(h.bridge.open(h.owner, handle, "1"), {
    code: "invalid_handle",
  });
  const result = await retiring;
  assert.equal(result.failed, 2);
  const logouts = () => h.requests.filter((r) => r.url === "https://getbuild.ing/api/bridge-http/logout");
  assert.deepEqual(
    logouts().map(({ opts }) => [opts.method, opts.headers.Authorization, opts.body]),
    [
      ["POST", "Bearer fixture-old-hosted-token", "{}"],
      ["POST", "Bearer fixture-older-hosted-token", "{}"],
    ],
  );
  assert.equal((await h.bridge.revoke(["other"])).failed, 0);
  assert.equal(logouts().length, 2);
});

test("near-expiry derived credential caps opening and stream deadline without grace", async (t) => {
  const h = harness(t, { mint: { expires_at: (Date.now() + 60) / 1000 } });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  await new Promise((resolve) => setTimeout(resolve, 80));
  await assert.rejects(
    h.bridge.request(h.owner, handle, "listTasks", { project_id: "p" }),
    { code: "invalid_handle" },
  );
});

test("revocation of one native account context cannot close another context or log it out", async (t) => {
  const one = harness(t);
  const two = harness(t, { mint: { family_id: "other-family" } });
  const first = await one.bridge.discover(one.owner, "https://bridge.test");
  const second = await two.bridge.discover(two.owner, "https://bridge.test");
  await one.bridge.revoke(["first-account-issuance"]);
  await assert.rejects(one.bridge.open(one.owner, first.handle, "1"), {
    code: "invalid_handle",
  });
  assert.ok(await two.bridge.open(two.owner, second.handle, "1"));
  assert.equal(
    two.requests.some((r) => r.url.endsWith("/logout")),
    false,
  );
});

test("unacknowledged stream closes after local stalled-delivery deadline and expiry emits recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let controller;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions"))
        return json({
          subscription_id: "subscription",
          opening_generation: "generation",
        });
      if (url.endsWith("/events"))
        return new Response(
          new ReadableStream({
            start(c) {
              controller = c;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  await h.bridge.subscribe(
    h.owner,
    handle,
    { kind: "application" },
    { requestId: randomUUID() },
  );
  await new Promise(setImmediate);
  controller.enqueue(
    new TextEncoder().encode(
      'event: hello\ndata: {"subscription_id":"subscription","durable":false,"recovery":"current_state_refresh","opening_generation":"generation","bridge_epoch":"epoch"}\n\n',
    ),
  );
  await new Promise(setImmediate);
  t.mock.timers.tick(10001);
  await new Promise(setImmediate);
  assert.equal(h.output.at(-1).event.data.reason, "stalled");
});

test("byte cap bounds multibyte SSE output independently of event count", async (t) => {
  let controller;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions"))
        return json({
          subscription_id: "subscription",
          opening_generation: "generation",
        });
      if (url.endsWith("/events"))
        return new Response(
          new ReadableStream({
            start(c) {
              controller = c;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  await h.bridge.subscribe(
    h.owner,
    handle,
    { kind: "application" },
    { requestId: randomUUID() },
  );
  await new Promise(setImmediate);
  const send = (value) => controller.enqueue(new TextEncoder().encode(value));
  send(
    'event: hello\ndata: {"subscription_id":"subscription","durable":false,"recovery":"current_state_refresh","opening_generation":"generation","bridge_epoch":"epoch"}\n\n',
  );
  for (let i = 0; i < 3; i++)
    send(
      "event: changes\ndata: " +
        JSON.stringify({ text: "é".repeat(230000) }) +
        "\n\n",
    );
  await new Promise(setImmediate);
  assert.equal(h.output.at(-1).event.data.reason, "overflow");
  assert.equal(h.output.length, 4);
});

test("concurrent subscriptions on one handle refuse replacement and capture immutable correlation", async (t) => {
  let release;
  const h = harness(t, {
    fetch: async (url) => {
      if (url.endsWith("/v1/subscriptions"))
        return new Promise((resolve) => (release = resolve));
      if (url.endsWith("/events"))
        return new Response(
          'event: hello\ndata: {"subscription_id":"subscription","opening_generation":"generation","bridge_epoch":"epoch","durable":false,"recovery":"current_state_refresh"}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
    },
  });
  const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, handle, "1");
  const firstId = randomUUID();
  const options = { requestId: firstId };
  const pending = h.bridge.subscribe(
    h.owner,
    handle,
    { kind: "application" },
    options,
  );
  await new Promise(setImmediate);
  await assert.rejects(
    h.bridge.subscribe(
      h.owner,
      handle,
      { kind: "application" },
      { requestId: randomUUID() },
    ),
    { code: "already_subscribed" },
  );
  assert.equal(
    h.requests.filter((r) => r.url.endsWith("/v1/subscriptions")).length,
    1,
  );
  options.requestId = randomUUID();
  release(
    json({ subscription_id: "subscription", opening_generation: "generation" }),
  );
  const { stream } = await pending;
  await new Promise(setImmediate);
  assert.ok(h.output.length >= 1);
  for (const { event } of h.output) {
    assert.equal(event.handle, handle);
    assert.equal(event.requestId, firstId);
    assert.equal(event.stream, stream);
  }
});

test("retired owner handles never authorize a new opening or subscription", async (t) => {
  const h = harness(t);
  const first = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, first.handle, "1");
  await assert.rejects(
    h.bridge.subscribe(
      { ...h.owner },
      first.handle,
      { kind: "application" },
      { requestId: randomUUID() },
    ),
    { code: "invalid_handle" },
  );
  h.bridge.clear(h.owner);
  h.owner.alive = false;
  const successor = { alive: true, id: 2 };
  const second = await h.bridge.resume(successor, {
    deviceId: "device",
    origin: "https://bridge.test",
    familyId: "family",
    endpointEpoch: "epoch",
  });
  assert.notEqual(first.handle, second.handle);
  await h.bridge.open(successor, second.handle, "1");
  await assert.rejects(
    h.bridge.subscribe(
      h.owner,
      second.handle,
      { kind: "application" },
      { requestId: randomUUID() },
    ),
    { code: "invalid_handle" },
  );
  await assert.rejects(
    h.bridge.subscribe(
      successor,
      first.handle,
      { kind: "application" },
      { requestId: randomUUID() },
    ),
    { code: "invalid_handle" },
  );
  assert.equal(
    h.requests.some((r) => r.url.endsWith("/v1/subscriptions")),
    false,
  );
});


test("HTTP 429 overloaded remains retryable and leaves the opening usable", async (t) => {
  let calls = 0;
  const refused = { error: "Overloaded", error_code: "overloaded", retryable: true };
  const h = harness(t, { fetch: async (url) => {
    if (!url.endsWith("/task-queries")) return;
    calls++;
    return calls === 1 ? json(refused, 429) : json({ ok: true, result: { alive: true } });
  } });
  const identity = await h.bridge.discover(h.owner, "https://bridge.test");
  await h.bridge.open(h.owner, identity.handle, "1");
  assert.deepEqual(await h.bridge.request(h.owner, identity.handle, "listTasks", { project_id: "p" }), refused);
  assert.deepEqual(await h.bridge.request(h.owner, identity.handle, "listTasks", { project_id: "p" }), { ok: true, result: { alive: true } });
});

test("native model catalog opt-in is gated by the Opening and sends only a fixed Accept", async (t) => {
  for (const supported of [false, true]) {
    const h = harness(t, {
      manifest: { version: 1, operations: [{
        method: "models.list", operationId: "models_list", verb: "GET",
        path: "/v1/models", pathParams: [], body: "remaining", responseMaxBytes: 1024,
      }] },
      fetch: (url) => url.endsWith("/v1/sessions") && json({
        ...opening(),
        greeting: { ...opening().greeting, capabilities: supported ? ["models.dynamicCatalog"] : [] },
        transport: { ...opening().transport, operation_ids: ["models_list"] },
      }),
    });
    const { handle } = await h.bridge.discover(h.owner, "https://bridge.test");
    await h.bridge.open(h.owner, handle, "1");
    const request = (params, options) => h.bridge.request(h.owner, handle, "models_list", params, options);
    await request({});
    assert.equal(new Headers(h.requests.at(-1).opts.headers).get("Accept"), "application/json");
    await assert.rejects(request({ include_dynamic: "arbitrary" }), { code: "invalid_params" });
    await assert.rejects(request({}, { headers: { Accept: "arbitrary" } }), { code: "invalid_options" });
    if (!supported) {
      await assert.rejects(request({ include_dynamic: true }), { code: "unsupported_operation" });
      assert.equal(h.requests.filter(({ url }) => url.endsWith("/v1/models")).length, 1);
    } else {
      await request({ include_dynamic: true });
      const { url, opts } = h.requests.at(-1);
      assert.equal(url, "https://bridge.test/v1/models");
      assert.equal(opts.method, "GET");
      assert.equal(opts.body, undefined);
      assert.equal(new Headers(opts.headers).get("Accept"), "application/json; build-model-catalog=dynamic");
    }
  }
});

test("native discovery pins the option and pairing before probing and checks the minted option", async (t) => {
  const binding = { option_id: "home", endpoint_epoch: "epoch", pairing_generation: "pair" };
  const hint = { deviceId: "device", optionId: "home", endpointEpoch: "epoch", pairingGeneration: "pair" };
  const origin = "https://bridge.test";
  const create = (change, option_id) => harness(t, {
    mint: { option_id },
    fetch: (url) => url.endsWith("/http-discovery") ? json({
      ...binding, ...change, origin, device_id: "device", challenge_id: "id",
      nonce: "x".repeat(32), issuer: "https://getbuild.ing", expires_at: Date.now() / 1000 + 60,
    }) : null,
  });
  const good = create({}, "home");
  const id = await good.bridge.discoverSaved(good.owner, origin, hint);
  assert.equal(id.optionId, "home");
  assert.deepEqual(JSON.parse(good.requests[0].opts.body), { origin, ...binding });
  for (const change of [{ pairing_generation: "old" }, { option_id: "other" }, { endpoint_epoch: "old" }]) {
    const stale = create(change, "home");
    await assert.rejects(stale.bridge.discoverSaved(stale.owner, origin, hint));
    assert.equal(stale.requests.length, 1);
  }
  const wrong = create({}, "other");
  await assert.rejects(wrong.bridge.discoverSaved(wrong.owner, origin, hint));
  await assert.rejects(wrong.bridge.resume(wrong.owner, { deviceId: "device", origin, optionId: "home", endpointEpoch: "epoch", familyId: "family" }));
});

test("native resume sends the option with the family and epoch", async (t) => {
  const h = harness(t, { mint: { option_id: "home" } });
  await h.bridge.resume(h.owner, { deviceId: "device", origin: "https://bridge.test", optionId: "home", endpointEpoch: "epoch", familyId: "family" });
  assert.deepEqual(JSON.parse(h.requests[0].opts.body), { family_id: "family", endpoint_epoch: "epoch", option_id: "home" });
});
