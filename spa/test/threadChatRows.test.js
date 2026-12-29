// @vitest-environment jsdom
// Who said it, and when (#1664).
//
// The transcript runs down one column. A message names its speaker with a
// face, a name and a time; a speaker who goes straight on is not named twice;
// a new day is ruled off; and the line above what the reader has not read says
// "Unread". These are the rows that say all of that.

import { describe, expect, it, vi } from "vitest";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { writeAlerts } from "../src/core/alertCache.js";
import { chatDayKey } from "../src/core/chatPresentation.js";
import { refreshThreadTimes, threadHtml, timelineEntries } from "../src/core/thread.js";

const MINUTE = 60_000;
const NOON = Date.UTC(2026, 6, 24, 12, 0);
const at = (minutes) => new Date(NOON + minutes * MINUTE).toISOString();
const DAY = chatDayKey(at(0));

const said = (sequence, role, minutes, extra = {}) => ({
  type: "message",
  data: { sequence, role, body: `message ${sequence}`, created_at: at(minutes), ...extra },
});
const tool = (sequence, minutes) => ({
  type: "event",
  data: { sequence, event: "tool_use", summary: "Read a file", created_at: at(minutes) },
});

const NOW = NOON + 30 * MINUTE;

const paint = (items, options = {}) => {
  document.body.innerHTML = threadHtml({ id: "thread-1", items }, { agentLabel: "Claude", now: NOW, ...options });
  return [...document.querySelectorAll(".thread-message")];
};

const keysOf = (items, options = {}) =>
  timelineEntries(items, "Claude", "thread-1", [], { now: NOW, ...options }).entries.map((entry) => entry.key);

describe("a message's head", () => {
  it("names the reader and the agent, each with a face and a time", () => {
    const [mine, theirs] = paint([said(1, "user", 0), said(2, "agent", 22)]);

    expect(mine.querySelector(".chat-author").textContent).toBe("You");
    expect(mine.querySelector(".chat-avatar.is-user[aria-hidden=true] svg.lucide-user")).not.toBeNull();
    expect(mine.querySelector("time[data-chat-clock]").dateTime).toBe(at(0));
    // Told nothing else, the agent goes by what its harness is called.
    expect(theirs.querySelector(".chat-author").textContent).toBe("Claude Code TUI");
    expect(theirs.querySelector(".chat-avatar").textContent).toBe("C");
    expect(theirs.querySelector("time[data-chat-clock]").textContent).toBe("8m");
  });

  it("draws the people it is told about: the reader’s person glyph, the agent’s harness", () => {
    const [mine, theirs] = paint([said(1, "user", 0), said(2, "agent", 22)], {
      speakers: { user: { name: "You", initial: "zech" }, agent: { name: "Reviewer", provider: "claude" } },
    });

    expect(mine.querySelector(".chat-avatar.is-user svg.lucide-user")).not.toBeNull();
    expect(theirs.querySelector(".chat-author").textContent).toBe("Reviewer");
    expect(theirs.querySelector('.chat-avatar.is-harness [data-harness-icon="claude"]')).not.toBeNull();
  });

  it("keeps the avatar and speaker together above the words", () => {
    const [mine] = paint([said(1, "user", 0)]);

    expect([...mine.children].map((child) => child.className)).toEqual(["thread-speaker", "thread-comment-card"]);
    expect([...mine.firstElementChild.children].map((child) => child.className)).toEqual([
      "thread-avatar chat-avatar is-user",
      "chat-msg-head",
    ]);
    expect(mine.classList.contains("chat-msg")).toBe(true);
  });

  it("leaves the foot to the delivery report, and gives the agent's message none", () => {
    const [mine, theirs] = paint([said(1, "user", 0, { delivery_status: "sent" }), said(2, "agent", 22)]);

    expect([...mine.querySelector(".thread-message-footer").children].map((node) => node.className))
      .toEqual(["thread-status delivery-status sent"]);
    expect(theirs.querySelector(".thread-message-footer")).toBeNull();
  });

  it("escapes a name it was handed", () => {
    const [, theirs] = paint([said(1, "user", 0), said(2, "agent", 22)], {
      speakers: { agent: { name: "<img src=x onerror=alert(1)>" } },
    });

    expect(theirs.querySelector(".chat-author").textContent).toBe("<img src=x onerror=alert(1)>");
    expect(theirs.querySelector(".chat-author img")).toBeNull();
  });

  it("keeps time with the clock without the row being drawn again", () => {
    const [, theirs] = paint([said(1, "user", 0), said(2, "agent", 22)]);
    const time = theirs.querySelector("time[data-chat-clock]");
    const text = time.firstChild;

    refreshThreadTimes(document.body, NOON + 45 * MINUTE);

    expect(time.textContent).toBe("23m");
    expect(time.firstChild).toBe(text);
  });
});

