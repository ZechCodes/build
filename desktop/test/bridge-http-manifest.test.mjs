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
import { jsonRequest, networkOptions } from "../src/bridge-http-network.mjs";

const artifact = new URL("../src/bridge-http-resources.json", import.meta.url);
// Since 3.93.0: keeping one workspace out of the daily automatic suspension.
const autoSuspendOperation = "workspace_set_auto_suspend";
const pinOperations = ["conversation_set_inbox_pin", "tasks_set_inbox_pin"];
const manifest = () => JSON.parse(readFileSync(artifact));
// Since 3.61.0: metric history, project activity and disk use.
const detailOperations = ["device_metrics_history", "project_activity", "project_activity_commits", "project_disk", "project_measure_disk"];
// Since 3.62.0: snoozes and chats ended by hand.
const inboxActions = ["conversation_complete", "conversation_snooze", "conversation_unsnooze", "tasks_snooze", "tasks_unsnooze"];
// Since 3.68.0: published pages and assets.
const libraryOperations = ["project_asset_read", "project_library", "project_page"];
// Since 3.69.0; a bridge with alerts turned off withholds them (#424).
const alertOperations = ["alerts_answer", "alerts_clear", "alerts_list", "conversation_set_level", "tasks_set_level"];
// Since 3.70.0: where the user's own messages are.
const userMessagesOperation = "thread_user_messages";
// Since 3.72.0: recordings turned into text on the device.
const transcriptionOperations = ["transcription_cancel", "transcription_configure", "transcription_settings", "transcription_start", "transcription_status"];
// Since 3.73.0: installing Build's own transcription engine.
const engineOperations = ["transcription_engine_cancel", "transcription_engine_install", "transcription_engine_remove", "transcription_engine_status"];
// Since 3.74.0: live dictation on this opening.
const liveOperations = ["transcription_live_append", "transcription_live_cancel", "transcription_live_start", "transcription_live_status"];
const alertSnoozeOperations = ["alerts_snooze", "alerts_unsnooze"];
const voiceServicesOperation = "voice_services_list";
const spaceOperations = ["project_set_space", "space_key_get", "space_key_install"];
const iconOperations = ["icon_list", "icon_read", "icon_set"];
const expectedHash =
  "7988763fefa4e0859bacff62901454d03e2f48f1991a3265955b3ea8ecef9835";
const v2TaskOperations = ["v2.tasks.list", "v2.tasks.detail", "v2.tasks.timeline", "v2.tasks.comments"];
const bridgeV2Operations = [...v2TaskOperations, "v2.threads.messages", "v2.agents.status"];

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
    sourceTask: 950,
    sourceCommit: "52ddfd2c81caefe040cded3139bd41caa143363b",
    sha256: "a73cf3badfcb4197d8bb9f0afa67e308f741feb5805d3e66e57f3908b5cbfe2c",
  });
  assert.equal(provenance.sourceTask, 1049);
  assert.equal(provenance.sourceCommit, "2acc8597e0040db923490ed85361ffe9b6346b13");
  assert.deepEqual(provenance.v2Operations, v2TaskOperations);
  assert.deepEqual(provenance.bridgeV2Operations, bridgeV2Operations);
  assert.equal(provenance.sourcePath, "fixtures/api/http/resource-manifest.json");
  assert.equal(provenance.sha256, expectedHash);
});

