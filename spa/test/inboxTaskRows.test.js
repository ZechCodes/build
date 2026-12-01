// Watched tasks in the inbox (#65).
//
// The rows arrive on the same push as the conversation rows and are the same
// kind of thing to the reader: something that moved, how long ago, and how much
// of it they have not seen. So they interleave by activity rather than sitting
// in a section of their own. Assignment never changes their position (#481).
//
// The fixture is the shape proposed on #64. Nothing downstream of it is shaped
// by these names: if the bridge lands something different, this file changes
// and `trackerTaskItem` is the only thing that has to.

import { describe, it, expect } from "vitest";
import { inboxEntries, entryRoute, entryKeyOf } from "../src/core/inbox.js";

/** One watched task, as #64 will push it. */
const taskRow = (over = {}) => ({
  kind: "tracker_task",
  task_id: "task-53",
  number: 53,
  project_id: "proj-1",
  projectKey: "dev-1/proj-1",
  deviceId: "dev-1",
  project: "Build",
  title: "Configure agent choices",
  status: "in_review",
  assignee: null,
  assigned_to_user: false,
  last_event: { text: "New comment from tasks-board · Rail scroll", actor: "tasks-board", at: "2026-09-21T00:06:00Z" },
  anchor: "2026-09-21T00:06:00Z",
  last_activity: "2026-09-21T00:06:00Z",
  unread: 3,
  muted: false,
  done_until_next: false,
  ...over,
});

/** A conversation row, as the inbox already receives them. */
const branchRow = (over = {}) => ({
  kind: "branch",
  deviceId: "dev-1",
  project_id: "proj-1",
  projectKey: "dev-1/proj-1",
  branch: "build/login",
  run_id: "run-1",
  state: "building",
  anchor: "2026-09-21T00:05:00Z",
  last_activity: "2026-09-21T00:05:00Z",
  ...over,
});

const NOW = Date.parse("2026-09-21T00:10:00Z");
const listed = (items) => inboxEntries({ items, nowMs: NOW }).entries;

describe("a watched task as a row", () => {
  it("is titled by its number and its words", () => {
    const [row] = listed([taskRow()]);
    expect(row.name).toBe("#53 Configure agent choices");
    expect(row.kind).toBe("tracker_task");
  });

  it("says what last happened, in the words the bridge composed", () => {
    // Composed on the bridge (#61's form). The SPA re-deriving it would be a
    // second implementation of the same sentence, free to drift from it.
    const [row] = listed([taskRow()]);
    expect(row.facts).toBe("New comment from tasks-board · Rail scroll");
  });

  it("carries its unread, which the inbox total counts", () => {
    const [row] = listed([taskRow({ unread: 3 })]);
    expect(row.unreadCount).toBe(3);
    expect(row.state).toBe("unread");
  });

  it("opens the tracker's task page, not the legacy one", () => {
    // `kind: "task"` already means the legacy multi-stage task and opens the
    // plan/stages page. A watched task is the tracker's (#64).
    expect(entryRoute(taskRow())).toEqual({
      name: "trackerTask", deviceId: "dev-1", projectId: "proj-1", taskId: "task-53",
    });
  });

  it("is named by its task, so two projects' rows cannot collide", () => {
    expect(entryKeyOf(taskRow())).toBe("tracker_task:task-53");
  });

  it("carries Mute and Done through as the inbox already means them", () => {
    const [muted] = listed([taskRow({ muted: true })]);
    expect(muted.muted).toBe(true);
    // Done clears until the next event — the same word conversation rows use.
    const cleared = inboxEntries({ items: [taskRow({ done_until_next: true })], nowMs: NOW });
    expect(cleared.entries).toHaveLength(0);
    expect(cleared.recent.map((row) => row.dismissed)).toEqual([true]);
  });
});

