// Cross-check generated OpenAPI and portable clients without a second catalogue.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const manifest = read("fixtures/api/http/resource-manifest.json");
const openapi = read("fixtures/api/http/openapi.json");

function reference(ref) {
  assert.ok(ref.startsWith("#/"), `Unexpected external schema reference ${ref}`);
  return ref.slice(2).split("/").reduce((value, key) => value[key], openapi);
}

test("portable operation IDs match every generated resource and no lifecycle claims", () => {
  assert.equal(manifest.version, 1);
  assert.equal(openapi["x-build-resource-manifest-version"], 1);
  assert.deepEqual(manifest.transport.operation_ids, manifest.operations.map((op) => op.operationId));
  assert.equal(manifest.transport.terminal, "webrtc");
  assert.equal(manifest.transport.durable_events, false);
  const actual = Object.entries(openapi.paths).flatMap(([path, verbs]) => Object.entries(verbs).map(([verb, op]) => `${verb.toUpperCase()} ${path} ${op.operationId}`));
  const expected = manifest.operations.map((op) => `${op.verb} ${op.path} ${op.operationId}`);
  assert.deepEqual(actual.sort(), expected.sort());
  assert.ok(!openapi.paths["/v1/sessions"]);
  assert.ok(!openapi.paths["/v1/rpc"]);
});

test("all refs resolve and all shared fixtures remain unchanged transport examples", () => {
  function walk(value) {
    if (!value || typeof value !== "object") return;
    if (value.$ref) assert.ok(reference(value.$ref), value.$ref);
    for (const child of Object.values(value)) walk(child);
  }
  walk(openapi);
  for (const op of manifest.operations) {
    const spec = openapi.paths[op.path][op.verb.toLowerCase()];
    assert.equal(spec["x-build-method"], op.method);
    assert.equal(spec["x-build-request-max-bytes"], op.requestMaxBytes);
    assert.equal(spec["x-build-response-max-bytes"], op.responseMaxBytes);
    const contract = spec["x-build-contract"];
    if (!contract.fixture) continue;
    const fixture = read(contract.fixture);
    assert.deepEqual(spec.responses["200"].content["application/json"].examples.wire.value.result, fixture.result);
    if (op.verb === "GET") continue;
    const body = spec.requestBody.content["application/json"];
    const expected = (params) => Object.fromEntries(Object.entries(params).filter(([key]) => !op.pathParams.includes(key)));
    assert.deepEqual(body.examples?.wire.value ?? body.example, expected(fixture.params));
    assert.equal(body.schema["x-build-schema-complete"], false);
    for (const name of contract.examples || []) {
      const example = fixture.examples.find((entry) => entry.name === name);
      assert.deepEqual(body.examples[name].value, expected(example.params));
      assert.deepEqual(spec.responses["200"].content["application/json"].examples[name].value.result, example.result);
    }
  }
  assert.match(manifest.schemaLimitation, /incomplete/);
  assert.match(manifest.schemaLimitation, /lexically inventoried.*not derived by Rust semantic analysis/);
});

test("context-aware declarations retain their existing domain contracts", () => {
  const expected = {
    "changes.subscribe": ["SubscriptionSpec<KindNames>", "Subscribed"],
    "changes.unsubscribe": ["UnsubscribeParams", "Unsubscribed"],
    "fs.uploadAbort": ["FsUploadIdParams", "FsUploadAbortResult"],
    "fs.uploadBegin": ["FsUploadBeginParams", "FsUploadBeginResult"],
    "fs.uploadChunk": ["FsUploadChunkParams", "FsUploadChunkResult"],
    "fs.uploadFinish": ["FsUploadIdParams", "FsUploadFinishResult"],
  };
  for (const [method, [params, result]] of Object.entries(expected)) {
    const operation = manifest.operations.find((candidate) => candidate.method === method);
    assert.ok(operation, method);
    assert.equal(operation.contract.params, params, method);
    assert.equal(operation.contract.result, result, method);
  }
});

