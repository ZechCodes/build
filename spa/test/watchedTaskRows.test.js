// Watched unfinished tasks use the same anchor order and Recent rule as every row.
import { describe, expect, it, vi } from "vitest";
import { writeAlerts } from "../src/core/alertCache.js";
import { watchedTaskEntries } from "../src/core/watchedTaskRows.js";
import { createInboxGroups, DONE_VISIBLE_MS } from "../src/core/inboxGroups.js";
import { TRACKER_TASK, activeEntryKey, byAnchor, inboxRowHtml, workspaceIsRecent, RECENT_AFTER_MS } from "../src/core/inbox.js";
import { workspaceProjectBlocks } from "../src/core/inboxProjects.js";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { comment, event, task, taskDetail } from "./trackerWireFixture.js";

const project = { id: "p1", deviceId: "dev-1", projectKey: "dev-1|p1", name: "Build" };
const watched = (over = {}) => task({ watched: true, ...over });
const source = (tasks, details = new Map()) => ({ project, tasks, details });
const rows = (tasks, details) => watchedTaskEntries([source(tasks, details)]);

describe("which watched tasks are rows", () => {
  it.each(["rejected", "closed"])("keeps a recent legacy %s PR in Closed for 72 hours", (status) => {
    const finishedAt = "2026-12-17T20:00:00Z";
    const finishMs = Date.parse(finishedAt);
    const pullRequest = watched({ id: "old-pr", status: "done", done_at: finishedAt, unread_count: 3,
      review_summary: { mode: "pull_request", task_id: "old-pr", status, version: 2 } });
    const completed = watched({ id: "completed", status: "done", done_at: finishedAt });
    const items = watchedTaskEntries([source([pullRequest, completed])], { includeFinished: true });
    const group = createInboxGroups();
    const options = { expanded: new Set(["closed", "done"]), projectKey: null, kind: null };
    const recent = group.project(items, { ...options, now: finishMs + DONE_VISIBLE_MS - 1 });
    expect(recent.groups.closed.map((row) => row.taskId)).toEqual(["old-pr"]);
    expect(recent.groups.done.map((row) => row.taskId)).toEqual(["completed"]);
    expect(recent.totalUnread).toBe(0);
    expect(recent.nextAt).toBe(finishMs + DONE_VISIBLE_MS);
    const expired = group.project(items, { ...options, now: finishMs + DONE_VISIBLE_MS });
    expect(expired.groups.closed).toEqual([]);
    expect(expired.groups.done).toEqual([]);
  });

  it("lists one in review, assigned to the user, or with an unread agent comment", () => {
    const review = watched({ id: "i-review", number: 1, status: "in_review" });
    const mine = watched({ id: "i-mine", number: 2, assignee: { kind: "user" } });
    const asked = watched({ id: "i-asked", number: 3, read_through: "te-01" });
    const details = new Map([[asked.id, taskDetail(asked, [comment({ id: "tc-02", author: { kind: "agent", agent_id: "a1" } })])]]);
    expect(rows([review, mine, asked], details).map((row) => row.taskId)).toEqual(["i-review", "i-mine", "i-asked"]);
  });

  it("keeps quiet watched tasks but excludes unwatched, Done, and closed tasks", () => {
    expect(rows([
      watched({ id: "i-quiet" }),
      task({ id: "i-unwatched", status: "in_review" }),
      watched({ id: "i-done", status: "done", assignee: { kind: "user" } }),
      watched({ id: "i-closed", state: "closed", status: "in_review" }),
    ]).map((row) => row.taskId)).toEqual(["i-quiet"]);
  });

  it("lists a task at Alerts with nothing unread, and leaves a muted one out", () => {
    const quiet = (id, level, over = {}) => task({ id, level, watched: level === "messages", unread_count: 4, ...over });
    const listed = rows([quiet("i-alerts", "alerts"), quiet("i-muted", "muted"), quiet("i-messages", "messages")]);
    expect(listed.map((row) => [row.taskId, row.unreadCount])).toEqual([["i-alerts", 0], ["i-messages", 4]]);
  });

  it("lists a muted task, finished or not, while an alert passed up to the user is open on it", async () => {
    const deviceId = "passed-up-device";
    const alertOn = (taskId, fields) => alertOf({ source: { kind: "task", task_id: taskId }, place: { project_id: "p1", task_ids: [taskId] }, ...fields });
    const surfaced = [{ agent_id: "lead", name: "Lead", at: "2026-12-23T09:30:00Z" }];
    const alerts = [alertOn("i-asks", { surfaced }), alertOn("i-done", { surfaced }), alertOn("i-only-the-users", {})];
    const muted = (id, over) => task({ id, level: "muted", watched: false, unread_count: 4, ...over });
    const tasks = [muted("i-asks"), muted("i-done", { status: "done" }), muted("i-only-the-users"), muted("i-quiet")];
    const listed = () => watchedTaskEntries([{ project: { ...project, deviceId }, tasks }]);
    await cacheAlertSupport(deviceId);
    await writeAlerts(deviceId, alerts);
    await vi.waitFor(() => expect(listed().map((row) => [row.taskId, row.unreadCount, row.passedUp]))
      .toEqual([["i-asks", 0, true], ["i-done", 0, true]]));
    await writeAlerts(deviceId, alerts.map((alert) => ({ ...alert, revision: alert.revision + 100, state: "withdrawn" })));
    await vi.waitFor(() => expect(listed()).toEqual([]));
  });

  it("keeps the row quiet once the comment is read", () => {
    const asked = watched({ id: "i-asked", read_through: "te-01" });
    const timeline = [comment({ id: "tc-02", author: { kind: "agent", agent_id: "a1" } })];
    expect(rows([asked], new Map([[asked.id, taskDetail(asked, timeline)]]))).toHaveLength(1);
    const read = { ...asked, read_through: "tc-02" };
    expect(rows([read], new Map([[asked.id, taskDetail(read, timeline)]]))[0]).toMatchObject({ facts: "", unreadCount: 0, quiet: true });
  });
});

