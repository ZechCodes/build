// Task query selectors and local search over cached lists.

import { describe, expect, it } from "vitest";
import {
  ANY_ASSIGNEE,
  NO_FILTERS,
  assigneesOf,
  filterTasks,
  filterOptions,
  searchResults,
  queryFilters,
  taskListParams,
  taskListCacheParams,
  labelsOf,
  narrowsTheRead,
  sortTasks,
} from "../src/core/trackerFilters.js";

const task = (over = {}) => ({
  id: `task-${over.number || 1}`,
  number: 1,
  title: "Kanban drag does not persist",
  state: "open",
  status: "backlog",
  labels: [],
  priority: "none",
  assignee: null,
  ...over,
});

describe("filters as tasks.list params", () => {
  it("shares canonical cache identities while preserving selected wire spellings", () => {
    const upper = { state: "open", status: "In Review", label: "Bug", assignee: "agent:AgentCase" };
    const lower = { state: "open", status: "in_review", label: "bug", assignee: "agent:AgentCase" };
    expect(taskListCacheParams(taskListParams("ProjectCase", upper))).toEqual(taskListCacheParams(taskListParams("ProjectCase", lower)));
    expect(taskListCacheParams(taskListParams("ProjectCase", upper))).toEqual({ project_id: "ProjectCase", state: "open",
      status: "in_review", label: "bug", assignee: { kind: "agent", agent_id: "AgentCase" } });
    expect(taskListParams("ProjectCase", upper)).toEqual({ project_id: "ProjectCase", state: "open",
      status: "In Review", label: "Bug", assignee: { kind: "agent", agent_id: "AgentCase" } });
    expect(taskListParams("ProjectCase", { label: "API" }).label).toBe("API");
    expect(taskListCacheParams(taskListParams("ProjectCase", { label: " ÄBUG " })).label).toBe(" Äbug ");
    expect(upper.label).toBe("Bug");
  });

  it("sends nothing but the project when nothing is narrowed", () => {
    expect(taskListParams("proj-1", NO_FILTERS)).toEqual({ project_id: "proj-1" });
    expect(taskListParams("proj-1")).toEqual({ project_id: "proj-1" });
  });

  it("sends canonical Closed only when the bridge advertises it", () => {
    const filters = { status: "closed", state: "open" };
    expect(taskListParams("proj-1", filters, [{ id: "done" }])).toEqual({ project_id: "proj-1" });
    expect(taskListParams("proj-1", filters, [{ id: "closed" }])).toEqual({ project_id: "proj-1", status: "closed" });
  });

  it("sends each filter under the verb's own param name", () => {
    expect(taskListParams("proj-1", { state: "open", status: "in_review", label: "bug" })).toEqual({
      project_id: "proj-1", state: "open", status: "in_review", label: "bug",
    });
  });

  // The verb takes the actor shape, plus the two words.
  it("sends an assignee as the tagged shape, and the two words as words", () => {
    expect(taskListParams("proj-1", { assignee: "agent:agent-7" }).assignee).toEqual({
      kind: "agent", agent_id: "agent-7",
    });
    expect(taskListParams("proj-1", { assignee: "user" }).assignee).toEqual({ kind: "user" });
    expect(taskListParams("proj-1", { assignee: "none" }).assignee).toBe("none");
    expect(taskListParams("proj-1", { assignee: ANY_ASSIGNEE }).assignee).toBe("any");
  });

  // Absent means "do not narrow on this"; an empty string is not that.
  it("leaves an unset filter off the params rather than sending it empty", () => {
    expect(Object.keys(taskListParams("proj-1", { state: "", status: "", assignee: "", label: "" }))).toEqual([
      "project_id",
    ]);
  });
});

