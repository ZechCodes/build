export const TASK_DETAIL_V2 = "v2.tasks.detail";
export const TASK_TIMELINE_V2 = "v2.tasks.timeline";
export const TASK_COMMENTS_V2 = "v2.tasks.comments";

const publicPrefix = "v2:";
const secretPrefix = "v2-secret:";
const taskRecordSlots = 8;

export function taskHistoryCursorView(cursor) {
  if (typeof cursor !== "string") return null;
  if (cursor.startsWith(publicPrefix)) return "public";
  return cursor.startsWith(secretPrefix) ? "secret" : null;
}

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

export function readTaskTimelineV2(page, taskId, secret = false) {
  if (page?.task?.id !== taskId || !Array.isArray(page.items)) throw new Error("Invalid task history response");
  const { items, next_cursor, sync_cursor, ...shared } = page;
  const prefix = secret ? secretPrefix : publicPrefix;
  return {
    ...shared, timeline: items.toReversed(), has_more: typeof next_cursor === "string",
    next_cursor: typeof next_cursor === "string" ? prefix + next_cursor : null,
    ...(sync_cursor && { timeline_history_basis: sync_cursor }),
  };
}

function timelineQuery(params, secret, cursor) {
  const query = [["include", secret ? "task,secret_refs" : "task"]];
  if (params.limit !== undefined) query.push(["limit", String(params.limit)]);
  if (cursor) query.push(["cursor", cursor.slice((secret ? secretPrefix : publicPrefix).length)]);
  if (params.timeline_anchor) query.push(["anchor", params.timeline_anchor]);
  return query;
}

function timelineRequest(params, secret, enabled) {
  const before = params.before;
  const view = taskHistoryCursorView(before);
  if (view && (!enabled || (view === "secret") !== secret)) throw taskHistoryCursorRefusal();
  if (!enabled || (before && !view)) return null;
  return {
    route: route(TASK_TIMELINE_V2, params.task_id, "/timeline", timelineQuery(params, secret, before)),
    result: (page) => readTaskTimelineV2(page, params.task_id, secret),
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
