import { describe, expect, it, vi } from "vitest";
import {
  DONE_SINCE_CAP_MS, dashboardSections, doneGroups, doneMoveToday, doneSessionStart, doneSince, doneSinceCutoff,
  latestCachedAgentActivity, standingOf,
} from "../src/core/trackerDashboardModel.js";
import { holdReferenceSources } from "../src/core/referenceIndex.js";

const PROJECT = "device-1/proj-1";
const NOW = Date.parse("2026-09-22T20:00:00Z");
const task = (id, fields = {}) => ({ id, status: "backlog", assignee: null, ...fields });
const move = (at, to = "done") => ({ type: "event", kind: "moved", at, payload: { from: "in_review", to } });
const detail = (timeline) => ({ timeline });

describe("Dashboard sub-task roll-up", () => {
  const support = { listSubtasks: true };
  const child = (id, parentId, fields = {}) => task(id, { links: { parent_task_id: parentId }, ...fields });
  const ids = (entries) => entries.map(({ task }) => task.id);

  it("promotes nested asks and working children to one top-level row per section", () => {
    const parent = task("parent", { watched: true, unread_count: 1, subtasks: {
      required: 3, required_done: 1, reviews_open: 1, asks_open: 2,
    } });
    const later = child("later", parent.id, { later: true, watched: true, unread_count: 2 });
    const mention = child("mention", later.id, { watched: true, unread_count: 4, unread_mentions: 1 });
    const review = child("review", parent.id, { status: "in_review", assignee: { kind: "user" } });
    const done = child("finished", parent.id, { status: "done", done_at: "2026-09-22T19:00:00Z" });
    const tasks = [mention, later, review, done, parent];
    const before = structuredClone(tasks);
    const sections = dashboardSections(tasks, { subtaskSupport: support, askedOnly: true, doneCutoffMs: NOW - 7_200_000 });

    expect(ids(sections.needsYou)).toEqual([parent.id]);
    expect(sections.needsYou[0].childAttention.map(({ task, labels }) => [task.id, labels])).toEqual([
      [mention.id, ["Mentioned you"]], [review.id, ["Assigned to you"]],
    ]);
    expect(sections.activeGroups.map(({ id, entries }) => [id, ids(entries)])).toEqual([["working", [parent.id]]]);
    expect(sections.active[0]).toMatchObject({ unread: 7, progress: { bar: { done: 1, required: 3 }, review: "Review open" } });
    expect(sections.backlog).toEqual([]);
    expect(sections.done).toEqual([]);
    expect(tasks).toEqual(before);
  });

  it("uses the watched child's current cached timeline for both its ask and its unread", () => {
    const parent = task("parent");
    const ask = child("ask", parent.id, { watched: true, unread_count: 8, unread_mentions: 3 });
    const comment = { id: "tc-01A", type: "comment", author: { kind: "agent" }, mentions_user: true };
    const after = (read_through) => dashboardSections([parent, ask], {
      subtaskSupport: support, askedOnly: true,
      detailById: new Map([[ask.id, { task: { ...ask, read_through }, timeline: [comment] }]]),
    });
    expect(after(null).needsYou[0]).toMatchObject({ task: parent, unread: 0, childAttention: [{ task: ask, unread: 1 }] });
    expect(after(comment.id).needsYou).toEqual([]);
    expect(after(comment.id).backlog[0].unread).toBe(0);
  });

  it("keeps a finished task's own unread and omits finished descendants, even beneath another finished task", () => {
    const parent = task("parent", { status: "done", watched: true, unread_count: 2 });
    const done = child("done", parent.id, { status: "done", watched: true, unread_count: 3 });
    const closed = child("closed", parent.id, { state: "closed", watched: true, unread_count: 4 });
    const working = child("working", done.id, { status: "in_progress", watched: true, unread_count: 1 });
    const later = child("later", closed.id, { later: true, watched: true, unread_count: 5 });
    const review = child("review", parent.id, { review_summary: { status: "open" }, watched: true, unread_count: 6 });
    const underReview = child("under-review", review.id, { watched: true, unread_count: 7 });
    const projectTasks = [parent, done, closed, working, later, review, underReview];
    const sections = dashboardSections([parent, working], { subtaskSupport: support, projectTasks });
    expect(sections.active[0].unread).toBe(2 + 1 + 5);
    expect(sections.active[0].unreadSources.map(({ task, total }) => [task.id, total]))
      .toEqual([["parent", 2], ["working", 1], ["later", 5]]);
  });

  it("omits a finished grandchild's unread beneath an unfinished child", () => {
    const parent = task("parent", { watched: true, unread_count: 1 });
    const working = child("working", parent.id, { status: "in_progress", watched: true, unread_count: 2 });
    const finished = child("finished", working.id, { status: "done", watched: true, unread_count: 3 });
    const { active: [row] } = dashboardSections([parent, working, finished], { subtaskSupport: support });

    expect(row.unread).toBe(3);
    expect(row.unreadSources.map(({ task: source }) => source.id)).toEqual([parent.id, working.id]);
  });

  it("shows a newly listed mention before its older cached timeline is refreshed", () => {
    const parent = task("parent");
    const ask = child("ask", parent.id, { watched: true, unread_mentions: 1, updated_at: "2026-12-09T12:00:00Z" });
    const old = { ...ask, unread_mentions: 0, updated_at: "2026-12-09T11:00:00Z" };
    const sections = dashboardSections([parent, ask], {
      subtaskSupport: support, askedOnly: true, detailById: new Map([[ask.id, { task: old, timeline: [] }]]),
    });
    expect(sections.needsYou[0].childAttention).toMatchObject([{ task: ask, labels: ["Mentioned you"], preview: "" }]);
  });

  it("uses cached agent activity and in-progress status as independent signs of child work", () => {
    const parent = task("parent");
    const agent = child("agent", parent.id, { assignee: { kind: "agent", agent_id: "worker" } });
    const project = (tasks, working) => dashboardSections(tasks, {
      subtaskSupport: support, projectKey: PROJECT,
      feed: { items: [{ projectKey: PROJECT, agents: [{ id: "worker", working }] }] },
    });
    expect(ids(project([parent, agent], true).active)).toEqual([parent.id]);
    expect(project([parent, agent], false).activeGroups.map(({ id, entries }) => [id, ids(entries)]))
      .toEqual([["assigned", [parent.id]]]);
    expect(ids(project([parent, { ...agent, status: "in_progress" }], false).active)).toEqual([parent.id]);
  });

  it("keeps orphan rows and lists only visible roots in Backlog and Done", () => {
    const parent = task("parent", { status: "done", done_at: "2026-09-22T19:00:00Z", subtasks: { required: 1, required_done: 1 } });
    const doneChild = child("done-child", parent.id, { status: "done", done_at: parent.done_at });
    const orphan = child("orphan", "missing");
    const nested = child("nested", orphan.id, { assignee: { kind: "user" } });
    const later = task("later", { later: true });
    const underLater = child("under-later", later.id, { status: "in_progress" });
    const unattached = task("unattached");
    const tasks = [doneChild, orphan, nested, later, underLater, parent, unattached];
    const options = { nowMs: NOW, doneCutoffMs: NOW - 7_200_000 };
    const sections = dashboardSections(tasks, { ...options, subtaskSupport: support });

    expect(ids(sections.needsYou)).toEqual([orphan.id]);
    expect(ids(sections.backlog)).toEqual([orphan.id, unattached.id]);
    expect(ids(sections.done)).toEqual([parent.id]);
    expect(sections.done[0].progress.bar).toEqual({ done: 1, required: 1 });
    expect(sections.active).toEqual([]);
    expect(ids(dashboardSections(tasks, options).done)).toEqual([doneChild.id, parent.id]);
    expect(ids(dashboardSections(tasks, options).backlog)).not.toContain(later.id);
  });

  it("finds a filtered child's real parent in the cached project list", () => {
    const parent = task("parent");
    const selected = child("selected", parent.id, { assignee: { kind: "user" } });
    const outside = child("outside", parent.id, { status: "in_progress" });
    const sections = dashboardSections([selected], { subtaskSupport: support, projectTasks: [parent, outside, selected] });
    expect(ids(sections.needsYou)).toEqual([parent.id]);
    expect(sections.active).toEqual([]);
  });

  it("keeps a Done parent visible in the highest group of its open descendants", () => {
    const parent = task("parent", { status: "done", done_at: "2026-09-01T19:00:00Z" });
    const ready = child("ready", parent.id, { status: "ready" });
    const blocked = child("blocked", parent.id, {
      status: "ready", assignee: { kind: "agent", agent_id: "worker" }, dependencies: { blocked: true },
    });
    const assigned = child("assigned", parent.id, { status: "ready", assignee: { kind: "agent", agent_id: "worker" } });
    const working = child("working", assigned.id, { status: "in_progress" });
    const project = (children) => dashboardSections([parent, ...children], {
      subtaskSupport: support, projectKey: PROJECT, doneCutoffMs: NOW - 7_200_000,
      feed: { items: [{ projectKey: PROJECT, agents: [{ id: "worker", working: false }] }] },
    });
    const groups = (children) => project(children).activeGroups.map(({ id, entries }) => [id, ids(entries)]);

    expect(groups([assigned])).toEqual([["assigned", [parent.id]]]);
    expect(groups([ready, blocked, assigned])).toEqual([["assigned", [parent.id]]]);
    expect(groups([ready, blocked])).toEqual([["blocked", [parent.id]]]);
    expect(groups([ready, blocked, assigned, working])).toEqual([["working", [parent.id]]]);
    expect(ids(project([ready]).backlog)).toEqual([parent.id]);
  });

  it("keeps the sub-task number when a finished parent only has backlog work", () => {
    const parent = task("parent", { status: "done" });
    const waiting = child("waiting", parent.id, { number: 42 });
    const sections = dashboardSections([parent, waiting], { subtaskSupport: support });
    expect(sections.backlog[0].columnName).toBe("Sub-task #42 · Backlog");
  });

  it("keeps a working parent in Working when its child is unassigned in Backlog", () => {
    const parent = task("parent", { status: "in_progress", assignee: { kind: "agent", agent_id: "worker" } });
    const waiting = child("waiting", parent.id);
    const sections = dashboardSections([parent, waiting], {
      subtaskSupport: support, projectKey: PROJECT,
      feed: { items: [{ projectKey: PROJECT, agents: [{ id: "worker", working: true }] }] },
      activityByAgent: new Map([["worker", "Checking the draft"]]),
    });

    expect(sections.activeGroups.map(({ id, entries }) => [id, ids(entries)])).toEqual([["working", [parent.id]]]);
    expect(sections.active[0]).toMatchObject({ working: true, activity: "Checking the draft" });
    expect(sections.backlog).toEqual([]);
  });

  it.each([{}, { subtasks: true }, support])("reserves open Later tasks for their own section with support %o", (subtaskSupport) => {
    const parent = task("parent");
    const later = task("later-root", { number: 3, later: true, assignee: { kind: "user" } });
    const orphan = child("later-orphan", "missing", { number: 5, later: true });
    const deferred = child("later-child", parent.id, { number: 2, later: true, status: "in_review" });
    const finished = task("later-done", { number: 6, later: true, status: "done" });
    const sections = dashboardSections([later, parent, deferred, orphan, finished], { subtaskSupport });
    expect(sections.later).toEqual([
      { task: orphan, parent: null }, { task: later, parent: null }, { task: deferred, parent },
    ]);
    expect(ids(sections.backlog)).toEqual([parent.id]);
    expect(sections.needsYou).toEqual([]);
    expect(sections.active).toEqual([]);
  });

  it("links a Later task to a cached parent even while the dashboard query lacks it", () => {
    const parent = task("parent", { number: 1, title: "The ask" });
    const later = child("later", parent.id, { later: true });
    const options = { subtaskSupport: support };
    expect(dashboardSections([later], { ...options, projectTasks: [parent] }).later[0].parent).toEqual(parent);
    const detailById = new Map([[later.id, { task: { ...later, parent } }]]);
    expect(dashboardSections([later], { ...options, detailById }).later[0].parent).toEqual(parent);
    const moved = child("later", "another", { later: true });
    expect(dashboardSections([moved], { ...options, detailById }).later[0].parent).toBeNull();
  });

  it("keeps a finished parent out of Backlog when its only open child is set aside", () => {
    const parent = task("parent", { status: "done" });
    const later = child("later", parent.id, { later: true });
    const sections = dashboardSections([parent, later], { subtaskSupport: support });
    expect(ids(sections.later)).toEqual([later.id]);
    expect(sections.active).toEqual([]);
    expect(sections.backlog).toEqual([]);
    expect(sections.done).toEqual([]);
  });

  it.each(["backlog", "done", "closed"])("shows an active descendant ask under a %s parent", (status) => {
    const later = task("later-root", { later: true, status, done_at: "2026-09-22T19:00:00Z" });
    const ask = child("ask-later", later.id, { assignee: { kind: "user" } });
    const sections = dashboardSections([later, ask], {
      subtaskSupport: support, askedOnly: true, doneCutoffMs: NOW - 7_200_000,
    });

    expect(ids(sections.needsYou)).toEqual([ask.id]);
    expect(sections.needsYou[0].reasonLabels).toEqual(["Assigned to you"]);
    expect(sections.active).toEqual([]);
    expect(sections.backlog).toEqual([]);
    expect(sections.done).toEqual([]);
  });

  it("adds a recently Done parent to Done only after its open descendant finishes", () => {
    const parent = task("parent", { status: "done", done_at: "2026-09-22T19:00:00Z" });
    const intermediate = child("intermediate", parent.id, { status: "done" });
    const grandchild = child("grandchild", intermediate.id, { status: "in_progress" });
    const options = { subtaskSupport: support, nowMs: NOW, doneCutoffMs: NOW - 7_200_000 };
    const working = dashboardSections([parent, intermediate, grandchild], options);

    expect(working.activeGroups.map(({ id, entries }) => [id, ids(entries)])).toEqual([["working", [parent.id]]]);
    expect(working.done).toEqual([]);
    expect(working.doneGroups).toEqual([]);

    const filtered = dashboardSections([parent], { ...options, projectTasks: [parent, intermediate, grandchild] });
    expect(ids(filtered.active)).toEqual([parent.id]);
    expect(filtered.done).toEqual([]);

    const finished = dashboardSections([parent, intermediate, { ...grandchild, status: "done" }], options);
    expect(finished.active).toEqual([]);
    expect(ids(finished.done)).toEqual([parent.id]);
  });
});

