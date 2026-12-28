import { expect, it } from "vitest";
import legacy from "../../fixtures/api/voice/peer-greeting.json";
import registrations from "../../fixtures/api/voice/registrations.json";
import contract from "../../fixtures/api/voice/services.json";
import { voiceOpeningSupport, voicePeerSupport } from "../src/core/voiceAgent/descriptor.js";
import { voicePermission } from "../src/core/voiceAgent/permissionRows.js";

it("uses the safe default for a permission missing from a migration or copy source", () => {
  const { source, copy_target, expected } = contract.permissions.missing_row;
  expect(source).not.toHaveProperty("verdict");
  expect(copy_target.verdict).toBe("always");
  expect(expected.verdict).toBe("ask");
  expect(voicePermission(source, "submit_verdict")).toBe(expected.verdict);
});

it("keeps the old offer independent of the service picked by a registry client", () => {
  const { greetings, list, start, permissions } = contract;
  const legacyOffer = voicePeerSupport(legacy);
  expect(legacyOffer).not.toHaveProperty("services");
  expect(voicePeerSupport(greetings.peer_with_legacy)).toEqual({ ...legacyOffer, services: true });
  expect(voicePeerSupport(greetings.peer_with_legacy).model).toBe(registrations.valid.legacy.model);
  const registryOnly = voicePeerSupport(greetings.peer_only);
  expect(registryOnly).toMatchObject({ controls: 2, services: true });
  expect(registryOnly).not.toHaveProperty("model");

  const { accountId, deviceId, serviceId, binding } = permissions.selected;
  const row = list.result.services.find(({ id }) => id === serviceId);
  expect(row).toMatchObject({ binding, name: registrations.valid[serviceId].name });
  expect(permissions.key).toEqual([accountId, deviceId, serviceId, binding]);
  for (const request of [start.ticket, start.proof]) {
    expect(request).toMatchObject({ service_id: serviceId, binding });
  }
  const opening = greetings.opening_with_legacy;
  expect(voiceOpeningSupport(opening)).toEqual({ ...legacyOffer, services: true });
  expect(start.legacy_ticket).toEqual({ opening_generation: opening.opening_generation });
  expect(start.ticket.opening_generation).toBe(opening.opening_generation);
  expect(start.conflicts.find(({ body }) => body.error_code === "future_conflict")).toMatchObject({
    status: 409, client_code: "voice_start_failed",
  });
  expect(start.proof).toMatchObject({ device_id: deviceId, bridge_epoch: list.result.bridge_epoch });
  expect(start.refusals.map(({ code }) => code)).toEqual(expect.arrayContaining([
    "busy", "destination_changed", "service_gone", "model_not_ready", "service_incompatible",
  ]));
});
