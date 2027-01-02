/** @vitest-environment jsdom */
// The task conversation's markup (#1665): the frame, its two headers, and
// each kind of transcript item.

import { describe, expect, it } from "vitest";
import { comment, event } from "./trackerWireFixture.js";
import { taskChatItems, taskChatTimeline } from "../src/core/taskChatModel.js";
import { taskChatCrumbHtml, taskChatFrameHtml, taskChatIdentityHtml, taskChatItemHtml } from "../src/core/taskChatRender.js";

const TASK = "task-A";
const agent = { kind: "agent", agent_id: "agent-1" };
const context = (over = {}) => ({
  deviceId: "dev-1", projectId: "p1", domId: "chat-1", projectName: "Build",
  agentLabels: { "agent-1": "Atlas" }, agentProviders: { "agent-1": "claude" }, identities: {},
  columns: [{ id: "ready", name: "Ready" }, { id: "in_progress", name: "In progress" }],
  openRuns: new Set(), dismissingAsks: new Set(), ...over,
});
const itemsOf = (timeline, options) => taskChatItems(
  taskChatTimeline({ task: { id: TASK, project_id: "p1" }, timeline }, { taskId: TASK, projectId: "p1" }).visible,
  { now: new Date("2026-08-21T18:00:00"), ...options },
);
const element = (html) => {
  const holder = document.createElement("template");
  holder.innerHTML = html;
  return holder.content.firstElementChild;
};
const drawn = (timeline, over, options) => itemsOf(timeline, options).map((item) => element(taskChatItemHtml(item, context(over))));
const moved = (id, at) => event({ id, task_id: TASK, at, actor: agent, kind: "moved", payload: { from: "ready", to: "in_progress" } });

describe("the frame", () => {
  const frame = () => {
    document.body.innerHTML = `<div class="task-chat">${taskChatFrameHtml({ inputId: "reply-1" })}</div>`;
    return document.body.firstElementChild;
  };

  it("has a back press, a breadcrumb, a slot for the shell and no separate open icon", () => {
    const root = frame();
    expect(root.querySelector(".task-chat-open")).toBeNull();

    expect(root.querySelector("[data-task-chat-back]").type).toBe("button");
    expect(root.querySelector("[data-task-chat-crumb]")).not.toBeNull();
    expect(root.querySelector("[data-task-chat-header-slot]")).not.toBeNull();
  });

  it("anchors a reply box after the transcript, with no model or settings controls", () => {
    const root = frame();
    const form = root.querySelector("form[data-task-composer]");

    expect(root.lastElementChild).toBe(form);
    const alerts = form.previousElementSibling;
    expect(alerts.matches("[data-alert-panel]")).toBe(true);
    expect(alerts.previousElementSibling.matches("[data-task-chat-scroll]")).toBe(true);
    expect(alerts.previousElementSibling.previousElementSibling.matches("[data-task-chat-panels]")).toBe(true);
    expect(form.querySelector("textarea").placeholder).toBe("Reply to task…");
    expect(form.querySelector("textarea").id).toBe("reply-1");
    expect(form.querySelector("[data-task-chat-mention]").getAttribute("aria-label")).toBe("Mention someone");
    expect(form.querySelector("button[type=submit]").getAttribute("aria-label")).toBe("Send reply");
    expect(form.querySelector("[data-task-chat-send] .lucide-send")).not.toBeNull();
    expect(form.querySelector(".composer-model, .composer-reasoning, select")).toBeNull();
  });

  it("keeps a press for earlier messages above the transcript, hidden until there are any", () => {
    const earlier = frame().querySelector("[data-task-chat-earlier]");

    expect(earlier.type).toBe("button");
    expect(earlier.hidden).toBe(true);
    expect(earlier.textContent).toBe("Show earlier messages");
    expect(earlier.nextElementSibling.matches("[data-task-chat-transcript]")).toBe(true);
  });
});

