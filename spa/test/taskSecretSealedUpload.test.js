import "fake-indexeddb/auto";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { sealSecretUpload } from "@build/secure-transport";
import { createTaskSecretDraftService } from "../src/core/taskSecretDrafts.js";
import { accountId, descriptor, deviceId, form, grant, requestId, stageScope } from "./taskSecretFixtures.js";

const require = createRequire(import.meta.url);
const sodium = createRequire(require.resolve("@build/secure-transport"))("libsodium-wrappers");
const raw = "synthetic sealed task value";

it.each(["new_body", "body", "comment"])("seals the exact %s scope to the paired key with the production uploader", async (target) => {
  await sodium.ready;
  const keys = sodium.crypto_box_keypair();
  const variant = sodium.base64_variants.ORIGINAL_NO_PADDING;
  const task = target === "new_body" ? {} : { task_id: stageScope.task_id };
  const scope = { kind: stageScope.kind, project_id: stageScope.project_id, draft_id: stageScope.draft_id, target, ...task };
  const identity = { accountId, deviceId, ...form, target, taskId: task.task_id };
  const call = vi.fn(async () => ({ ...descriptor, scope }));
  const service = createTaskSecretDraftService({
    identity, currentIdentity: () => identity, call, sealUpload: sealSecretUpload,
    greeting: () => ({ current: () => true, capabilities: { tasks: { secretAttachments: true, bodyPrecondition: true } } }),
    createRequestId: () => requestId,
    deviceTransportPublicKey: () => sodium.to_base64(keys.publicKey, variant),
  });
  await service.stage({ name: descriptor.name, ttlSeconds: descriptor.ttl_seconds, value: raw });
  const [, params] = call.mock.calls[0];
  expect(JSON.stringify(params)).not.toContain(raw);
  const opened = sodium.crypto_box_seal_open(sodium.from_base64(params.sealed_payload, variant), keys.publicKey, keys.privateKey);
  const length = new DataView(opened.buffer, opened.byteOffset).getUint32(0);
  const payload = JSON.parse(sodium.to_string(opened.subarray(4, length + 4)));
  expect(payload.context).toEqual({
    device_id: deviceId, creator: "device_user", name: descriptor.name, request_id: requestId,
    ttl_seconds: descriptor.ttl_seconds, grant, stage: scope,
  });
  expect(sodium.to_string(sodium.from_base64(payload.value_b64, variant))).toBe(raw);
});