it("draws an answer between messages without creating a new message, user tick or unread boundary", () => {
  const alert = alertOf({ id: "blue", created_at: at(0), state: "answered",
    resolution: { by: { kind: "user" }, at: at(2), text: "Blue" } });
  const items = [said(1, "agent", 0, { alert }), said(2, "user", 1), said(3, "user", 2, { answers_options_of: "message-1" }),
    said(4, "user", 3), said(5, "agent", 4)];
  const options = { place: { deviceId: "answers", agentId: "agent-1", entityId: "run-1" }, unreadFrom: 5 };
  const built = timelineEntries(items, "Claude", "thread-1", [], options);
  expect(built.entries.map(entry => entry.key)).toEqual([`date:${DAY}`, "1", "2", "answer-blue", "4", "unread", "5"]);
  expect(built.itemCount).toBe(4);
  expect(built.userTicks.map(tick => tick.key)).toEqual(["2", "4"]);
  expect(paint(items, options)[2].classList.contains("thread-continues")).toBe(false);
  expect(keysOf(items, { ...options, slice: { size: 2 } })).not.toContain("answer-blue");
});

it("leaves earlier answers behind when an agent starts a fresh conversation with reused message numbers", async () => {
  const place = { deviceId: "reset", agentId: "agent-1", entityId: "run-1" };
  const alert = alertOf({ id: "earlier", created_at: at(0), state: "answered",
    resolution: { by: { kind: "user" }, at: at(2), text: "Blue" } });
  await cacheAlertSupport(place.deviceId);
  await writeAlerts(place.deviceId, [alert]);
  await vi.waitFor(() => expect(keysOf([said(1, "agent", 0)], { place })).toContain("answer-earlier"));
  expect(keysOf([said(1, "agent", 10)], { place })).not.toContain("answer-earlier");
});

describe("answers to this agent's task asks", () => {
  const place = { deviceId: "task-answers", projectId: "proj-1", agentId: "agent-1" };
  const source = { kind: "task", task_id: "task-7", number: 7, comment_id: "tc-7" };
  const question = "Which **region**?";
  const answer = { id: "regions", ...source, question, labels: ["Europe & Asia"], text: "<img>\n\nAnswer: yes", at: at(2) };
  const notice = {
    from_build: true, from_task: { task_id: source.task_id, number: 7, title: "Setup" },
    comment_sources: [{ task_id: source.task_id, comment_id: source.comment_id }],
    body: `Your ask on #7 Setup was answered by the user.\n\nAsk: ${question}\n\nAnswer: Deploy overseas.\n\n${answer.text}\n\nThis does not reopen it.`,
  };

  it("keeps the saved reply between activity runs with no alert cache or duplicate instructions", () => {
    const items = [tool(1, 1), said(2, "user", 3, { ...notice, task_ask_answer: answer }), tool(3, 4)];
    const built = timelineEntries(items, "Claude", "thread-1", [], { place });
    expect(built.userTicks).toEqual([]);
    expect(built.entries.slice(1)).toHaveLength(3);
    paint(items, { place });
    const row = document.querySelector('[data-alert-answer="regions"]');
    expect(row.querySelector(".chat-author").textContent).toBe("You answered");
    expect(row.querySelector("a.reply-quote").hash).toBe("#/device/task-answers/project/proj-1/tasks/task-7#comment-tc-7");
    expect(row.querySelector(".reply-excerpt").textContent).toBe("Which region?");
    expect(row.querySelector("time").dateTime).toBe(at(2));
    expect(row.querySelector(".alert-answer-option").textContent).toContain("Europe & Asia");
    expect(row.querySelector(".alert-answer-text").textContent).toBe(answer.text);
    expect(row.querySelector("img")).toBeNull();
    expect(document.body.textContent).not.toMatch(/answered on|Deploy overseas|reopen it/);
  });

  it("uses the cached resolution for an older notice only in the raiser's chat", async () => {
    const old = { ...place, deviceId: "old-answers" };
    const ask = alertOf({ id: answer.id, source, text: question, state: "answered",
      resolution: { at: at(2), by: { kind: "user" }, text: "Europe" } });
    await cacheAlertSupport(old.deviceId);
    await writeAlerts(old.deviceId, [ask]);
    const items = [said(1, "agent", 0), said(2, "user", 3, notice)];
    await vi.waitFor(() => {
      paint(items, { place: old });
      expect(document.querySelectorAll("[data-alert-answer]")).toHaveLength(1);
    });
    expect(document.body.textContent).not.toMatch(/answered on|Deploy overseas|reopen it/);
    paint(items, { place: { ...old, agentId: "other" } });
    expect(document.querySelector("[data-alert-answer]")).toBeNull();
    expect(document.body.textContent).toContain("You answered on #7");
  });

  it("leaves agent answers, dismissals and another agent's asks as activity", async () => {
    const other = { ...place, deviceId: "other-resolutions" };
    const agent = { kind: "agent", agent_id: "other" };
    const byUser = { at: at(2), by: { kind: "user" }, text: "Europe" };
    await cacheAlertSupport(other.deviceId);
    await writeAlerts(other.deviceId, [
      alertOf({ source, state: "answered", resolution: { ...byUser, by: agent } }),
      alertOf({ source, state: "cleared", resolution: byUser }),
      alertOf({ source, state: "answered", resolution: byUser, raised_by: agent }),
    ]);
    const items = [said(1, "agent", 0), said(2, "user", 3, { ...notice, body: notice.body.replace("the user", "Atlas") })];
    paint(items, { place: other });
    expect(document.querySelector("[data-alert-answer]")).toBeNull();
    expect(document.body.textContent).toContain("Atlas answered on #7");
  });
});