describe("which watched tasks are rows by the narrow rule (#144)", () => {
  const agent = { kind: "agent", agent_id: "a1" };
  const narrow = (tasks, details) => watchedTaskEntries([{ ...source(tasks, details), askedOnly: true }]);

  it("keeps tasks without a narrow-rule attention reason", () => {
    const review = watched({ id: "i-review", number: 1, status: "in_review", assignee: agent });
    const chatter = watched({ id: "i-chatter", number: 2, read_through: "te-01" });
    const details = new Map([[chatter.id, taskDetail(chatter, [comment({ id: "tc-02", author: agent })])]]);
    expect(narrow([review, chatter], details).map((row) => [row.taskId, row.facts])).toEqual([["i-review", ""], ["i-chatter", ""]]);
  });

  it("lists one assigned to the user and one an agent asked, counting all unread news", () => {
    const mine = watched({ id: "i-mine", number: 1, status: "in_review", assignee: { kind: "user" } });
    const asked = watched({ id: "i-asked", number: 2, read_through: "te-01" });
    const timeline = [
      comment({ id: "tc-02", author: agent }),
      comment({ id: "tc-03", author: agent, notifies_user: true }),
    ];
    const listed = narrow([mine, asked], new Map([[asked.id, taskDetail(asked, timeline)]]));
    expect(listed.map((row) => [row.taskId, row.facts, row.unreadCount])).toEqual([
      ["i-mine", "Assigned to you", 0],
      ["i-asked", "Mentioned you", 2],
    ]);
  });
});

