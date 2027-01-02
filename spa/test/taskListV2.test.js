import { describe, expect, it } from "vitest";
import { readTaskListV2, taskListV2Request } from "../src/core/taskListV2.js";

describe("the v2 task-list adapter", () => {
  it("uses the same encoded selectors for HTTPS and RTC", () => {
    const ask = taskListV2Request("tasks.list", {
      project_id: "case%Project", summary: true, statuses: ["ready", "done"], labels: ["c++"],
      watched: false, order: "updated", limit: 1,
    }, true);
    expect(ask.path).toBe("/v2/projects/case%25Project/tasks?status=done&status=ready&label=c%2B%2B&watched=false&sort=-updated&limit=1");
    expect(ask.method).toBe("GET");
    expect(ask.body).toBeUndefined();
  });

  it("translates only supported calls and keeps cursors bound to their API version", () => {
    const ask = { project_id: "p", summary: true };
    expect(taskListV2Request("tasks.list", ask, false)).toBeNull();
    expect(taskListV2Request("tasks.list", { project_id: "p" }, true)).toBeNull();
    expect(taskListV2Request("tasks.list", { ...ask, cursor: "old" }, true)).toBeNull();
    const page = readTaskListV2("tasks.list", ask, { items: [{ id: "t" }], next_cursor: "new", basis: "db" });
    expect(page).toEqual({ tasks: [{ id: "t" }], next_cursor: "v2:new", summary: true, basis: "db" });
    expect(taskListV2Request("tasks.list", { ...ask, cursor: page.next_cursor }, true).path).toContain("cursor=new");
    expect(() => taskListV2Request("tasks.list", { ...ask, cursor: page.next_cursor }, false)).toThrow();
  });

  it("treats lookup as a number filter and preserves the lookup result shape", () => {
    const ask = { project_id: "p", number: 42 };
    expect(taskListV2Request("tasks.lookup", ask, true).path).toBe("/v2/projects/p/tasks?number=42&limit=1");
    expect(readTaskListV2("tasks.lookup", ask, { items: [], next_cursor: null, identities: {} }))
      .toEqual({ number: 42, task: null, identities: {} });
  });
});
