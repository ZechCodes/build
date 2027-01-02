import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openHttpSession, validateHttpOpening } from "../src/core/httpSession.js";
import { syncDiagnostics } from "../src/core/syncDiagnostics.js";
import resources from "../../fixtures/api/http/resource-manifest.json";
import currentGreeting from "../../fixtures/api/v1/session.hello.json";
import previousWire from "../../fixtures/api/history/verbs-3.48.json";
import optional from "../../fixtures/api/http/optional-operations.json";
import { createHttpRoutes } from "../src/core/httpRoutes.js";
import { selectAdapter } from "../src/core/bridgeApi/index.js";

const spaceOperations = ["project_set_space", "space_key_get", "space_key_install"];
const iconOperations = ["icon_list", "icon_read", "icon_set"];
const pinOperations = ["conversation_set_inbox_pin", "tasks_set_inbox_pin"];
const inventoryOperation = "secrets_inventory";
const editOperation = "secrets_edit";
const managementOperations = [inventoryOperation, editOperation];
const failedMessageDismissal = "thread_dismiss_failed";
const preferenceOperation = "workspace_set_auto_suspend";
const suspensionOperations = ["workspace_resume", "workspace_suspend", preferenceOperation];
const riftInstallOperations = ["bridge_install_rift", "bridge_rift_install_status"];
// Since 3.61.0: metric history, project activity and disk use.
const detailOperations = ["device_metrics_history", "project_activity", "project_activity_commits", "project_disk", "project_measure_disk"];
// Since 3.62.0: snoozes and chats ended by hand.
const inboxActionOperations = ["conversation_complete", "conversation_snooze", "conversation_unsnooze", "tasks_snooze", "tasks_unsnooze"];
// Since 3.68.0: published pages and assets.
const libraryOperations = ["project_asset_read", "project_library", "project_page"];
// Since 3.69.0; a bridge with alerts turned off withholds them (#424).
const snoozeOperations = ["alerts_snooze", "alerts_unsnooze"];
const alertOperations = ["alerts_answer", "alerts_clear", "alerts_list", "conversation_set_level", "tasks_set_level"];
// Since 3.70.0: where the user's own messages are.
const userMessagesOperation = "thread_user_messages";
// Since 3.72.0: recordings turned into text on the device.
const transcriptionOperations = ["transcription_cancel", "transcription_configure", "transcription_settings", "transcription_start", "transcription_status"];
// Since 3.73.0: installing Build's own transcription engine.
const engineOperations = ["transcription_engine_cancel", "transcription_engine_install", "transcription_engine_remove", "transcription_engine_status"];
// Since 3.74.0: live dictation on this opening.
const liveOperations = ["transcription_live_append", "transcription_live_cancel", "transcription_live_start", "transcription_live_status"];
const webhookOperations = ["webhooks_calls", "webhooks_delete", "webhooks_list", "webhooks_rotate"];
const previousCapabilities = previousWire.capabilities.filter((name) => name !== "secrets.management");

const readOnlyGreeting = {
  api_version: "3.45.0",
  capabilities: previousCapabilities.filter((name) => !["tasks.secretAttachments", "agents.turnOpen", "secrets.inventory", "secrets.edit"].includes(name)),
};

const manifest = { version: 1, operations: [
  { method: "ping", operationId: "ping", verb: "GET", path: "/v1/health", pathParams: [], queryParams: [], body: "remaining" },
  { method: "tasks.update", operationId: "updateTask", verb: "PATCH", path: "/v1/tasks/{task_id}", pathParams: ["task_id"], queryParams: [], body: "remaining" },
], exclusions: [] };
const greeting = { api_version: "3.24.0", capabilities: ["bridge.epoch"], bridge_epoch: "epoch", journal_incarnation: "journal", ack_confirm_methods: [] };
const opening = { session_id: "session", opening_generation: "opening", grant_expires_at: new Date(Date.now() + 30000).toISOString(), greeting,
  transport: { resource_manifest_version: 1, operation_ids: ["ping", "updateTask"], terminal: "webrtc", durable_events: false } };
const make = (changes = {}) => {
  let consume;
  const endpoint = {
    identity: { deviceId: "device" }, open: vi.fn().mockResolvedValue(opening),
    subscribe: vi.fn(async (_opening, listener) => { consume = listener; await listener({ event: "hello", data: { durable: false, recovery: "current_state_refresh", bridge_epoch: "epoch", opening_generation: "opening" } }); return { binding: "stream", close: vi.fn() }; }),
    request: vi.fn().mockResolvedValue({ ok: true, result: {}, bridge_epoch: "epoch" }), close: vi.fn(), ...changes,
  };
  return { endpoint, event: (value) => consume(value) };
};
const open = (endpoint, options = {}) => openHttpSession({ endpoint, routes: createHttpRoutes(manifest), ...options });

