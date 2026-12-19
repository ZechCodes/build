import { describe, expect, it } from "vitest";
import { projectInboxGroups } from "../src/core/inboxGroups.js";

const project = (deviceId, id) => ({ projectKey: deviceId + "/" + id, deviceId });
const row = (key, owner, lastMessageMs, kind = "chat") => ({ key, ...owner, lastMessageMs, kind });
const first = project("a", "proj-2");
const second = project("a", "proj-10");
const other = project("b", "proj-2");
const orphan = project("a", "proj-50");
const orphanTwo = project("b", "proj-30");
const catalog = [first, second, other];
const idsAndRows = result => Object.entries(result.groups).map(([id, rows]) => [id, rows.map(item => item.key)]);

describe("Inbox grouped by project", () => {
  it("uses registry order while message changes move rows within a project", () => {
    const rows = [
      row("quiet", first, null), row("chat", second, 20), row("task", first, 10, "task"),
      row("tie", first, 10), row("other", other, 40), row("task", first, 15, "task"),
    ];
    expect(idsAndRows(projectInboxGroups(rows, catalog, {}))).toEqual([
      ["project:a/proj-2", ["task", "tie", "quiet"]],
      ["project:a/proj-10", ["chat"]],
      ["project:b/proj-2", ["other"]],
    ]);
    rows[0].lastMessageMs = 100;
    expect(idsAndRows(projectInboxGroups(rows, catalog, {}))[0]).toEqual(
      ["project:a/proj-2", ["quiet", "task", "tie"]],
    );
  });

  it("keeps unknown projects deterministic and applies the same combined filters", () => {
    const rows = [row("other", orphanTwo, 100), row("task", orphan, 10, "task"), row("chat", orphan, 20)];
    expect(Object.keys(projectInboxGroups(rows, catalog, {}).groups)).toEqual([
      "project:a/proj-2", "project:a/proj-10", "project:b/proj-2", "project:a/proj-50", "project:b/proj-30",
    ]);
    expect(idsAndRows(projectInboxGroups(rows, catalog, { deviceId: "a", projectKey: orphan.projectKey, kind: "task" })))
      .toEqual([["project:a/proj-50", ["task"]]]);
  });
});
