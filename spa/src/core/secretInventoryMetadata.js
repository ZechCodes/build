// The inventory DTO is separate from stage and task-chip metadata.
const recipientFields = ["owner_id", "agent_id", "conversation_id", "generation"];
const originFields = new Map([
  ["thread", ["conversation_id"]],
  ["task_body", ["task_id"]],
  ["task_comment", ["task_id", "comment_id"]],
  ["scope_move", []],
]);
const grants = new Map([["project", "project"], ["task", "project"], ["agent", "agent"], ["environment", "environment"]]);
const statuses = new Set(["staged", "available", "expired", "revoked", "unavailable"]);
const identifier = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\0");

function requireMetadata(valid) {
  if (!valid) throw new TypeError("Invalid secret inventory metadata");
}

function fieldsOf(value, fields, optional = false) {
  const entries = fields.filter(key => !optional || Object.hasOwn(value, key)).map(key => [key, value[key]]);
  requireMetadata(entries.every(([, field]) => identifier(field)));
  return Object.fromEntries(entries);
}

const sameRecipient = (left, right) => Boolean(left && recipientFields.every(key => left[key] === right[key]));

export function inventoryScopeOf(scope) {
  if (scope?.mode === "environment") {
    return Object.freeze({ mode: scope.mode, ...fieldsOf(scope, ["environment_id"]) });
  }
  requireMetadata(scope?.mode === "project" || scope?.mode === "agent");
  const project = {
    mode: scope.mode, ...fieldsOf(scope, ["project_id"]), include_task_attachments: scope.include_task_attachments === true,
  };
  if (scope.mode === "project") return Object.freeze(project);
  const inherited = scope.include_environment === true;
  return Object.freeze({
    ...project, ...fieldsOf(scope, recipientFields), include_environment: inherited,
    ...(inherited ? fieldsOf(scope, ["environmentId"]) : {}),
  });
}

export function inventoryCoverageOf({ environmentId: _environmentId, ...coverage }) {
  return Object.freeze(coverage);
}

function originOf(value) {
  const fields = originFields.get(value?.kind);
  requireMetadata(fields);
  return Object.freeze({ kind: value.kind, ...fieldsOf(value, fields, true) });
}

function sourceOf(value, grant) {
  requireMetadata(grants.get(value?.kind) === grant && grants.has(value?.kind));
  const key = value.kind === "environment" ? "environment_id" : "project_id";
  return Object.freeze({ kind: value.kind, ...fieldsOf(value, [key]) });
}

function optionalRowFields(value) {
  const extra = fieldsOf(value, ["attaching_agent_id"], true);
  if (Object.hasOwn(value, "recipient")) {
    requireMetadata(value.grant === "agent" && value.recipient);
    extra.recipient = Object.freeze(fieldsOf(value.recipient, recipientFields));
  }
  if (Object.hasOwn(value, "overridden")) {
    requireMetadata(value.grant === "environment" && typeof value.overridden === "boolean");
    extra.overridden = value.overridden;
  }
  return extra;
}

export function inventoryRowOf(value) {
  requireMetadata(value && statuses.has(value.status));
  requireMetadata(Number.isSafeInteger(value.revision) && value.revision > 0);
  requireMetadata(value.expires_at === null || Number.isSafeInteger(value.expires_at));
  const origin = originOf(value.origin);
  const source = sourceOf(value.source, value.grant);
  const taskOrigin = ["task_body", "task_comment"].includes(origin.kind);
  requireMetadata(taskOrigin === (source.kind === "task"));
  requireMetadata(taskOrigin || !Object.hasOwn(value, "attaching_agent_id"));
  return Object.freeze({
    ...fieldsOf(value, ["secret_id", "name"]), grant: value.grant, origin, source,
    expires_at: value.expires_at, status: value.status, revision: value.revision, ...optionalRowFields(value),
  });
}

export function belongsToInventory(row, scope) {
  if (scope.mode === "environment") return row.source.environment_id === scope.environment_id;
  if (row.grant === "environment") return scope.include_environment && row.source.environment_id === scope.environmentId;
  if (row.source.project_id !== scope.project_id) return false;
  if (row.source.kind === "task") return scope.include_task_attachments;
  return scope.mode === "project" || row.grant !== "agent" || sameRecipient(row.recipient, scope);
}

function validateCoverage(actual, expected) {
  requireMetadata(actual && !Object.hasOwn(actual, "secret_ids"));
  requireMetadata(Object.entries(expected).every(([key, value]) => actual[key] === value));
}

function validCursor(value) {
  return typeof value === "string" && value.length <= 1024 && /^[A-Za-z0-9_-]+$/u.test(value);
}

export const INVENTORY_PAGE_SIZE = 100;

export function inventoryPageOf(page, scope, expected) {
  requireMetadata(page && Array.isArray(page.secrets) && page.secrets.length <= INVENTORY_PAGE_SIZE);
  requireMetadata(identifier(page.basis) && Number.isSafeInteger(page.server_now) && page.server_now >= 0);
  requireMetadata(page.next === null || validCursor(page.next) && page.secrets.length > 0);
  validateCoverage(page.coverage, expected);
  const secrets = page.secrets.map(inventoryRowOf);
  requireMetadata(secrets.every(row => belongsToInventory(row, scope)));
  requireMetadata(scope.mode !== "agent" || secrets.every(row => row.status === "available"));
  return { secrets, basis: page.basis, serverNow: page.server_now, next: page.next };
}