describe("HTTPS sync timing", () => {
  let session, request;
  beforeEach(async () => {
    const { endpoint } = make({ open: vi.fn().mockResolvedValue({ ...opening, transport: resources.transport }) });
    request = endpoint.request;
    session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
    syncDiagnostics.ring(true);
  });
  afterEach(() => {
    session.close();
    syncDiagnostics.ring(false);
    syncDiagnostics.clear();
    vi.useRealTimers();
  });

  it("times the refresh wait and the call separately without recording HTTP data", async () => {
    request.mockResolvedValueOnce({ ok: true, bridge_epoch: "epoch", result: { body: "private content" } });
    const answer = session.rawCall("sync.changes", { scope: { kind: "task", task_id: "private-id" }, cursor: "private cursor" });
    const queued = syncDiagnostics.report().periods[0];
    session.allowRefresh();
    expect(await answer).toEqual({ body: "private content" });
    expect(queued.slowest).toMatchObject([
      { verb: "sync.changes", kind: "task", queued: expect.any(Number), start: null, settlement: null },
    ]);
    const report = syncDiagnostics.report();
    expect(report.periods[0]).toMatchObject({
      items: { queued: 1, settled: 1, unsettled: 0 },
      slowest: [{ start: expect.any(Number), receipt: null, settlement: expect.any(Number), outcome: "reply" }],
    });
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("settles refused and timed-out reads without copying errors or inventing receipts", async () => {
    vi.useFakeTimers();
    session.allowRefresh();
    request.mockResolvedValueOnce({ error: "private refusal", error_code: "busy" })
      .mockReturnValueOnce(new Promise(() => {}));
    await expect(session.rawCall("board.list")).rejects.toMatchObject({ bridgeRefusal: true });
    const failed = expect(session.rawCall("board.list", {}, { timeoutMs: 5 })).rejects.toMatchObject({ timedOut: true });
    await vi.advanceTimersByTimeAsync(5);
    await failed;
    const report = syncDiagnostics.report();
    expect(report.items).toMatchObject({ queued: 2, settled: 2, unsettled: 0 });
    expect(report.periods[0].slowest).toEqual(expect.arrayContaining([
      expect.objectContaining({ verb: "board.list", receipt: null, outcome: "reply" }),
      expect.objectContaining({ verb: "board.list", receipt: null, outcome: "path-timeout" }),
    ]));
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("settles cancellation during the refresh wait without marking the call sent", async () => {
    const controller = new AbortController();
    const answer = session.rawCall("board.list", {}, { signal: controller.signal });
    controller.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();
    expect(syncDiagnostics.report().periods[0]).toMatchObject({
      items: { queued: 1, settled: 1, unsettled: 0 },
      slowest: [{ start: null, receipt: null, settlement: expect.any(Number), outcome: null }],
    });
  });
});

describe("HTTP session adapter and fences", () => {
  it("forwards progress on the current authenticated event stream to operation cache listeners", async () => {
    const { endpoint, event } = make(); const session = await open(endpoint);
    const writes = vi.fn(); session.onWriteFrame(writes);
    const progress = { type: "writes.progress", bridge_epoch: "epoch", operation_id: "attempt", progress: [{ step: "workspace", state: "running" }] };
    await event({ event: "operation", data: progress });
    expect(writes).toHaveBeenCalledExactlyOnceWith(progress);
    session.close(); await event({ event: "operation", data: progress });
    expect(writes).toHaveBeenCalledOnce();
  });
  it("activates producers once through the actual hello resource after stream readiness", async () => {
    const helloRoute = { method: "session.hello", operationId: "hello", verb: "POST", path: "/v1/session-greetings", pathParams: [], queryParams: [], body: "remaining" };
    const { endpoint } = make({
      open: vi.fn().mockResolvedValue({ ...opening, transport: { ...opening.transport, operation_ids: [...opening.transport.operation_ids, "hello"] } }),
      request: vi.fn().mockResolvedValue({ ok: true, result: greeting, bridge_epoch: "epoch" }),
    });
    const session = await openHttpSession({ endpoint, routes: createHttpRoutes({ ...manifest, operations: [...manifest.operations, helloRoute] }) });
    expect(endpoint.request).not.toHaveBeenCalled();
    const first = session.rawCall("session.hello", { changes: "subscriptions" });
    const second = session.rawCall("session.hello", { changes: "subscriptions" });
    expect(first).toBe(second);
    expect(await first).toEqual(greeting);
    expect(endpoint.request).toHaveBeenCalledOnce();
    expect(endpoint.request.mock.calls[0][2].subscriptionId).toBe("stream");
    session.close();
    await expect(session.rawCall("session.hello")).rejects.toMatchObject({ uncertain: false });
  });
  it("requires a complete authenticated resource inventory before streaming", async () => {
    for (const transport of [undefined, { ...opening.transport, operation_ids: ["ping"] }, { ...opening.transport, resource_manifest_version: 2 }]) {
      const { endpoint } = make({ open: vi.fn().mockResolvedValue({ ...opening, transport }) });
      await expect(open(endpoint)).rejects.toMatchObject({ code: "unsupported" });
      expect(endpoint.subscribe).not.toHaveBeenCalled();
      expect(endpoint.close).toHaveBeenCalled();
    }
  });

  it("refuses live audio locally when the opening omits its optional route", async () => {
    const operation_ids = resources.transport.operation_ids.filter((name) => name !== "transcription_live_append");
    const { endpoint } = make({
      open: vi.fn().mockResolvedValue({ ...opening, transport: { ...resources.transport, operation_ids } }),
    });
    const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
    session.allowRefresh();
    await expect(session.rawCall("transcription.live_append", { session_id: "live", audio_b64: "AAA=", sequence: 0 }))
      .rejects.toMatchObject({ code: "unsupported" });
    expect(endpoint.request).not.toHaveBeenCalled();
    session.close();
  });

  it("keeps failed-message dismissal optional for older HTTP openings", async () => {
    const dismissalRoute = {
      method: "thread.dismiss_failed", operationId: failedMessageDismissal, verb: "POST",
      path: "/v1/entities/{entity_id}/failed-message-dismissals", pathParams: ["entity_id"],
      queryParams: [], body: "remaining",
    };
    const routes = createHttpRoutes({ ...manifest, operations: [...manifest.operations, dismissalRoute] });
    const { endpoint } = make();
    const session = await openHttpSession({ endpoint, routes });
    session.allowRefresh();
    await expect(session.rawCall("thread.dismiss_failed", { entity_id: "run", sequence: 31 }))
      .rejects.toMatchObject({ code: "unsupported" });
    expect(endpoint.request).not.toHaveBeenCalled();
    session.close();
  });

  it("opens a bridge that withholds the webhook operations and refuses their calls locally", async () => {
    const advertised = resources.transport.operation_ids.filter((id) => !webhookOperations.includes(id));
    expect(advertised).toHaveLength(resources.operations.length - webhookOperations.length);
    const { endpoint } = make({
      open: vi.fn().mockResolvedValue({ ...opening, transport: { ...resources.transport, operation_ids: advertised } }),
    });
    const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
    session.allowRefresh();
    for (const [method, params] of [
      ["webhooks.list", {}], ["webhooks.calls", { hook_id: "hk_1" }],
      ["webhooks.delete", { hook_id: "hk_1" }], ["webhooks.rotate", { hook_id: "hk_1" }],
    ]) {
      await expect(session.rawCall(method, params)).rejects.toMatchObject({ code: "unsupported" });
    }
    expect(endpoint.request).not.toHaveBeenCalled();
    session.close();
  });

  it("accepts the current and older operation sets while enforcing baseline operations", () => {
    const routes = createHttpRoutes(resources);
    const all = resources.transport.operation_ids;
    expect(all).toHaveLength(235);
    const beforeSpaces = all.filter(id => !spaceOperations.includes(id));
    expect(beforeSpaces).toHaveLength(232);
    const beforeIcons = beforeSpaces.filter(id => !iconOperations.includes(id));
    expect(beforeIcons).toHaveLength(229);
    const beforeRename = beforeIcons.filter(id => id !== "agent_rename");
    expect(beforeRename).toHaveLength(228);
    const beforePreference = beforeRename.filter(id => id !== preferenceOperation);
    expect(beforePreference).toHaveLength(227);
    const beforePins = beforePreference.filter(id => !pinOperations.includes(id));
    expect(beforePins).toHaveLength(225);
    const beforeSuspension = beforePins.filter((id) => !suspensionOperations.includes(id));
    expect(beforeSuspension).toHaveLength(223);
    const beforeSetup = beforeSuspension.filter((id) => id !== "connections_setup");
    expect(beforeSetup).toHaveLength(222);
    const beforeSnooze = beforeSetup.filter((id) => !snoozeOperations.includes(id));
    expect(beforeSnooze).toHaveLength(220);
    expect(all).toEqual(expect.arrayContaining(webhookOperations));
    const withoutVoice = beforeSnooze.filter((id) => id !== "voice_services_list");
    expect(withoutVoice).toHaveLength(219);
    const withoutPreview = withoutVoice.filter((id) => id !== "project_delete_preview");
    expect(withoutPreview).toHaveLength(218);
    const withoutLive = withoutPreview.filter((id) => !liveOperations.includes(id));
    expect(withoutLive).toHaveLength(214);
    const withoutEngine = withoutLive.filter((id) => !engineOperations.includes(id));
    expect(withoutEngine).toHaveLength(210);
    const withoutTranscription = withoutEngine.filter((id) => !transcriptionOperations.includes(id));
    expect(withoutTranscription).toHaveLength(205);
    const withoutUserMessages = withoutTranscription.filter((id) => id !== userMessagesOperation);
    expect(withoutUserMessages).toHaveLength(204);
    const withoutAlerts = withoutUserMessages.filter((id) => !alertOperations.includes(id));
    expect(withoutAlerts).toHaveLength(199);
    const withoutLibrary = withoutAlerts.filter((id) => !libraryOperations.includes(id));
    expect(withoutLibrary).toHaveLength(196);
    const withoutFiling = withoutLibrary.filter((id) => id !== "tasks_file");
    expect(withoutFiling).toHaveLength(195);
    const withoutInboxActions = withoutFiling.filter((id) => !inboxActionOperations.includes(id));
    expect(withoutInboxActions).toHaveLength(190);
    const withoutDetails = withoutInboxActions.filter((id) => !detailOperations.includes(id));
    expect(withoutDetails).toHaveLength(185);
    const withoutMetrics = withoutDetails.filter((id) => id !== "device_metrics");
    expect(withoutMetrics).toHaveLength(184);
    const before = withoutMetrics.filter((id) => !riftInstallOperations.includes(id));
    expect(before).toHaveLength(182);
    const withheld = before.filter((id) => !webhookOperations.includes(id));
    expect(withheld).toHaveLength(178);
    const at = (api_version, operation_ids) => ({ ...opening, greeting: { ...opening.greeting, api_version }, transport: { ...resources.transport, operation_ids } });
    expect(() => validateHttpOpening(at("3.94.0", beforeIcons), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.93.0", beforeRename), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.91.0", beforePins), routes)).not.toThrow();
    expect(() => validateHttpOpening(at(currentGreeting.result.api_version, all), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.92.0", beforePreference), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.90.0", beforeSuspension), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.82.0", beforeSnooze), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.81.0", beforeSnooze), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.81.0", withoutVoice), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.80.0", withoutVoice), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.77.0", withoutVoice), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.76.0", withoutPreview), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.74.0", withoutPreview), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.73.0", withoutLive), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.72.0", withoutEngine), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.71.0", withoutTranscription), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.70.0", withoutTranscription), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.69.0", withoutUserMessages), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.69.0", withoutAlerts), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.68.0", withoutAlerts), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.67.0", withoutLibrary), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.64.0", withoutLibrary), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.63.0", withoutFiling), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.62.0", withoutFiling), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.61.0", withoutInboxActions), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.60.0", withoutDetails), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.58.0", withoutMetrics), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.56.0", before), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.54.0", withheld), routes)).not.toThrow();
    expect(() => validateHttpOpening(at("3.54.0", withheld.filter((id) => id !== "tasks_get")), routes)).toThrow(expect.objectContaining({ code: "unsupported" }));
  });

  it("refuses an opening missing any operation outside the shared optional fixture", () => {
    expect(optional.legacy_client_optional).toEqual([
      ...spaceOperations, ...iconOperations, "agent_rename", ...pinOperations, ...suspensionOperations, "connections_setup", "tasks_secretDetail", ...managementOperations, "project_set_task_stall_thresholds", "tasks_dismiss_ask", failedMessageDismissal, "tasks_file", ...riftInstallOperations, "device_metrics", ...detailOperations, ...inboxActionOperations, ...libraryOperations, userMessagesOperation, ...transcriptionOperations, ...engineOperations, ...liveOperations, "project_delete_preview",
    ]);
    expect(optional.bridge_withheld).toEqual([...alertOperations.slice(0, 3), ...snoozeOperations, ...alertOperations.slice(3), "voice_services_list", ...webhookOperations]);
    const allowed = new Set([...optional.legacy_client_optional, ...optional.bridge_withheld]);
    const routes = createHttpRoutes(resources);
    const accepts = (id) => {
      const transport = { ...resources.transport, operation_ids: resources.transport.operation_ids.filter((other) => other !== id) };
      try { validateHttpOpening({ ...opening, transport }, routes); return true; } catch (error) { expect(error.code).toBe("unsupported"); return false; }
    };
    const accepted = resources.operations.map(({ operationId }) => operationId).filter(accepts);
    expect(accepted).toEqual(resources.operations.map(({ operationId }) => operationId).filter((id) => allowed.has(id)));
    expect(accepted).toHaveLength(63);
  });

  it("hides spaces on an opening missing any one of the optional routes", async () => {
    const offered = { ...currentGreeting.result, bridge_epoch: "epoch" };
    for (const missing of [null, ...spaceOperations]) {
      const transport = { ...resources.transport, operation_ids: resources.transport.operation_ids.filter((id) => id !== missing) };
      const { endpoint } = make({ open: vi.fn().mockResolvedValue({ ...opening, transport, greeting: offered }) });
      const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
      const adapter = session.installAdapter(selectAdapter(offered));
      expect(adapter.capabilities.spaces.v1).toBe(missing === null);
      session.close();
    }
  });

  it("hides icons on an opening missing any one of the optional routes", async () => {
    const offered = { ...currentGreeting.result, bridge_epoch: "epoch" };
    for (const missing of [null, ...iconOperations]) {
      const transport = { ...resources.transport, operation_ids: resources.transport.operation_ids.filter((id) => id !== missing) };
      const { endpoint } = make({ open: vi.fn().mockResolvedValue({ ...opening, transport, greeting: offered }) });
      const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
      const adapter = session.installAdapter(selectAdapter(offered));
      expect(adapter.capabilities.icons.v1).toBe(missing === null);
      session.close();
    }
  });

  it("opens legacy peers and read-only peers while requiring every baseline operation", async () => {
    const readId = "tasks_secretDetail";
    const baseline = resources.operations.filter(({ operationId }) =>
      ![...spaceOperations, ...iconOperations, "agent_rename", ...pinOperations, ...suspensionOperations, "connections_setup", readId, ...managementOperations, "project_set_task_stall_thresholds", "tasks_dismiss_ask", failedMessageDismissal, "tasks_file", ...webhookOperations, ...alertOperations, ...snoozeOperations, ...riftInstallOperations, "device_metrics", ...detailOperations, ...inboxActionOperations, ...libraryOperations, userMessagesOperation, ...transcriptionOperations, ...engineOperations, ...liveOperations, "project_delete_preview", "voice_services_list"].includes(operationId));
    expect(baseline).toHaveLength(172);
    const legacyTransport = { ...resources.transport, operation_ids: baseline.map((operation) => operation.operationId) };
    const readGreeting = { ...greeting, ...readOnlyGreeting };
    const legacyGreeting = { ...readGreeting, api_version: "3.44.0", capabilities: readGreeting.capabilities.filter(name => name !== "tasks.secretDetail") };
    expect(readGreeting.capabilities).toContain("tasks.secretDetail");
    expect(readGreeting.capabilities).not.toContain("tasks.secretAttachments");
    for (const [operations, transport, offered] of [
      [resources.operations, legacyTransport, legacyGreeting],
      [resources.operations, legacyTransport, readGreeting],
      [baseline, resources.transport, readGreeting],
      [resources.operations, resources.transport, readGreeting],
    ]) {
      const { endpoint } = make({
        open: vi.fn().mockResolvedValue({ ...opening, transport, greeting: offered }),
        request: vi.fn(async (_opening, { operationId }) => ({
          ok: true, result: operationId === "session_hello" ? offered : {}, bridge_epoch: "epoch",
        })),
      });
      const session = await openHttpSession({ endpoint, routes: createHttpRoutes({ ...resources, operations }) });
      session.allowRefresh();
      const received = await session.rawCall("session.hello");
      expect(received.capabilities).toEqual(offered.capabilities);
      await expect(session.rawCall("tasks.get", { task_id: "task" })).resolves.toEqual({});
      if (operations === resources.operations && transport === resources.transport) {
        await expect(session.rawCall("tasks.secretDetail", { task_id: "task", limit: 2 })).resolves.toEqual({});
        expect(endpoint.request.mock.lastCall[1]).toMatchObject({
          operationId: readId, method: "POST", path: "/v1/tasks/task/secret-detail-queries", body: { limit: 2 },
        });
      } else {
        await expect(session.rawCall("tasks.secretDetail", { task_id: "task" })).rejects.toMatchObject({ code: "unsupported" });
      }
      session.close();
    }
    const transport = { ...resources.transport, operation_ids: resources.transport.operation_ids.filter((id) => id !== "tasks_get") };
    const { endpoint } = make({ open: vi.fn().mockResolvedValue({ ...opening, transport, greeting: readGreeting }) });
    await expect(openHttpSession({ endpoint, routes: createHttpRoutes(resources) })).rejects.toMatchObject({ code: "unsupported" });
    expect(endpoint.subscribe).not.toHaveBeenCalled();
  });

  it("exposes lazy terminal access and fences it when the trusted epoch changes", async () => {
    const { endpoint } = make({
      open: vi.fn().mockResolvedValue(terminalOpening("build.term.v1")),
      openTerminal: vi.fn().mockResolvedValue({ call: vi.fn() }),
    });
    const session = await open(endpoint);
    expect(session.terminalTransport).toBe("wss");
    expect(endpoint.openTerminal).not.toHaveBeenCalled();
    await session.openTerminal();
    const [held, { signal }] = endpoint.openTerminal.mock.calls[0];
    expect(held.opening_generation).toBe(opening.opening_generation);
    session.acceptGreeting({ ...greeting, bridge_epoch: "new-epoch" });
    expect(signal.aborted).toBe(true);
    await expect(session.openTerminal()).rejects.toMatchObject({ error_code: "scope_ended" });
    session.close();
  });

  it("keeps REST available on a terminal protocol error or on an older native endpoint", async () => {
    for (const [protocol, mode, code] of [
      ["build.term.v1", "webrtc", "unsupported"],
      ["Build.Term.V1", "protocol_error", "protocol"],
    ]) {
      const { endpoint } = make({ open: vi.fn().mockResolvedValue(terminalOpening(protocol)) });
      const session = await open(endpoint);
      expect(session.terminalTransport).toBe(mode);
      await expect(session.openTerminal()).rejects.toMatchObject({ error_code: code });
      await expect(session.rawCall("ping")).resolves.toEqual({});
      session.close();
    }
  });

  it.each([opening, terminalOpening("build.term.v1")])("requires an upgrade for WSS-only HTTPS without a usable terminal carrier", async (offered) => {
    const { endpoint } = make({ open: vi.fn().mockResolvedValue(offered) });
    const session = await open(endpoint, { wssOnly: true });
    expect(session.terminalTransport).toBe("update_required");
    await expect(session.openTerminal()).rejects.toMatchObject({ error_code: "terminal_update_required" });
    await expect(session.rawCall("ping")).resolves.toEqual({});
    session.close();
  });

  it("waits for the stream hello, then supplies the greeting and explicit resource calls", async () => {
    const { endpoint } = make();
    const session = await open(endpoint); session.allowRefresh();
    expect(await session.rawCall("session.hello")).toEqual(greeting);
    await session.rawCall("tasks.update", { task_id: "task", body: "text" }, { priority: "background", write: { operation_id: "op", after: [] } });
    expect(endpoint.request).toHaveBeenCalledWith(opening, expect.objectContaining({ path: "/v1/tasks/task", body: { body: "text" } }), expect.objectContaining({ subscriptionId: "stream", priority: "background", write: { operation_id: "op", after: [] } }));
    session.close();
  });

  it("preserves typed refusals and write acknowledgments", async () => {
    const { endpoint } = make({ request: vi.fn().mockResolvedValueOnce({ ok: false, error: "precondition", error_code: "stale_body", retryable: false, details: { current: "hash" }, bridge_epoch: "epoch" })
      .mockResolvedValueOnce({ ok: true, write: { phase: "ack" }, result: { changed: true }, bridge_epoch: "epoch" }) });
    const session = await open(endpoint); session.allowRefresh();
    await expect(session.rawCall("tasks.update", { task_id: "task" })).rejects.toMatchObject({ error_code: "stale_body", details: { current: "hash" }, uncertain: false });
    const writes = [];
    session.onWriteFrame((frame) => writes.push(frame));
    expect(await session.rawCall("tasks.update", { task_id: "task" }, { write: { operation_id: "op" } })).toMatchObject({ write: { phase: "ack" } });
    expect(writes).toHaveLength(1);
    session.close();
  });

  it("ends on transient stream reset and rejects old replies without publishing", async () => {
    let resolve;
    const { endpoint, event } = make({ request: vi.fn(() => new Promise((done) => { resolve = done; })) });
    const lost = vi.fn(); const pushed = vi.fn();
    const session = await open(endpoint, { onLost: lost, onPush: pushed }); session.allowRefresh();
    const pending = session.rawCall("tasks.update", { task_id: "task" });
    const rejected = expect(pending).rejects.toMatchObject({ uncertain: true });
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    await event({ event: "reset_required", data: {} });
    resolve({ ok: true, result: { obsolete: true }, bridge_epoch: "epoch" });
    await rejected;
    expect(lost).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledWith(expect.objectContaining({ code: "stream_reset", stage: "stream" }));
    await event({ event: "event", data: { type: "changes", bridge_epoch: "epoch" } });
    expect(pushed).not.toHaveBeenCalled();
  });

  it("preserves typed admission errors without an epoch and publishes no state", async () => {
    const { endpoint } = make({ request: vi.fn().mockResolvedValue({ ok: false, error: "Stream replaced", error_code: "stream_replaced", retryable: false }) });
    const lost = vi.fn(); const pushed = vi.fn();
    const session = await open(endpoint, { onLost: lost, onPush: pushed }); session.allowRefresh();
    await expect(session.rawCall("ping")).rejects.toMatchObject({ error_code: "stream_replaced", uncertain: false });
    expect(lost).not.toHaveBeenCalled();
    expect(pushed).not.toHaveBeenCalled();
    session.close();
  });

  it("keeps overloaded refusals retryable and the session usable", async () => {
    const { endpoint } = make({ request: vi.fn()
      .mockResolvedValueOnce({ error: "Overloaded", error_code: "overloaded", retryable: true })
      .mockResolvedValueOnce({ ok: true, result: { alive: true }, bridge_epoch: "epoch" }) });
    const lost = vi.fn();
    const session = await open(endpoint, { onLost: lost });
    await expect(session.rawCall("ping")).rejects.toMatchObject({ error_code: "overloaded", retryable: true, uncertain: false });
    expect(lost).not.toHaveBeenCalled();
    expect(endpoint.close).not.toHaveBeenCalled();
    expect(await session.rawCall("ping")).toEqual({ alive: true });
    session.close();
  });

  it("retires credentials-closed streams as authorization loss", async () => {
    const { endpoint, event } = make(); const lost = vi.fn();
    const session = await open(endpoint, { onLost: lost });
    await event({ event: "reset_required", data: { reason: "credentials_closed", recovery: "current_state_refresh" } });
    expect(lost).toHaveBeenCalledWith(expect.objectContaining({ code: "authentication" }));
    const closed = vi.fn(); session.onClose(closed);
    expect(closed).toHaveBeenCalledOnce();
  });

  it("names the epoch stage when a push carries another bridge epoch", async () => {
    const { endpoint, event } = make(); const lost = vi.fn();
    await open(endpoint, { onLost: lost });
    await event({ event: "event", data: { type: "changes", bridge_epoch: "other" } });
    expect(lost).toHaveBeenCalledWith(expect.objectContaining({ code: "stream_reset", stage: "epoch" }));
  });

  it("rejects wrong epoch push/reply and wrong opening hello", async () => {
    const { endpoint, event } = make({ request: vi.fn().mockResolvedValue({ ok: true, result: {}, bridge_epoch: "other" }) });
    const pushed = vi.fn(); const session = await open(endpoint, { onPush: pushed }); session.allowRefresh();
    await expect(session.rawCall("ping")).rejects.toThrow();
    await event({ event: "event", data: { type: "changes", bridge_epoch: "other" } });
    expect(pushed).not.toHaveBeenCalled();
  });

  it("does not send after captured scope is cancelled or account replaced", async () => {
    let active = true;
    const { endpoint } = make(); const session = await open(endpoint, { isCurrent: () => active }); session.allowRefresh();
    active = false;
    await expect(session.rawCall("tasks.update", { task_id: "task" })).rejects.toMatchObject({ uncertain: false });
    expect(endpoint.request).not.toHaveBeenCalled();
    session.close();
  });

  it("holds ordinary actions until subscriptions are ready and refuses them after close", async () => {
    const { endpoint } = make(); const session = await open(endpoint);
    const pending = session.rawCall("tasks.update", { task_id: "task" });
    const rejected = expect(pending).rejects.toMatchObject({ uncertain: false });
    await Promise.resolve();
    expect(endpoint.request).not.toHaveBeenCalled();
    session.close(); session.allowRefresh();
    await rejected;
    expect(endpoint.request).not.toHaveBeenCalled();
  });
});

