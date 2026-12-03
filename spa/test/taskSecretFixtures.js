export const accountId = "11111111-1111-4111-8111-111111111111";
export const draftId = "22222222-2222-4222-8222-222222222222";
export const requestId = "33333333-3333-4333-8333-333333333333";
export const deviceId = "secret-fixture-device";
export const projectId = "proj-secret-fixture";
export const taskId = "task-secret-fixture";
export const form = Object.freeze({ projectId, draftId, formId: "comment-form", target: "comment", taskId });
export const stageScope = { kind: "task", project_id: projectId, draft_id: draftId, target: "comment", task_id: taskId };
export const grant = { scope: "project", project_id: projectId };

export const required = [
  "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents",
  "secrets.create", "secrets.list", "secrets.revoke", "secrets.audit",
  "tasks.secretDetail", "tasks.secretAttachments",
];
export const hello = {
  api_version: "3.45.0", capabilities: [...required, "tasks.bodyPrecondition", "tasks.waitingOn"],
  events: ["secrets.changed"],
};
export const descriptor = {
  secret_id: "sec_fixture", request_id: requestId, name: "TEST_TOKEN", ttl_seconds: 3600,
  scope: stageScope, grant, status: "staged", created_at: 1800000000, revision: 1,
  attached_at: null, expires_at: null, revoked_at: null,
};
export const submit = {
  task_id: taskId, body: "", secret_ids: [descriptor.secret_id], draft_id: draftId,
  operation_id: "44444444-4444-4444-8444-444444444444",
};
export const readResult = {
  task: { id: taskId, secrets: [] },
  timeline: [{ type: "comment", id: "comment-fixture", body: "", secrets: [
    { secret_id: descriptor.secret_id, name: descriptor.name, scope: "project", ttl_seconds: 3600, expires_at: 1800003600 },
  ] }],
};
