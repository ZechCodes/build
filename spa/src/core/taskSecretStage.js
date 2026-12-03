const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export const taskSecretUuid = value => typeof value === "string" && UUID.test(value);
export const taskSecretText = value => typeof value === "string" && value.length > 0
  && !value.includes("\0") && new TextEncoder().encode(value).length <= 128;

function stageFields(stage) {
  const fields = ["kind", "project_id", "target", "draft_id"];
  if (stage.target === "new_body") return fields;
  if (["body", "comment"].includes(stage.target) && taskSecretText(stage.task_id)) return [...fields, "task_id"];
  return null;
}

export function taskSecretStageOf(stage) {
  if (stage?.kind !== "task" || !taskSecretText(stage.project_id) || !taskSecretUuid(stage.draft_id)) return null;
  const fields = stageFields(stage);
  const keys = Object.keys(stage);
  if (!fields || keys.length !== fields.length || !keys.every(key => fields.includes(key))) return null;
  return Object.freeze(Object.fromEntries(fields.map(key => [key, stage[key]])));
}

export const taskSecretSelector = (projectId) => ({ project_id: projectId, task_attachments: true });