describe("the identity line", () => {
  it("names the assigned agent with its harness icon, then the branch", () => {
    const line = element(`<p>${taskChatIdentityHtml({ assignee: agent, links: { branches: ["build/mint-task"] } }, context())}</p>`);

    expect(line.querySelector(".task-chat-identity-agent").textContent.trim()).toBe("Atlas");
    expect(line.querySelector(".task-chat-identity-agent .task-avatar.is-harness")).not.toBeNull();
    expect(line.querySelector(".task-chat-identity-branch > span:last-child").textContent).toBe("build/mint-task");
    expect(line.querySelector(".task-chat-identity-branch .task-chat-identity-dot").textContent).toBe("·");
  });

  const words = (task, over) => element(`<p>${taskChatIdentityHtml(task, context(over))}</p>`);
  const parts = (line) => [...line.children].map((part) => (
    part.matches(".task-chat-identity-agent") ? part.lastElementChild : part).textContent.trim());

  it("puts the board status first, then the assignee, then the branch", () => {
    const line = words({ status: "in_progress", state: "open", assignee: agent, links: { branches: ["build/mint-task"] } });

    expect(line.firstElementChild.matches(".task-status")).toBe(true);
    expect(parts(line)).toEqual(["In progress", "Atlas", expect.stringContaining("build/mint-task")]);
  });

  it("says a task nobody holds is unassigned", () => {
    const line = words({ status: "ready", state: "open", assignee: null, links: { branches: [] } });
    expect(parts(line)).toEqual(["Ready", "Unassigned"]);
    const branch = words({ status: "ready", state: "open", assignee: null, links: { branches: ["fix/x"] } });
    expect(parts(branch)).toEqual(["Ready", "Unassigned", expect.stringContaining("fix/x")]);
  });

  it.each([
    ["a custom column by its name", { status: "qa_hold", state: "open" }, "QA hold"],
    ["a column the project dropped by its slug", { status: "old_lane", state: "open" }, "old_lane"],
    ["Done", { status: "done", state: "open" }, "Done"],
    ["Closed over the column it was in", { status: "ready", state: "closed" }, "Closed"],
  ])("names %s", (_name, task, status) => {
    const line = words({ ...task, assignee: { kind: "user" }, links: {} }, {
      columns: [{ id: "ready", name: "Ready" }, { id: "qa_hold", name: "QA hold" }, { id: "done", name: "Done" }],
    });
    expect(parts(line)).toEqual([status, "You"]);
  });

  it("leaves the assignee out of an opening preview, which does not carry one", () => {
    expect(parts(words({ title: "Opening", number: 4, status: "ready", state: "open" }))).toEqual(["Ready"]);
  });
});