describe("Dashboard cache projection", () => {
  it("takes the latest agent activity line from a cached conversation and falls back to its digest", () => {
    const window = { items: [
      { type: "event", data: { summary: "Read the source\nSecond line" } },
      { type: "message", data: { role: "agent", body: "Updating tests\nMore details" } },
      { type: "message", data: { role: "user", body: "Please hurry" } },
    ] };
    expect(latestCachedAgentActivity(window)).toBe("Updating tests");
    expect(latestCachedAgentActivity({ items: [], activityDigests: [
      { last_tool_call: { sequence: 4, summary: "Older call" } },
      { last_tool_call: { sequence: 9, summary: "Latest call\nDetails" } },
    ] })).toBe("Latest call");
    expect(latestCachedAgentActivity(null)).toBe("");
  });

  it("names assigned working agents from the project feed and uses only a supplied cached snippet", () => {
    const work = task("work", { assignee: { kind: "agent", agent_id: "agent-1" } });
    const feed = {
      workspaces: [{ projectKey: PROJECT, entity_id: "run-1", workspace_id: "ws-1", name: "Editor" }],
      items: [{ projectKey: PROJECT, entity_id: "run-1", agents: [
        { id: "agent-1", name: "Writer", working: true, topic: "Rewrite docs" },
      ] }],
    };
    const sections = dashboardSections([work], {
      feed, projectKey: PROJECT, nowMs: NOW, activityByAgent: new Map([["agent-1", " Checking links "]]),
    });
    expect(sections.active).toMatchObject([{ task: work, holder: "Writer", activity: "Checking links", working: true }]);
    expect(sections.active[0].workspaceName).toBeFalsy();
    expect(dashboardSections([work], { feed, projectKey: PROJECT, nowMs: NOW }).active[0].activity).toBe("");
  });

  it("updates an idle holder from the roster after a rename or clear", () => {
    const work = task("work", { assignee: { kind: "agent", agent_id: "one" },
      identities: { one: { workspace_name: "Editor", name: "Old", ordinal: 2 } } });
    const feed = {
      workspaces: [{ projectKey: PROJECT, entity_id: "run", name: "Editor" }],
      items: [{ projectKey: PROJECT, entity_id: "run", agents: [{ id: "one", ordinal: 2, name: "Scout" }] }],
    };
    const holder = () => dashboardSections([work], { feed, projectKey: PROJECT }).active[0].holder;
    expect(holder()).toBe("Scout");
    delete feed.items[0].agents[0].name;
    expect(holder()).toBe("Agent 2");
  });

  it("qualifies only distinct visible namesakes, including a child and an offline assignee", () => {
    const agent = (agent_id) => ({ kind: "agent", agent_id });
    const name = "Review · Docs";
    const feed = {
      workspaces: [{ projectKey: PROJECT, entity_id: "run-1", name: "Editor" }],
      items: [{ projectKey: PROJECT, entity_id: "run-1", agents: [
        { id: "one", name, working: true }, { id: "hidden", name },
      ] }],
    };
    const parent = task("parent");
    const child = task("child", { number: 123, links: { parent_task_id: parent.id }, assignee: agent("one") });
    const work = task("work", { assignee: agent("one") });
    const other = task("parked", { assignee: agent("two"), identities: {
      two: { name, workspace_name: "Reader", provider: "claude" },
    } });
    const options = { feed, projectKey: PROJECT, subtaskSupport: { listSubtasks: true }, activityByAgent: { one: "Checking" } };
    const family = [parent, child, work];
    const alone = dashboardSections(family, options).active;
    expect(alone.map(row => row.holder)).toEqual([name, name]);
    expect(alone.every(row => !row.workspaceName)).toBe(true);
    const { active } = dashboardSections([...family, other], options);
    expect(active.map(row => row.workspaceName)).toEqual(["Editor", "Editor", "Reader"]);
    expect(active[0]).toMatchObject({ task: parent, childNumber: 123, working: true, activity: "Checking" });
    expect(active[2]).toMatchObject({ holder: name, columnName: "Backlog" });
  });

  it("uses the roster ordinal and workspace when a saved identity has only a provider", () => {
    const work = task("one", { assignee: { kind: "agent", agent_id: "one" }, identities: { one: { provider: "claude" } } });
    const parked = task("two", { assignee: { kind: "agent", agent_id: "two" },
      identities: { two: { workspace_name: "Reader", ordinal: 7 } } });
    const feed = {
      workspaces: [{ projectKey: PROJECT, entity_id: "run", name: "Editor" }],
      items: [{ projectKey: PROJECT, entity_id: "run", agents: [{ id: "one", ordinal: 7, working: true }] }],
    };
    const { active } = dashboardSections([work, parked], { feed, projectKey: PROJECT });
    expect(active.map(({ holder, workspaceName }) => [holder, workspaceName])).toEqual([
      ["Agent 7", "Editor"], ["Agent 7", "Reader"],
    ]);
  });

  // The line is what an agent wrote, so it reads the way every other preview
  // does (core/markdown.js, #231): the marks off, and a reference as the words
  // its link would carry, off the shared index — another project's included.
  it("reads the activity line through the one markdown entry point", () => {
    const work = task("work", { number: 7, assignee: { kind: "agent", agent_id: "agent-1" } });
    const feed = {
      projects: [],
      workspaces: [
        { projectKey: PROJECT, entity_id: "run-1", workspace_id: "ws-1", name: "Editor" },
        { projectKey: "device-2/proj-9", workspace_id: "ws-9", name: "Elsewhere" },
      ],
      items: [{ projectKey: PROJECT, entity_id: "run-1", agents: [{ id: "agent-1", name: "Writer", working: true }] }],
    };
    const activityOf = () => dashboardSections([work], {
      feed, projectKey: PROJECT, nowMs: NOW,
      activityByAgent: new Map([["agent-1", "Checking **links** on @workspace:Elsewhere for #7"]]),
    }).active[0].activity;
    try {
      expect(activityOf()).toBe("Checking links on @workspace:Elsewhere for #7");
      holdReferenceSources({ feed, tasks: { [PROJECT]: [{ id: "work", number: 7, title: "Fix the links" }] } });
      expect(activityOf()).toBe("Checking links on Elsewhere for #7 Fix the links");
    } finally {
      holdReferenceSources({});
    }
  });

  it("keeps only a mid-turn agent in Working and the other agent holders in Assigned", () => {
    const parked = task("parked", { status: "in_review", assignee: { kind: "agent", agent_id: "agent-idle" } });
    const busy = task("busy", { status: "in_progress", assignee: { kind: "agent", agent_id: "agent-busy" } });
    const stranger = task("stranger", { assignee: { kind: "agent", agent_id: "agent-gone" } });
    const mine = task("mine", { assignee: { kind: "user" } });
    const finished = task("finished", { status: "done", assignee: { kind: "agent", agent_id: "agent-idle" } });
    const feed = { items: [{ projectKey: PROJECT, agents: [
      { id: "agent-idle", working: false }, { id: "agent-busy", working: true },
    ] }] };
    const { activeGroups } = dashboardSections([parked, busy, stranger, mine, finished], { feed, projectKey: PROJECT, nowMs: NOW });
    expect(activeGroups.map((group) => [group.title, group.entries.map((entry) => entry.task.id)]))
      .toEqual([["Working", ["busy"]], ["Assigned", ["parked", "stranger"]]]);
  });

  it("uses the list's shared Needs you reasons, including tasks also assigned to working agents", () => {
    const workingReview = task("review", { status: "in_review", assignee: { kind: "agent", agent_id: "agent-1" } });
    const assigned = task("mine", { assignee: { kind: "user" } });
    const feed = { items: [{ projectKey: PROJECT, agents: [{ id: "agent-1", working: true }] }] };
    const sections = dashboardSections([workingReview, assigned], { feed, projectKey: PROJECT, nowMs: NOW });
    expect(sections.active.map((row) => row.task.id)).toEqual(["review"]);
    expect(sections.needsYou).toEqual([
      { task: workingReview, reasons: ["in_review"], reasonLabels: ["In review"] },
      { task: assigned, reasons: ["assigned_to_user"], reasonLabels: ["Assigned to you"] },
    ]);
  });

  it("names the project's own working agent after the project", () => {
    const work = task("work", { assignee: { kind: "project_agent" } });
    const feed = {
      projects: [{ projectKey: PROJECT, name: "Build", entity_id: "project-run" }],
      items: [{ projectKey: PROJECT, entity_id: "project-run", agents: [{ id: "project-agent", working: true }] }],
    };
    expect(dashboardSections([work], { feed, projectKey: PROJECT, nowMs: NOW }).active[0].holder)
      .toBe("Build Builder");
  });

  it("includes only cached moves into Done in the last 24 hours, with the latest linked SHA", () => {
    const today = task("today", { status: "done", links: { commits: ["abc123", "def456"] } });
    const old = task("old", { status: "done" });
    const unknown = task("unknown", { status: "done", updated_at: "2026-09-22T19:00:00Z" });
    const movedAway = task("moved-away", { status: "in_review" });
    const details = new Map([
      [today.id, detail([move("2026-09-20T12:00:00Z"), move("2026-09-22T19:00:00Z")])],
      [old.id, detail([move("2026-09-21T19:59:59Z")])],
      [movedAway.id, detail([move("2026-09-22T19:00:00Z"), move("2026-09-22T19:30:00Z", "in_review")])],
    ]);
    expect(dashboardSections([today, old, unknown, movedAway], { detailById: details, nowMs: NOW }).done)
      .toEqual([{ task: today, movedAt: "2026-09-22T19:00:00Z", sha: "def456" }]);
  });

  it("treats the 24 hour boundary as inclusive and rejects future or invalid event times", () => {
    const done = task("done", { status: "done" });
    expect(doneMoveToday(done, detail([move("2026-09-21T20:00:00Z")]), NOW)).toBe("2026-09-21T20:00:00Z");
    expect(doneMoveToday(done, detail([move("2026-09-22T20:00:01Z")]), NOW)).toBeNull();
    expect(doneMoveToday(done, detail([move("invalid")]), NOW)).toBeNull();
    expect(doneMoveToday(done, null, NOW)).toBeNull();
  });
});