describe("the same narrowing, over the cached list", () => {
  const tasks = [
    task({ number: 3, state: "closed", status: "ready", labels: ["bug"], assignee: { kind: "user" } }),
    task({ number: 2, status: "in_progress", labels: ["bug", "ui"], assignee: { kind: "agent", agent_id: "agent-7" } }),
    task({ number: 1 }),
  ];

  it("narrows on each filter the way the verb does", () => {
    expect(filterTasks(tasks, { state: "closed" }).map((one) => one.number)).toEqual([3]);
    expect(filterTasks(tasks, { status: "in_progress" }).map((one) => one.number)).toEqual([2]);
    expect(filterTasks(tasks, { label: "ui" }).map((one) => one.number)).toEqual([2]);
    expect(filterTasks(tasks, { assignee: "agent:agent-7" }).map((one) => one.number)).toEqual([2]);
  });

  it("ANDs them", () => {
    expect(filterTasks(tasks, { state: "open", label: "bug" }).map((one) => one.number)).toEqual([2]);
  });

  it("reads the two assignee words the way the verb reads them", () => {
    expect(filterTasks(tasks, { assignee: "none" }).map((one) => one.number)).toEqual([1]);
    expect(filterTasks(tasks, { assignee: ANY_ASSIGNEE }).map((one) => one.number)).toEqual([3, 2]);
  });

  it("keeps the order it was given", () => {
    expect(filterTasks(tasks, {}).map((one) => one.number)).toEqual([3, 2, 1]);
  });

  // Which tells "nothing here yet" from "nothing matches what you asked for".
});

describe("what the bar offers", () => {
  const tasks = [
    task({ number: 2, labels: ["ui", "bug"], assignee: { kind: "agent", agent_id: "agent-7" } }),
    task({ number: 1, labels: ["bug"], assignee: { kind: "user" } }),
  ];

  it("offers every label the project's tasks wear, alphabetically and once", () => {
    expect(labelsOf(tasks)).toEqual(["bug", "ui"]);
  });

  it("offers every assignee they carry, once, and never the unassigned ones", () => {
    expect(assigneesOf([...tasks, task({ number: 3 })]).map((one) => one.value)).toEqual(["agent:agent-7", "user"]);
  });

  // A filter is a question about the project, not a summary of it: every
  // column is offered whether or not a task stands in it.
  it("offers every column, including the empty ones", () => {
    const options = filterOptions([], null);
    expect(options.statuses.map((one) => one.value)).toEqual([
      "", "open", "backlog", "ready", "in_progress", "in_review", "done", "closed",
    ]);
  });

  // #44: You is a standing answer now, beside Unassigned — it is a filter
  // anybody wants whether or not they happen to hold a task today. An
  // assignee the tasks name and the project does not is offered after them,
  // under a heading that says why it is odd.
  it("names each assignee through the caller, which knows this project's agents", () => {
    const options = filterOptions(tasks, null, () => "Agent 1");
    expect(options.assignees.map((one) => one.label)).toEqual([
      "Assignee", "Anyone assigned", "Unassigned", "You", "Agent 1",
    ]);
    expect(options.assignees.at(-1).group).toBe("No longer in this project");
  });

  // The picker groups agents by the workspace they stand on, and so does this:
  // one agent is found the same way wherever it is chosen.
  it("offers the project's agents under the workspace each stands on", () => {
    const groups = [
      { workspaceId: "ws-1", name: "tasks-spa", agents: [{ id: "agent-1", label: "tasks-spa · Agent 1" }] },
      { workspaceId: "ws-2", name: "tracker-filters", agents: [{ id: "agent-2", label: "tracker-filters · Agent 1" }] },
    ];
    const offered = filterOptions([], null, () => "", groups).assignees;
    expect(offered.map((one) => [one.value, one.group || ""])).toEqual([
      ["", ""], ["any", ""], ["none", ""], ["user", ""],
      ["agent:agent-1", "tasks-spa"], ["agent:agent-2", "tracker-filters"],
    ]);
  });

  // An agent that both stands on a workspace and holds a task is one agent.
  it("offers each assignee once", () => {
    const groups = [{ workspaceId: "ws-1", name: "tasks-spa", agents: [{ id: "agent-1", label: "tasks-spa · Agent 1" }] }];
    const held = [task({ assignee: { kind: "agent", agent_id: "agent-1" } })];
    const values = filterOptions(held, null, () => "x", groups).assignees.map((one) => one.value);
    expect(values.filter((one) => one === "agent:agent-1")).toHaveLength(1);
  });
});

