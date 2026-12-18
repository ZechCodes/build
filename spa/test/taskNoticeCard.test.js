/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { itemsAtDetailLevel } from "../src/core/conversationDetail.js";
import { hashFromRoute } from "../src/core/router.js";
import { threadHtml } from "../src/core/thread.js";

const place = { projectId: "proj-1", deviceId: "dev-1" };
const task = {
  task_id: "task-01MA4W1KG2889BXV5JHWJ5EW29",
  number: 1693,
  title: "Ship the redesign to dev",
};
const dependencyOperation = "task-dependency-notice-te-1-agent-1";
const sender = { id: "project-1", owner: { kind: "project", id: "proj-1", name: "Build" } };
const savedResumeBody = `Task #1693 Ship the redesign to dev — Ship the redesign to dev (${task.task_id}), which you hold and stopped on its prerequisites, has none unresolved now. Pick it up again: read it with get_task, move it to In progress with move_task, and continue the work.`;
const wireSubject = `Task #1693 — Ship the redesign to dev (${task.task_id})`;
const assignmentBody = "The Build project's agent assigned you Build task #1693 — Ship the redesign to dev";

const message = (data) => ({
  type: "message",
  data: { id: "message-1", sequence: 7, role: "user", from_task: task, ...data },
});

function paint(item, options = {}) {
  document.body.innerHTML = threadHtml({ id: "conversation-1", items: [item] }, { place, ...options });
  return document.querySelector('[data-sequence="7"]');
}

function expectCard(item, action, options) {
  const row = paint(item, options);
  const card = row.querySelector(".thread-task-notice-card");
  expect(card).not.toBeNull();
  expect(row.textContent.replace(/\s+/g, " ").trim())
    .toBe(`${action} #${item.data.from_task.number} ${item.data.from_task.title}`);
  expect(card.getAttribute("href")).toBe(hashFromRoute({ ...place, taskId: item.data.from_task.task_id, name: "trackerTask" }));
  expect(row.querySelectorAll("a")).toHaveLength(1);
  expect(row.querySelector(".chat-msg-head, .thread-from, .thread-message-footer, .thread-body, details, button")).toBeNull();
}