test("all 235 generated operations preserve method, path, body, event and byte-limit contracts", () => {
  const m = manifest();
  assert.equal(m.version, 1);
  assert.equal(m.operations.length, 235);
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
  const optionalOperations = [...spaceOperations, ...iconOperations, "agent_rename", ...pinOperations, autoSuspendOperation, "workspace_resume", "workspace_suspend", "connections_setup", "tasks_secretDetail", "secrets_inventory", "secrets_edit", "project_set_task_stall_thresholds",
    "tasks_dismiss_ask", "thread_dismiss_failed", "tasks_file", "bridge_install_rift", "bridge_rift_install_status", "device_metrics", ...detailOperations, ...inboxActions, ...libraryOperations, userMessagesOperation, ...transcriptionOperations, ...engineOperations, ...liveOperations, "project_delete_preview", "webhooks_list", "webhooks_calls", "webhooks_delete", "webhooks_rotate", ...alertOperations, ...alertSnoozeOperations, voiceServicesOperation];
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
  assert.equal(accepted.length, 63);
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

test("desktop opens both current and older operation sets", () => {
  const current = manifest();
  const webhooks = ["webhooks_list", "webhooks_calls", "webhooks_delete", "webhooks_rotate"];
  const riftInstall = ["bridge_install_rift", "bridge_rift_install_status"];
  assert.equal(current.transport.operation_ids.length, 235);
  for (const id of webhooks) assert.ok(current.transport.operation_ids.includes(id), id);
  assert.doesNotThrow(() => compatibleTransport(current, current.transport));
  const beforeSpaces = current.transport.operation_ids.filter(id => !spaceOperations.includes(id));
  assert.equal(beforeSpaces.length, 232);
  const beforeIcons = beforeSpaces.filter(id => !iconOperations.includes(id));
  assert.equal(beforeIcons.length, 229);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: beforeIcons }));
  const beforeRename = beforeIcons.filter(id => id !== "agent_rename");
  assert.equal(beforeRename.length, 228);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: beforeRename }));
  const beforeAutoSuspend = beforeRename.filter(id => id !== autoSuspendOperation);
  assert.equal(beforeAutoSuspend.length, 227);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: beforeAutoSuspend }));
  const beforePins = beforeAutoSuspend.filter(id => !pinOperations.includes(id));
  assert.equal(beforePins.length, 225);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: beforePins }));
  const beforeSuspension = beforePins.filter(id => !["workspace_resume", "workspace_suspend"].includes(id));
  assert.equal(beforeSuspension.length, 223);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: beforeSuspension }));
  const beforeSetup = beforeSuspension.filter(id => id !== "connections_setup");
  assert.equal(beforeSetup.length, 222);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: beforeSetup }));
  const withoutAlertSnooze = beforeSetup.filter((id) => !alertSnoozeOperations.includes(id));
  assert.equal(withoutAlertSnooze.length, 220);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutAlertSnooze }));
  const withoutVoice = withoutAlertSnooze.filter((id) => id !== voiceServicesOperation);
  assert.equal(withoutVoice.length, 219);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutVoice }));
  const withoutPreview = withoutVoice.filter((id) => id !== "project_delete_preview");
  assert.equal(withoutPreview.length, 218);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutPreview }));
  const withoutLive = withoutPreview.filter((id) => !liveOperations.includes(id));
  assert.equal(withoutLive.length, 214);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutLive }));
  const withoutEngine = withoutLive.filter((id) => !engineOperations.includes(id));
  assert.equal(withoutEngine.length, 210);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutEngine }));
  const withoutTranscription = withoutEngine.filter((id) => !transcriptionOperations.includes(id));
  assert.equal(withoutTranscription.length, 205);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutTranscription }));
  const withoutUserMessages = withoutTranscription.filter((id) => id !== userMessagesOperation);
  assert.equal(withoutUserMessages.length, 204);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutUserMessages }));
  const withoutAlerts = withoutUserMessages.filter((id) => !alertOperations.includes(id));
  assert.equal(withoutAlerts.length, 199);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutAlerts }));
  const withoutLibrary = withoutAlerts.filter((id) => !libraryOperations.includes(id));
  assert.equal(withoutLibrary.length, 196);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutLibrary }));
  const withoutFiling = withoutLibrary.filter((id) => id !== "tasks_file");
  assert.equal(withoutFiling.length, 195);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutFiling }));
  const withoutInboxActions = withoutFiling.filter((id) => !inboxActions.includes(id));
  assert.equal(withoutInboxActions.length, 190);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutInboxActions }));
  const withoutDetails = withoutInboxActions.filter((id) => !detailOperations.includes(id));
  assert.equal(withoutDetails.length, 185);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutDetails }));
  const withoutMetrics = withoutDetails.filter((id) => id !== "device_metrics");
  assert.equal(withoutMetrics.length, 184);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: withoutMetrics }));
  const before = withoutMetrics.filter((id) => !riftInstall.includes(id));
  assert.equal(before.length, 182);
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: before }));
  const withheld = before.filter((id) => !webhooks.includes(id));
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
  const smallReplies = ["tasks.attach", "thread.attach", "fs.uploadChunk", "transcription.start"];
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

