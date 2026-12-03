// Exact task-secret shapes must never fall through to a legacy decoder.
const taskWriters = new Set(["tasks.create", "tasks.update", "tasks.comment"]);
const metadataMethods = new Set(["secrets.list", "secrets.revoke", "secrets.audit"]);
const taskFields = ["secret_ids", "expected_secret_ids", "draft_id", "operation_id"];

export function usesTaskSecrets(method, params) {
  if (method === "tasks.secretDetail") return true;
  if (method === "secrets.create") return params?.scope?.kind === "task";
  if (metadataMethods.has(method)) return params?.scope?.task_attachments === true;
  return taskWriters.has(method) && taskFields.some(field => Object.hasOwn(params || {}, field));
}

export const TASK_SECRET_UPDATE_REQUIRED = "Update this device’s bridge to use task secret attachments.";

export const taskSecretsAvailable = (capabilities, target) => capabilities?.tasks?.secretAttachments === true
  && (target !== "body" || capabilities.tasks.bodyPrecondition === true);