describe("Done since you left", () => {
  const HOUR = 60 * 60 * 1000;
  const GAP = 6 * HOUR;
  const at = (iso) => Date.parse(iso);
  /** The bridge's summary as the cache holds it: `started`/`last` are this
   *  session, `ended` the one before it, `bridgeNow` the bridge's clock when it
   *  answered. */
  const session = (started, last, ended = null, bridgeNow = last) => ({
    session_started_ms: started, last_activity_ms: last, previous_session_ended_ms: ended, gap_ms: GAP,
    now_ms: bridgeNow,
  });
  const cutoff = (summary) => doneSinceCutoff(summary);
  const finished = (id, iso) => task(id, { status: "done", done_at: iso });

  it("reaches back over a 15 hour night, before and after the arrival is recorded", () => {
    const leftAt = at("2026-09-21T18:00:00Z");
    const walkIn = at("2026-09-22T09:00:00Z");
    // A list read at the walk-in, before the arrival landed: the bridge still
    // describes yesterday, and its clock says the silence is 15 hours long.
    expect(cutoff(session(at("2026-09-21T09:00:00Z"), leftAt, null, walkIn))).toBe(leftAt);
    // The arrival has started today's session on the bridge.
    expect(cutoff(session(walkIn, walkIn, leftAt, walkIn + HOUR))).toBe(leftAt);
  });

  it("covers a weekend: Friday 18:00 to Monday 09:00 is 63 hours", () => {
    const friday = at("2026-09-18T18:00:00Z");
    const monday = at("2026-09-21T09:00:00Z");
    expect(monday - friday).toBe(63 * HOUR);
    expect(cutoff(session(friday - 9 * HOUR, friday, null, monday))).toBe(friday);
    expect(cutoff(session(monday, monday + HOUR, friday, monday + 2 * HOUR))).toBe(friday);
  });

  it("covers a three-day weekend inside the 96 hour cap, all day long", () => {
    const friday = at("2026-09-18T18:00:00Z");
    const tuesday = at("2026-09-22T09:00:00Z");
    expect(tuesday - friday).toBe(87 * HOUR);
    expect(cutoff(session(friday - 9 * HOUR, friday, null, tuesday))).toBe(friday);
    // Late on Tuesday it has been over 96 hours since Friday, but the absence
    // was 87: the list does not empty halfway through the day back.
    const evening = at("2026-09-22T20:00:00Z");
    expect(evening - friday).toBeGreaterThan(DONE_SINCE_CAP_MS);
    expect(cutoff(session(tuesday, evening - HOUR, friday, evening))).toBe(friday);
  });

  it("starts a week's vacation from a blank slate that fills with this session's work", () => {
    const left = at("2026-09-11T18:00:00Z");
    const back = at("2026-09-21T09:00:00Z");
    // Walked in, the arrival not recorded yet: nothing is news.
    expect(cutoff(session(left - HOUR, left, null, back))).toBe(Infinity);
    const arrival = cutoff(session(back, back, left, back + HOUR));
    expect(arrival).toBe(back);
    const duringVacation = finished("vacation", "2026-09-15T12:00:00Z");
    const thisMorning = finished("today", new Date(back + 30 * 60_000).toISOString());
    expect(dashboardSections([duringVacation], { doneCutoffMs: arrival }).done).toEqual([]);
    expect(dashboardSections([duringVacation, thisMorning], { doneCutoffMs: arrival }).done.map((entry) => entry.task.id))
      .toEqual(["today"]);
  });

  // The reviewer's case 3: after a vacation, enter at 09:00 and see a 10:00
  // completion; a reload at 11:00 must still show it. The arrival is the
  // bridge's, so the reload reads the same start.
  it("keeps a recorded arrival across a reload hours later", () => {
    const back = at("2026-09-21T09:00:00Z");
    // The reload reads the list again at 11:00: the same session, answered later.
    const reloaded = session(back, back + 90 * 60_000, at("2026-09-11T18:00:00Z"), back + 2 * HOUR);
    expect(cutoff(reloaded)).toBe(back);
    expect(doneSince(finished("ten", "2026-09-21T10:00:00Z"), cutoff(reloaded))).toBe("2026-09-21T10:00:00Z");
  });

  it("ends a session at exactly six hours of silence and not a millisecond before", () => {
    const earlier = at("2026-09-21T09:00:00Z");
    const last = at("2026-09-22T12:00:00Z");
    const started = at("2026-09-22T08:00:00Z");
    expect(cutoff(session(started, last, earlier, last + GAP))).toBe(last);
    expect(cutoff(session(started, last, earlier, last + GAP - 1))).toBe(earlier);
    expect(standingOf(session(started, last, earlier, last + GAP))).toBe("away");
    expect(standingOf(session(started, last, earlier, last + GAP - 1))).toBe("here");
  });

  // The reviewer's case 2: nothing reads this device's clock, so a phone
  // whose clock runs hours out sees what a laptop sees from the same records.
  it("reads the silence off the bridge's answer and never this device's clock", () => {
    const earlier = at("2026-09-21T18:00:00Z");
    const last = at("2026-09-22T12:00:00Z");
    const answered = session(at("2026-09-22T09:00:00Z"), last, earlier, last + HOUR);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(last + 30 * HOUR);
      expect(cutoff(answered)).toBe(earlier);
    } finally {
      vi.useRealTimers();
    }
    // A record with no bridge clock infers no silence at all.
    expect(cutoff({ ...answered, now_ms: null })).toBe(earlier);
  });

  // The reviewer's case: the laptop read the list at 09:00; the user kept
  // working on the phone until 14:00, which moved nothing the laptop holds;
  // the laptop repaints at 15:00. Six hours since the laptop's snapshot is not
  // six hours of silence, and the overnight work must stay.
  it("infers no silence from time passing since a snapshot another client may have kept alive", () => {
    const yesterday18 = at("2026-09-21T18:00:00Z");
    const nine = at("2026-09-22T09:00:00Z");
    const snapshot = session(nine, nine, yesterday18, nine);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(at("2026-09-22T15:00:00Z"));
      expect(cutoff(snapshot)).toBe(yesterday18);
    } finally {
      vi.useRealTimers();
    }
    expect(doneSince(finished("overnight", "2026-09-22T03:00:00Z"), cutoff(snapshot))).toBe("2026-09-22T03:00:00Z");
  });

  it("with no earlier session starts from this one, and with no activity at all shows nothing yet", () => {
    const started = at("2026-09-22T08:00:00Z");
    expect(cutoff(session(started, started + HOUR))).toBe(started);
    expect(cutoff(session(null, null, null, NOW))).toBe(Infinity);
    expect(doneSinceCutoff(null)).toBe(Infinity);
  });

  it("lists only tasks in Done whose done_at is at or after the cutoff, from the list record alone", () => {
    const from = at("2026-09-22T08:00:00Z");
    expect(doneSince(finished("at", "2026-09-22T08:00:00Z"), from)).toBe("2026-09-22T08:00:00Z");
    expect(doneSince(finished("before", "2026-09-22T07:59:59Z"), from)).toBeNull();
    expect(doneSince(task("moved-away", { status: "in_review", done_at: "2026-09-22T09:00:00Z" }), from)).toBeNull();
    expect(doneSince(task("never", { status: "done" }), from)).toBeNull();
    // No timeline was needed: the details map is empty.
    expect(dashboardSections([finished("x", "2026-09-22T09:00:00Z")], { doneCutoffMs: from }).done)
      .toEqual([{ task: finished("x", "2026-09-22T09:00:00Z"), movedAt: "2026-09-22T09:00:00Z", sha: null }]);
  });
});

