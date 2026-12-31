// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { alertOf, cacheAlertSupport } from "./alertsFixture.js";
import { writeAlerts } from "../src/core/alertCache.js";
import { heldAlert } from "../src/core/alertStore.js";
import { timelineRows } from "../src/core/trackerTimeline.js";
import { timelineHtml } from "../src/core/trackerTaskRender.js";
import { notifyError } from "../src/core/notify.js";
import { createTaskReplyNavigation } from "../src/core/taskCommentReplies.js";
import { patchElement } from "../src/core/domPatch.js";

vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));

const parent = { type: "comment", id: "tc-parent", author: { kind: "agent", agent_id: "agent-one" },
  body: "# **Check** [the patch](https://example.com) with `care`.\n" + "More detail. ".repeat(20),
  created_at: "2026-10-07T10:00:00Z" };
const reply = { type: "comment", id: "tc-reply", author: { kind: "user" },
  body: "I checked it.", reply_to: parent.id, created_at: "2026-10-07T10:10:00Z" };
const between = { ...reply, id: "tc-other", reply_to: null, body: "An intervening comment." };
const context = { deviceId: "device", projectId: "project", identities: {
  "agent-one": { name: 'Ada <&"', provider: "codex", available: true, workspace_id: "ws" },
} };
const render = (timeline, reading = context) => {
  const host = document.createElement("div");
  host.innerHTML = timelineHtml(timelineRows(timeline), reading);
  return host;
};

