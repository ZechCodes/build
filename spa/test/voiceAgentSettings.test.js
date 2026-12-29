// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { updateUiState } from "../src/core/localUiState.js";
import { readUiRecord, wipeUiRecords } from "../src/core/localUiStore.js";
import { captureSettingsAccount } from "../src/core/settingsAccount.js";
import { readVoiceSettings, saveVoiceSettings, voiceSettingsAddress, watchVoiceSettings } from "../src/core/voiceAgent/settings.js";
import { createVoicePolicy, VOICE_PERMISSION_ROWS, voicePermission } from "../src/core/voiceAgent/policy.js";

let A;
let accountNumber = 2;
beforeEach(() => { A = `00000000-0000-4000-8000-${String(++accountNumber).padStart(12, "0")}`; });
const B = "00000000-0000-4000-8000-000000000002";
const provider = { deviceId: "goblin", model: "EdgeIn-Omni-2B-INT8" };

function signIn(id) {
  const meta = document.querySelector('meta[name="build-account-id"]') ?? document.createElement("meta");
  meta.name = "build-account-id";
  meta.content = id;
  document.head.append(meta);
  App.accountEpoch += 1;
  return captureSettingsAccount();
}

afterEach(() => signIn(""));

it("persists settings per account, merges concurrent edits and fences an account switch", async () => {
  const account = signIn(A);
  expect(await readVoiceSettings(account)).toMatchObject({ enabled: false, revision: 0, permissions: {} });
  expect(await readUiRecord(voiceSettingsAddress(A))).toBeUndefined();
  await Promise.all([
    saveVoiceSettings(account, { enabled: true, provider, permissions: { lookup: "always" } }),
    saveVoiceSettings(account, { permissions: { message: "never" } }),
  ]);
  expect(await readVoiceSettings(account)).toMatchObject({
    enabled: true, provider, revision: 2, permissions: { lookup: "always", message: "never" },
  });
  const other = signIn(B);
  expect(await readVoiceSettings(account)).toBeNull();
  expect(await saveVoiceSettings(account, { enabled: false })).toBe(false);
  await wipeUiRecords();
  expect(await readVoiceSettings(other)).toMatchObject({ enabled: false, permissions: {} });
  expect(await readVoiceSettings(signIn(A))).toMatchObject({ enabled: true, provider });
});

it("restores Always only for the same account, device, service and binding", async () => {
  const account = signIn(A);
  const service = { deviceId: "fixture-device", model: "Fixture voice", serviceId: "studio",
    binding: "3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8" };
  const select = (choice) => saveVoiceSettings(account, { provider: choice, selectService: true });
  await select(service);
  await saveVoiceSettings(account, { target: service, enabled: true, permissions: { create: "always" } });
  const variants = [
    { ...service, deviceId: "another-device" },
    { ...service, serviceId: "another-service" },
    { ...service, binding: "7a76a042-db11-4da6-8f01-171a29b7af44" },
  ];
  for (const choice of variants) {
    await select(choice);
    expect(await readVoiceSettings(account)).toMatchObject({ enabled: false, permissions: { create: "ask" } });
  }
  await select({ ...service, model: "Renamed fixture" });
  expect(await readVoiceSettings(account)).toMatchObject({ enabled: false, permissions: { create: "always" } });
  const other = signIn(B);
  await saveVoiceSettings(other, { provider: service, selectService: true });
  expect(await readVoiceSettings(other)).toMatchObject({ enabled: false, permissions: { create: "ask" } });
});

it("speaks every kind of update until one is turned off, and keeps each choice", async () => {
  const account = signIn(A);
  const spoken = { decision: "spoken", blocker: "spoken", review: "spoken", finished: "spoken" };
  expect((await readVoiceSettings(account)).announcements).toEqual(spoken);
  await Promise.all([
    saveVoiceSettings(account, { announcements: { finished: "off" } }),
    saveVoiceSettings(account, { announcements: { review: "off" } }),
  ]);
  await saveVoiceSettings(account, { announcements: { blocker: "loudly", other: "spoken" } });
  await saveVoiceSettings(account, { enabled: true });
  expect((await readVoiceSettings(account)).announcements).toEqual({ ...spoken, finished: "off", review: "off" });
});

it("stays quiet for a saved update choice it cannot read", async () => {
  const account = signIn(A);
  await updateUiState(voiceSettingsAddress(A), () => ({ version: 1, revision: 1, announcements: { finished: "later", review: "spoken" } }));
  expect((await readVoiceSettings(account)).announcements).toMatchObject({ finished: "off", review: "spoken" });
});