describe("Done grouped by time", () => {
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  /** One Done entry that moved `ageMs` before NOW. */
  const moved = (id, ageMs) => ({ task: task(id, { status: "done" }), movedAt: new Date(NOW - ageMs).toISOString(), sha: null });
  const titled = (groups) => groups.map((group) => [group.title, group.entries.map((entry) => entry.task.id)]);
  const groupsOf = (entries, sessionStartedMs = null) => titled(doneGroups(entries, { nowMs: NOW, sessionStartedMs }));

  it("steps by 15 minutes for the first hour, then by the hour, newest first", () => {
    expect(groupsOf([
      moved("3h20", 3 * HOUR + 20 * MINUTE),
      moved("14m59", 14 * MINUTE + 59_000),
      moved("60m", 60 * MINUTE),
      moved("15m", 15 * MINUTE),
      moved("59m", 59 * MINUTE),
      moved("30m", 30 * MINUTE),
      moved("2h", 2 * HOUR),
    ])).toEqual([
      ["Last 15 minutes", ["14m59"]],
      ["15 minutes ago", ["15m"]],
      ["30 minutes ago", ["30m"]],
      ["45 minutes ago", ["59m"]],
      ["1 hour ago", ["60m"]],
      ["2 hours ago", ["2h"]],
      ["3 hours ago", ["3h20"]],
    ]);
  });

  it("keeps the entries' own order inside a group and draws no empty group", () => {
    expect(groupsOf([moved("b", 16 * MINUTE), moved("a", 2 * HOUR), moved("c", 29 * MINUTE)])).toEqual([
      ["15 minutes ago", ["b", "c"]],
      ["2 hours ago", ["a"]],
    ]);
    expect(groupsOf([])).toEqual([]);
  });

  it("puts anything from before this session last under While you were away, however recent", () => {
    const started = NOW - 10 * MINUTE;
    expect(groupsOf([moved("before", 12 * MINUTE), moved("old", 30 * HOUR), moved("now", 2 * MINUTE)], started)).toEqual([
      ["Last 15 minutes", ["now"]],
      ["While you were away", ["before", "old"]],
    ]);
    // The session's first instant belongs to it.
    expect(groupsOf([moved("start", 10 * MINUTE)], started)).toEqual([["Last 15 minutes", ["start"]]]);
  });

  it("has no While you were away without the session", () => {
    expect(groupsOf([moved("old", 30 * HOUR)])).toEqual([["30 hours ago", ["old"]]]);
  });

  it("takes the session's start from the bridge, and has none while the user is away", () => {
    const summary = (started, last, bridgeNow = last) => ({
      session_started_ms: started, last_activity_ms: last, previous_session_ended_ms: null, gap_ms: 6 * HOUR, now_ms: bridgeNow,
    });
    expect(doneSessionStart(summary(NOW - HOUR, NOW))).toBe(NOW - HOUR);
    expect(doneSessionStart(summary(NOW - 20 * HOUR, NOW - 8 * HOUR, NOW))).toBe(Infinity);
    expect(doneSessionStart(null)).toBe(Infinity);
  });

  it("is what dashboardSections gives the Done tab to draw", () => {
    const tasks = [task("done", { status: "done", done_at: new Date(NOW - 20 * MINUTE).toISOString() })];
    const sections = dashboardSections(tasks, { nowMs: NOW, doneCutoffMs: NOW - HOUR, sessionStartedMs: NOW - 30 * MINUTE });
    expect(titled(sections.doneGroups)).toEqual([["15 minutes ago", ["done"]]]);
    expect(sections.doneGroups[0].entries).toEqual(sections.done);
  });
});