function terminalOpening(protocol) {
  return {
    ...opening, greeting: { ...greeting, capabilities: [...greeting.capabilities, "term.websocket"] },
    transport: { ...opening.transport, terminal_websocket: { version: 1, protocol } },
  };
}

it.each([
  [false, true, false], [true, false, false], [true, true, true],
])("gates task secrets on HTTP opening route %s and current greeting %s", async (mounted, supported, expected) => {
  const readRoute = { method: "tasks.secretDetail", operationId: "tasks_secretDetail", verb: "POST",
    path: "/v1/tasks/{task_id}/secret-detail-queries", pathParams: ["task_id"], queryParams: [], body: "remaining" };
  const { endpoint } = make({ open: vi.fn().mockResolvedValue({
    ...opening, transport: { ...opening.transport, operation_ids: [...opening.transport.operation_ids,
      ...(mounted ? [readRoute.operationId] : [])] },
  }) });
  const routes = createHttpRoutes({ ...manifest, operations: [...manifest.operations, ...(mounted ? [readRoute] : [])] });
  const session = await openHttpSession({ endpoint, routes });
  const offered = supported ? currentGreeting.result : {
    ...currentGreeting.result, ...readOnlyGreeting,
  };
  const adapter = session.installAdapter(selectAdapter(offered));
  expect(adapter.capabilities.tasks.secretAttachments).toBe(expected);
  session.close();
});