it("stops voice in this tab immediately on disable and reports committed changes", async () => {
  const account = signIn(A);
  const listener = vi.fn();
  await saveVoiceSettings(account, { enabled: true });
  const stop = watchVoiceSettings(account, listener);
  await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true })));
  const disabled = saveVoiceSettings(account, { enabled: false });
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  await disabled;
  await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith(awaitableRecord()));
  stop();
});

function awaitableRecord() {
  return expect.objectContaining({ enabled: false, revision: expect.any(Number) });
}

it("maps every tool to exactly one row and validates every choice", () => {
  const tools = VOICE_PERMISSION_ROWS.flatMap(({ tools }) => tools);
  expect(tools).toHaveLength(19);
  expect(new Set(tools).size).toBe(19);
  for (const { key, tools } of VOICE_PERMISSION_ROWS) {
    for (const name of tools) {
      for (const value of ["always", "ask", "never"]) {
        expect(voicePermission({ [key]: value }, name)).toBe(value);
      }
      expect(voicePermission({ [key]: "bogus" }, name)).toBe("ask");
      expect(voicePermission({}, name)).toBe("ask");
    }
  }
  expect(voicePermission({}, "toString")).toBe("never");
  expect(voicePermission({}, "set_voice_settings")).toBe("never");
});

it("offers permitted tools and reads the policy again at a dispatch boundary", async () => {
  const account = signIn(A);
  const policy = createVoicePolicy({ account });
  const action = vi.fn(() => "ran");
  await saveVoiceSettings(account, { enabled: true, permissions: { lookup: "always", navigate: "never" } });
  expect(await policy.offered(["read_task", "navigate", "send_instruction", "mystery"]))
    .toEqual(["read_task", "send_instruction"]);
  expect(await policy.dispatch("read_task", action)).toEqual({ status: "ran", value: "ran" });
  expect(await policy.dispatch("navigate", action)).toEqual({ status: "denied" });
  const preview = await policy.dispatch("send_instruction", action);
  expect(preview).toMatchObject({ status: "ask" });
  expect(action).toHaveBeenCalledTimes(1);
  await saveVoiceSettings(account, { permissions: { message: "always" } });
  expect(await policy.dispatch("send_instruction", action, preview.revision)).toEqual({ status: "stale" });
  expect(action).toHaveBeenCalledTimes(1);
  expect(await policy.dispatch("send_instruction", action)).toEqual({ status: "ran", value: "ran" });
  await saveVoiceSettings(account, { permissions: { message: "ask" } });
  const fresh = await policy.dispatch("send_instruction", action);
  expect(await policy.dispatch("send_instruction", action, fresh.revision)).toEqual({ status: "ran", value: "ran" });
  signIn(B);
  expect(await policy.dispatch("read_task", action)).toEqual({ status: "denied" });
  expect(action).toHaveBeenCalledTimes(3);
});

it("denies an unreadable policy and rechecks the caller after the read", async () => {
  const account = signIn(A);
  let current = true;
  const policy = createVoicePolicy({ account, isCurrent: () => current });
  const action = vi.fn();
  await saveVoiceSettings(account, { enabled: true, permissions: { lookup: "always" } });
  const pending = policy.dispatch("read_task", action);
  current = false;
  expect(await pending).toEqual({ status: "denied" });
  const unreadable = createVoicePolicy({ account, read: () => Promise.reject(Error("IndexedDB failed")) });
  expect(await unreadable.dispatch("read_task", action)).toEqual({ status: "denied" });
  expect(await unreadable.offered(["read_task"])).toEqual([]);
  expect(action).not.toHaveBeenCalled();
});

it("commits the visible initial choices with the first click and uses later changes immediately", async () => {
  const account = signIn(A);
  const act = vi.fn();
  const policy = createVoicePolicy({ account });
  await saveVoiceSettings(account, { enabled: true, permissions: { message: "never" } }, { useInitialPermissions: true });
  expect(await policy.dispatch("read_task", act)).toMatchObject({ status: "ran" });
  expect(await policy.dispatch("send_instruction", act)).toEqual({ status: "denied" });
  const update = saveVoiceSettings(account, { permissions: { lookup: "never" } }, { useInitialPermissions: true });
  expect(await policy.dispatch("read_task", act)).toEqual({ status: "denied" });
  await update;
  expect(await policy.dispatch("read_task", act)).toEqual({ status: "denied" });
  expect(act).toHaveBeenCalledTimes(1);
});