describe("Backlog", () => {
  const agent = { agent_id: "agent-7", name: "Still review", ordinal: 1, workspace_name: "Composer", available: true };
  const backlogOf = (tasks, options = {}) => dashboardSections(tasks, { nowMs: NOW, ...options });
  const rows = (entries) => entries.map((entry) => [entry.task.id, entry.columnName]);

  it("takes every unheld open task, whatever its column", () => {
    const tasks = [
      task("backlog"),
      task("ready", { status: "ready" }),
      task("working", { status: "in_progress" }),
      task("review", { status: "in_review" }),
      task("done", { status: "done" }),
      task("closed", { state: "closed" }),
    ];
    expect(backlogOf(tasks).backlog.map((entry) => entry.task.id)).toEqual(["backlog", "ready", "working", "review"]);
  });

  it("leaves agent-held tasks in Active, the user's to Needs you, and gives Backlog a flat list", () => {
    const tasks = [
      task("loose", { status: "ready" }),
      task("agent", { assignee: { kind: "agent", agent_id: "agent-7" }, identities: { "agent-7": agent } }),
      task("mine", { status: "ready", assignee: { kind: "user" } }),
      task("project", { assignee: { kind: "project_agent" } }),
      task("filed"),
    ];
    const feed = { projects: [{ projectKey: PROJECT, name: "Build" }] };
    const sections = backlogOf(tasks, { feed, projectKey: PROJECT });
    expect(sections.activeGroups.map((group) => [group.title, group.entries.map((entry) => [entry.task.id, entry.holder, entry.columnName])])).toEqual([
      ["Assigned", [["agent", "Still review", "Backlog"], ["project", "Build Builder", "Backlog"]]],
    ]);
    expect(rows(sections.backlog)).toEqual([["loose", "Ready"], ["filed", "Backlog"]]);
    expect(sections.needsYou.map((entry) => entry.task.id)).toEqual(["mine"]);
  });

  it("orders unassigned rows most pressing first, preserving list order within a priority", () => {
    const mine = { assignee: { kind: "user" } };
    const tasks = [
      task("n9"), task("l8", { priority: "low" }), task("u7", { priority: "urgent" }), task("h6", { priority: "high", ...mine }),
      task("m5", { priority: "medium" }), task("h4", { priority: "high" }), task("x3", { priority: "later" }),
      task("n2", mine), task("u1", { priority: "urgent", ...mine }),
    ];
    expect(backlogOf(tasks).backlog.map((entry) => entry.task.id))
      .toEqual(["u7", "h4", "m5", "l8", "n9", "x3"]);
  });

  it("names a column the way the cached columns do", () => {
    const columns = [{ id: "backlog", name: "Icebox" }, { id: "ready", name: "Up next" }];
    expect(backlogOf([task("x"), task("y", { status: "ready" })], { columns }).backlog.map((entry) => entry.columnName))
      .toEqual(["Icebox", "Up next"]);
  });

  it("has no groups, including when empty", () => {
    expect(backlogOf([task("w", { assignee: { kind: "user" } })]).backlog).toEqual([]);
    expect(backlogOf([]).backlogGroups).toBeUndefined();
  });
});