describe("automated task cards in chat", () => {
  it("renders the reported cached holder resume with only the action and task", () => {
    const item = message({ operation_id: dependencyOperation, body: savedResumeBody, delivery_status: "seen" });
    const original = structuredClone(item);
    expectCard(item, "Unblocked");
    expect(item).toEqual(original);
  });

  it.each([
    [" is unblocked. This is informational.", "Unblocked"],
    [" has no unresolved prerequisites. Decide who should take it.", "Unblocked"],
    [" is blocked again by prerequisites [\"task-5\"]. Read the current task.", "Blocked"],
    [" could not be delivered: agent missing.", "Delivery failed"],
    [" changed in an unknown older format.", "Task update"],
  ])("renders a dependency notice ending %s", (change, action) => {
    expectCard(message({ operation_id: dependencyOperation, body: wireSubject + change }), action);
  });

  it.each([undefined, sender])("distinguishes the generated assignment from the same delivery with a personal note (%j)", (from_agent) => {
    const generated = message({
      operation_id: "op-a83fbae7-a40c-407d-ae7f-94623833b4ad", body: assignmentBody, from_agent,
    });
    expect(itemsAtDetailLevel([generated], "agent")).toEqual([generated]);
    expectCard(generated, "Assigned");

    const withNote = { ...generated, data: { ...generated.data, body: `${assignmentBody}\n\nI’ll check the rollout logs with you after lunch.` } };
    const row = paint(withNote);
    expect(row.classList.contains(from_agent ? "from-agent" : "user")).toBe(true);
    expect(row.querySelector(".thread-body").textContent).toContain(assignmentBody);
    expect(row.querySelector(".thread-body").textContent).toContain("I’ll check the rollout logs with you after lunch.");
    expect(row.querySelector(".thread-task-notice-card")).toBeNull();
  });

  it("recognizes a cached assignment without an operation id", () => {
    expectCard(message({ body: assignmentBody }), "Assigned");
  });

  it("omits generated prerequisite instructions after a verified assignment", () => {
    const details = [
      "Prerequisite edges were removed: #7 — Parser (task-7). Removing an edge does not mark its task Done.",
      "Prerequisites closed without Done:\n- #8 — Review (task_id: task-8)\n\nRead each listed task with get_task and assess whether its closure clearly permits this task to proceed. When it does, proceed. If unclear, use comment_task with mention_user: true on dependent #1693 (task_id: task-1), naming the uncertain prerequisites and the decision needed.",
    ];
    expectCard(message({ body: [assignmentBody, ...details].join("\n\n") }), "Assigned");
  });

  it.each([
    [`review-open-${task.task_id}`, "Review requested"],
    ["review-revision-snapshot-1", "Review updated"],
  ])("opens the review task from a generated review delivery (%s)", (operation_id, label) => {
    expectCard(message({ operation_id, body: `${assignmentBody}\n\nReview the pinned snapshot with get_review.` }), label);
  });

  it("recognizes a direct task notification from structured metadata", () => {
    expectCard(message({
      from_build: true,
      task_notice: { actor: { kind: "user" }, action: "unblocked" },
      body: "The task is ready. Read the instructions.",
    }), "Unblocked");
  });

  it("uses the same compact markup in a tracking notice preview", () => {
    expectCard(message({
      from_build: true,
      task_notice: { actor: { kind: "user" }, action: "moved", to: "in_review" },
      body: "Internal context",
    }), "Moved to In review");
  });

  it.each([
    { actor: { kind: "user" }, action: "commented" },
    undefined,
  ])("opens the task for older comment notices without a comment ID (%j)", (task_notice) => {
    const item = message({
      from_build: true,
      task_notice,
      body: "#1693 Ship the redesign to dev — user commented: Please check the rollout logs.",
      delivery_status: "seen",
    });
    const original = structuredClone(item);
    expectCard(item, "Comment");
    expect(item).toEqual(original);
  });

  it("labels other task-only notifications without revealing the instructions", () => {
    expectCard(message({ from_build: true, body: "All required sub-tasks of #1693 are done — move it on when it is." }), "Subtasks complete");
    expectCard(message({ from_build: true, body: "Unexpected internal details" }), "Task update");
  });

  it("uses text when there is no project route", () => {
    const row = paint(message({ operation_id: dependencyOperation, body: savedResumeBody }), { place: {} });
    expect(row.querySelector(".thread-task-notice-card").textContent).toContain("Unblocked");
    expect(row.querySelector("a")).toBeNull();
  });

  it("escapes title text and the link destination", () => {
    const item = message({
      operation_id: dependencyOperation, body: savedResumeBody,
      from_task: { ...task, title: '<img src=x onerror="alert(1)">' },
    });
    expectCard(item, "Unblocked");
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("messages that keep their existing presentation", () => {
  it.each([
    [{ from_task: undefined }, "user"],
    [{}, "user"],
    [{ from_agent: sender }, "from-agent"],
    [{ role: "agent" }, "agent"],
  ])("keeps genuine messages in their own voice (%j)", (data, className) => {
    const row = paint(message({ body: "Task #1693 Ship the redesign to dev looks unblocked to me.", ...data }));
    expect(row.classList.contains(className)).toBe(true);
    expect(row.querySelector(".thread-body").textContent).toContain("looks unblocked to me");
    expect(row.querySelector(".thread-task-notice-card")).toBeNull();
  });

  it.each([undefined, sender])("keeps prose about an assignment with a different linked task", (from_agent) => {
    const item = message({ from_agent, body: assignmentBody.replace("#1693", "#1694") });
    const row = paint(item);
    expect(row.classList.contains(from_agent ? "from-agent" : "user")).toBe(true);
    expect(row.querySelector(".thread-body").textContent).toContain("assigned you Build task #1694");
  });

  it("links the review verdict card to the original verdict comment", () => {
    const row = paint(message({
      operation_id: "review-verdict:tc-01MA53TM9V9XX8G6S04QH7VVMC:1",
      body: "Review #1693, revision 2: request_changes. Verdict comment: tc-01MA53TM9V9XX8G6S04QH7VVMC.\n\nRead the review with get_review.",
    }));
    expect(row.querySelector(".thread-task-notice-card").hash).toMatch(/#comment-tc-01MA53TM9V9XX8G6S04QH7VVMC$/);
    expect(row.textContent.replace(/\s+/g, " ").trim()).toBe("Changes requested #1693 Ship the redesign to dev");
  });

  it("requires the task envelope even for text and an operation id that resemble a dependency notice", () => {
    const row = paint(message({ from_task: undefined, body: savedResumeBody, operation_id: dependencyOperation }));
    expect(row.classList.contains("user")).toBe(true);
    expect(row.querySelector(".thread-body")).not.toBeNull();
  });

  it("links a current comment notification to its exact comment", () => {
    const row = paint(message({
      from_build: true,
      task_notice: { actor: { kind: "user" }, action: "commented", comment_id: "comment-1", mentions_user: true },
      body: "An author-written task comment",
    }));
    expect(row.querySelector('.thread-task-notice-card[href$="#comment-comment-1"]')).not.toBeNull();
    expect(row.textContent.replace(/\s+/g, " ").trim()).toBe("Comment #1693 Ship the redesign to dev");
  });

  it("keeps unrelated Build notices and their disclosure", () => {
    const row = paint(message({
      from_build: true, from_task: undefined,
      body: "The Build bridge restarted. Carry on where you left off.",
    }));
    expect(row.querySelector("details").textContent).toContain("Carry on where you left off");
  });
});