test("live transcription takes audio in a request body and stays optional", () => {
  const current = manifest();
  const params = { session_id: "live-1", sequence: 0, audio_b64: "AAA=", finish: false };
  const route = buildRoute(current, "transcription_live_append", params);
  assert.equal(route.method, "POST");
  assert.equal(route.path, "/v1/live-transcriptions/live-1/chunks");
  assert.equal(route.maxBody, 65536);
  assert.deepEqual(JSON.parse(networkOptions(route).body), { sequence: 0, audio_b64: "AAA=", finish: false });
  const operation_ids = current.transport.operation_ids.filter((id) => !id.startsWith("transcription_live_"));
  assert.equal(operation_ids.length, current.transport.operation_ids.length - liveOperations.length);
  assert.ok(operation_ids.includes("project_delete_preview"));
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids }));
});

test("icon resources are optional and keep owner and image selectors in JSON", () => {
  const current = manifest();
  const ops = iconOperations;
  for (const id of ops) assert.ok(current.transport.operation_ids.includes(id), id);
  const before = current.transport.operation_ids.filter((id) => !ops.includes(id));
  assert.doesNotThrow(() => compatibleTransport(current, { ...current.transport, operation_ids: before }));
  const params = { project_id: "p", agent_id: "a", revision: "r" };
  const read = buildRoute(current, "icon_read", params);
  assert.equal(read.path, "/v1/icon-queries");
  assert.deepEqual(JSON.parse(networkOptions(read).body), params);
});

test("the v2 task list adds an opt-in operation with bound project and query fields", () => {
  const path = "/v2/projects/project%25/tasks?status=ready&status=done&label=c%2B%2B";
  const route = buildRoute(manifest(), "v2.tasks.list", {
    project: "project%", query: [["status", "ready"], ["status", "done"], ["label", "c++"]],
  });
  assert.equal(route.path, path);
  assert.equal(route.method, "GET");
  assert.equal(route.body, undefined);
  assert.equal(route.v2, true);
  assert.equal(manifest().operations.length + bridgeV2Operations.length, 241);
  assert.throws(() => buildRoute(manifest(), "v2.tasks.list", {
    project: "project", query: [["target", "https://other.example/"]],
  }), { code: "invalid_params" });
});

test("the v2 task history routes keep selectors in a bodyless GET", () => {
  const current = manifest();
  const query = [["limit", "10"], ["anchor", "older&sealed"]];
  assert.equal(buildRoute(current, "v2.tasks.detail", { task: "task", query: [] }).path, "/v2/tasks/task");
  assert.equal(buildRoute(current, "v2.tasks.detail", { task: "task", query: [], ifNoneMatch: '"one"' }).ifNoneMatch, '"one"');
  for (const [operation, suffix] of [["v2.tasks.timeline", "timeline"], ["v2.tasks.comments", "comments"]]) {
    const route = buildRoute(current, operation, { task: "task%", query });
    assert.equal(route.path, `/v2/tasks/task%25/${suffix}?limit=10&anchor=older%26sealed`);
    assert.equal(route.method, "GET");
    assert.equal(route.body, undefined);
  }
  assert.throws(() => buildRoute(current, "v2.tasks.detail", { task: "task", query }), { code: "invalid_params" });
  assert.throws(() => buildRoute(current, "v2.tasks.timeline", { task: "task", query, ifNoneMatch: '"one"' }), { code: "invalid_params" });
  assert.throws(() => buildRoute(current, "v2.tasks.timeline", { task: "task", query: [["after", "a"], ["after", "b"]] }),
    { code: "invalid_params" });
});

test("native task record reads preserve the ETag on both 200 and 304", async () => {
  const options = { taskDetail: true, v2: true, apiEnvelope: true };
  const task = { id: "t" };
  const headers = { ETag: '"one"', "Content-Type": "application/json" };
  const fetch = async () => new Response(JSON.stringify(task), { headers });
  assert.deepEqual(await jsonRequest(fetch, "https://device.example/v2/tasks/t", options), { task, etag: '"one"' });
  const unchanged = async () => new Response(null, { status: 304, headers });
  assert.deepEqual(await jsonRequest(unchanged, "https://device.example/v2/tasks/t", options), { unchanged: true, etag: '"one"' });
});