describe("what a row says", () => {
  it("shows an unread assignment event with one dot and keeps its numeric count in the model", () => {
    const one = watched({ id: "i-assigned", assignee: { kind: "user" }, read_through: "te-01" });
    const detail = taskDetail(one, [event({ id: "te-02", kind: "assigned", actor: { kind: "agent", agent_id: "a1" } })]);
    const [row] = rows([one], new Map([[one.id, detail]]));
    expect(row.unreadCount).toBe(1);
    expect(inboxRowHtml(row)).toContain("inbox-status-unread");
    expect(inboxRowHtml(row)).not.toContain("inbox-unread");
  });

  it("clears the unread dot after a mentioned creation is read while assignment keeps it in Needs you", () => {
    const one = watched({ id: "i-created", assignee: { kind: "user" }, read_through: "" });
    const detail = taskDetail(one, [event({ id: "te-02", kind: "created", actor: { kind: "agent", agent_id: "a1" }, mentions_user: true })]);
    const [row] = watchedTaskEntries([{ ...source([one], new Map([[one.id, detail]])), askedOnly: true }]);
    expect(row).toMatchObject({ state: "unread", unreadCount: 1 });
    expect(inboxRowHtml(row)).toContain("inbox-status-unread");
    const read = { ...one, read_through: "te-02" };
    const [stillAsking] = watchedTaskEntries([{ ...source([read], new Map([[read.id, taskDetail(read, detail.timeline)]])), askedOnly: true }]);
    expect(stillAsking).toMatchObject({ state: "inactive", unreadCount: 0 });
    expect(inboxRowHtml(stillAsking)).not.toContain("inbox-status-dot");
  });

  it("is named by number and title, says every reason, and opens the task", () => {
    const one = watched({ id: "i-7", number: 7, title: "Wire 1.22", status: "in_review", assignee: { kind: "user" } });
    const [row] = rows([one]);
    expect(row).toMatchObject({
      kind: TRACKER_TASK,
      key: "tracker_task:i-7",
      name: "#7 Wire 1.22",
      project: "Build",
      projectKey: "dev-1|p1",
      deviceId: "dev-1",
      facts: "In review · Assigned to you",
      state: "inactive",
      route: { name: "trackerTask", deviceId: "dev-1", projectId: "p1", taskId: "i-7" },
    });
  });

  it("counts its unread agent comments and names them as a new comment", () => {
    const one = watched({ id: "i-8", number: 8, read_through: "te-01" });
    const agent = { kind: "agent", agent_id: "a1" };
    const details = new Map([[one.id, taskDetail(one, [comment({ id: "tc-02", author: agent }), comment({ id: "tc-03", author: agent })])]]);
    const [row] = rows([one], details);
    expect(row.facts).toBe("New comment");
    expect(row.unreadCount).toBe(2);
    expect(inboxRowHtml(row)).toContain("New comment");
  });

  it("offers Stop watching and nothing else on its menu", () => {
    const [row] = rows([watched({ id: "i-9", number: 9, status: "in_review" })]);
    const menu = inboxRowHtml(row, { openMenuKey: row.key });
    expect(menu).toContain(`data-unwatch="${row.key}"`);
    expect(menu).not.toContain("data-dismiss");
    expect(menu).not.toContain("data-done=");
    expect(menu).not.toContain("data-mute");
  });

  it("is the active row while its task is open", () => {
    const [row] = rows([watched({ id: "i-9", number: 9, status: "in_review" })]);
    expect(activeEntryKey({ name: "trackerTask", deviceId: "dev-1", projectId: "p1", taskId: "i-9" }, [row])).toBe(row.key);
    expect(activeEntryKey({ name: "trackerTask", deviceId: "dev-2", projectId: "p1", taskId: "i-9" }, [row])).toBe(null);
  });

  it("paints a quiet watched row without placeholder attention text and offers an eye", () => {
    const [row] = rows([watched({ id: "i-quiet", number: 10 })]);
    const html = inboxRowHtml(row);
    expect(html).toContain("inbox-quiet");
    expect(html).toContain("inbox-project-line");
    expect(html).not.toContain("Getting started");
    expect(html).not.toContain('class="inbox-facts"');
    expect(html).toContain('class="iconbtn inbox-watch watching"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain(`aria-label="Stop watching ${row.name}"`);
    expect(html).toContain(`data-unwatch="${row.key}"`);
  });

  it("sorts quiet, attention, and unread tasks by creation anchor alone", () => {
    const quiet = watched({ id: "i-quiet", created_at: "2026-09-23T09:00:00Z", updated_at: "2026-09-23T12:00:00Z" });
    const review = watched({ id: "i-review", status: "in_review", created_at: "2026-09-23T11:00:00Z" });
    const news = watched({ id: "i-news", created_at: "2026-09-23T10:00:00Z" });
    const detail = taskDetail(news, [event({ id: "te-02", kind: "moved", actor: { kind: "agent", agent_id: "a1" } })]);
    expect(rows([review, news, quiet], new Map([[news.id, detail]])).map((row) => row.taskId)).toEqual(["i-quiet", "i-news", "i-review"]);
  });

  it("interleaves quiet and assigned tasks with workspaces inside a project block", () => {
    const quiet = watched({ id: "i-quiet", created_at: "2026-09-23T09:00:00Z", updated_at: "2026-09-23T09:00:00Z" });
    const review = watched({ id: "i-review", assignee: { kind: "user" }, created_at: "2026-09-23T11:00:00Z", updated_at: "2026-09-23T11:00:00Z" });
    const workspace = { kind: "workspace", key: "workspace:middle", projectKey: project.projectKey,
      anchorMs: Date.parse("2026-09-23T10:00:00Z"), lastActivityMs: Date.parse("2026-09-23T10:00:00Z") };
    const listed = [...rows([review, quiet]), workspace];
    const { blocks } = workspaceProjectBlocks(listed, [project], [], new Set(), Date.parse("2026-09-23T12:00:00Z"));
    expect(blocks[0].entries.map((row) => row.key)).toEqual(["tracker_task:i-quiet", "workspace:middle", "tracker_task:i-review"]);
  });

  it("sorts oldest creation first, regardless of later changes", () => {
    const older = watched({ id: "i-old", status: "in_review", created_at: "2026-09-23T10:00:00Z", updated_at: "2026-09-23T12:00:00Z" });
    const newer = watched({ id: "i-new", status: "in_review", created_at: "2026-09-23T11:00:00Z", updated_at: "2026-09-23T11:00:00Z" });
    expect(rows([newer, older]).map((row) => row.taskId)).toEqual(["i-old", "i-new"]);
  });
});

describe("task anchors and Recent", () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const old = watched({ id: "old", created_at: "2026-09-22T10:00:00Z", updated_at: "2026-09-23T10:00:00Z" });

  it("orders by the cached current streak instead of creation or the old board anchor", () => {
    const earlier = { ...old, id: "earlier", session_started_ms: now - 6 * 3600_000, last_activity_ms: now };
    const resumed = { ...old, id: "resumed", anchor: old.created_at,
      session_started_ms: now - 3600_000, last_activity_ms: now };
    const listed = rows([resumed, earlier]);
    expect(listed.map((row) => row.taskId)).toEqual(["earlier", "resumed"]);
    expect(listed[1]).toMatchObject({ anchorMs: resumed.session_started_ms, lastActivityMs: now });
  });

  it("takes session fields from a current detail but never from a stale detail", () => {
    const detailed = { ...old, session_started_ms: now - 3600_000, last_activity_ms: now };
    const detail = new Map([[old.id, taskDetail(detailed, [])]]);
    expect(rows([old], detail)[0].anchorMs).toBe(detailed.session_started_ms);
    const newer = { ...old, updated_at: new Date(now + 1).toISOString(),
      session_started_ms: now + 1, last_activity_ms: now + 1 };
    expect(rows([newer], detail)[0]).toMatchObject({ anchorMs: now + 1, lastActivityMs: now + 1 });
    const legacyNewer = { ...old, updated_at: new Date(now + 1).toISOString() };
    expect(rows([legacyNewer], detail)[0].anchorMs).toBe(Date.parse(old.created_at));
  });

  it("renews a row immediately when a newer cached detail leads a valid older list", () => {
    const listed = { ...old, session_started_ms: now - 50 * 3600_000, last_activity_ms: now - 48 * 3600_000 };
    const renewed = { ...listed, updated_at: new Date(now).toISOString(),
      session_started_ms: now - 3600_000, last_activity_ms: now };
    const details = new Map([[old.id, taskDetail(renewed, [])]]);
    expect(workspaceIsRecent(rows([listed])[0], now)).toBe(true);
    const [row] = rows([listed], details);
    expect(row).toMatchObject({ anchorMs: renewed.session_started_ms, lastActivityMs: now });
    expect(workspaceIsRecent(row, now)).toBe(false);
    const sameClockList = { ...listed, updated_at: renewed.updated_at };
    expect(rows([sameClockList], details)[0].anchorMs).toBe(listed.session_started_ms);
  });

  it("uses the latest cached comment or event for activity without moving the creation anchor", () => {
    const timeline = [comment({ created_at: "2026-09-24T11:00:00Z" }), event({ at: "2026-09-24T10:00:00Z" })];
    const [row] = rows([old], new Map([[old.id, taskDetail(old, timeline)]]));
    expect(row.anchorMs).toBe(Date.parse(old.created_at));
    expect(row.lastActivityMs).toBe(Date.parse("2026-09-24T11:00:00Z"));
    expect(workspaceIsRecent(row, now)).toBe(false);
  });

  it("puts old tasks in their block's Recent, including assigned tasks with unread news", () => {
    const assigned = { ...old, id: "assigned", assignee: { kind: "user" }, unread_count: 2 };
    const listed = rows([assigned, old]);
    const { blocks } = workspaceProjectBlocks(listed, [project], [], null, now);
    expect(blocks[0].entries).toEqual([]);
    expect(blocks[0].recent.map((row) => row.taskId)).toEqual(["assigned", "old"]);
    expect(blocks[0].recent[0]).toMatchObject({ facts: "Assigned to you", unreadCount: 2 });
  });

  it("keeps a task in the list while its assigned agent runs", () => {
    const [row] = watchedTaskEntries([{ ...source([{ ...old, assignee: { kind: "agent", agent_id: "a1" } }]), runningAgentIds: new Set(["a1"]) }]);
    expect(workspaceIsRecent(row, now)).toBe(false);
  });

  it.each(["workspace", "project_agent", "capture", "tracker_task", "task", "branch"])("applies the same age and dismissal rule to %s", (kind) => {
    const row = { kind, anchorMs: 0, lastActivityMs: now - RECENT_AFTER_MS };
    expect(workspaceIsRecent(row, now)).toBe(true);
    expect(workspaceIsRecent({ ...row, working: true }, now)).toBe(false);
    expect(workspaceIsRecent({ ...row, working: true, dismissed: true }, now)).toBe(true);
    expect(workspaceIsRecent({ ...row, lastActivityMs: null }, now)).toBe(false);
    expect(workspaceIsRecent({ ...row, lastActivityMs: undefined }, now)).toBe(false);
  });

  it("interleaves a task without an explicit anchor with older and newer workspaces", () => {
    const [row] = rows([old]);
    const before = { kind: "workspace", anchorMs: row.anchorMs - 1 };
    const after = { kind: "workspace", anchorMs: row.anchorMs + 1 };
    expect([after, row, before].sort(byAnchor)).toEqual([before, row, after]);
  });
});

