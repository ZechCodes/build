import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  buildRoute,
  compatibleTransport,
} from "../src/bridge-http-contract.mjs";
import { networkOptions } from "../src/bridge-http-network.mjs";

const artifact = new URL("../src/bridge-http-resources.json", import.meta.url);
const manifest = () => JSON.parse(readFileSync(artifact));
const expectedHash =
  "b8286793665e1f1962b0dc4564e5e8a6be38091adefa1a163f7de89918c53d39";

test("packaged manifest is byte-identical to the generated HTTP artifact", () => {
  const generated = new URL("../../fixtures/api/http/resource-manifest.json", import.meta.url);
  assert.ok(readFileSync(artifact).equals(readFileSync(generated)));

  assert.equal(
    createHash("sha256").update(readFileSync(artifact)).digest("hex"),
    expectedHash,
  );
  const provenance = JSON.parse(
    readFileSync(
      new URL("../src/bridge-http-resources.provenance.json", import.meta.url),
    ),
  );
  assert.deepEqual(provenance.predecessor, {
    sourceTask: 1519,
    sourceCommit: "ee0786b0c971e35c50de97cd019d2d0f70a97e96",
    sha256: "38025228b055bab4b6e2bb11e257c5eb38e04640afe7f0b076e68622c70acf51",
  });
  assert.equal(provenance.sourceTask, 1764);
  assert.equal(provenance.sourceCommit, "25835ff9ace01fc81f34a0600c23dcb29c304340");
  assert.equal(provenance.sourcePath, "fixtures/api/http/resource-manifest.json");
  assert.equal(provenance.sha256, expectedHash);
});

test("all 182 generated operations preserve method, path, body, event and byte-limit contracts", () => {
  const m = manifest();
  assert.equal(m.version, 1);
  assert.equal(m.operations.length, 182);
  assert.deepEqual(
    [...new Set(m.operations.map((o) => o.operationId))].sort(),
    m.transport.operation_ids,
  );
  for (const operation of m.operations) {
    assert.deepEqual(operation.queryParams, []);
    const pathParams = Object.fromEntries(
      operation.pathParams.map((key) => [key, "id & /value"]),
    );
    const params =
      operation.verb === "GET"
        ? pathParams
        : { ...pathParams, selector: { cursor: "a & b", kinds: ["open"] } };
    const route = buildRoute(m, operation.operationId, params);
    const expectedPath = operation.path.replace(
      /\{[^}]+\}/gu,
      encodeURIComponent("id & /value"),
    );
    assert.equal(route.path, expectedPath);
    assert.equal(route.method, operation.verb);
    assert.equal(route.maxBody, operation.requestMaxBytes);
    assert.equal(route.maxBytes, operation.responseMaxBytes);
    assert.equal(route.requiresEvents, operation.requires_events);
    const init = networkOptions(route);
    if (operation.verb === "GET") {
      assert.equal(init.body, undefined);
      assert.equal(init.headers["Content-Type"], undefined);
      assert.throws(
        () =>
          buildRoute(m, operation.operationId, {
            ...params,
            selector: "must not vanish",
          }),
        { code: "invalid_params" },
      );
    } else
      assert.deepEqual(JSON.parse(init.body), {
        selector: { cursor: "a & b", kinds: ["open"] },
      });
  }
  assert.doesNotThrow(() => compatibleTransport(m, m.transport));
  assert.throws(
    () =>
      compatibleTransport(m, {
        ...m.transport,
        operation_ids: m.transport.operation_ids.slice(1),
      }),
    { code: "incompatible_transport" },
  );
});

test("legacy and read-only task secret openings keep baseline operations mandatory", () => {
  const current = manifest();
  assert.ok(current.transport.operation_ids.includes("tasks_secretDetail"));
  const optionalOperations = ["tasks_secretDetail", "secrets_inventory", "secrets_edit", "project_set_task_stall_thresholds",
    "tasks_dismiss_ask", "thread_dismiss_failed", "webhooks_list", "webhooks_calls", "webhooks_delete", "webhooks_rotate"];
  const legacyIds = current.transport.operation_ids.filter((id) => !optionalOperations.includes(id));
  assert.equal(legacyIds.length, 172);
  const legacyTransport = { ...current.transport, operation_ids: legacyIds };
  const legacy = { ...current, operations: current.operations.filter((op) => !optionalOperations.includes(op.operationId)) };
  assert.doesNotThrow(() => compatibleTransport(current, legacyTransport));
  assert.doesNotThrow(() => compatibleTransport(legacy, current.transport));
  assert.throws(() => compatibleTransport(current, {
    ...current.transport, operation_ids: current.transport.operation_ids.filter((id) => id !== "tasks_get"),
  }), { code: "incompatible_transport" });
});

