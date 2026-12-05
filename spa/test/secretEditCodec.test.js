import { expect, it } from "vitest";
import * as transport from "@build/secure-transport";
import context from "../../transport/js/testing/secret-edit-context.json";

const deviceTransportPublicKeyB64 = "CQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function seal(options) {
  return transport.sealSecretEdit({
    deviceTransportPublicKeyB64,
    context,
    value: "synthetic",
    ...options,
  });
}

it("seals a maximum-size edit replacement in a bounded request", async () => {
  expect(typeof transport.sealSecretEdit).toBe("function");
  const maxText = "\u0001".repeat(128);
  const maxFields = (selector) => Object.fromEntries(
    Object.entries(selector).map(([key, field]) => [key, key === "scope" ? field : maxText]),
  );
  const maxContext = {
    ...context,
    device_id: maxText,
    actor: maxText,
    source: maxFields(context.source),
    destination: { mode: "set", grant: maxFields(context.destination.grant) },
    expected_revision: Number.MAX_SAFE_INTEGER,
    expiry: { mode: "set", expires_at: Number.MAX_SAFE_INTEGER },
  };
  const value = "é\n\u0001".repeat(4096);
  const sealed = await seal({ context: maxContext, value });
  expect(sealed.length).toBe(Math.ceil((32 * 1024 + 48) * 4 / 3));
  const request = JSON.stringify({ mode: "apply", ...maxContext, sealed_payload: sealed });
  expect(new TextEncoder().encode(request).length).toBeLessThan(64 * 1024);
});

it("rejects keep-mode envelopes, invalid replacements, and invalid recipient keys with a fixed error", async () => {
  for (const options of [
    { context: { ...context, value_mode: "keep" } },
    { context: { ...context, value_mode: "keep" }, value: undefined },
    { value: undefined }, { value: "" }, { value: "x\0y" }, { value: "x".repeat(16385) },
    { value: 42 }, { deviceTransportPublicKeyB64: "!".repeat(43) },
  ]) {
    await expect(seal(options)).rejects.toMatchObject({ message: "secret_invalid" });
  }
});

it("rejects malformed or mixed edit selectors and intents with a fixed error", async () => {
  for (const patch of [
    { actor: "\0" }, { device_id: "é".repeat(65) }, { device_id: "\ud800" },
    { operation_id: context.operation_id.toUpperCase() }, { secret_id: "bad" },
    { expected_revision: 0 }, { expected_revision: Number.MAX_SAFE_INTEGER + 1 },
    { source: { ...context.source, environment_id: "mixed" } },
    { source: { scope: "agent", project_id: "project", agent_id: "agent", generation: "g" } },
    { destination: { mode: "keep", grant: context.source } },
    { destination: { mode: "set", grant: { scope: "task_attachments", project_id: "project" } } },
    { expiry: { mode: "keep", expires_at: 1 } },
    { expiry: { mode: "none", expires_at: null } },
    { expiry: { mode: "set", expires_at: 0 } },
    { expiry: { mode: "set", expires_at: 1.5 } },
    { expiry: { mode: "set", expires_at: Number.MAX_SAFE_INTEGER + 1 } },
    { value_mode: "other" }, { extra: "unknown" },
  ]) {
    await expect(seal({ context: { ...context, ...patch } })).rejects.toMatchObject({
      message: "secret_invalid",
    });
  }
});