describe("a watched task's running state", () => {
  const assigned = (over = {}) => watched({
    id: "i-running", status: "in_review", assignee: { kind: "agent", agent_id: "a1" }, ...over,
  });
  const listed = (one, runningAgentIds = new Set(), detail = null) => watchedTaskEntries([{
    ...source([one], detail ? new Map([[one.id, detail]]) : new Map()), runningAgentIds,
  }])[0];

  it("follows its assigned agent while keeping the task's Needs-you reason", () => {
    const one = assigned();
    const row = listed(one, new Set(["a1"]));
    expect(row).toMatchObject({ working: true, state: "working", facts: "In review", unreadCount: 0 });
    expect(inboxRowHtml(row)).toContain("inbox-status-running");
    expect(listed(one)).toMatchObject({ working: false, state: "inactive" });
    expect(inboxRowHtml(listed(one))).not.toContain("inbox-status-dot");
  });

  it("keeps running and unread independent when its agent works after new task news", () => {
    const one = assigned({ read_through: "te-01" });
    const detail = taskDetail(one, [comment({ id: "tc-02", author: { kind: "agent", agent_id: "a1" } })]);
    const row = listed(one, new Set(["a1"]), detail);
    expect(row).toMatchObject({ working: true, state: "working", unreadCount: 1 });
    expect(inboxRowHtml(row)).toContain("inbox-status-running");
    expect(inboxRowHtml(row)).toContain("inbox-status-unread");
    expect(inboxRowHtml(row).match(/inbox-status-dot/g)).toHaveLength(1);
  });

  it("does not infer running from task status or an unrelated running agent", () => {
    const mine = assigned({ status: "in_progress", assignee: { kind: "user" } });
    expect(listed(mine, new Set(["a1"]))).toMatchObject({ working: false, state: "inactive" });
    expect(listed(assigned(), new Set(["a2"]))).toMatchObject({ working: false, state: "inactive" });
  });

  it("resolves a legacy project-agent assignment to that project's identified holder", () => {
    const one = assigned({ assignee: { kind: "project_agent" } });
    const rowFor = (projectAgentId) => watchedTaskEntries([{
      ...source([one]), projectAgentId, runningAgentIds: new Set(["a-project"]),
    }])[0];
    expect(rowFor("a-project")).toMatchObject({ working: true, state: "working" });
    expect(rowFor("a-idle")).toMatchObject({ working: false, state: "inactive" });
    expect(rowFor(null)).toMatchObject({ working: false, state: "inactive" });
  });
});


