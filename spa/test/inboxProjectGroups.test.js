import { describe, expect, it } from "vitest";
import { createInboxGroups, projectInboxGroups } from "../src/core/inboxGroups.js";

const project = (deviceId, id) => ({ projectKey: deviceId + "/" + id, deviceId });
const row = (key, owner, lastMessageMs, kind = "chat") => ({ key, ...owner, lastMessageMs, kind });
const first = project("a", "proj-2");
const second = project("a", "proj-10");
const other = project("b", "proj-2");
const orphan = project("a", "proj-50");
const orphanTwo = project("b", "proj-30");
const catalog = [first, second, other];
const idsAndRows = result => Object.entries(result.groups).map(([id, rows]) => [id, rows.map(item => item.key)]);

function groupByProject(rows, catalog, filters) {
  const status = createInboxGroups().project(rows, { ...filters, expanded: new Set(), now: 100 });
  return projectInboxGroups(status, catalog, filters);
}

describe("Inbox grouped by project", () => {
  it("uses registry order while message changes move rows within a project", () => {
    const rows = [
      row("quiet", first, null), row("chat", second, 20), row("task", first, 10, "task"),
      row("tie", first, 10), row("other", other, 40), row("task", first, 15, "task"),
    ];
    expect(idsAndRows(groupByProject(rows, catalog, {}))).toEqual([
      ["project:a/proj-2", ["task", "tie", "quiet"]],
      ["project:a/proj-10", ["chat"]],
      ["project:b/proj-2", ["other"]],
    ]);
    rows[0].lastMessageMs = 100;
    expect(idsAndRows(groupByProject(rows, catalog, {}))[0]).toEqual(
      ["project:a/proj-2", ["quiet", "task", "tie"]],
    );
  });

  it("keeps unknown projects deterministic and applies the same combined filters", () => {
    const rows = [row("other", orphanTwo, 100), row("task", orphan, 10, "task"), row("chat", orphan, 20)];
    expect(Object.keys(groupByProject(rows, catalog, {}).groups)).toEqual([
      "project:a/proj-2", "project:a/proj-10", "project:b/proj-2", "project:a/proj-50", "project:b/proj-30",
    ]);
    expect(idsAndRows(groupByProject(rows, catalog, { deviceIds: ["a"], projectKeys: [orphan.projectKey], kinds: ["task"] })))
      .toEqual([["project:a/proj-50", ["task"]]]);
  });
});

describe("Inbox grouped by project lists only active watched tasks (#201)", () => {
  const task = (key, fields = {}) => ({ ...row(key, first, 10, "task"), ...fields });
  const doneAt = 90;

  it("drops Done and Closed task rows but keeps finished agent rows", () => {
    const rows = [
      task("open"), task("done", { done: true, doneAtMs: doneAt }), task("closed", { closed: true, closedAtMs: doneAt }),
      { ...row("ended-agent", first, 5), done: true, doneAtMs: doneAt }, row("agent", first, 1),
    ];
    const result = groupByProject(rows, catalog, {});
    expect(result.groups["project:a/proj-2"].map(item => item.key)).toEqual(["open", "ended-agent", "agent"]);
    expect(result.matchCount).toBe(3);
    expect(result.matchedRows.map(item => item.key)).toEqual(["open", "ended-agent", "agent"]);
  });

  it("drops a finished task even while it is the selected or a nested row", () => {
    const nested = task("nested", { parent: { number: 106 }, number: 145, done: true, doneAtMs: doneAt, unreadCount: 2 });
    const selected = task("selected", { closed: true, closedAtMs: doneAt });
    const status = createInboxGroups().project([nested, selected], { expanded: new Set(["done", "closed"]), now: 100, activeKey: "selected" });
    const result = projectInboxGroups(status, catalog, {});
    expect(result.groups["project:a/proj-2"]).toEqual([]);
    expect(result.totalUnread).toBe(0);
  });

  it("follows a status change in the cache: a task that finishes leaves, one reopened returns", () => {
    const groups = createInboxGroups();
    const options = { expanded: new Set(), now: 100 };
    const keys = (rows) => projectInboxGroups(groups.project(rows, options), catalog, {}).groups["project:a/proj-2"].map(item => item.key);
    expect(keys([task("t", { unreadCount: 1 })])).toEqual(["t"]);
    expect(keys([task("t", { done: true, doneAtMs: doneAt })])).toEqual([]);
    expect(keys([task("t")])).toEqual(["t"]);
  });
});
