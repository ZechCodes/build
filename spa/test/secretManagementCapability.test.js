import { expect, it, vi } from "vitest";
import { capabilitiesOf, create } from "../src/core/bridgeApi/v1/index.js";

const managementNames = [
  "secrets.management", "secrets.inventory", "secrets.edit",
  "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents",
  "secrets.create", "secrets.list", "secrets.revoke", "secrets.audit",
];
const complete = {
  api_version: "3.60.0",
  capabilities: [...managementNames, "secrets.environmentScope", "tasks.secretAttachments", "tasks.secretDetail"],
  events: ["secrets.changed"],
};

it("admits management only with a complete greeting and both HTTPS resources", () => {
  expect(capabilitiesOf(complete).secrets.management).toBe(true);
  for (const missing of managementNames) {
    const partial = { ...complete, capabilities: complete.capabilities.filter(name => name !== missing) };
    expect(capabilitiesOf(partial).secrets.management).toBe(false);
  }
  expect(capabilitiesOf({ ...complete, events: [] }).secrets.management).toBe(false);
  expect(capabilitiesOf(complete, complete.api_version, { managementRoutes: false }).secrets.management).toBe(false);
  const partial = capabilitiesOf(complete, complete.api_version, { taskSecretRoute: false });
  expect(partial.secrets.management).toBe(true);
  expect(partial.tasks.secretAttachments).toBe(false);
});

it("refuses guarded calls on a downgrade and keeps legacy list dispatch", async () => {
  const call = vi.fn(async () => ({}));
  const adapter = create(call, { ...complete, capabilities: managementNames.slice(1) });
  await expect(adapter.call("secrets.inventory", { mode: "project", project_id: "project" }))
    .rejects.toMatchObject({ code: "unsupported_feature" });
  await expect(adapter.call("secrets.edit", {})).rejects.toMatchObject({ code: "unsupported_feature" });
  await expect(adapter.call("secrets.audit", { scope: { kind: "project", project_id: "project" } }))
    .rejects.toMatchObject({ code: "unsupported_feature" });
  await adapter.call("secrets.list", { scope: { project_id: "project" } });
  expect(call.mock.calls.map(([method]) => method)).toEqual(["secrets.list"]);
});

it("guards optional selectors and keeps management writes on the immediate carrier", async () => {
  const call = vi.fn(async () => ({}));
  const submit = vi.fn();
  const adapter = create(call, {
    ...complete, capabilities: [...managementNames, "bridge.epoch"], ack_confirm_methods: ["secrets.edit", "secrets.revoke"],
  }, { writeOperations: { submit } });
  await expect(adapter.call("secrets.inventory", { mode: "environment", environment_id: "env" }))
    .rejects.toMatchObject({ code: "unsupported_feature" });
  await expect(adapter.call("secrets.inventory", { mode: "project", project_id: "project", include_task_attachments: true }))
    .rejects.toMatchObject({ code: "unsupported_feature" });
  await expect(adapter.call("secrets.revoke", { scope: { kind: "task", project_id: "project" } }))
    .rejects.toMatchObject({ code: "unsupported_feature" });
  const environmentOnly = create(call, { ...complete, capabilities: [...managementNames, "secrets.environmentScope"] });
  await expect(environmentOnly.call("secrets.inventory", { mode: "agent", include_environment: true }))
    .rejects.toMatchObject({ code: "unsupported_feature" });
  await adapter.call("secrets.edit", { mode: "edit_receipt", source: { scope: "project", project_id: "project" } });
  expect(call).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});