describe("waiting-on watched rows (#563)", () => {
  const blocked = { blocked: true, waiting_on: [
    { task_id: "blocker-12", number: 12, title: "<script>evil()</script>", resolved: false },
    { task_id: "closed-18", number: 18, title: "Closed already", resolved: true, resolved_by: "close" },
  ] };
  const list = (one, details = new Map()) => watchedTaskEntries([{ ...source([one], details), askedOnly: true, runningAgentIds: new Set(["busy"]) }])[0];
  it("names only unresolved blockers and gives a running holder zero Working", () => {
    const one = watched({ assignee: { kind: "agent", agent_id: "busy" }, dependencies: blocked });
    const row = list(one);
    expect(row).toMatchObject({ working: false, taskGroup: "blocked", facts: "Blocked · Waiting on #12" });
    expect(row.factList).toEqual(["Blocked", "Waiting on #12"]);
    const html = inboxRowHtml(row);
    expect(html).toContain("Waiting on");
    expect(html).toContain('title="&lt;script&gt;evil()&lt;/script&gt;"');
    expect(html).toContain('class="task-blocker-link"');
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("inbox-status-working");
  });
  it.each(["waiting", "queued", "provisioning", "failed"])("keeps %s as Assigned", (state) => {
    const row = list(watched({ assignee: { kind: "agent", agent_id: "busy" }, dependencies: { blocked: false },
      deferred_assignment: { id: "saved", state, target: { kind: "agent", agent_id: "busy" } } }));
    expect(row).toMatchObject({ working: false, taskGroup: "assigned", facts: "Assigned" });
  });
  it("suppresses assignment-only attention while blocked, retains a question, and restores it on unblock", () => {
    const one = watched({ id: "mine", assignee: { kind: "user" }, dependencies: blocked });
    expect(list(one)).toMatchObject({ quiet: true, facts: "Blocked · Waiting on #12" });
    const timeline = [comment({ id: "tc-Z", author: { kind: "agent", agent_id: "busy" }, mentions_user: true })];
    expect(list(one, new Map([[one.id, taskDetail(one, timeline)]]))).toMatchObject({ quiet: false, facts: "Blocked · Waiting on #12 · Mentioned you" });
    expect(list({ ...one, dependencies: { ...blocked, blocked: false } })).toMatchObject({ quiet: false, facts: "Assigned · Assigned to you" });
  });
});

