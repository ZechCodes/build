// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { capabilitiesOf, create } from "../src/core/bridgeApi/v1/index.js";
import {
  adoptBridgeSelection, adoptDeviceSession, greetingInFlight, resetDeviceContexts,
} from "../src/core/deviceContexts.js";
import { wipeCache } from "../src/core/localCache.js";
import * as secretSupport from "../src/core/secretSupport.js";
import { deviceId, hello, readResult, required, submit } from "./taskSecretFixtures.js";

const { readSecretSupport } = secretSupport;

afterEach(async () => {
  resetDeviceContexts();
  await wipeCache();
});

function adopt(call = vi.fn(async () => readResult)) {
  const context = adoptDeviceSession({ deviceId, call, close() {} });
  return { context, call };
}

function publish(context, greeting) {
  const authority = greetingInFlight(context);
  adoptBridgeSelection(context, { version: greeting.api_version }, create(context.call, greeting), authority);
}

it.each(required)("requires the advertised %s capability independently of environment scope", name => {
  const partial = { ...hello, capabilities: hello.capabilities.filter(item => item !== name) };
  expect(capabilitiesOf(partial).tasks.secretAttachments).toBe(false);
  expect(capabilitiesOf(hello).tasks.secretAttachments).toBe(true);
});

it("requires the metadata event and records a complete, per-device greeting for offline paint", async () => {
  const { context } = adopt();
  publish(context, hello);
  await vi.waitFor(async () => expect(await readSecretSupport(deviceId)).toMatchObject({ taskAttachments: true, taskBodyAttachments: true }));
  resetDeviceContexts();
  expect(await readSecretSupport(deviceId)).toMatchObject({ taskAttachments: true, taskBodyAttachments: true });
  expect((await readSecretSupport("other-device")).taskAttachments).toBeFalsy();
  const next = adopt().context;
  publish(next, { ...hello, events: [] });
  await vi.waitFor(async () => expect(await readSecretSupport(deviceId)).toMatchObject({ taskAttachments: false, taskBodyAttachments: false }));
});

it("keeps the cached support record when the current greeting is incompatible", async () => {
  const { context } = adopt();
  await secretSupport.rememberTaskSecretSupport(deviceId, capabilitiesOf(hello));
  const save = vi.spyOn(secretSupport, "rememberTaskSecretSupport");
  try {
    adoptBridgeSelection(context, { version: "4.0.0", unsupported: "app" }, null, greetingInFlight(context));
    await Promise.all(save.mock.results.map(result => result.value));
    expect(await readSecretSupport(deviceId)).toMatchObject({ taskAttachments: true, taskBodyAttachments: true });
  } finally {
    save.mockRestore();
  }
});

it("refuses a held secret submit after a downgrade and keeps the ordinary path available", async () => {
  const { context, call } = adopt();
  publish(context, hello);
  const held = context.rpc("tasks.comment", submit);
  publish(context, { ...hello, capabilities: required.filter(name => name !== "tasks.secretAttachments") });
  await expect(held).rejects.toMatchObject({ code: "unknown_method" });
  expect(call).not.toHaveBeenCalled();
  await expect(context.rpc("tasks.comment", { task_id: submit.task_id, body: "ordinary comment" })).resolves.toEqual(readResult);
});

it("requires the body precondition, waiting-on and placement capabilities alongside task secrets", async () => {
  const { context, call } = adopt();
  publish(context, { ...hello, capabilities: required });
  await expect(context.rpc("tasks.update", { ...submit, secret_ids: [], expected_body_hash: "hash", expected_secret_ids: [] })).rejects.toThrow(/bridge/i);
  await expect(context.rpc("tasks.create", { ...submit, waiting_on: ["prerequisite"] })).rejects.toThrow(/bridge/i);
  await expect(context.rpc("tasks.create", { ...submit, parent_task_id: "parent-task" })).rejects.toThrow(/placement/i);
  expect(call).not.toHaveBeenCalled();
});

it("rechecks the greeting and form at carrier handoff and after a fixture reply", async () => {
  let handoff;
  let current = true;
  const call = vi.fn(async (_method, _params, { assertCurrent }) => {
    await new Promise(resolve => { handoff = resolve; });
    assertCurrent();
    return readResult;
  });
  const { context } = adopt(call);
  publish(context, hello);
  const held = context.rpc("tasks.secretDetail", { task_id: submit.task_id }, { assertCurrent: () => {
    if (!current) throw new Error("Form changed");
  } });
  const refused = expect(held).rejects.toThrow("Form changed");
  await vi.waitFor(() => expect(handoff).toBeTypeOf("function"));
  current = false;
  handoff();
  await refused;
});

it("keeps sealed creates and reference submissions off the generic write adapter", async () => {
  const call = vi.fn(async () => readResult);
  const writeOperations = { submit: vi.fn() };
  const adapter = create(call, { ...hello, capabilities: [...hello.capabilities, "bridge.epoch"],
    ack_confirm_methods: ["secrets.create", "tasks.comment"] }, { writeOperations });
  await expect(adapter.call("secrets.create", { scope: { kind: "task" }, sealed_payload: "synthetic sealed upload" })).resolves.toEqual(readResult);
  await expect(adapter.call("tasks.comment", submit)).resolves.toEqual(readResult);
  expect(writeOperations.submit).not.toHaveBeenCalled();
});

it("accepts the bounded detail and reference-only submit fixtures on a current greeting", async () => {
  const { context, call } = adopt();
  publish(context, hello);
  await expect(context.rpc("tasks.secretDetail", { task_id: submit.task_id, timeline_anchor: "comment-fixture" })).resolves.toEqual(readResult);
  await expect(context.rpc("tasks.comment", submit)).resolves.toEqual(readResult);
  expect(call.mock.calls.map(([method, params]) => ({ method, params }))).toEqual([
    { method: "tasks.secretDetail", params: { task_id: submit.task_id, timeline_anchor: "comment-fixture" } },
    { method: "tasks.comment", params: submit },
  ]);
});
