import { expect, it } from "vitest";
import { createTaskRecordValidators, taskHistoryV2, TASK_DETAIL_V2, TASK_TIMELINE_V2 } from "../src/core/taskHistoryV2.js";

const supports = () => true;
const paged = { task_id: "task%1", timeline_paged: true, limit: 2 };

it("maps an explicitly paged task read and returns the existing cache's chronological window", () => {
  const request = taskHistoryV2("tasks.get", paged, {}, supports);
  expect(request.route).toMatchObject({ operationId: TASK_TIMELINE_V2,
    method: "GET", path: "/v2/tasks/task%251/timeline?include=task&limit=2" });
  const answer = request.result({ task: { id: paged.task_id }, items: [{ id: "new" }, { id: "old" }],
    next_cursor: "token", timeline_incarnation: "incarnation", timeline_read_through: "new" });
  expect(answer).toEqual({ task: { id: paged.task_id }, timeline: [{ id: "old" }, { id: "new" }],
    has_more: true, next_cursor: "v2:token", timeline_incarnation: "incarnation", timeline_read_through: "new" });
  expect(taskHistoryV2("tasks.get", { ...paged, before: answer.next_cursor }, {}, supports).route.path)
    .toBe("/v2/tasks/task%251/timeline?include=task&limit=2&cursor=token");
  expect(taskHistoryV2("tasks.get", { ...paged, before: "v1-token" }, {}, supports)).toBeNull();
  expect(() => taskHistoryV2("tasks.get", { ...paged, before: answer.next_cursor }, {}, () => false))
    .toThrow(expect.objectContaining({ code: "invalid_cursor" }));
});

it("requests secret references only for the authorized legacy detail variant", () => {
  const anchor = { ...paged, timeline_anchor: "older" };
  const request = taskHistoryV2("tasks.secretDetail", anchor, {}, supports);
  expect(request.route.path)
    .toBe("/v2/tasks/task%251/timeline?include=task%2Csecret_refs&limit=2&anchor=older");
  expect(taskHistoryV2("tasks.get", anchor, {}, supports).route.path).not.toContain("secret_refs");
  const { next_cursor: before } = request.result({ task: { id: paged.task_id }, items: [], next_cursor: "secret-token" });
  expect(taskHistoryV2("tasks.secretDetail", { ...paged, before }, {}, supports).route.path)
    .toContain("include=task%2Csecret_refs&limit=2&cursor=secret-token");
  expect(() => taskHistoryV2("tasks.get", { ...paged, before }, {}, supports))
    .toThrow(expect.objectContaining({ code: "invalid_cursor" }));
});

it("keeps whole-history callers on v1 and maps explicit record-only reads", () => {
  const params = { task_id: "t" };
  expect(taskHistoryV2("tasks.get", params, {}, supports)).toBeNull();
  const request = taskHistoryV2("tasks.get", params, { taskRecordOnly: true }, supports);
  expect(request.route).toMatchObject({ operationId: TASK_DETAIL_V2, path: "/v2/tasks/t" });
  expect(request.result({ task: { id: "t" }, etag: '"one"' })).toEqual({ task: { id: "t" } });
});

it("revalidates point reads with the exact ETag and reuses the authorized record on 304", () => {
  const params = { task_id: "task" };
  const validators = createTaskRecordValidators();
  const make = () => taskHistoryV2("tasks.get", params, { taskRecordOnly: true }, supports, validators);
  const first = make();
  expect(first.route.params.ifNoneMatch).toBeUndefined();
  const task = { id: "task", title: "Held detail" };
  first.result({ task, etag: '"one"' });
  const second = make();
  expect(second.route.params.ifNoneMatch).toBe('"one"');
  expect(second.result({ unchanged: true, etag: '"one"' })).toEqual({ task });
  expect(() => second.result({ unchanged: true, etag: '"another"' })).toThrow();
  expect(taskHistoryV2("tasks.get", params, { taskRecordOnly: true }, supports,
    createTaskRecordValidators()).route.params.ifNoneMatch).toBeUndefined();
  validators.close();
  expect(make().route.params.ifNoneMatch).toBeUndefined();
});

it("encodes the detail validator and handles a bodyless RTC response", async () => {
  const { rtcResourceRequest, rtcResourceResult } = await import("../src/core/rtcResourceV2.js");
  const resource = { operationId: TASK_DETAIL_V2, params: { ifNoneMatch: '"one"' }, method: "GET", path: "/v2/tasks/t" };
  expect(JSON.parse(rtcResourceRequest(resource, "r1").request).headers["if-none-match"]).toBe('"one"');
  const metadata = JSON.stringify({ status: 304, headers: { etag: '"one"', "x-build-request-id": "r1" }, length: 0 });
  expect(rtcResourceResult(`${metadata}\n`, "r1", resource)).toEqual({ unchanged: true, etag: '"one"' });
});
