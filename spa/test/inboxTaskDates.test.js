import { describe, expect, it } from "vitest";
import { watchedTaskEntries } from "../src/core/watchedTaskRows.js";

const project = { id: "p", name: "Build", projectKey: "d/p", deviceId: "d" };
const comment = "2026-12-10T12:00:00Z";
const finish = "2026-12-12T15:00:00Z";
const task = { id: "t", watched: true, title: "A change", status: "done", done_at: finish,
  updated_at: finish, last_comment_at: comment, unread_count: 2 };

describe("Inbox task activity", () => {
  it("keeps watched completed tasks for grouping independently of the Projects list", () => {
    const sources = [{ project, tasks: [task, { ...task, id: "other", watched: false }] }];
    expect(watchedTaskEntries(sources, { includeFinished: true })).toMatchObject([
      { taskId: "t", done: true, doneAtMs: Date.parse(finish), lastMessageMs: Date.parse(comment), unreadCount: 2 },
    ]);
    expect(watchedTaskEntries(sources)).toEqual([]);
  });

  it("uses only comments from legacy cached timelines and never a status timestamp", () => {
    const open = { ...task, status: "ready", done_at: null, last_comment_at: undefined };
    const timeline = [{ type: "comment", at: comment }, { type: "event", kind: "moved", at: finish }];
    const details = new Map([["t", { task: open, timeline }]]);
    const source = { project, tasks: [open], details };
    expect(watchedTaskEntries([source])[0].lastMessageMs).toEqual(Date.parse(comment));
    expect(watchedTaskEntries([{ ...source, details: new Map() }])[0].lastMessageMs).toBeNull();
  });
});

it("orders by a newer cached comment before the list refresh, ignoring later events", () => {
  const timeline = [{ type: "comment", created_at: finish }, { type: "event", created_at: "2026-12-13T12:00:00Z" }];
  const source = { project, tasks: [task], details: new Map([["t", { task, timeline }]]) };
  expect(watchedTaskEntries([source], { includeFinished: true })[0].lastMessageMs).toBe(Date.parse(finish));
});