describe("a sub-task's row names its parent (#1229, Sub-tasks Plan 3.6.3)", () => {
  const agent = { kind: "agent", agent_id: "a1" };
  const parentDigest = { id: "i-ask", number: 1217, title: "Sub-tasks", status: "in_progress" };
  const child = (over = {}) => watched({ id: "i-child", number: 1220, title: "Board shows asks", read_through: "te-01",
    links: { parent_task_id: "i-ask" }, ...over });
  const asking = (task) => taskDetail({ ...task, parent: parentDigest }, [comment({ id: "tc-02", author: agent, mentions_user: true })]);
  const narrow = (tasks, details) => watchedTaskEntries([{ ...source(tasks, details), askedOnly: true }]);

  it("reads \"#parent › #child\" from the cached detail's parent", () => {
    const one = child();
    const [row] = narrow([one], new Map([[one.id, asking(one)]]));
    expect(row).toMatchObject({ name: "#1217 › #1220 Board shows asks", title: "Board shows asks",
      parent: { id: "i-ask", number: 1217, title: "Sub-tasks" }, facts: "Mentioned you",
      route: { name: "trackerTask", taskId: "i-child" } });
    expect(inboxRowHtml(row)).toContain("#1217 › #1220 Board shows asks");
  });

  it("finds the parent in the project's cached list before any detail is read", () => {
    const ask = task({ id: "i-ask", number: 1217, title: "Sub-tasks" });
    const [row] = rows([ask, child()]);
    expect(row).toMatchObject({ taskId: "i-child", name: "#1217 › #1220 Board shows asks" });
  });

  it("follows the list when it moved the task since the detail was read", () => {
    const moved = child({ links: { parent_task_id: "i-other" } });
    const other = task({ id: "i-other", number: 9, title: "Elsewhere" });
    const [row] = rows([moved, other], new Map([[moved.id, asking(child())]]));
    expect(row.name).toBe("#9 › #1220 Board shows asks");
    const detached = child({ links: {} });
    expect(rows([detached], new Map([[detached.id, asking(child())]]))[0]).toMatchObject({
      name: "#1220 Board shows asks", parent: null });
  });

  it("paints a parentless row, or one whose parent is not cached, exactly as before", () => {
    const plain = watched({ id: "i-7", number: 7, title: "Wire 1.22" });
    const orphan = child();
    const listed = rows([plain, orphan]);
    expect(listed.map((row) => [row.name, row.parent])).toEqual([["#7 Wire 1.22", null], ["#1220 Board shows asks", null]]);
    expect(inboxRowHtml(listed[0])).toBe(inboxRowHtml({ ...listed[0], parent: undefined }));
  });
});

