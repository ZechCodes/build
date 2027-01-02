import { expect, it } from "vitest";
import { taskHistoryV2, TASK_DETAIL_V2, TASK_TIMELINE_V2 } from "../src/core/taskHistoryV2.js";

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
  expect(taskHistoryV2("tasks.secretDetail", anchor, {}, supports).route.path)
    .toBe("/v2/tasks/task%251/timeline?include=task%2Csecret_refs&limit=2&anchor=older");
  expect(taskHistoryV2("tasks.get", anchor, {}, supports).route.path).not.toContain("secret_refs");
});

it("keeps whole-history callers on v1 and maps explicit record-only reads", () => {
  const params = { task_id: "t" };
  expect(taskHistoryV2("tasks.get", params, {}, supports)).toBeNull();
  const request = taskHistoryV2("tasks.get", params, { taskRecordOnly: true }, supports);
  expect(request.route).toMatchObject({ operationId: TASK_DETAIL_V2, path: "/v2/tasks/t" });
  expect(request.result({ id: "t" })).toEqual({ task: { id: "t" } });
});