it.each([
  [managementOperations, false, true],
  [[inventoryOperation], true, false],
  [[editOperation], true, false],
  [[], true, false],
  [managementOperations, true, true],
])("negotiates management with operations %j and feature flag %s", async (mounted, feature, complete) => {
  const baseline = resources.transport.operation_ids.filter(id => !managementOperations.includes(id));
  const offered = { ...currentGreeting.result, bridge_epoch: "epoch", ...(feature ? {} : {
    api_version: "3.48.0", capabilities: previousCapabilities,
  }) };
  const { endpoint } = make({ open: vi.fn().mockResolvedValue({
    ...opening, greeting: offered,
    transport: { ...resources.transport, operation_ids: [...baseline, ...mounted] },
  }) });
  const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
  const adapter = session.installAdapter(selectAdapter(offered));
  session.allowRefresh();
  const expected = feature && complete;
  expect(adapter.capabilities.secrets.management).toBe(expected);
  await expect(session.call("tasks.get", { task_id: "task" })).resolves.toEqual({});
  endpoint.request.mockClear();

  const inventory = () => session.call("secrets.inventory", { mode: "project", project_id: "project" });
  const receipt = () => session.call("secrets.edit", { secret_id: "secret", mode: "edit_receipt" });
  if (expected) {
    await expect(inventory()).resolves.toEqual({});
    await expect(receipt()).resolves.toEqual({});
    expect(endpoint.request.mock.calls.map(([, route]) => route.operationId)).toEqual(managementOperations);
  } else {
    await expect(inventory()).rejects.toMatchObject({ code: "unsupported_feature" });
    await expect(receipt()).rejects.toMatchObject({ code: "unsupported_feature" });
    expect(endpoint.request).not.toHaveBeenCalled();
  }
  session.close();
});

