// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import contract from "../../fixtures/api/voice/services.json";
import { updateUiState } from "../src/core/localUiState.js";
import { createVoicePolicy } from "../src/core/voiceAgent/policy.js";
import { VOICE_PERMISSION_ROWS } from "../src/core/voiceAgent/permissionRows.js";
import { sameVoiceProvider } from "../src/core/voiceAgent/serviceIdentity.js";
import { readUiRecord } from "../src/core/localUiStore.js";
import { migrateVoiceService, readVoiceSettings, saveVoiceSettings, voiceSettingsAddress, watchVoiceSettings } from "../src/core/voiceAgent/settings.js";

const { migration, missing_row: missing } = contract.permissions;
const { services } = contract.list.result;
const [desk, lab, legacy] = services.map(({ id, binding, name }) => ({ deviceId: "dev-a", serviceId: id, binding, model: name }));
const account = () => ({ id: crypto.randomUUID(), current: () => true });

it("keeps private logs off after migration, copying, account changes and registration changes", async () => {
  const owner = account();
  await updateUiState(voiceSettingsAddress(owner.id), () => ({ version: 1, provider: migration.provider, localDebug: true }));
  expect(await saveVoiceSettings(owner, { target: migration.provider, localDebug: true })).toBe(false);
  await migrateVoiceService(owner, legacy);
  expect((await readVoiceSettings(owner)).debugGrant).toBeNull();
  expect(await saveVoiceSettings(owner, { target: legacy, localDebug: true })).toBe(true);
  const grant = (await readVoiceSettings(owner)).debugGrant;
  expect(grant).toEqual(expect.any(String));
  await saveVoiceSettings(owner, { provider: desk });
  await saveVoiceSettings(owner, { target: desk, copyFrom: legacy });
  expect((await readVoiceSettings(owner)).debugGrant).toBeNull();
  expect(await saveVoiceSettings(owner, { target: legacy, localDebug: true })).toBe(false);
  await saveVoiceSettings(owner, { provider: { ...legacy, binding: crypto.randomUUID() } });
  expect((await readVoiceSettings(owner)).debugGrant).toBeNull();
  await saveVoiceSettings(owner, { provider: legacy });
  expect((await readVoiceSettings(owner)).debugGrant).toBe(grant);
  const other = account();
  await saveVoiceSettings(other, { provider: legacy });
  expect((await readVoiceSettings(other)).debugGrant).toBeNull();
});

it("revokes consent synchronously in the current tab and makes re-enabling a new grant", async () => {
  const owner = account();
  await saveVoiceSettings(owner, { provider: desk });
  await saveVoiceSettings(owner, { target: desk, enabled: true, localDebug: true });
  const { debugGrant } = await readVoiceSettings(owner);
  const listener = vi.fn();
  const unsubscribe = watchVoiceSettings(owner, listener);
  try {
    await vi.waitFor(() => expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ debugGrant })));
    const revoked = saveVoiceSettings(owner, { target: desk, localDebug: false });
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, debugGrant: null }));
    expect(await revoked).toBe(true);
    await saveVoiceSettings(owner, { target: desk, localDebug: true });
    expect((await readVoiceSettings(owner)).debugGrant).not.toBe(debugGrant);
  } finally {
    unsubscribe();
  }
});

it("migrates only matching legacy and preserves choices", async () => {
  const owner = account();
  await saveVoiceSettings(owner, { provider: migration.provider, enabled: true, shareAcrossDevices: true,
    permissions: missing.source, announcements: { review: "off" } });
  expect(await migrateVoiceService(owner, desk)).toBe(false);
  expect(await migrateVoiceService(owner, { ...legacy, model: "A different model" })).toBe(false);
  expect(await migrateVoiceService(owner, legacy)).toBe(true);
  expect(await readVoiceSettings(owner)).toMatchObject({
    provider: legacy, enabled: true, shareAcrossDevices: true, permissions: missing.expected, announcements: { review: "off" },
  });
  await updateUiState(voiceSettingsAddress(owner.id), (old) => ({ ...old, permissions: { message: "always" } }));
  expect((await readVoiceSettings(owner)).permissions.message).toBe("never");
  await saveVoiceSettings(owner, { target: legacy, enabled: false });
  expect((await readUiRecord(voiceSettingsAddress(owner.id))).value.enabled).toBe(false);
});

