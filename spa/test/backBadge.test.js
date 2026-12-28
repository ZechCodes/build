// @vitest-environment jsdom
// #303: the chat's Back control says how many conversations are waiting in Unread.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paintBackBadges, followBackBadges } from "../src/core/backBadge.js";
import { inboxBackHtml, projectsBackHtml } from "../src/core/hostedChatHead.js";
import { taskChatFrameHtml } from "../src/core/taskChatRender.js";
import { publishUnreadConversations } from "../src/core/inboxAttention.js";

let stop;
const back = () => document.querySelector("[data-chat-back]");
const icon = () => back().querySelector(".back-badge");
const shown = () => ({ digits: icon().dataset.digits, text: icon().textContent, label: back().getAttribute("aria-label") });

beforeEach(() => {
  publishUnreadConversations(0);
  document.body.innerHTML = `<div id="host">${inboxBackHtml("chat-back")}${projectsBackHtml("chat-back")}</div>`;
  stop = followBackBadges(document.querySelector("#host"));
});
afterEach(() => {
  stop();
  publishUnreadConversations(0);
});

describe("the Back badge", () => {
  it("is the plain chevron while nothing is unread", () => {
    expect(shown()).toEqual({ digits: "0", text: "", label: "Back to Inbox" });
    expect(icon().getAttribute("aria-hidden")).toBe("true");
  });

  it.each([
    [1, "1", "1", "Back to Inbox, 1 unread conversation"],
    [9, "1", "9", "Back to Inbox, 9 unread conversations"],
    [10, "2", "10", "Back to Inbox, 10 unread conversations"],
    [99, "2", "99", "Back to Inbox, 99 unread conversations"],
    [100, "2", "99", "Back to Inbox, 100 unread conversations"],
  ])("shows %i", (count, digits, text, label) => {
    publishUnreadConversations(count);
    expect(shown()).toEqual({ digits, text, label });
    expect(back().title).toBe(label);
  });

  it.each([
    [3, { asks: 3, updates: 0 }, "ask", "3", "3 unread conversations, 3 questions"],
    [1, { asks: 1, updates: 2 }, "ask", "1", "1 unread conversation, 1 question"],
    [125, { asks: 0, updates: 2 }, "update", "99", "125 unread conversations, 2 updates"],
  ])("shows only the number and names the alert on both Back buttons at %i", (count, alerts, kind, number, words) => {
    publishUnreadConversations(count, alerts);
    for (const button of [back(), document.querySelector("[data-projects-back]")]) {
      const badge = button.querySelector(".back-badge");
      expect(badge.textContent).toBe(number);
      expect(badge.dataset.digits).toBe(String(number.length));
      expect(badge.dataset.says).toBe(kind);
      expect(button.getAttribute("aria-label")).toBe(`Back to Inbox, ${words}`);
      expect(button.title).toBe(button.getAttribute("aria-label"));
    }
  });

  it("never shows an alert without a counted entry", () => {
    publishUnreadConversations(0, { asks: 1, updates: 0 });
    expect(shown()).toEqual({ digits: "0", text: "", label: "Back to Inbox" });
    expect(icon().dataset.says).toBe("");
  });

  it("builds a new task chat header with current attention for either return path", () => {
    publishUnreadConversations(4, { asks: 0, updates: 1 });
    document.querySelector("#host").innerHTML = taskChatFrameHtml({ hosted: true, inputId: "reply" });
    for (const selector of ["[data-task-chat-back]", "[data-projects-back]"]) {
      const button = document.querySelector(selector);
      expect(button.textContent).toBe("4");
      expect(button.title).toBe("Back to Inbox, 4 unread conversations, 1 update");
      expect(button.getAttribute("aria-label")).toBe(button.title);
    }
  });

  it("changes the standing buttons, both of them, and keeps focus", () => {
    const [button, bubble] = [back(), icon()];
    button.focus();
    publishUnreadConversations(4);
    publishUnreadConversations(5);
    expect(back()).toBe(button);
    expect(icon()).toBe(bubble);
    expect(document.activeElement).toBe(button);
    expect(document.querySelector("[data-projects-back] .back-badge").textContent).toBe("5");
  });

  it("clears the live count when it turns back into the chevron", () => {
    publishUnreadConversations(12);
    publishUnreadConversations(0);
    expect(shown()).toEqual({ digits: "0", text: "", label: "Back to Inbox" });
    publishUnreadConversations(3);
    expect(shown().text).toBe("3");
  });

  it("is drawn with the current count when a header is built, and writes nothing it already says", () => {
    publishUnreadConversations(7);
    document.querySelector("#host").innerHTML = inboxBackHtml("chat-back");
    expect(shown()).toEqual({ digits: "1", text: "7", label: "Back to Inbox, 7 unread conversations" });
    const observer = new MutationObserver(() => {});
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    paintBackBadges(document.body, 7);
    expect(observer.takeRecords()).toEqual([]);
  });

  it("stops following when the host goes", () => {
    stop();
    publishUnreadConversations(2);
    expect(shown().text).toBe("");
  });
});