test("desktop admits exactly the optional operations in the fixture shared with the SPA", () => {
  const current = manifest();
  const optional = JSON.parse(readFileSync(new URL("../../fixtures/api/http/optional-operations.json", import.meta.url)));
  const allowed = new Set([...optional.legacy_client_optional, ...optional.bridge_withheld]);
  const ids = current.operations.map(({ operationId }) => operationId);
  const accepted = ids.filter((id) => {
    const transport = { ...current.transport, operation_ids: current.transport.operation_ids.filter((other) => other !== id) };
    try {
      compatibleTransport(current, transport);
      return true;
    } catch (error) {
      assert.equal(error.code, "incompatible_transport");
      return false;
    }
  });
  assert.deepEqual(accepted, ids.filter((id) => allowed.has(id)));
  assert.equal(accepted.length, 10);
});

test("management operations are optional when admitting desktop transport", () => {
  const current = manifest();
  const management = ["secrets_inventory", "secrets_edit"];
  for (const id of management)
    assert.ok(current.transport.operation_ids.includes(id), id);
  for (const absent of [management, ["secrets_inventory"], ["secrets_edit"]]) {
    const operation_ids = current.transport.operation_ids.filter((id) => !absent.includes(id));
    assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids }));
  }
});

test("failed-message dismissal is available on new openings and optional on older ones", () => {
  const current = manifest();
  const route = buildRoute(current, "thread_dismiss_failed", {
    entity_id: "run-7", agent_id: "agent-2", sequence: 9,
  });
  assert.equal(route.method, "POST");
  assert.equal(route.path, "/v1/entities/run-7/failed-message-dismissals");
  const operation_ids = current.transport.operation_ids.filter((id) => id !== "thread_dismiss_failed");
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids }));
});

test("desktop opens the 182-operation 3.55 opening and the 178-operation 3.54 opening", () => {
  const current = manifest();
  const webhooks = ["webhooks_list", "webhooks_calls", "webhooks_delete", "webhooks_rotate"];
  assert.equal(current.transport.operation_ids.length, 182);
  for (const id of webhooks) assert.ok(current.transport.operation_ids.includes(id), id);
  assert.doesNotThrow(() => compatibleTransport(current, current.transport));
  const withheld = current.transport.operation_ids.filter((id) => !webhooks.includes(id));
  assert.equal(withheld.length, 178);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withheld }));
  assert.throws(() => compatibleTransport(current, {
    ...current.transport, operation_ids: withheld.filter((id) => id !== "tasks_get"),
  }), { code: "incompatible_transport" });
});

test("reviewed upload exceptions and stream requirements remain exact", () => {
  const m = manifest();
  const route = (method) => m.operations.find((o) => o.method === method);
  assert.equal(route("tasks.attach").requestMaxBytes, 7056044);
  assert.equal(route("thread.attach").requestMaxBytes, 7056044);
  assert.equal(route("fs.uploadChunk").requestMaxBytes, 5657944);
  assert.equal(route("fs.write").requestMaxBytes, 1463640);
  const smallReplies = ["tasks.attach", "thread.attach", "fs.uploadChunk"];
  for (const operation of m.operations)
    assert.equal(operation.responseMaxBytes, smallReplies.includes(operation.method) ? 65536 : 8388608);
  for (const method of [
    "changes.subscribe",
    "changes.unsubscribe",
    "writes.subscribe",
    "fs.uploadBegin",
    "fs.uploadChunk",
    "fs.uploadFinish",
    "fs.uploadAbort",
  ])
    assert.equal(route(method).requires_events, true, method);
});

test("desktop source archive includes real manifest at the main import path", async (t) => {
  const require = createRequire(import.meta.url);
  const asar = require("@electron/asar");
  const directory = mkdtempSync(join(tmpdir(), "desktop-manifest-asar-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archive = join(directory, "app.asar");
  await asar.createPackage(
    fileURLToPath(new URL("../src/", import.meta.url)),
    archive,
  );
  const content = asar.extractFile(archive, "bridge-http-resources.json");
  assert.equal(
    createHash("sha256").update(content).digest("hex"),
    expectedHash,
  );
  assert.match(
    asar.extractFile(archive, "main.mjs").toString(),
    /import resourceManifest from "\.\/bridge-http-resources\.json"/u,
  );
  assert.ok(asar.extractFile(archive, "preload.cjs").length);
  const config = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url)),
  );
  assert.ok(config.build.files.includes("src/**/*"));
  assert.equal(config.dependencies["eventsource-parser"], "4.1.2");
});