it("checks the sent HTTP reply independently of the dispatch guard", async () => {
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const { endpoint } = make({ request: vi.fn(() => { entered.resolve(); return response.promise; }) });
  const session = await open(endpoint);
  session.allowRefresh();
  let editorOpen = true;
  const assertReplyCurrent = vi.fn();
  const request = session.rawCall("tasks.update", { task_id: "task" }, {
    assertCurrent() { if (!editorOpen) throw new Error("editor closed"); },
    assertReplyCurrent,
  });
  await entered.promise;
  editorOpen = false;
  response.resolve({ ok: true, result: { stored: true }, bridge_epoch: "epoch" });
  await expect(request).resolves.toEqual({ stored: true });
  expect(assertReplyCurrent).toHaveBeenCalledOnce();
  session.close();
});

describe("dedicated HTTPS voice access", () => {
  const voice = { adapter: "edgeinstant", model: "EdgeIn-Omni-2B-INT8" };
  const enabledGreeting = { ...greeting, voice, capabilities: [...greeting.capabilities, "voice.duplex.v1"] };
  const enabledOpening = { ...opening, greeting: enabledGreeting, transport: {
    ...opening.transport, voice_websocket: { version: 1, protocol: "build.voice.v1" },
  } };

  it.each([
    ["legacy Opening", opening, enabledGreeting],
    ["voice over another protocol", { ...enabledOpening, transport: { ...opening.transport, voice_websocket: { version: 2, protocol: "build.voice.v2" } } }, enabledGreeting],
    ["a greeting from another bridge process", enabledOpening, { ...enabledGreeting, bridge_epoch: "restarted" }],
  ])("does not dial or fall back for %s", async (_name, held, hello) => {
    const { endpoint } = make({ open: vi.fn().mockResolvedValue(held), voiceCurrent: () => true,
      openVoice: vi.fn(), openTerminal: vi.fn() });
    const session = await open(endpoint);
    session.acceptGreeting(hello);
    expect(session.voiceSupport()).toBeNull();
    await expect(session.openVoice({})).rejects.toMatchObject({ code: "voice_unavailable" });
    expect(endpoint.openVoice).not.toHaveBeenCalled();
    expect(endpoint.openTerminal).not.toHaveBeenCalled();
    session.close();
  });

  it.each([
    ["tools", "voice.tools.v1"],
    ["announcements", "voice.announcements.v1"],
    ["context", "voice.context.v1"],
    ["notices", "voice.notices.v1"],
    ["clock", "voice.clock.v1"],
    ["approvals", "voice.approvals.v1"],
  ])("takes %s from the Opening alone", async (name, capability) => {
    const offer = { ...enabledGreeting, capabilities: [...enabledGreeting.capabilities, capability] };
    const { endpoint } = make({ open: vi.fn().mockResolvedValue({ ...enabledOpening, greeting: offer }), voiceCurrent: () => true });
    const session = await open(endpoint);
    session.acceptGreeting(greeting);
    expect(session.voiceSupport()).toEqual({ ...voice, [name]: true });
    session.close();
  });

  it("ignores announcements only the later greeting names", async () => {
    const { endpoint } = make({ open: vi.fn().mockResolvedValue(enabledOpening), voiceCurrent: () => true });
    const session = await open(endpoint);
    session.acceptGreeting({ ...enabledGreeting, capabilities: [...enabledGreeting.capabilities, "voice.announcements.v1"] });
    expect(session.voiceSupport()).toEqual(voice);
    session.close();
  });

  it("takes voice from the Opening alone and stops offering it once a renewal drops it", async () => {
    let held = true;
    const { endpoint } = make({ open: vi.fn().mockResolvedValue(enabledOpening), voiceCurrent: () => held,
      openVoice: vi.fn().mockResolvedValue({ close: vi.fn() }) });
    const session = await open(endpoint);
    expect(session.voiceSupport()).toBeNull();
    session.acceptGreeting(greeting);
    expect(session.voiceSupport()).toEqual(voice);
    await session.openVoice({ deviceId: "device", isCurrent: () => true });
    const [opened, options] = endpoint.openVoice.mock.calls[0];
    expect(opened).toBe(enabledOpening);
    expect(options.signal.aborted).toBe(false);
    session.acceptGreeting(greeting);
    expect(options.signal.aborted).toBe(true);
    held = false;
    expect(session.voiceSupport()).toBeNull();
    session.close();
  });
});