// #44. A filter holds a LIST now. `tasks.list` still takes one label and one
// assignee, so several is narrowed here, over the whole list the cache holds.
describe("a filter that holds several", () => {
  const held = [
    task({ number: 3, id: "i3", labels: ["bug"], status: "ready" }),
    task({ number: 2, id: "i2", labels: ["ux"], status: "done" }),
    task({ number: 1, id: "i1", labels: ["perf"], status: "ready" }),
  ];

  it("keeps a task wearing ANY of the chosen labels", () => {
    expect(filterTasks(held, { label: ["bug", "perf"] }).map((one) => one.id)).toEqual(["i3", "i1"]);
  });

  it("reads a bare string as a selection of one, so an older caller still works", () => {
    expect(filterTasks(held, { label: "bug" }).map((one) => one.id)).toEqual(["i3"]);
  });

  it("narrows nothing on an empty selection", () => {
    expect(filterTasks(held, { label: [], assignee: [] })).toHaveLength(3);
  });

  it("keeps a task held by any of the chosen assignees", () => {
    const mixed = [
      task({ id: "u", assignee: { kind: "user" } }),
      task({ id: "a", assignee: { kind: "agent", agent_id: "agent-1" } }),
      task({ id: "n", assignee: null }),
    ];
    expect(filterTasks(mixed, { assignee: ["user", "none"] }).map((one) => one.id)).toEqual(["u", "n"]);
    expect(filterTasks(mixed, { assignee: ["any"] }).map((one) => one.id)).toEqual(["u", "a"]);
  });

  // The param goes out only when exactly one thing is chosen: two chosen is
  // not a narrower read, it is a wider one narrowed here afterwards.
  it("sends the param for one chosen and none for several", () => {
    expect(taskListParams("proj-1", { label: ["bug"] })).toEqual({ project_id: "proj-1", label: "bug" });
    expect(taskListParams("proj-1", { label: ["bug", "ux"] })).toEqual({ project_id: "proj-1" });
    expect(taskListParams("proj-1", { assignee: ["user"] })).toEqual({ project_id: "proj-1", assignee: { kind: "user" } });
    expect(taskListParams("proj-1", { assignee: ["user", "none"] })).toEqual({ project_id: "proj-1" });
  });

  it("still calls a read narrowed when several are chosen", () => {
    expect(narrowsTheRead({ label: ["bug", "ux"] })).toBe(true);
    expect(narrowsTheRead({ label: [] })).toBe(false);
  });

});

describe("the order the list answers in", () => {
  it("sorts newest first by number, so an optimistic insert lands where the next read puts it", () => {
    expect(sortTasks([task({ number: 2 }), task({ number: 12 }), task({ number: 1 })]).map((one) => one.number))
      .toEqual([12, 2, 1]);
  });

  it("answers a new array rather than sorting the caller's", () => {
    const given = [task({ number: 1 }), task({ number: 2 })];
    sortTasks(given);
    expect(given.map((one) => one.number)).toEqual([1, 2]);
  });
});

it("keeps Later out of individual columns and treats completed Later tasks as Done", () => {
  const rows = [
    task({ number: 1, status: "ready", later: true }),
    task({ number: 2, status: "ready" }),
    task({ number: 3, status: "done", later: true }),
  ];
  const numbers = (status) => searchResults(rows, { status }, "").map((one) => one.number);
  expect(numbers("ready")).toEqual([2]);
  expect(numbers("later")).toEqual([1]);
  expect(numbers("done")).toEqual([3]);
});

it("applies multiple choices to a broad cached search without narrowing the shared query", () => {
  const rows = [
    task({ number: 1, labels: ["bug"], assignee: null }),
    task({ number: 2, labels: ["ui"], assignee: { kind: "user" } }),
    task({ number: 3, labels: ["other"], assignee: null }),
    task({ number: 4, labels: ["bug"], assignee: { kind: "agent", agent_id: "a" } }),
  ];
  const filters = { label: ["ui", "bug"], assignee: ["none", "user"] };
  expect(searchResults(rows, filters, "").map(({ number }) => number)).toEqual([1, 2]);
  expect(filterTasks(rows, queryFilters(filters))).toEqual(rows);
});
