export const TASK_DETAIL_V2 = "v2.tasks.detail";
export const TASK_TIMELINE_V2 = "v2.tasks.timeline";
export const TASK_COMMENTS_V2 = "v2.tasks.comments";

const prefix = "v2:";
const taskRecordSlots = 8;

export function createTaskRecordValidators() {
  const saved = new Map();
  let closed = false;
  return {
    get: (taskId) => saved.get(taskId),
    save(taskId, detail) {
      if (closed) return;
      saved.delete(taskId);
      saved.set(taskId, structuredClone(detail));
      if (saved.size > taskRecordSlots) saved.delete(saved.keys().next().value);
    },
    close() { closed = true; saved.clear(); },
  };
}

export function taskHistoryCursorRefusal() {
  return Object.assign(new Error("Reopen the task to continue reading its history"), {
    code: "invalid_cursor", error_code: "invalid_cursor", bridgeRefusal: true,
  });
}

function route(operationId, task, suffix, query = []) {
  const search = new URLSearchParams(query).toString();
  return {
    operationId, v2: true, method: "GET", params: { task, query },
    path: `/v2/tasks/${encodeURIComponent(task)}${suffix}${search ? `?${search}` : ""}`,
    responseMaxBytes: 1024 * 1024,
  };
}

export function readTaskTimelineV2(page, taskId) {
  if (page?.task?.id !== taskId || !Array.isArray(page.items)) throw new Error("Invalid task history response");
  const { items, next_cursor, ...shared } = page;
  return {
    ...shared, timeline: items.toReversed(), has_more: typeof next_cursor === "string",
    next_cursor: typeof next_cursor === "string" ? prefix + next_cursor : null,
  };
}

function timelineQuery(params, secret, cursor) {
  const query = [["include", secret ? "task,secret_refs" : "task"]];
  if (params.limit !== undefined) query.push(["limit", String(params.limit)]);
  if (cursor) query.push(["cursor", cursor.slice(prefix.length)]);
  if (params.timeline_anchor) query.push(["anchor", params.timeline_anchor]);
  return query;
}

function timelineRequest(params, secret, enabled) {
  const before = params.before;
  const v2Cursor = typeof before === "string" && before.startsWith(prefix);
  if (v2Cursor && !enabled) throw taskHistoryCursorRefusal();
  if (!enabled || (before && !v2Cursor)) return null;
  return {
    route: route(TASK_TIMELINE_V2, params.task_id, "/timeline", timelineQuery(params, secret, before)),
    result: (page) => readTaskTimelineV2(page, params.task_id),
  };
}

function taskRecordRequest(taskId, validators) {
  const held = validators?.get(taskId);
  const resource = route(TASK_DETAIL_V2, taskId, "");
  if (held) resource.params.ifNoneMatch = held.etag;
  return {
    route: resource,
    result(value) {
      if (value?.unchanged && held && held.etag === value.etag) return { task: structuredClone(held.task) };
      if (value?.task?.id !== taskId || typeof value.etag !== "string") throw new Error("Invalid task detail response");
      validators?.save(taskId, value);
      return { task: value.task };
    },
  };
}

export function taskHistoryV2(method, params, options, supports, validators) {
  if (method === "tasks.secretDetail") return timelineRequest(params, true, supports(TASK_TIMELINE_V2));
  if (method !== "tasks.get") return null;
  if (params.timeline_paged) return timelineRequest(params, false, supports(TASK_TIMELINE_V2));
  if (!options.taskRecordOnly || !supports(TASK_DETAIL_V2)) return null;
  return taskRecordRequest(params.task_id, validators);
}