describe("a watched task row names its board column (#201)", () => {
  const label = (task, columns) => watchedTaskEntries([{ ...source([task]), columns }], { includeFinished: true })[0].statusLabel;

  it("uses the built-in column names before the project's columns are cached", () => {
    expect(label(watched({ id: "a", status: "in_review", assignee: { kind: "agent", agent_id: "x" }, dependencies: {} }))).toBe("In review");
    expect(label(watched({ id: "a", status: "in_progress" }))).toBe("In progress");
    expect(label(watched({ id: "a", status: "done" }))).toBe("Done");
  });

  it("follows a status change from Assigned work to In review", () => {
    const held = { assignee: { kind: "agent", agent_id: "x" }, dependencies: { blocked: false } };
    const [working] = watchedTaskEntries([source([watched({ id: "a", status: "in_progress", ...held })])]);
    const [review] = watchedTaskEntries([source([watched({ id: "a", status: "in_review", ...held })])]);
    expect([working.statusLabel, working.facts]).toEqual(["In progress", "Assigned"]);
    expect(review.statusLabel).toBe("In review");
    expect(review.facts).toMatch(/^Assigned/);
  });

  it("uses the cached custom column name, and the slug for a column the project no longer lists", () => {
    const columns = [{ id: "qa", name: "Quality check" }, { id: "in_review", name: "Awaiting review" }];
    expect(label(watched({ id: "a", status: "qa" }), columns)).toBe("Quality check");
    expect(label(watched({ id: "a", status: "in_review" }), columns)).toBe("Awaiting review");
    expect(label(watched({ id: "a", status: "parked" }), columns)).toBe("parked");
  });
});
