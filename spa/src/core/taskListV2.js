// Shared application request for HTTPS and the bound RTC app channel.
import { canonicalSummaryFilters } from "./taskSummaryQuery.js";

export const TASK_LIST_V2 = "v2.tasks.list";
export const REQUEST_V2 = "v2.request";
const cursorPrefix = "v2:";
const aliases = {
  states: "state", statuses: "status", labels: "label", assignees: "assignee",
  linked_workspace_id: "workspace", tracker_agent_id: "tracker", parent_task_id: "parent",
  exclude_review_mode: "exclude_review", order: "sort",
};
const actor = (value) => typeof value === "string" ? value
  : value.kind === "agent" ? `agent:${value.agent_id}` : value.kind;

function encodeFilter(name, value) {
  if (["assignees", "exclude_assignee"].includes(name)) return actor(value);
  if (name === "order" && value !== "anchor") return `-${value}`;
  return String(value);
}

function queryEntries(filters) {
  return Object.entries(canonicalSummaryFilters(filters)).flatMap(([name, selection]) => {
    const key = aliases[name] || name;
    const values = Array.isArray(selection) ? selection : [selection];
    return values.map((value) => [key, encodeFilter(name, value)]);
  });
}

const continuation = (cursor) => typeof cursor === "string" && cursor.startsWith(cursorPrefix);
const stoppedCursor = () => Object.assign(new Error("Restart this task list on the current connection"), {
  error_code: "invalid_cursor", code: "invalid_cursor", details: { reason: "task_query_basis_changed" },
});

function shouldUseV2(cursor, enabled) {
  if (cursor && continuation(cursor) !== enabled) {
    if (continuation(cursor)) throw stoppedCursor();
    return false; // A v1 cursor already in the cache can finish its v1 query.
  }
  return enabled;
}

function listQuery(filters, limit, cursor) {
  const query = queryEntries(filters);
  if (limit !== undefined) query.push(["limit", String(limit)]);
  if (cursor) query.push(["cursor", cursor.slice(cursorPrefix.length)]);
  return query;
}

export function taskListV2Request(method, params = {}, enabled) {
  const { project_id: project, summary, cursor, limit, number, ...filters } = params;
  const lookup = method === "tasks.lookup";
  if (!lookup && (method !== "tasks.list" || summary !== true)) return null;
  if (!shouldUseV2(cursor, enabled === true)) return null;
  const query = lookup ? [["number", String(number)], ["limit", "1"]] : listQuery(filters, limit, cursor);
  const search = new URLSearchParams(query).toString();
  return {
    operationId: TASK_LIST_V2,
    v2: true,
    method: "GET",
    path: `/v2/projects/${encodeURIComponent(project)}/tasks${search ? `?${search}` : ""}`,
    params: { project, query },
    responseMaxBytes: 1024 * 1024,
  };
}

export function supportsHttpTaskListV2(endpoint, opening) {
  return endpoint.resourceV2 === true
    && opening.transport.operation_ids.includes(TASK_LIST_V2)
    && opening.greeting.capabilities?.includes(TASK_LIST_V2) === true;
}

export function taskReadRoute(method, params, enabled, routes) {
  const resource = taskListV2Request(method, params, enabled);
  return resource
    ? { route: resource, result: (page) => readTaskListV2(method, params, page) }
    : { route: routes.request(method, params), result: (value) => value };
}

export function readTaskListV2(method, params, page) {
  if (!Array.isArray(page?.items)) throw new Error("Invalid task list response");
  const { items, next_cursor, ...shared } = page;
  if (method === "tasks.lookup") return { ...shared, number: params.number, task: items[0] ?? null };
  return {
    ...shared, summary: true, tasks: items,
    ...(typeof next_cursor === "string" ? { next_cursor: cursorPrefix + next_cursor } : {}),
  };
}

export function v2Refusal(body) {
  return Object.assign(new Error(body.message), {
    error_code: body.code, code: body.code, retryable: body.retryable,
    details: body.details, bridgeRefusal: true, uncertain: false,
  });
}
