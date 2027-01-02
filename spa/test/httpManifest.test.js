import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import manifest from "../../fixtures/api/http/resource-manifest.json";
import { createHttpRoutes } from "../src/core/httpRoutes.js";

describe("reviewed REST manifest consumption", () => {
  it("pins the generated manifest bytes and exact operation IDs", () => {
    const bytes = readFileSync(new URL("../../fixtures/api/http/resource-manifest.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("7988763fefa4e0859bacff62901454d03e2f48f1991a3265955b3ea8ecef9835");
    expect(manifest.operations.find(({ method }) => method === "models.list")).toMatchObject({
      operationId: "models_list", contract: { params: "ModelsListParams" },
    });
    expect(createHttpRoutes(manifest).operationIds()).toEqual(manifest.transport.operation_ids);
    expect(createHttpRoutes(manifest).operationIds()).toContain("tasks_review_retryDelivery");
    expect(createHttpRoutes(manifest).operationIds()).toContain("tasks_secretDetail");
    expect(createHttpRoutes(manifest).operationIds()).toContain("project_set_task_stall_thresholds");
    expect(createHttpRoutes(manifest).operationIds()).toContain("tasks_dismiss_ask");
    expect(createHttpRoutes(manifest).operationIds()).toEqual(expect.arrayContaining(["secrets_inventory", "secrets_edit"]));
    expect(createHttpRoutes(manifest).operationIds()).toContain("thread_dismiss_failed");
    expect(createHttpRoutes(manifest).operationIds()).toContain("thread_user_messages");
    expect(createHttpRoutes(manifest).operationIds()).toContain("project_delete_preview");
    expect(createHttpRoutes(manifest).operationIds()).toContain("voice_services_list");
    expect(createHttpRoutes(manifest).operationIds()).toEqual(expect.arrayContaining(["webhooks_list", "webhooks_calls", "webhooks_delete", "webhooks_rotate"]));
    expect(createHttpRoutes(manifest).operationIds()).toEqual(expect.arrayContaining(["workspace_resume", "workspace_suspend", "workspace_set_auto_suspend"]));
    // Terminal WSS mounts separately. Its descriptor does not add REST operation IDs.
    expect(manifest.operations).toHaveLength(235);
    expect(createHttpRoutes(manifest).operationIds()).toEqual(expect.arrayContaining(["icon_list", "icon_read", "icon_set", "agent_rename", "conversation_set_inbox_pin", "tasks_set_inbox_pin", "workspace_suspend", "workspace_resume", "workspace_set_auto_suspend"]));
    expect(createHttpRoutes(manifest).operationIds()).toEqual(expect.arrayContaining(["alerts_snooze", "alerts_unsnooze"]));
    for (const operation of ["environment_delete", "project_rename", "environment_rename", "environment_add_source", "environment_remove_source", "environment_update_source", "environment_sync_source", "environment_set_isolation", "environment_create_project", "environment_create", "environment_discard_unused", "project_archive", "project_restore", "environment_list", "tasks_review_snapshot", "tasks_review_act", "tasks_review_complete", "sync_head", "sync_snapshot", "sync_changes", "secrets_create", "secrets_list", "secrets_revoke", "secrets_audit"]) {
      expect(createHttpRoutes(manifest).operationIds()).toContain(operation);
    }
  });

  it.each(manifest.operations)("preserves $method placement and byte limits", (operation) => {
    const params = Object.fromEntries(operation.pathParams.map((key) => [key, "value/a?#"]));
    if (operation.verb !== "GET") params.unknown_for_typed_validation = { preserve: true };
    const route = createHttpRoutes(manifest).request(operation.method, params);
    expect(route.operationId).toBe(operation.operationId);
    expect(route.method).toBe(operation.verb);
    expect(route.path).toBe(operation.path.replace(/\{[^}]+\}/g, "value%2Fa%3F%23"));
    expect(route.requestMaxBytes).toBe(operation.requestMaxBytes);
    expect(route.responseMaxBytes).toBe(operation.responseMaxBytes);
    expect(route.params).toEqual(params);
    if (operation.verb !== "GET") expect(route.body).toEqual({ unknown_for_typed_validation: { preserve: true } });
    else {
      expect(Object.hasOwn(route, "body")).toBe(false);
      expect(() => createHttpRoutes(manifest).request(operation.method, { ...params, extra: true })).toThrow();
    }
  });

  it("caps sealed uploads and retains metadata-only query placement", () => {
    const operation = manifest.operations.find(({ method }) => method === "secrets.create");
    expect(operation).toMatchObject({ verb: "POST", path: "/v1/secrets", requestMaxBytes: 65536 });
    expect(manifest.operations.find(({ method }) => method === "secrets.list").path).toBe("/v1/secret-queries");
    expect(manifest.operations.find(({ method }) => method === "secrets.revoke").path).toBe("/v1/secrets/{secret_id}/revocations");
    expect(manifest.operations.find(({ method }) => method === "secrets.audit").path).toBe("/v1/secrets/{secret_id}/audit-queries");
  });

  it("mounts inventory queries and both edit modes with separate byte limits", () => {
    const routes = createHttpRoutes(manifest);
    const query = { mode: "project", project_id: "project" };
    expect(routes.request("secrets.inventory", query)).toMatchObject({
      operationId: "secrets_inventory", method: "POST", path: "/v1/secrets/inventory-queries",
      body: query, requestMaxBytes: 8192,
    });
    for (const mode of ["apply", "edit_receipt"]) {
      expect(routes.request("secrets.edit", { secret_id: "secret", mode })).toMatchObject({
        operationId: "secrets_edit", method: "POST", path: "/v1/secrets/secret/edits",
        body: { mode }, requestMaxBytes: 65536,
      });
    }
  });

  it("keeps terminal/signaling/QA exclusions out of the HTTP caller", () => {
    const routes = createHttpRoutes(manifest);
    for (const { method } of manifest.exclusions) expect(routes.has(method)).toBe(false);
    expect(manifest.operations.find((operation) => operation.method === "session.hello").requires_events).toBe(true);
  });
});