describe("where the rows sit", () => {
  it("interleaves with conversation rows by when each last moved", () => {
    const rows = listed([
      branchRow({ branch: "build/late", anchor: "2026-09-21T00:07:00Z", last_activity: "2026-09-21T00:07:00Z" }),
      taskRow({ anchor: "2026-09-21T00:06:00Z", last_activity: "2026-09-21T00:06:00Z" }),
      branchRow({ branch: "build/early", anchor: "2026-09-21T00:05:00Z", last_activity: "2026-09-21T00:05:00Z" }),
    ]);
    expect(rows.map((row) => row.name)).toEqual([
      "build/early",
      "#53 Configure agent choices",
      "build/late",
    ]);
  });

  it("keeps an assigned task in anchor order among the other task rows", () => {
    const rows = listed([
      taskRow({ task_id: "task-1", number: 1, title: "Older", anchor: "2026-09-21T00:01:00Z", last_activity: "2026-09-21T00:01:00Z" }),
      taskRow({ task_id: "task-2", number: 2, title: "Yours", assigned_to_user: true,
                 anchor: "2026-09-21T00:09:00Z", last_activity: "2026-09-21T00:09:00Z" }),
      taskRow({ task_id: "task-3", number: 3, title: "Newer", anchor: "2026-09-21T00:08:00Z", last_activity: "2026-09-21T00:08:00Z" }),
    ]);
    expect(rows.map((row) => row.number)).toEqual([1, 3, 2]);
  });

  it("keeps an older conversation above a newer assigned task", () => {
    const rows = listed([
      branchRow({ branch: "build/first", anchor: "2026-09-21T00:01:00Z", last_activity: "2026-09-21T00:01:00Z" }),
      taskRow({ assigned_to_user: true, anchor: "2026-09-21T00:09:00Z", last_activity: "2026-09-21T00:09:00Z" }),
    ]);
    expect(rows.map((row) => row.kind)).toEqual(["branch", "tracker_task"]);
  });
});

describe("when the row says it moved", () => {
  // Settled on #64: the row carries `anchor` and `last_activity` as ISO
  // strings, the way every other row in this feed does.
  it("takes the row's own dates", () => {
    const [row] = listed([taskRow({ anchor: "2026-09-21T00:02:00Z", last_activity: "2026-09-21T00:03:00Z" })]);
    expect(row.anchorMs).toBe(Date.parse("2026-09-21T00:02:00Z"));
    expect(row.lastActivityMs).toBe(Date.parse("2026-09-21T00:03:00Z"));
  });

  // A row that dated neither would sort under everything rather than where it
  // belongs, so the event it carries is the fallback.
  it("falls back to the event it carries", () => {
    const row = taskRow();
    delete row.anchor;
    delete row.last_activity;
    const [entry] = listed([row]);
    expect(entry.anchorMs).toBe(Date.parse("2026-09-21T00:06:00Z"));
    expect(entry.lastActivityMs).toBe(Date.parse("2026-09-21T00:06:00Z"));
  });

  it("uses creation as the anchor when only task record dates are present", () => {
    const [entry] = listed([taskRow({ anchor: null, last_activity: null, last_event: null,
      created_at: "2026-09-21T00:01:00Z", updated_at: "2026-09-21T00:08:00Z" })]);
    expect(entry.anchorMs).toBe(Date.parse("2026-09-21T00:01:00Z"));
    expect(entry.lastActivityMs).toBe(Date.parse("2026-09-21T00:08:00Z"));
  });
});


it("uses cached blocked summaries on wire inbox rows instead of user assignment-only attention", () => {
  const [row] = listed([taskRow({ assigned_to_user: true, assignee: { kind: "user" }, dependencies: {
    blocked: true, waiting_on: [{ task_id: "blocker", number: 12, title: "Prerequisite", resolved: false }],
  } })]);
  expect(row).toMatchObject({ assignedToUser: false, taskGroup: "blocked", working: false });
  expect(row.facts).toContain("Blocked · Waiting on #12");
});

describe("a sub-task's feed row names its parent (#1229, Sub-tasks Plan 3.6.3)", () => {
  it("leads with the parent the bridge's row carries", () => {
    const [row] = listed([taskRow({ parent: { id: "task-50", number: 50, title: "Agent choices" } })]);
    expect(row.name).toBe("#50 › #53 Configure agent choices");
    expect(row.title).toBe("Configure agent choices");
  });

  it("is unchanged without a parent, or with one that has no number", () => {
    expect(listed([taskRow()])[0].name).toBe("#53 Configure agent choices");
    expect(listed([taskRow({ parent: { id: "task-50", title: "Agent choices" } })])[0].name).toBe("#53 Configure agent choices");
  });
});