it("restores each service's policy and resets a missing copied row and a replacement binding", async () => {
  const owner = account();
  await saveVoiceSettings(owner, { provider: migration.provider, permissions: missing.source });
  await migrateVoiceService(owner, legacy);
  await saveVoiceSettings(owner, { provider: desk });
  expect((await readUiRecord(voiceSettingsAddress(owner.id))).value.enabled).toBe(false);
  expect(await readVoiceSettings(owner)).toMatchObject({ enabled: false, permissions: { message: "ask", verdict: "ask" } });
  await saveVoiceSettings(owner, { target: desk, enabled: true, shareAcrossDevices: true, permissions: missing.copy_target });
  await saveVoiceSettings(owner, { target: desk, copyFrom: legacy });
  expect(await readVoiceSettings(owner)).toMatchObject({ enabled: true, shareAcrossDevices: true, permissions: missing.expected });
  await saveVoiceSettings(owner, { provider: lab });
  await saveVoiceSettings(owner, { provider: { ...desk, model: "Renamed Desk" } });
  expect(await readVoiceSettings(owner)).toMatchObject({ enabled: false, shareAcrossDevices: true, permissions: missing.expected });
  await saveVoiceSettings(owner, { provider: { ...desk, binding: crypto.randomUUID() } });
  expect(await readVoiceSettings(owner)).toMatchObject({ enabled: false, shareAcrossDevices: false, permissions: { answer: "ask", verdict: "ask" } });
});

it("merges concurrent changes and rejects an edit from a tab with a stale selection", async () => {
  const owner = account();
  await saveVoiceSettings(owner, { provider: desk });
  await Promise.all([
    saveVoiceSettings(owner, { target: desk, permissions: { message: "never" } }),
    saveVoiceSettings(owner, { target: desk, permissions: { answer: "always" } }),
  ]);
  await saveVoiceSettings(owner, { provider: lab });
  expect(await saveVoiceSettings(owner, { target: desk, enabled: true, permissions: { message: "always" } })).toBe(false);
  expect(await readVoiceSettings(owner)).toMatchObject({ provider: lab, enabled: false, permissions: { message: "ask" } });
  await saveVoiceSettings(owner, { provider: desk });
  expect(await readVoiceSettings(owner)).toMatchObject({ permissions: { message: "never", answer: "always" } });
});

it("an old session cannot use the next service's grants after a switch", async () => {
  const owner = account();
  await saveVoiceSettings(owner, { provider: desk });
  await saveVoiceSettings(owner, { target: desk, enabled: true, permissions: { message: "ask" } });
  const policy = createVoicePolicy({ account: owner, selected: ({ provider }) => sameVoiceProvider(provider, desk) });
  const preview = await policy.dispatch("send_instruction", () => {});
  expect(preview.status).toBe("ask");
  const select = saveVoiceSettings(owner, { provider: lab });
  expect((await policy.dispatch("send_instruction", () => {}, preview.revision)).status).toBe("denied");
  await select;
  await saveVoiceSettings(owner, { target: lab, enabled: true, permissions: { message: "always" } });
  expect((await policy.dispatch("send_instruction", () => { throw Error("stale policy ran"); })).status).toBe("denied");
});

it.each([false, true])("migrates an unbound v2 choice with its complete policy (previous legacy record: %s)", async (previousLegacy) => {
  const owner = account();
  if (previousLegacy) {
    await saveVoiceSettings(owner, { provider: migration.provider, enabled: true });
    await saveVoiceSettings(owner, { provider: { ...migration.provider, deviceId: "older-second-device" }, selectService: true });
  }
  await saveVoiceSettings(owner, { provider: migration.provider, selectService: true });
  const permissions = Object.fromEntries(VOICE_PERMISSION_ROWS.map(({ key }) => [key, "always"]));
  await saveVoiceSettings(owner, { target: migration.provider, enabled: true, shareAcrossDevices: true,
    permissions, announcements: { review: "off" } });
  const before = await readVoiceSettings(owner);
  expect(before).toMatchObject({ version: 2, enabled: true, provider: migration.provider, permissions });
  expect(await migrateVoiceService(owner, { ...legacy, deviceId: "another-device" })).toBe(false);
  expect(await migrateVoiceService(owner, { ...legacy, model: "Another model" })).toBe(false);
  expect(await migrateVoiceService(owner, legacy)).toBe(true);
  expect(await readVoiceSettings(owner)).toMatchObject({ provider: legacy, enabled: before.enabled,
    shareAcrossDevices: before.shareAcrossDevices, permissions: before.permissions, announcements: before.announcements });
});
