import {
  canonicalOrigin,
  transportError,
  MAX_JSON_BYTES,
} from "./bridge-http-network.mjs";

export const HOSTED_ORIGIN = "https://getbuild.ing";
export const fail = (code) => {
  throw transportError(code);
};
export function object(value, code = "invalid_params") {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(code);
  return value;
}
export function exact(value, keys, code = "invalid_params") {
  object(value, code);
  if (Object.keys(value).some((key) => !keys.includes(key))) fail(code);
  return value;
}
export function identifier(value, code = "invalid_params") {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 128 ||
    /[\x00-\x20\x7f]/u.test(value) ||
    value === "." ||
    value === ".."
  )
    fail(code);
  return value;
}
export const segment = (value) => encodeURIComponent(identifier(value));

export function verifiedMint(value, expected = {}, issuer = HOSTED_ORIGIN) {
  object(value, "invalid_response");
  for (const name of ["account_id", "device_id", "endpoint_epoch", "family_id"])
    identifier(value[name], "invalid_response");
  if (
    value.issuer !== issuer ||
    canonicalOrigin(value.origin) !== value.origin
  )
    fail("binding_mismatch");
  for (const [name, expectedValue] of Object.entries(expected))
    if (value[name] !== expectedValue) fail("binding_mismatch");
  validateCredential(value);
  return value;
}

function validateCredential(value) {
  if (
    typeof value.access_token !== "string" ||
    !/^[\x21-\x7e]{16,4096}$/u.test(value.access_token)
  )
    fail("invalid_response");
  if (
    !Number.isFinite(value.expires_at) ||
    value.expires_at * 1000 <= Date.now() ||
    value.expires_at * 1000 > Date.now() + 300000
  )
    fail("invalid_response");
  if (
    value.scope !== "bridge:read bridge:write" &&
    value.scope !== "bridge:read"
  )
    fail("invalid_response");
}

function headerIdentifier(value) {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,128}$/u.test(value))
    fail("invalid_options");
  return value;
}
function operationId(value) {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
      value,
    )
  )
    fail("invalid_options");
  return value;
}
function dependencyHeader(after) {
  if (!Array.isArray(after) || after.length > 8) fail("invalid_options");
  after.forEach(operationId);
  return JSON.stringify(after);
}

// Local subscription correlation only; this is not authority or a durable ID.
export function subscriptionRequest(options) {
  exact(options, ["requestId"], "invalid_options");
  return operationId(options.requestId);
}

export function requestOptions(options = {}) {
  exact(options, ["requestId", "priority", "write"], "invalid_options");
  if (
    options.priority !== undefined &&
    !["foreground", "background"].includes(options.priority)
  )
    fail("invalid_options");
  const headers = {
    "X-Build-Priority":
      options.priority === "background" ? "background" : "user",
  };
  if (options.requestId !== undefined)
    headers["X-Build-Request-Id"] = identifier(
      headerIdentifier(options.requestId),
      "invalid_options",
    );
  if (options.write !== undefined) {
    exact(options.write, ["operation_id", "after"], "invalid_options");
    headers["Idempotency-Key"] = operationId(options.write.operation_id);
    if (options.write.after !== undefined) {
      headers["X-Build-After"] = dependencyHeader(options.write.after);
    }
  }
  return headers;
}

function validateRoute(route) {
  if (
    !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(route.verb) ||
    !route.path.startsWith("/v1/") ||
    route.path.includes("?")
  )
    fail("invalid_manifest");
  if (
    !Number.isSafeInteger(route.responseMaxBytes) ||
    route.responseMaxBytes <= 0 ||
    route.responseMaxBytes > 8 * MAX_JSON_BYTES
  )
    fail("invalid_manifest");
  validateInputLimit(route);
  validatePlacement(route);
}
function validateInputLimit(route) {
  const input = route.requestMaxBytes ?? MAX_JSON_BYTES;
  if (!Number.isSafeInteger(input) || input <= 0 || input > 8 * MAX_JSON_BYTES)
    fail("invalid_manifest");
}
function validatePlacement(route) {
  const query = route.queryParams ?? [];
  if (!Array.isArray(query) || query.length) fail("invalid_manifest");
  if (
    !Array.isArray(route.pathParams) ||
    !["none", "remaining"].includes(route.body)
  )
    fail("invalid_manifest");
}
function parameterSegment(value) {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 4096 ||
    /[\x00-\x1f\x7f]/u.test(value) ||
    value === "." ||
    value === ".."
  )
    fail("invalid_params");
  return encodeURIComponent(value);
}
function placedBody(route, body) {
  if (route.body === "none" || route.verb === "GET") {
    if (Object.keys(body).length) fail("invalid_params");
    return undefined;
  }
  return body;
}
function extractModelOptIn(route, body) {
  if (route.operationId !== "models_list" || !Object.hasOwn(body, "include_dynamic")) return false;
  const optIn = body.include_dynamic;
  if (typeof optIn !== "boolean") fail("invalid_params");
  delete body.include_dynamic;
  return optIn;
}