describe("task comment reply quotes", () => {
  it("quotes a secret-only comment and copies just its public summary", () => {
    const ref = { secret_id: "sec_old", name: "<b>TEST</b>", scope: "project", ttl_seconds: null, expires_at: null };
    const timeline = [{ ...parent, body: "", secrets: [ref] }, between, { ...reply, body: "", secrets: [ref] }];
    const host = render(timeline);
    const quote = host.querySelector(".reply-excerpt");
    expect(quote.textContent).toContain(ref.name);
    expect(quote.querySelector("b")).toBeNull();
    const copy = host.querySelector("#comment-tc-parent .message-copy").dataset.copyText;
    expect(copy).toContain(ref.name);
    expect(copy).not.toContain(ref.secret_id);
    expect(host.querySelector("#comment-tc-reply .secret-chip-icon svg")).not.toBeNull();
    expect(host.querySelector("#comment-tc-reply .message-copy")).toBeNull();
    const hidden = render(timeline, { ...context, taskSecrets: { hidden: true } });
    expect(hidden.querySelector(".reply-excerpt").textContent).not.toContain(ref.name);
    expect(hidden.querySelector(".message-copy")).toBeNull();
  });

  it("omits only the task page quote directly below its source", () => {
    const direct = render([parent, reply]);
    expect(direct.querySelector(".reply-quote")).toBeNull();
    expect(direct.querySelector(".task-comment-indented")).not.toBeNull();
    expect(render([parent, between, reply]).querySelector("[data-quote-jump]")).not.toBeNull();
  });

  it("offers a deliberate seek for an unloaded parent in a paged timeline", () => {
    const quote = render([reply], { ...context, canSeekComment: true }).querySelector(".reply-quote");
    expect(quote.tagName).toBe("BUTTON");
    expect(quote.dataset.quoteJump).toBe(parent.id);
    expect(quote.textContent).toContain("Reply to an earlier comment");
  });

  it("does not present a loaded reply count as the total for partial history", () => {
    const host = render([parent, reply], { ...context, partialTimeline: true });
    expect(host.querySelector('[data-comment-id="tc-parent"] .task-comment-replies').textContent).toBe("Show reply");
  });

  it("quotes the parent's name and bounded plain excerpt in one named control", () => {
    const host = render([parent, between, reply]);
    const quote = host.querySelector('[data-comment-id="tc-reply"] .reply-quote');
    expect(quote).not.toBeNull();
    expect(quote.tagName).toBe("BUTTON");
    expect(quote.getAttribute("aria-label")).toBe('Go to the comment by Ada <&"');
    expect(quote.dataset.quoteJump).toBe(parent.id);
    const excerpt = quote.querySelector(".reply-excerpt").textContent;
    expect(excerpt).toMatch(/^Check the patch with care\. More detail\./);
    expect(excerpt.length).toBeLessThanOrEqual(120);
    expect(excerpt).toMatch(/…$/);
    expect(excerpt).not.toMatch(/[\n*`#]/);
    expect(quote.querySelectorAll("a, button, input")).toHaveLength(0);
    expect(quote.textContent).not.toContain(parent.id);
    expect(quote.querySelector("script")).toBeNull();
  });

  it("shows an unavailable parent as text without exposing its id or offering a jump", () => {
    const quote = render([reply]).querySelector(".reply-quote");
    expect(quote).not.toBeNull();
    expect(quote.textContent).toBe("↩ Reply to a comment");
    expect(quote.matches("button, a, [role=button]")).toBe(false);
    expect(quote.hasAttribute("data-quote-jump")).toBe(false);
  });

  it("keeps a stored excerpt legible when the parent is no longer available", () => {
    const sent = { ...reply, reply_quote: { author: "Ada", excerpt: "**Check** the patch" } };
    const quote = render([sent]).querySelector(".reply-quote");
    expect(quote.textContent).toBe("↩ Ada: Check the patch");
    expect(quote.tagName).toBe("DIV");
    expect(render([sent], { ...context, canSeekComment: true }).querySelector("[data-quote-jump]").dataset.quoteJump).toBe(parent.id);
  });

  it("counts direct replies and points to the first one in timeline order", () => {
    const nested = { ...reply, id: "tc-nested", reply_to: reply.id };
    const second = { ...reply, id: "tc-second" };
    const host = render([parent, reply, nested, second]);
    const count = host.querySelector('[data-comment-id="tc-parent"] .task-comment-replies');
    expect(count).not.toBeNull();
    expect(count.textContent).toBe("2 replies");
    expect(count.dataset.commentJump).toBe(reply.id);
    expect(host.querySelector('[data-comment-id="tc-reply"] .task-comment-replies').textContent).toBe("1 reply");
  });

  it("refreshes a quote from the current cached rows without adding a context line", () => {
    const next = render([{ ...parent, body: "Updated plain body", author_context: { tokens: 200000 } }, between, reply], {
      ...context, identities: { "agent-one": { ...context.identities["agent-one"], name: "Updated author" } },
    }).querySelector('[data-comment-id="tc-reply"] .reply-quote');
    expect(next).not.toBeNull();
    expect(next.textContent).toContain("Updated author");
    expect(next.querySelector(".reply-excerpt").textContent).toBe("Updated plain body");
    expect(next.textContent).not.toContain("200000");
  });
});

it("places answers in the loaded history and adds an older answer with its anchored comment", async () => {
  const page = { ...context, deviceId: "answer-pages", taskId: "task", timelineMore: true };
  const answered = (id, commentId, at) => alertOf({
    id, state: "answered", source: { kind: "task", task_id: page.taskId, comment_id: commentId },
    resolution: { at, by: parent.author, text: "Yes" },
  });
  const older = answered("older", parent.id, "2026-10-07T10:01:00Z");
  const current = answered("current", "tc-elsewhere", "2026-10-07T10:20:00Z");
  await cacheAlertSupport(page.deviceId);
  await writeAlerts(page.deviceId, [older, current]);
  await vi.waitFor(() => expect(heldAlert(page.deviceId, current.id)).not.toBeNull());
  const latest = render([reply], page);
  expect(latest.querySelector('[data-alert-answer="older"]')).toBeNull();
  expect(latest.querySelector('[data-alert-answer="current"] [data-quote-jump]').dataset.quoteJump).toBe("tc-elsewhere");

  const anchored = render([reply], { ...page, anchorRows: timelineRows([{ ...parent, alert: older }]) });
  const answer = anchored.querySelector('[data-alert-answer="older"]');
  expect(answer.textContent).toContain('Ada <&" answered');
  expect(answer.nextElementSibling.hasAttribute("data-task-history-gap")).toBe(true);
  expect(anchored.querySelectorAll("[data-alert-answer]")).toHaveLength(2);
});

describe("deliberate reply navigation", () => {
  it("seeks an unloaded reply target only after activation and fences disposal", async () => {
    const host = render([reply], { ...context, canSeekComment: true });
    host.scrollTo = vi.fn();
    let release;
    const reveal = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const navigation = createTaskReplyNavigation(host, { reveal });
    navigation.wire();
    expect(reveal).not.toHaveBeenCalled();
    host.querySelector("button[data-quote-jump]").click();
    expect(reveal).toHaveBeenCalledWith(parent.id);
    host.prepend(render([parent]).firstElementChild.firstElementChild);
    navigation.dispose();
    release(true);
    await Promise.resolve();
    expect(host.scrollTo).not.toHaveBeenCalled();
  });

  it("leaves alert answer jumps with the alert navigation handler", () => {
    const host = render([parent, between, reply]);
    const button = host.querySelector("button[data-quote-jump]");
    button.parentElement.dataset.alertAnswer = "";
    const navigation = createTaskReplyNavigation(host);
    navigation.wire();
    expect(button.onclick).toBeNull();
    navigation.dispose();
  });

  it("scrolls once on activation, keeps the arrival mark through a paint, then removes it", () => {
    vi.useFakeTimers();
    const host = render([parent, between, reply]);
    host.scrollTo = vi.fn();
    const navigation = createTaskReplyNavigation(host);
    try {
      navigation.wire();
      expect(host.scrollTo).not.toHaveBeenCalled();
      host.querySelector('[data-comment-id="tc-reply"] button[data-quote-jump]').click();
      expect(host.scrollTo).toHaveBeenCalledTimes(1);
      const row = host.querySelector('[data-comment-id="tc-parent"]');
      expect(row.classList.contains("task-comment-target")).toBe(true);
      const next = render([{ ...parent, body: "Updated while highlighted" }, reply]);
      patchElement(row, next.querySelector('[data-comment-id="tc-parent"]'));
      navigation.wire();
      expect(host.scrollTo).toHaveBeenCalledTimes(1);
      expect(row.classList.contains("task-comment-target")).toBe(true);
      vi.advanceTimersByTime(2000);
      expect(row.classList.contains("task-comment-target")).toBe(false);
    } finally {
      navigation.dispose();
      vi.useRealTimers();
    }
  });

  it("jumps from the reply count to the first reply and unwires on disposal", () => {
    const host = render([parent, between, reply]);
    host.scrollTo = vi.fn();
    const navigation = createTaskReplyNavigation(host);
    navigation.wire();
    const count = host.querySelector("button.task-comment-replies");
    count.click();
    expect(host.querySelector('[data-comment-id="tc-reply"]').classList.contains("task-comment-target")).toBe(true);
    expect(host.scrollTo).toHaveBeenCalledTimes(1);
    navigation.dispose();
    count.click();
    expect(host.scrollTo).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".task-comment-target")).toBeNull();
  });

  it("goes to a comment by name, reading it first, and says how that ended", async () => {
    const host = render([reply]);
    host.scrollTo = vi.fn();
    const answers = { "tc-parent": true, "tc-gone": false, "tc-told": null };
    const reveal = vi.fn(async (id) => {
      if (id === "tc-parent") host.prepend(render([parent]).firstElementChild.firstElementChild);
      return answers[id];
    });
    const navigation = createTaskReplyNavigation(host, { reveal });
    await navigation.go("tc-reply");
    expect(reveal).not.toHaveBeenCalled();
    await navigation.go("tc-parent");
    expect(host.querySelector('[data-comment-id="tc-parent"]').classList.contains("task-comment-target")).toBe(true);
    expect(host.scrollTo).toHaveBeenCalledTimes(2);
    expect(notifyError).not.toHaveBeenCalled();
    await navigation.go("tc-told");
    expect(notifyError).not.toHaveBeenCalled();
    await navigation.go("tc-gone");
    expect(notifyError).toHaveBeenCalledExactlyOnceWith("Could not find that comment", "");
    const late = navigation.go("tc-gone");
    navigation.dispose();
    await late;
    expect(notifyError).toHaveBeenCalledTimes(1);
  });
});