describe("asset streams", () => {
  const streaming = (asset_stream) => vi.fn().mockResolvedValue({ ...opening, transport: { ...opening.transport, asset_stream } });

  it("offers them only for the version this client speaks", async () => {
    const fetchAsset = vi.fn();
    for (const [offer, extra] of [[undefined, { fetchAsset }], [{ version: 2 }, { fetchAsset }], [{ version: 1 }, {}]]) {
      const session = await open(make({ open: streaming(offer), ...extra }).endpoint);
      expect(session.assets).toBeNull();
      session.close();
    }
  });

  it("recognizes library assets only when the Opening offers them separately", async () => {
    const fetchAsset = vi.fn();
    const base = await streaming({ version: 1 })();
    for (const version of [undefined, 2, 1]) {
      const transport = { ...base.transport, library_asset_stream: version && { version } };
      const session = await open(make({ open: vi.fn().mockResolvedValue({ ...base, transport }), fetchAsset }).endpoint);
      expect(session.assets.library).toBe(version === 1);
      session.close();
    }
  });

  it("reads through its opening and stops with the session", async () => {
    const fetchAsset = vi.fn(async (_opening, _headers, signal) => new Response(new ReadableStream({
      start(controller) { signal.addEventListener("abort", () => controller.error(signal.reason)); },
    }), { headers: { ETag: '"one"', "Content-Length": "9", "Content-Type": "image/png" } }));
    const session = await open(make({ open: streaming({ version: 1 }), fetchAsset }).endpoint);
    const asset = await session.assets.open({ kind: "file", path: "a.png" });
    expect(fetchAsset.mock.calls[0][0]).toMatchObject({ session_id: "session" });
    const reading = asset.stream.getReader().read();
    session.close();
    await expect(reading).rejects.toMatchObject({ code: "scope_ended" });
    await expect(session.assets.open({ kind: "file", path: "a.png" })).rejects.toMatchObject({ code: "scope_ended" });
  });
});