describe("Active and unassigned Backlog", () => {
  const agent = (id) => ({ kind: "agent", agent_id: id });
  const feed = { items: [{ projectKey: PROJECT, agents: [
    { id: "busy", working: true }, { id: "idle", working: false },
  ] }] };
  const project = (tasks, currentFeed = feed) => dashboardSections(tasks, { feed: currentFeed, projectKey: PROJECT, nowMs: NOW });
  const ids = (entries) => entries.map((entry) => entry.task.id);

  it("puts a working agent's task in Working, including one in Ready", () => {
    const held = task("busy", { status: "ready", assignee: agent("busy") });
    const sections = project([held]);
    expect(sections.activeGroups.map((group) => [group.title, ids(group.entries)])).toEqual([["Working", ["busy"]]]);
    expect(sections.active[0]).toMatchObject({ task: held, working: true });
    expect(sections.backlog).toEqual([]);
  });

  it("puts an idle agent's task in Assigned, including a task in review", () => {
    const idle = task("idle", { status: "in_review", assignee: agent("idle") });
    const sections = project([idle]);
    expect(sections.activeGroups.map((group) => [group.title, ids(group.entries)])).toEqual([["Assigned", ["idle"]]]);
    expect(sections.active.map(({ holder, columnName }) => [holder, columnName])).toEqual([[expect.any(String), "In review"]]);
    expect(sections.backlog).toEqual([]);
  });

  describe.each([false, true])("with askedOnly %s, a task assigned to the user", (askedOnly) => {
    const sectionsOf = (tasks) => dashboardSections(tasks, { feed, projectKey: PROJECT, nowMs: NOW, askedOnly });

    it("is in Needs you once, as Assigned to you, and in neither Active nor Backlog", () => {
      const mine = task("mine", { status: "ready", assignee: { kind: "user" } });
      const sections = sectionsOf([mine, task("idle", { assignee: agent("idle") }), task("loose")]);
      expect(sections.needsYou).toEqual([{ task: mine, reasons: ["assigned_to_user"], reasonLabels: ["Assigned to you"] }]);
      expect(ids(sections.active)).toEqual(["idle"]);
      expect(ids(sections.backlog)).toEqual(["loose"]);
    });

    it("stays out of Active while in review, and the three tabs share no task", () => {
      const tasks = [
        task("mine-review", { status: "in_review", assignee: { kind: "user" } }),
        task("mine-urgent", { priority: "urgent", assignee: { kind: "user" } }),
        task("busy", { assignee: agent("busy") }),
        task("loose"),
      ];
      const sections = sectionsOf(tasks);
      expect(ids(sections.needsYou)).toEqual(["mine-review", "mine-urgent"]);
      expect(sections.needsYou[0].reasonLabels).toContain("Assigned to you");
      expect(ids(sections.active)).toEqual(["busy"]);
      expect(ids(sections.backlog)).toEqual(["loose"]);
      const counted = [...ids(sections.needsYou), ...ids(sections.active), ...ids(sections.backlog)];
      expect(new Set(counted).size).toBe(tasks.length);
      expect(counted).toHaveLength(tasks.length);
    });
  });

  it("keeps an unheld Ready task in a flat Backlog with its column", () => {
    const ready = task("ready", { status: "ready" });
    const sections = project([ready]);
    expect(sections.backlog).toEqual([{ task: ready, columnName: "Ready" }]);
    expect(sections.active).toEqual([]);
    expect(sections.backlogGroups).toBeUndefined();
  });

  it("shows every open task not assigned to the user exactly once across Active and Backlog", () => {
    const tasks = [
      task("busy", { assignee: agent("busy") }),
      task("idle", { status: "in_progress", assignee: agent("idle") }),
      task("unknown-agent", { assignee: agent("gone") }),
      task("mine", { status: "ready", assignee: { kind: "user" } }),
      task("open-review", { status: "in_review" }),
      task("open-ready", { status: "ready" }),
      task("closed", { state: "closed" }),
      task("done", { status: "done" }),
    ];
    const sections = project(tasks);
    expect([...ids(sections.active), ...ids(sections.backlog)].sort()).toEqual([
      "busy", "idle", "open-ready", "open-review", "unknown-agent",
    ]);
    expect(sections.activeGroups.map((group) => [group.title, ids(group.entries)])).toEqual([
      ["Working", ["busy"]], ["Assigned", ["idle", "unknown-agent"]],
    ]);
  });

  it("moves an agent task between groups as the cached feed working bit changes", () => {
    const held = task("moving", { assignee: agent("busy") });
    expect(project([held]).activeGroups[0].title).toBe("Working");
    const stopped = { items: [{ projectKey: PROJECT, agents: [{ id: "busy", working: false }] }] };
    expect(project([held], stopped).activeGroups[0].title).toBe("Assigned");
    expect(project([held]).activeGroups[0].title).toBe("Working");
  });

  it("sorts each group by priority, then preserves list order", () => {
    const tasks = [
      task("idle-low", { priority: "low", assignee: agent("idle") }),
      task("busy-medium", { priority: "medium", assignee: agent("busy") }),
      task("idle-high-a", { priority: "high", assignee: agent("idle") }),
      task("busy-high", { priority: "high", assignee: agent("busy") }),
      task("idle-high-b", { priority: "high", assignee: agent("idle") }),
      task("ready-high", { priority: "high", status: "ready" }),
    ];
    const sections = project(tasks);
    expect(sections.activeGroups.map((group) => ids(group.entries))).toEqual([
      ["busy-high", "busy-medium"], ["idle-high-a", "idle-high-b", "idle-low"],
    ]);
    expect(ids(sections.backlog)).toEqual(["ready-high"]);
  });
});


