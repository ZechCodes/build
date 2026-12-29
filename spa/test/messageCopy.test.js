/** @vitest-environment jsdom */
// Which messages carry a copy button: whatever an agent said, wherever it is
// read, and never the reader's own words.
import { describe, expect, it } from "vitest";
import { comment } from "./trackerWireFixture.js";
import { createThreadState, threadHtml } from "../src/core/thread.js";
import { taskChatItems, taskChatTimeline } from "../src/core/taskChatModel.js";
import { taskChatItemHtml } from "../src/core/taskChatRender.js";
import { timelineHtml } from "../src/core/trackerTaskRender.js";

const BODY = "**Done.** See `a.js`\n\n> quoted";
const OTHER_AGENT = { id: "agent-9", owner: { kind: "workspace", id: "ws-1", name: "wire" }, topic: "Retry" };
const drawn = (html) => {
  document.body.innerHTML = html;
  return [...document.querySelectorAll(".message-copy")];
};
const thread = (data, threadState = createThreadState()) => drawn(threadHtml(
  { id: "conversation", items: [{ type: "message", data: { id: "m1", sequence: 1, body: BODY, ...data } }] },
  { place: { deviceId: "d1", projectId: "p1" }, threadState },
));

describe("a conversation", () => {
  it("offers the whole of an agent's message as the Markdown it wrote", () => {
    const [button, ...others] = thread({ role: "agent" });
    expect(others).toEqual([]);
    expect(button.dataset.copyText).toBe(BODY);
    expect(button.getAttribute("aria-label")).toBe("Copy message");
    expect(button.closest(".thread-body")).toBeNull();
  });

  it("offers one on a message another agent sent in", () => {
    expect(thread({ role: "user", from_agent: OTHER_AGENT }).map((button) => button.dataset.copyText)).toEqual([BODY]);
  });

  it("keeps one Copy button in the speaker header of a folded sent message", () => {
    const [button, ...others] = thread({ role: "agent", sent_to: OTHER_AGENT });
    expect(others).toEqual([]);
    expect(button.dataset.copyText).toBe(BODY);
    expect(button.closest(".thread-sent .thread-speaker")).not.toBeNull();
    expect(button.closest(".thread-sent").querySelector(".thread-body").hidden).toBe(true);
  });

  it("offers none on the reader's own message, nor on one with no words", () => {
    expect(thread({ role: "user" })).toEqual([]);
    expect(thread({ role: "agent", body: "" })).toEqual([]);
  });
});

describe("a task's comments", () => {
  const TASK = "task-A";
  const agent = { kind: "agent", agent_id: "agent-1" };
  const projectAgent = { kind: "project_agent", agent_id: "project-1" };
  const user = { kind: "user" };
  const context = {
    deviceId: "d1", projectId: "p1", domId: "chat", agentLabels: {}, agentProviders: {}, identities: {}, columns: [],
    openRuns: new Set(), dismissingAsks: new Set(),
  };
  const visible = (author) => taskChatTimeline({
    task: { id: TASK, project_id: "p1" },
    timeline: [comment({ id: "c1", task_id: TASK, created_at: "2026-08-21T17:00:00Z", author, body: BODY })],
  }, { taskId: TASK, projectId: "p1" }).visible;
  const surfaces = {
    "the task page": (actor) => drawn(timelineHtml(visible(actor), context)),
    "the task chat": (actor) => drawn(taskChatItems(visible(actor), { now: new Date("2026-08-21T18:00:00Z") })
      .map((item) => taskChatItemHtml(item, context)).join("")),
  };

  for (const [name, show] of Object.entries(surfaces)) {
    it(`carry one on an agent's comment and none on the reader's: ${name}`, () => {
      for (const author of [agent, projectAgent]) {
        const [button, ...others] = show(author);
        expect(others).toEqual([]);
        expect(button.dataset.copyText).toBe(BODY);
        expect(button.closest(".task-entry-head")).not.toBeNull();
      }
      expect(show(user)).toEqual([]);
      expect(document.body.textContent).toContain("Done.");
    });
  }
});