it("selects filtered task v2 reads only when the bridge and HTTP endpoint support them", async () => {
  const v2 = "v2.tasks.list";
  const greetingV2 = { ...greeting, capabilities: [...greeting.capabilities, v2] };
  const transport = { ...resources.transport, operation_ids: [...resources.transport.operation_ids, v2] };
  for (const nativeSupportsV2 of [false, true]) {
    const { endpoint } = make({
      resourceV2: nativeSupportsV2,
      open: vi.fn().mockResolvedValue({ ...opening, greeting: greetingV2, transport }),
      request: vi.fn().mockResolvedValue(nativeSupportsV2
        ? { items: [{ id: "task" }], next_cursor: null }
        : { ok: true, result: { tasks: [] }, bridge_epoch: "epoch" }),
    });
    const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
    session.allowRefresh();
    try {
      const result = await session.rawCall("tasks.list", { project_id: "p", summary: true, status: "ready" });
      const route = endpoint.request.mock.calls[0][1];
      expect(route.operationId).toBe(nativeSupportsV2 ? v2 : "tasks_list");
      expect(result.tasks).toEqual(nativeSupportsV2 ? [{ id: "task" }] : []);
      if (nativeSupportsV2) expect(route.path).toBe("/v2/projects/p/tasks?status=ready");
    } finally { session.close(); }
  }
});