describe("waiting-on cached Dashboard groups (#563)", () => {
  const deps = (blocked = true) => ({ blocked, waiting_on: [
    { task_id: "blocker", number: 12, title: "<img onerror=evil()>", resolved: !blocked },
    { task_id: "closed", number: 18, title: "Already closed", resolved: true, resolved_by: "close" },
  ] });
  const held = (id, fields = {}) => task(id, { assignee: { kind: "agent", agent_id: "busy" }, dependencies: deps(false), ...fields });
  const feed = { items: [{ projectKey: PROJECT, agents: [{ id: "busy", working: true }] }] };
  it("orders Working, Assigned, Blocked, keeping priority stable and including user and creating holders", () => {
    const tasks = [held("blocked-low", { priority: "low", dependencies: deps() }), held("work"),
      held("blocked-high", { priority: "high", dependencies: deps() }),
      held("missing", { assignee: { kind: "agent", agent_id: "missing" } }),
      held("user", { assignee: { kind: "user" }, dependencies: deps() }),
      held("creating", { assignee: null, deferred_assignment: { id: "saved", state: "waiting", target: { kind: "new_workspace" } }, dependencies: deps() }),
      held("user-ready", { assignee: { kind: "user" } }),
      held("history", { status: "done", dependencies: deps() }), held("closed", { state: "closed", dependencies: deps() })];
    const sections = dashboardSections(tasks, { feed, projectKey: PROJECT, askedOnly: true });
    expect(sections.activeGroups.map(g => [g.title, g.entries.map(e => e.task.id)])).toEqual([
      ["Working", ["work"]], ["Assigned", ["missing", "user-ready"]],
      ["Blocked", ["blocked-high", "blocked-low", "user", "creating"]],
    ]);
    expect(sections.activeGroups.at(-1).entries.every(e => !e.working)).toBe(true);
    expect(sections.needsYou.map(e => e.task.id)).toEqual(["user-ready"]);
    expect(sections.backlog).toEqual([]);
  });
  it.each(["waiting", "queued", "provisioning", "failed"])("never counts %s delivery as Working", (state) => {
    const sections = dashboardSections([held("pending", { deferred_assignment: { id: "saved", target: { kind: "agent", agent_id: "busy" }, state } })], { feed, projectKey: PROJECT });
    expect(sections.activeGroups.map(g => g.title)).toEqual(["Assigned"]);
  });
  it("partitions unassigned Backlog by authoritative readiness without rewriting labels or stored columns", () => {
    const tasks = [task("ready-column", { status: "ready", dependencies: deps(false) }),
      task("blocked", { labels: ["real-label"], dependencies: deps() }), task("empty", { dependencies: deps(false) })];
    const before = JSON.stringify(tasks);
    const sections = dashboardSections(tasks, { askedOnly: true });
    expect(sections.backlogGroups.map(g => [g.title, g.entries.map(e => e.task.id)])).toEqual([
      ["Blocked", ["blocked"]], ["Ready", ["ready-column", "empty"]],
    ]);
    expect(JSON.stringify(tasks)).toBe(before);
    expect((dashboardSections([], { askedOnly: true }).backlogGroups || [])).toEqual([]);
  });
  it("does not guess readiness from absent cached blockers", () => {
    const sections = dashboardSections([held("summary-only", { dependencies: { blocked: true } })], { feed, projectKey: PROJECT });
    expect(sections.activeGroups.map(g => g.title)).toEqual(["Blocked"]);
  });
});


it.each([["new_workspace", "New workspace"], ["new_agent", "New agent"]])("names a pending %s holder in reader's words", (kind, holder) => {
  const sections = dashboardSections([task("future", { dependencies: { blocked: true },
    deferred_assignment: { id: "saved", state: "waiting", target: { kind } } })]);
  expect(sections.activeGroups[0].entries[0].holder).toBe(holder);
});