describe("a message", () => {
  it("uses the same short times as agent chat and keeps the full time available", () => {
    const [day, first] = drawn([
      comment({ id: "tc-1", task_id: TASK, author: agent, created_at: "2026-08-21T10:12:00", body: "New reply" }),
    ], { now: new Date("2026-08-21T10:20:00") });
    expect(day.dataset.chatDay).toBe("2026-08-21");
    const clock = first.querySelector("time[data-chat-clock]");
    expect(clock.textContent).toBe("8m");
    expect(clock.title).toContain("10:12");
  });

  it("gives every comment its own card with avatar, author and clock", () => {
    const [, first, second] = drawn([
      comment({ id: "tc-1", task_id: TASK, author: agent, created_at: "2026-08-21T10:12:00", body: "First **point**" }),
      comment({ id: "tc-2", task_id: TASK, author: agent, created_at: "2026-08-21T10:13:00", body: "Second" }),
    ]);

    expect(first.querySelector(".task-comment-card > .task-entry-head .task-avatar")).not.toBeNull();
    expect(first.querySelector("strong.task-actor-name").textContent).toBe("Atlas");
    expect(first.querySelector("time[data-chat-clock]").textContent).toBe("10:12 AM");
    expect(first.querySelector(".task-chat-body strong").textContent).toBe("point");
    expect(first.dataset.taskChatRows).toBe("tc-1");
    expect(second.querySelector(".task-comment-card > .task-entry-head strong").textContent).toBe("Atlas");
    expect(second.querySelector("time[data-chat-clock]").textContent).toBe("10:13 AM");
    expect(second.querySelector(".task-chat-body").textContent.trim()).toBe("Second");
  });

  it("marks user comments and continuations apart from agent comments and task events", () => {
    const user = { kind: "user" };
    const [, first, second, reply, activity] = drawn([
      comment({ id: "tc-1", task_id: TASK, author: user, created_at: "2026-08-21T10:12:00", body: "First" }),
      comment({ id: "tc-2", task_id: TASK, author: user, created_at: "2026-08-21T10:13:00", body: "Second" }),
      comment({ id: "tc-3", task_id: TASK, author: agent, created_at: "2026-08-21T10:14:00", body: "Reply" }),
      event({ id: "te-1", task_id: TASK, actor: user, at: "2026-08-21T10:15:00", kind: "moved" }),
    ]);
    expect(first.querySelector(".task-entry-head .chat-avatar.is-user svg.lucide-user")).not.toBeNull();
    expect(second.querySelector(".task-entry-head .chat-avatar.is-user")).not.toBeNull();
    expect(first.querySelector(".task-comment-card.task-chat-user-body .task-chat-body").textContent.trim()).toBe("First");
    expect(second.querySelector(".task-comment-card.task-chat-user-body .task-chat-body").textContent.trim()).toBe("Second");
    for (const row of [reply, activity]) {
      expect(row.querySelector(".chat-avatar.is-user, .task-chat-user-body")).toBeNull();
    }
  });

  it("escapes what an author wrote", () => {
    const [, message] = drawn([comment({ id: "tc-1", task_id: TASK, body: "<img src=x onerror=alert(1)>" })]);
    expect(message.querySelector("img")).toBeNull();
  });

  it("frames a pending question and offers to dismiss it", () => {
    const ask = comment({ id: "tc-1", task_id: TASK, author: agent, body: "Ship it?", ask_pending: true });
    const [, question] = drawn([ask]);
    const [, dismissing] = drawn([ask], { dismissingAsks: new Set(["tc-1"]) });

    expect(question.querySelector(".task-comment-card .task-chat-question-label").textContent).toBe("Question for you");
    expect(question.querySelector(".task-chat-question .task-chat-body").textContent.trim()).toBe("Ship it?");
    expect(question.querySelector("[data-task-chat-dismiss]").dataset.taskChatDismiss).toBe("tc-1");
    expect(dismissing.querySelector("[data-task-chat-dismiss]").disabled).toBe(true);
  });
});

describe("an action run", () => {
  const run = [moved("te-1", "2026-08-21T10:00:00"), moved("te-2", "2026-08-21T10:01:42")];

  it("is one collapsed disclosure that stands for every action in it", () => {
    const [, actions] = drawn(run);
    const press = actions.querySelector("button[data-task-chat-run]");
    const region = actions.querySelector(`#${press.getAttribute("aria-controls")}`);

    expect(press.getAttribute("aria-expanded")).toBe("false");
    expect(press.querySelector(".task-chat-run-label").textContent).toBe("2 actions · 1m 42s");
    expect(actions.dataset.taskChatRows).toBe("te-1 te-2");
    expect(region.hasAttribute("inert")).toBe(true);
    expect([...region.querySelectorAll("li")].map((line) => line.querySelector(".task-chat-run-text").textContent))
      .toEqual(["moved this from Ready to In progress", "moved this from Ready to In progress"]);
  });

  it("opens in place when its run is open", () => {
    const [, actions] = drawn(run, { openRuns: new Set(["run:te-1"]) });
    const press = actions.querySelector("button[data-task-chat-run]");

    expect(actions.classList.contains("is-open")).toBe(true);
    expect(press.getAttribute("aria-expanded")).toBe("true");
    expect(actions.querySelector(".task-chat-run-clip").hasAttribute("inert")).toBe(false);
  });
});