export const TASK_LIST_V2 = "v2.tasks.list";
const taskHistoryV2Paths = new Map([
  ["v2.tasks.detail", ""],
  ["v2.tasks.timeline", "/timeline"],
  ["v2.tasks.comments", "/comments"],
]);
const historyFields = new Set(["include", "limit", "cursor", "after", "anchor"]);
const v2TaskFields = new Set([
  "number", "state", "status", "label", "assignee", "exclude_assignee", "watched", "blocked", "held",
  "undelivered", "unfinished", "attention_rule", "done_since", "workspace", "tracker", "review",
  "exclude_review", "parent", "top_level", "later", "sort", "limit", "cursor",
]);

function taskListV2Route(params) {
  exact(params, ["project", "query"]);
  const project = parameterSegment(params.project);
  if (!Array.isArray(params.query) || params.query.length > 800) fail("invalid_params");
  const fields = new URLSearchParams();
  for (const pair of params.query) {
    if (!Array.isArray(pair) || pair.length !== 2 || !v2TaskFields.has(pair[0])
        || typeof pair[1] !== "string" || !pair[1].length || pair[1].length > 2048) fail("invalid_params");
    fields.append(pair[0], pair[1]);
  }
  const search = fields.toString();
  const path = `/v2/projects/${project}/tasks${search ? `?${search}` : ""}`;
  if (path.length > 8192) fail("invalid_params");
  return { path, method: "GET", maxBytes: 1024 * 1024, maxBody: 0, requiresEvents: false, v2: true };
}

function taskHistoryV2Route(operationId, params) {
  const task = parameterSegment(params.task);
  const suffix = taskHistoryV2Paths.get(operationId);
  const taskDetail = suffix === "";
  exact(params, taskDetail ? ["task", "query", "ifNoneMatch"] : ["task", "query"]);
  if (params.ifNoneMatch !== undefined && (typeof params.ifNoneMatch !== "string"
      || !/^"[!#-~]{1,256}"$/u.test(params.ifNoneMatch))) fail("invalid_params");
  if (!Array.isArray(params.query) || params.query.length > (suffix ? historyFields.size : 0))
    fail("invalid_params");
  const fields = new URLSearchParams();
  for (const pair of params.query) {
    if (!Array.isArray(pair) || pair.length !== 2 || !historyFields.has(pair[0]) || fields.has(pair[0])
        || typeof pair[1] !== "string" || !pair[1].length || pair[1].length > 2048) fail("invalid_params");
    fields.append(pair[0], pair[1]);
  }
  const search = fields.toString();
  const path = `/v2/tasks/${task}${suffix}${search ? `?${search}` : ""}`;
  if (path.length > 8192) fail("invalid_params");
  return {
    path, method: "GET", maxBytes: 1024 * 1024, maxBody: 0, requiresEvents: false, v2: true,
    taskDetail, ifNoneMatch: params.ifNoneMatch,
  };
}

export function buildRoute(manifest, operationId, params) {
  object(params);
  if (operationId === TASK_LIST_V2) return taskListV2Route(params);
  if (taskHistoryV2Paths.has(operationId)) return taskHistoryV2Route(operationId, params);
  const route = manifest?.operations?.find(
    (value) => value.operationId === operationId,
  );
  if (!route) fail("unsupported_operation");
  validateRoute(route);
  let path = route.path;
  const body = Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined),
  );
  const dynamicModels = extractModelOptIn(route, body);
  for (const key of route.pathParams) {
    path = path.replaceAll(`{${key}}`, parameterSegment(params[key]));
    delete body[key];
  }
  if (
    /[{}]/u.test(path) ||
    new URL(path, HOSTED_ORIGIN).origin !== HOSTED_ORIGIN
  )
    fail("invalid_manifest");
  return {
    path,
    method: route.verb,
    body: placedBody(route, body),
    ...(dynamicModels && { dynamicModels }),
    maxBytes: route.responseMaxBytes,
    maxBody: route.requestMaxBytes ?? MAX_JSON_BYTES,
    requiresEvents: route.requires_events === true,
  };
}