it("uses the same cache page shape for v2 history and the existing authorized HTTP read", async () => {
  const v2 = "v2.tasks.timeline";
  const greetingV2 = { ...greeting, capabilities: [...greeting.capabilities, v2] };
  const transport = { ...resources.transport, operation_ids: [...resources.transport.operation_ids, v2] };
  const task = { id: "task" };
  const timeline = [{ id: "old" }, { id: "new" }];
  for (const taskHistoryV2 of [false, true]) {
    const { endpoint } = make({
      resourceV2: true,
      taskHistoryV2,
      open: vi.fn().mockResolvedValue({ ...opening, greeting: greetingV2, transport }),
      request: vi.fn().mockResolvedValue(taskHistoryV2
        ? { task, items: timeline.toReversed(), next_cursor: "v2-page" }
        : { ok: true, result: { task, timeline, has_more: true, next_cursor: "v1-page" }, bridge_epoch: "epoch" }),
    });
    const session = await openHttpSession({ endpoint, routes: createHttpRoutes(resources) });
    session.allowRefresh();
    try {
      const result = await session.rawCall("tasks.secretDetail", { task_id: task.id, limit: 2 });
      const route = endpoint.request.mock.calls[0][1];
      expect(route.operationId).toBe(taskHistoryV2 ? v2 : "tasks_secretDetail");
      if (taskHistoryV2) expect(route.path).toBe("/v2/tasks/task/timeline?include=task%2Csecret_refs&limit=2");
      expect(result).toMatchObject({ task, timeline, has_more: true,
        next_cursor: taskHistoryV2 ? "v2-secret:v2-page" : "v1-page" });
    } finally { session.close(); }
  }
});
