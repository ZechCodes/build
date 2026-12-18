// What a task's conversation remembers of a reader who left it (#1670, under
// #1661): held in the page, per device, project and task, and never more than
// a fixed number of tasks or a fixed amount of draft text.

import { beforeEach, describe, expect, it, vi } from "vitest";

let taskChatSession, MOST_TASKS_REMEMBERED, LONGEST_DRAFT_REMEMBERED;

const owner = (taskId, over = {}) => ({ deviceId: "dev-1", projectId: "proj-1", taskId, ...over });
const place = (rowKey) => ({ atEnd: false, rowKey, offset: 2, through: rowKey });
const selection = (text) => ({ text, start: 1, end: 4, direction: "backward", scrollTop: 0 });

beforeEach(async () => {
  vi.resetModules();
  ({ taskChatSession, MOST_TASKS_REMEMBERED, LONGEST_DRAFT_REMEMBERED } = await import("../src/core/taskChatSession.js"));
});

describe("what a task's conversation remembers", () => {
  it("starts with nothing", () => {
    const session = taskChatSession(owner("task-1"));
    expect(session.place()).toBeNull();
    expect(session.selection()).toBeNull();
  });

  it("answers a later mount of the same task with what the earlier one kept", () => {
    const leaving = taskChatSession(owner("task-1"));
    leaving.keepPlace(place("tc-8"));
    leaving.keepSelection(selection("One draft"));
    const returning = taskChatSession(owner("task-1"));
    expect(returning.place()).toEqual(place("tc-8"));
    expect(returning.selection()).toEqual(selection("One draft"));
  });

  it("keeps the place and the selection apart: keeping one leaves the other", () => {
    const session = taskChatSession(owner("task-1"));
    session.keepPlace(place("tc-8"));
    session.keepSelection(selection("One draft"));
    session.keepSelection(null);
    expect(session.place()).toEqual(place("tc-8"));
    expect(session.selection()).toBeNull();
  });

  it("is keyed by device, project and task together", () => {
    taskChatSession(owner("task-1")).keepPlace(place("tc-8"));
    expect(taskChatSession(owner("task-2")).place()).toBeNull();
    expect(taskChatSession(owner("task-1", { projectId: "proj-2" })).place()).toBeNull();
    expect(taskChatSession(owner("task-1", { deviceId: "dev-2" })).place()).toBeNull();
    // Ids that would run together as one string are still different tasks.
    taskChatSession({ deviceId: "a", projectId: "b|c", taskId: "d" }).keepPlace(place("tc-1"));
    expect(taskChatSession({ deviceId: "a|b", projectId: "c", taskId: "d" }).place()).toBeNull();
  });

  it("forgets the task left longest ago once it holds as many as it may", () => {
    for (let number = 0; number <= MOST_TASKS_REMEMBERED; number += 1) {
      taskChatSession(owner(`task-${number}`)).keepPlace(place(`tc-${number}`));
    }
    expect(taskChatSession(owner("task-0")).place()).toBeNull();
    expect(taskChatSession(owner("task-1")).place()).toEqual(place("tc-1"));
    expect(taskChatSession(owner(`task-${MOST_TASKS_REMEMBERED}`)).place()).toEqual(place(`tc-${MOST_TASKS_REMEMBERED}`));
  });

  it("counts a task the reader left again as the most recent", () => {
    for (let number = 0; number < MOST_TASKS_REMEMBERED; number += 1) {
      taskChatSession(owner(`task-${number}`)).keepPlace(place(`tc-${number}`));
    }
    taskChatSession(owner("task-0")).keepSelection(selection("One draft"));
    taskChatSession(owner("task-new")).keepPlace(place("tc-new"));
    expect(taskChatSession(owner("task-0")).place()).toEqual(place("tc-0"));
    expect(taskChatSession(owner("task-1")).place()).toBeNull();
  });

  it("holds no task that has nothing left to remember", () => {
    const session = taskChatSession(owner("task-0"));
    session.keepPlace(place("tc-0"));
    session.keepPlace(null);
    // The emptied task takes no room: as many others as may be held all stay.
    for (let number = 1; number <= MOST_TASKS_REMEMBERED; number += 1) {
      taskChatSession(owner(`task-${number}`)).keepPlace(place(`tc-${number}`));
    }
    expect(taskChatSession(owner("task-1")).place()).toEqual(place("tc-1"));
  });

  it("does not keep a second copy of a very long draft", () => {
    const session = taskChatSession(owner("task-1"));
    session.keepSelection(selection("x".repeat(LONGEST_DRAFT_REMEMBERED)));
    expect(session.selection()).not.toBeNull();
    session.keepSelection(selection("x".repeat(LONGEST_DRAFT_REMEMBERED + 1)));
    expect(session.selection()).toBeNull();
  });
});
