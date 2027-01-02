/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { itemsAtDetailLevel, readThroughHiddenItems } from "../src/core/conversationDetail.js";
import { hashFromRoute } from "../src/core/router.js";
import { firstSequenceInView, readThroughSequence, threadHtml, timelineEntries } from "../src/core/thread.js";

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

function expectLine(item, words, options) {
  const row = paint(item, options);
  const line = row.querySelector("[data-task-notice]");
  expect(line).not.toBeNull();
  row.querySelectorAll("[aria-hidden=true]").forEach((mark) => mark.remove());
  expect(row.textContent.replace(/\s+/g, " ").trim())
    .toBe(words);
  expect(line.title).toContain(item.data.from_task.title);
  const href = hashFromRoute({ ...place, taskId: item.data.from_task.task_id, name: "trackerTask" });
  expect(row.querySelectorAll(`a[href="${href}"]`)).toHaveLength(1);
  expect(row.querySelector(".chat-msg-head, .thread-from, .thread-message-footer, .thread-body, details, button")).toBeNull();
}

describe("automated task notices in chat", () => {
  it("renders the reported cached holder resume with only the action and task", () => {
    const item = message({ operation_id: dependencyOperation, body: savedResumeBody, delivery_status: "seen" });
    const original = structuredClone(item);
    expectLine(item, "#1693 unblocked");
    expect(item).toEqual(original);
  });

  it.each([
    [" is unblocked. This is informational.", "#1693 unblocked"],
    [" has no unresolved prerequisites. Decide who should take it.", "#1693 unblocked"],
    [" is blocked again by prerequisites [\"task-5\"]. Read the current task.", "#1693 blocked"],
    [" could not be delivered: agent missing.", "#1693 couldn’t be delivered"],
    [" changed in an unknown older format.", "#1693 updated"],
  ])("renders a dependency notice ending %s", (change, words) => {
    expectLine(message({ operation_id: dependencyOperation, body: wireSubject + change }), words);
  });

  it.each([
    [undefined, "#1693 assigned"],
    [sender, "Build Builder assigned #1693"],
    [{ ...sender, name: "Release lead" }, "Release lead assigned #1693"],
  ])("distinguishes the generated assignment from the same delivery with a personal note (%j)", (from_agent, words) => {
    const generated = message({
      operation_id: "op-a83fbae7-a40c-407d-ae7f-94623833b4ad", body: assignmentBody, from_agent,
    });
    expect(itemsAtDetailLevel([generated], { activity: false, otherAgents: false })).toEqual([generated]);
    expectLine(generated, words);
    expectLine(generated, words, { place: { ...place, projectName: "Delivery project" } });

    const withNote = { ...generated, data: { ...generated.data, body: `${assignmentBody}\n\nI’ll check the rollout logs with you after lunch.` } };
    const row = paint(withNote);
    expect(row.classList.contains(from_agent ? "from-agent" : "user")).toBe(true);
    expect(row.querySelector(".thread-body").textContent).toContain(assignmentBody);
    expect(row.querySelector(".thread-body").textContent).toContain("I’ll check the rollout logs with you after lunch.");
    expect(row.querySelector("[data-task-notice]")).toBeNull();
  });

  it("recognizes a cached assignment without an operation id", () => {
    expectLine(message({ body: assignmentBody }), "#1693 assigned");
  });

  it("omits generated prerequisite instructions after a verified assignment", () => {
    const details = [
      "Prerequisite edges were removed: #7 — Parser (task-7). Removing an edge does not mark its task Done.",
      "Prerequisites closed without Done:\n- #8 — Review (task_id: task-8)\n\nRead each listed task with get_task and assess whether its closure clearly permits this task to proceed. When it does, proceed. If unclear, use comment_task with mention_user: true on dependent #1693 (task_id: task-1), naming the uncertain prerequisites and the decision needed.",
    ];
    expectLine(message({ body: [assignmentBody, ...details].join("\n\n") }), "#1693 assigned");
  });

  it.each([
    [`review-open-${task.task_id}`, "Review requested on #1693"],
    ["review-revision-snapshot-1", "Review updated on #1693"],
  ])("opens the review task from a generated review delivery (%s)", (operation_id, label) => {
    expectLine(message({ operation_id, body: `${assignmentBody}\n\nReview the pinned snapshot with get_review.` }), label);
  });

  it("recognizes a direct task notification from structured metadata", () => {
    expectLine(message({
      from_build: true,
      task_notice: { actor: { kind: "user" }, action: "unblocked" },
      body: "The task is ready. Read the instructions.",
    }), "You unblocked #1693");
  });

  it("uses the same compact markup in a tracking notice preview", () => {
    expectLine(message({
      from_build: true,
      task_notice: { actor: { kind: "user" }, action: "moved", to: "in_review" },
      body: "Internal context",
    }), "You moved #1693 to “In review”");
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
    expectLine(item, "You commented on #1693");
    expect(item).toEqual(original);
  });

  it("labels finished sub-tasks without revealing the instructions", () => {
    expectLine(message({ from_build: true, body: "All required sub-tasks of #1693 are done — move it on when it is." }), "#1693's sub-tasks are done");
  });

  it("draws words it cannot read as Build's own notice, with all of them a press away", () => {
    const row = paint(message({ from_build: true, body: "Unexpected internal details\n\nAnd the rest." }));
    expect(row.querySelector(".thread-activity-text").textContent.trim()).toBe("#1693: Unexpected internal details");
    expect(row.querySelector(".thread-activity-text a").hash).toBe(`#/device/dev-1/project/proj-1/tasks/${task.task_id}`);
    expect(row.querySelector("details .thread-notice-body").textContent).toContain("And the rest.");
  });

  it("uses text when there is no project route", () => {
    const row = paint(message({ operation_id: dependencyOperation, body: savedResumeBody }), { place: {} });
    expect(row.querySelector("[data-task-notice]").textContent).toContain("#1693 unblocked");
    expect(row.querySelector("a")).toBeNull();
  });

  it("escapes title text and the link destination", () => {
    const item = message({
      operation_id: dependencyOperation, body: savedResumeBody,
      from_task: { ...task, title: '<img src=x onerror="alert(1)">' },
    });
    expectLine(item, "#1693 unblocked");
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
    expect(row.querySelector("[data-task-notice]")).toBeNull();
  });

  it.each([undefined, sender])("keeps prose about an assignment with a different linked task", (from_agent) => {
    const item = message({ from_agent, body: assignmentBody.replace("#1693", "#1694") });
    const row = paint(item);
    expect(row.classList.contains(from_agent ? "from-agent" : "user")).toBe(true);
    expect(row.querySelector(".thread-body").textContent).toContain("assigned you Build task #1694");
  });

  it("links the review verdict line to the original verdict comment", () => {
    const row = paint(message({
      operation_id: "review-verdict:tc-01MA53TM9V9XX8G6S04QH7VVMC:1",
      body: "Review #1693, revision 2: request_changes. Verdict comment: tc-01MA53TM9V9XX8G6S04QH7VVMC.\n\nRead the review with get_review.",
    }));
    expect(row.querySelector("[data-task-notice]").hash).toMatch(/#comment-tc-01MA53TM9V9XX8G6S04QH7VVMC$/);
    expect(row.textContent.replace(/\s+/g, " ").trim()).toBe("Changes requested on #1693");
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
    expect(row.querySelector('[data-task-notice][href$="#comment-comment-1"]')).not.toBeNull();
    expect(row.textContent.replace(/\s+/g, " ").trim()).toBe("You commented on #1693");
  });

  it("keeps unrelated Build notices and their disclosure", () => {
    const row = paint(message({
      from_build: true, from_task: undefined,
      body: "The Build bridge restarted. Carry on where you left off.",
    }));
    expect(row.querySelector("details").textContent).toContain("Carry on where you left off");
  });
});


const commentId = "tc-01MA53TM9V9XX8G6S04QH7VVMC";
const at = "2026-12-18T21:45:22Z";
const commentAction = (sequence, comment_id = commentId) => message({
  id: `message-${sequence}`, sequence, role: "agent", from_task: null, created_at: at,
  task_action: { ...task, action: "commented_on", comment_id },
});
const commentNotice = (sequence, details = {}) => message({
  id: `message-${sequence}`, sequence, from_build: true, created_at: at,
  task_notice: { actor: { kind: "agent", agent_id: "agent-01MA", name: "Rollout reviewer" },
    action: "commented", comment_id: commentId, ...details },
});
const verdict = (sequence, attempt = 1) => message({
  id: `message-${sequence}`, sequence, created_at: at,
  operation_id: `review-verdict:${commentId}:${attempt}`,
  body: `Review #1693, revision 2: request_changes. Verdict comment: ${commentId}.`,
});
const taskLinks = () => [...document.querySelectorAll("a[href*='/tasks/']")];
const noticeWordsShown = () => document.querySelector("[data-task-notice]").textContent.replace(/\s+/g, " ").trim();
const render = (items, options = {}) => {
  document.body.innerHTML = threadHtml({ id: "conversation-1", items }, { place, now: Date.parse(at), ...options });
};

describe("task event identity in cached chat", () => {
  it("counts a comment once in the collapsed preview and expanded run", () => {
    const items = [commentAction(1), commentNotice(2), ...Array.from({ length: 6 }, (_, i) => commentAction(i + 3, `tc-distinct-${i}`))];
    const original = structuredClone(items);
    render(items);
    expect(document.querySelector(".thread-activity-group-toggle").textContent).toBe("See 2 past actions");
    expect(taskLinks()).toHaveLength(5);
    render(items, { openRuns: new Set(["1"]) });
    const link = taskLinks().find((link) => link.hash.endsWith(`#comment-${commentId}`));
    expect(taskLinks()).toHaveLength(7);
    expect(link.closest("article").textContent).toContain("Rollout reviewer commented on #1693");
    expect(link.closest(".thread-activity-group-list")).not.toBeNull();
    expect(items).toEqual(original);
  });

  it("folds a mention and combines the verdict and actor into one comment link", () => {
    const items = [commentAction(1), verdict(2), commentNotice(3, { mentions_user: true }), verdict(4, 2)];
    render(items);
    expect(taskLinks()).toHaveLength(1);
    expect(taskLinks()[0].hash).toMatch(new RegExp(`#comment-${commentId}$`));
    expect(noticeWordsShown()).toBe("Rollout reviewer requested changes on #1693");
    expect(taskLinks()[0].closest(".thread-activity-run")).not.toBeNull();
    expect(timelineEntries(items, "Agent", "conversation-1", [], { place }).entryKeyOf(4)).toBe("1");
  });

  it("keeps distinct comments and cached moves with the same text and timestamp", () => {
    const move = (sequence) => commentAction(sequence, undefined);
    const items = [commentNotice(1), commentNotice(2, { comment_id: "tc-other" }),
      ...[3, 4].map((sequence) => {
        const item = move(sequence);
        item.data.task_action = { ...task, action: "moved", to: "in_review" };
        return item;
      })];
    render(items);
    expect(taskLinks()).toHaveLength(4);
    expect(taskLinks().slice(0, 2).map((link) => link.hash.split("#comment-")[1])).toEqual([commentId, "tc-other"]);
  });

  it("keeps matching comment IDs on different tasks separate", () => {
    const action = commentAction(1);
    action.data.task_action = { ...action.data.task_action, task_id: "task-other", number: 1694 };
    render([action, commentNotice(2)]);
    expect(taskLinks().map((link) => link.hash)).toEqual([
      `#/device/dev-1/project/proj-1/tasks/task-other/c/${commentId}`,
      `#/device/dev-1/project/proj-1/tasks/${task.task_id}#comment-${commentId}`,
    ]);
  });

  it("keeps the cached verdict and reviewer when delivery is the only source", () => {
    const item = verdict(1);
    const payload = { task_id: task.task_id, verdict_comment_id: commentId, reviewer: { kind: "user" } };
    item.data.body += `\n\nStructured verdict and batch (the reason is \`reason\`):\n${JSON.stringify(payload)}`;
    render([item]);
    expect(noticeWordsShown()).toBe("You requested changes on #1693");
  });

  it("coalesces retry deliveries with the same operation and keeps separate operations", () => {
    const items = [1, 2, 3].map((sequence) => message({
      sequence, id: `message-${sequence}`, body: savedResumeBody,
      operation_id: sequence < 3 ? dependencyOperation : "task-dependency-notice-te-2-agent-1",
    }));
    render(items);
    expect(taskLinks()).toHaveLength(2);
  });

  it("keeps read tracking in creation order when duplicate records straddle a message", () => {
    const post = message({ id: "message-2", sequence: 2, from_task: null, role: "agent", body: "Read me first." });
    const items = [commentNotice(1, { mentions_user: true }), post, commentAction(3)];
    render(items, { unreadFrom: 3 });
    const scroller = document.body;
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 100 });
    document.querySelector(".thread-message[data-sequence='2']").getBoundingClientRect = () => ({ top: 101, bottom: 130 });
    document.querySelector("[data-activity-run='1']").getBoundingClientRect = () => ({ top: 1, bottom: 18 });
    expect(firstSequenceInView(scroller)).toBe(1);
    expect(readThroughHiddenItems(readThroughSequence(scroller), items, { activity: true, otherAgents: true })).toBe(1);
    expect(readThroughHiddenItems(2, items, { activity: true, otherAgents: true })).toBe(3);
    expect(document.querySelector(".thread-unread-line + [data-activity-run='1']")).not.toBeNull();
    render(items, { unreadFrom: 2 });
    expect(document.querySelector(".thread-unread-line + [data-sequence='2']")).not.toBeNull();
  });
});