describe("a speaker going on", () => {
  const continues = (rows) => rows.map((row) => row.classList.contains("thread-continues"));

  it("is not named again inside ten minutes", () => {
    expect(continues(paint([said(1, "agent", 0), said(2, "agent", 3), said(3, "agent", 12)])))
      .toEqual([false, true, true]);
  });

  it("is named again after ten minutes, and after somebody else", () => {
    expect(continues(paint([said(1, "agent", 0), said(2, "agent", 10), said(3, "user", 11), said(4, "agent", 12)])))
      .toEqual([false, false, false, false]);
  });

  // What the agent did is part of the agent's turn: its words on either side
  // of a run of actions stand under the one head.
  it("goes on across what the agent did in between", () => {
    const rows = paint([said(1, "agent", 0), tool(2, 1), tool(3, 1), said(4, "agent", 2)]);

    expect(continues(rows)).toEqual([false, true]);
  });

  it("is still named again when the doing took ten minutes", () => {
    const rows = paint([said(1, "agent", 0), tool(2, 1), said(3, "agent", 10)]);

    expect(continues(rows)).toEqual([false, false]);
  });

  // The actions were the agent's, so the reader's words under them would read
  // as the agent's own if they wore no head.
  it("names the reader again under anything the agent did", () => {
    const rows = paint([said(1, "user", 0), tool(2, 1), said(3, "user", 2)]);

    expect(continues(rows)).toEqual([false, false]);
  });

  it("is named again under a line the agent's own doing wrote", () => {
    const rows = paint([
      said(1, "agent", 0),
      said(2, "agent", 1, { task_action: { kind: "comment", task: { id: "task-1", number: 7, title: "Seven" } } }),
      said(3, "agent", 2),
    ]);

    expect(continues(rows.filter((row) => row.matches(".chat-msg")))).toEqual([false, false]);
  });

  it("is named again when no time is recorded", () => {
    const rows = paint([
      { type: "message", data: { sequence: 1, role: "agent", body: "one" } },
      { type: "message", data: { sequence: 2, role: "agent", body: "two" } },
    ]);

    expect(continues(rows)).toEqual([false, false]);
  });

  it("goes on across a choice that draws no row of its own", () => {
    const rows = paint([
      said(1, "user", 0),
      said(2, "user", 1, { answers_options_of: "message-0" }),
      said(3, "user", 2),
    ]);

    expect(continues(rows)).toEqual([false, true]);
  });

  it("never goes on from a message another agent sent in", () => {
    const sender = { id: "agent-1", name: "Planner", owner: { kind: "project", id: "p", name: "Build" } };
    const rows = paint([said(1, "user", 0, { from_agent: sender }), said(2, "user", 1)]);

    expect(continues(rows)).toEqual([false, false]);
  });
});

describe("a message another agent sent in", () => {
  const sender = { id: "agent-1", name: "Planner", owner: { kind: "project", id: "p", name: "Build" } };

  it("wears a face of its sender's, and the time beside where it came from", () => {
    const [arrival] = paint([said(1, "user", 22, { from_agent: sender })]);

    expect(arrival.classList.contains("from-agent")).toBe(true);
    expect(arrival.querySelector(".chat-avatar").textContent).toBe("P");
    expect(arrival.querySelector(".thread-from time[data-chat-clock]").textContent).toBe("8m");
    expect(arrival.querySelector(".thread-message-footer")).toBeNull();
    expect(arrival.querySelector(".thread-status")).toBeNull();
  });
});