test("task inventory drift is reconciled as bounded named JSON queries", () => {
  const expected = {
    "tasks.counts": ["/v1/projects/{project_id}/task-count-queries", "TasksCountsParams", "TasksCounts"],
    "tasks.lookup": ["/v1/projects/{project_id}/task-lookup-queries", "TasksLookupParams", "TasksLookup"],
  };
  for (const [method, [path, params, result]] of Object.entries(expected)) {
    const operation = manifest.operations.find((candidate) => candidate.method === method);
    assert.deepEqual(
      [operation.verb, operation.path, operation.body, operation.requestMaxBytes, operation.responseMaxBytes],
      ["POST", path, "remaining", 1048576, 8388608],
      method,
    );
    assert.deepEqual([operation.contract.params, operation.contract.result], [params, result], method);
  }
});

test("task lifecycle examples advertise Closed and reopen into Backlog", () => {
  const taskExample = (method) => read(`fixtures/api/v1/tasks.${method}.json`);
  const columns = taskExample("columns").result.columns.map(({ id }) => id);
  assert.deepEqual(columns, ["backlog", "ready", "in_progress", "in_review", "done", "closed"]);
  const closed = taskExample("close").result.task;
  assert.equal(closed.status, "closed");
  assert.equal(closed.state, "closed");
  assert.ok(closed.closed_at);
  const reopened = taskExample("reopen").result.task;
  assert.equal(reopened.id, closed.id);
  assert.equal(reopened.status, "backlog");
  assert.equal(reopened.state, "open");
  assert.equal(reopened.closed_at, null);
  assert.ok(taskExample("comment").errors.includes("task_terminal"));
});

test("the sole event header is required exactly for actual binding-owned resources", () => {
  assert.equal(manifest.headers.subscription, "X-Build-Subscription");
  assert.ok(!JSON.stringify(manifest).includes("X-Build-Event-Binding"));
  const required = manifest.operations.filter((op) => op.requires_events).map((op) => op.method).sort();
  assert.deepEqual(required, ["changes.subscribe", "changes.unsubscribe", "fs.uploadAbort", "fs.uploadBegin", "fs.uploadChunk", "fs.uploadFinish", "session.hello", "writes.subscribe"].sort());
  for (const op of manifest.operations) {
    const spec = openapi.paths[op.path][op.verb.toLowerCase()];
    const headers = spec.parameters.filter((param) => param.$ref).map((param) => reference(param.$ref));
    assert.equal(headers.find((param) => param.name === "X-Build-Session").required, true);
    assert.equal(headers.find((param) => param.name === "X-Build-Subscription").required, op.requires_events);
  }
});

test("only the five reviewed operations exceed the default encoded request budget", () => {
  const actual = manifest.operations.filter((op) => op.requestMaxBytes > 1048576).map((op) => [op.method, op.requestMaxBytes]);
  assert.deepEqual(actual.sort(), [["fs.uploadChunk",5657944],["fs.write",1463640],["tasks.attach",7056044],["thread.attach",7056044],["transcription.start",7056044]].sort());
});

test("only attachment uploads, recordings and file chunks have a 64 KiB response cap", () => {
  const capped = ["fs.uploadChunk", "tasks.attach", "thread.attach", "transcription.start"];
  for (const op of manifest.operations) {
    assert.equal(op.responseMaxBytes, capped.includes(op.method) ? 65536 : 8388608, op.method);
  }
});

// Legacy normalization is a separate shared-execution handoff, not v1 evidence.
test("legacy routes do not claim typed unknown-field validation before extraction", () => {
  for (const op of manifest.operations.filter((op) => !op.contract.source.startsWith("bridge/src/api/v1/"))) {
    const description = openapi.paths[op.path][op.verb.toLowerCase()].description;
    assert.match(description, /legacy normalization.*#908/i);
    assert.ok(!description.includes("unknown fields are validated by the typed registry"));
  }
});