describe("the lines between", () => {
  it("draws a day label, an Unread separator and a person's event as quiet lines", () => {
    const [day, unread, line] = drawn(
      [event({ id: "te-01B", task_id: TASK, at: "2026-08-21T10:00:00", kind: "closed" })], {}, { boundary: "01B" });

    expect(day.getAttribute("role")).toBe("separator");
    expect(day.textContent.trim()).toBe("Today");
    expect(unread.matches("[data-task-chat-unread][role=separator]")).toBe(true);
    expect(unread.textContent.trim()).toBe("Unread");
    expect(line.classList.contains("task-chat-event")).toBe(true);
    expect(line.textContent).toContain("You");
    expect(line.dataset.taskChatRows).toBe("te-01B");
  });

  it("draws nearby subtask additions as one line that links each and stands for all", () => {
    const added = (number, at) => event({ id: `te-0${number}`, task_id: TASK, at, actor: { kind: "build" },
      kind: "subtask_added", payload: { task_id: `task-${number}`, number, later: false } });
    const pair = [added(1, "2026-08-21T10:00:00"), added(2, "2026-08-21T10:01:00")];
    const [, line, ...rest] = drawn(pair);
    expect(rest).toEqual([]);
    expect(line.querySelector(".task-chat-event-text").textContent.trim()).toBe("#1 and #2 added as subtasks");
    expect([...line.querySelectorAll("a")].map((link) => link.getAttribute("href")))
      .toEqual(["#/device/dev-1/project/p1/tasks/task-1", "#/device/dev-1/project/p1/tasks/task-2"]);
    expect([...line.querySelectorAll("time")].map((time) => time.getAttribute("datetime"))).toEqual(["2026-08-21T10:01:00"]);
    expect(line.dataset.taskChatRows).toBe("te-01 te-02");

    const divided = drawn(pair, {}, { boundary: "02" });
    expect(divided.map((item) => item.className)).toEqual(
      ["task-chat-day", "task-chat-item task-chat-event", "task-chat-unread", "task-chat-item task-chat-event"]);
  });
});

describe("the task chat's crumb", () => {
  const crumb = (context) => {
    const root = document.createElement("div");
    root.innerHTML = taskChatCrumbHtml({ number: 42 }, { ...context, taskId: TASK });
    return root;
  };

  it("follows the project name with the device it is on, as the chat bar does", () => {
    const root = crumb({ projectId: "p1", deviceId: "dev-2", projectName: "Build <UI>", deviceName: "Studio <Mac>" });
    const project = root.querySelector("a.chat-head-project[data-chat-head-link]");
    expect(project.getAttribute("href")).toBe("#/device/dev-2/project/p1");
    expect(project.getAttribute("aria-label")).toBe("Go to project Build <UI>");
    expect(project.title).toBe("Go to project Build <UI>");
    expect(project.textContent).toBe("Build <UI>");
    expect(project.querySelector("svg")).toBeNull();
    const chip = root.querySelector(".chat-head-device");
    expect(project.nextElementSibling).toBe(chip);
    expect(chip.textContent).toBe("Studio <Mac>");
    expect(chip.title).toBe("Device: Studio <Mac>");
    const number = root.querySelector("a.task-chat-crumb-number");
    expect(number.textContent).toBe("#42");
    expect(number.getAttribute("href")).toBe("#/device/dev-2/project/p1/tasks/task-A");
    expect(number.getAttribute("aria-label")).toBe("Open #42 in project");
    expect(number.title).toBe("Open #42 in project");
  });

  it("has no chip for a device with no known name, or before the project is known", () => {
    const root = crumb({ projectId: "p1", projectName: "Build", deviceName: "" });
    expect(root.querySelector("a").getAttribute("href")).toBe("#/project/p1");
    expect(root.querySelector(".chat-head-device")).toBeNull();
    expect(crumb({ deviceName: "Studio" }).querySelector(".chat-head-project, .chat-head-device")).toBeNull();
  });
});