// Pinned with the SPA's copy by fixtures/api/http/optional-operations.json:
// Older bridges predate some operations, and some Openings withhold webhook,
// alert or voice operations.
const optionalOperations = new Set([
  "project_set_space", "space_key_get", "space_key_install",
  "icon_list", "icon_read", "icon_set",
  "agent_rename",
  "conversation_set_inbox_pin", "tasks_set_inbox_pin",
  "workspace_resume", "workspace_suspend", "workspace_set_auto_suspend",
  "connections_setup",
  "tasks_secretDetail", "secrets_inventory", "secrets_edit", "project_set_task_stall_thresholds", "tasks_dismiss_ask",
  "thread_dismiss_failed", "tasks_file", "bridge_install_rift", "bridge_rift_install_status", "device_metrics",
  "device_metrics_history", "project_activity", "project_activity_commits", "project_disk", "project_measure_disk",
  "conversation_complete", "conversation_snooze", "conversation_unsnooze", "tasks_snooze", "tasks_unsnooze",
  "project_asset_read", "project_library", "project_page", "thread_user_messages",
  "transcription_cancel", "transcription_configure", "transcription_settings", "transcription_start", "transcription_status",
  "transcription_engine_cancel", "transcription_engine_install", "transcription_engine_remove", "transcription_engine_status",
  "transcription_live_append", "transcription_live_cancel", "transcription_live_start", "transcription_live_status",
  "project_delete_preview",
  "webhooks_list", "webhooks_calls", "webhooks_delete", "webhooks_rotate",
  "alerts_answer", "alerts_clear", "alerts_list", "alerts_snooze", "alerts_unsnooze", "conversation_set_level", "tasks_set_level",
  "voice_services_list",
]);

export function compatibleTransport(manifest, transport) {
  if (
    manifest?.version !== 1 ||
    transport?.resource_manifest_version !== 1 ||
    transport.terminal !== "webrtc" ||
    transport.durable_events !== false ||
    !Array.isArray(transport.operation_ids)
  )
    fail("incompatible_transport");
  const supported = new Set(transport.operation_ids);
  if (manifest.operations.some(({ operationId }) =>
    !optionalOperations.has(operationId) && !supported.has(operationId)))
    fail("incompatible_transport");
}

// These handles belong to a native Opening or to a terminal or voice IPC
// attempt. Wire request IDs use monotonically increasing decimal strings
// within each IPC terminal.
const handlePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function nativeHandle(handle) {
  if (typeof handle !== "string" || !handlePattern.test(handle)) fail("invalid_params");
}

export function deliverySequence(sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 1) fail("invalid_params");
  return sequence;
}

export function terminalRequestSequence(id) {
  if (typeof id !== "string" || !/^[1-9][0-9]{0,15}$/u.test(id)) fail("invalid_params");
  return deliverySequence(Number(id));
}

export function plainObject(value) {
  object(value);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail("invalid_params");
  return value;
}

const methodsWithTermId = new Set(["term.attach", "term.input", "term.resize", "term.ack", "term.close"]);
const stringTerminalParams = new Set([
  "workspace_id", "run_id", "project_id", "worktree_id", "source_id", "source_path",
  "kind", "id", "agent_id", "conversation_id",
]);

function terminalCallParams(method, params) {
  identifier(method);
  plainObject(params);
  if (methodsWithTermId.has(method)) {
    const id = params.term_id;
    if (typeof id !== "string" || !id.length || id.length > 4096) fail("invalid_params");
  }
  for (const [key, value] of Object.entries(params))
    if (stringTerminalParams.has(key) && value != null && typeof value !== "string") fail("invalid_params");
}

export function terminalIpcArguments(method, args) {
  nativeHandle(args[0]);
  switch (method) {
    case "terminalOpen": {
      nativeHandle(args[1]);
      const body = exact(plainObject(args[2]), ["opening_generation", "retry"]);
      identifier(body.opening_generation);
      if (Object.hasOwn(body, "retry") && body.retry !== true) fail("invalid_params");
      break;
    }
    case "terminalCall":
      terminalCallParams(args[1], args[2]);
      terminalRequestSequence(args[3]);
      break;
    case "terminalConsume":
      deliverySequence(args[1]);
      break;
    case "terminalDetach":
      terminalRequestSequence(args[1]);
      break;
  }
}