describe("the line between two days", () => {
  it("is ruled above the first thing of each day", () => {
    const tomorrow = 26 * 60;
    const items = [said(1, "user", 0), said(2, "agent", 1), said(3, "agent", tomorrow)];

    expect(keysOf(items)).toEqual([`date:${DAY}`, "1", "2", `date:${chatDayKey(at(tomorrow))}`, "3"]);
  });

  it("says Today, Yesterday, then the date", () => {
    paint([said(1, "user", -26 * 60), said(2, "agent", 0)], { now: NOW });

    const lines = [...document.querySelectorAll(".thread-date-line")];
    expect(lines.map((line) => line.textContent)).toEqual(["Yesterday", "Today"]);
    expect(lines.every((line) => line.getAttribute("role") === "separator")).toBe(true);
  });

  it("is ruled above a run of activity that opens a day", () => {
    const keys = keysOf([tool(1, 0), tool(2, 1), said(3, "agent", 2)]);

    expect(keys).toEqual([`date:${DAY}`, "1", "3"]);
  });

  it("rules nothing through a conversation that records no times", () => {
    const items = [
      { type: "message", data: { sequence: 2, role: "agent", body: "one" } },
      { type: "message", data: { sequence: 4, role: "agent", body: "two" } },
    ];

    expect(keysOf(items)).toEqual(["2", "4"]);
  });

  it("stands above the unread line, which stays against the message it marks", () => {
    const tomorrow = 26 * 60;
    const items = [said(1, "user", 0), said(2, "agent", tomorrow)];

    expect(keysOf(items, { unreadFrom: 2 }))
      .toEqual([`date:${DAY}`, "1", `date:${chatDayKey(at(tomorrow))}`, "unread", "2"]);
  });

  it("counts for nothing in the conversation's own count", () => {
    const built = timelineEntries([said(1, "user", 0), said(2, "agent", 1)], "Claude", "thread-1", [], { now: NOW });

    expect(built.itemCount).toBe(2);
  });
});

describe("the unread line", () => {
  it("says Unread", () => {
    paint([said(1, "user", 0), said(2, "agent", 1)], { unreadFrom: 2 });

    const line = document.querySelector(".thread-unread-line");
    expect(line.textContent).toBe("Unread");
    expect(line.getAttribute("role")).toBe("separator");
    expect(line.nextElementSibling.dataset.sequence).toBe("2");
  });

  it("starts the speaker's name again below it", () => {
    const rows = paint([said(1, "agent", 0), said(2, "agent", 1), said(3, "agent", 2)], { unreadFrom: 2 });

    const line = document.querySelector(".thread-unread-line");
    expect(line.previousElementSibling.dataset.sequence).toBe("1");
    expect(rows.map((row) => row.classList.contains("thread-continues"))).toEqual([false, false, true]);
  });

  it("starts the name again when what is unread opens with the agent's doing", () => {
    const rows = paint([said(1, "agent", 0), tool(2, 1), said(3, "agent", 2)], { unreadFrom: 2 });

    expect(rows.map((row) => row.classList.contains("thread-continues"))).toEqual([false, false]);
  });
});

describe("replies in a conversation", () => {
  const original = said(1, "agent", 0, { id: "message-1", body: "How about **Friday**?" });
  const reply_to = { message_id: "message-1", sequence: 1, author: "Ada", excerpt: "How about **Friday**?" };
  const answer = said(2, "user", 2, { id: "message-2", body: "Yes", reply_to });

  it("offers Reply beside Copy and on my own messages only with bridge support", () => {
    paint([original, answer]);
    expect(document.querySelector(".message-reply")).toBeNull();
    const [first, last] = paint([original, answer], { canReply: true });
    expect(first.querySelector(".message-copy + .message-reply")?.dataset.replyTo).toBe("message-1");
    expect(last.querySelector(".message-reply")?.dataset.replyTo).toBe("message-2");
    expect(last.querySelector(".reply-quote").textContent).toBe("↩ Ada: How about Friday?");
    expect(last.querySelector(".reply-quote").dataset.quoteJump).toBe("1");
  });

  it("keeps the excerpt but drops the jump when the original is gone", () => {
    const [row] = paint([answer]);
    expect(row.querySelector(".reply-quote").textContent).toContain("How about Friday?");
    expect(row.querySelector("[data-quote-jump]")).toBeNull();
    const dismissed = { ...original, data: { ...original.data, delivery_status: "dismissed" } };
    const [hidden] = paint([dismissed, answer]);
    expect(hidden.querySelector("[data-quote-jump]")).toBeNull();
    const [paged] = paint([answer], { olderOnBridge: true });
    expect(paged.querySelector("[data-quote-jump]").dataset.quoteJump).toBe("1");
  });
});
