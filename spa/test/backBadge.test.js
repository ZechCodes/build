// @vitest-environment jsdom
// #303: the chat's Back control says how many conversations have unread messages.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paintBackBadges, followBackBadges } from "../src/core/backBadge.js";
import { inboxBackHtml, projectsBackHtml } from "../src/core/hostedChatHead.js";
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

  it("keeps the last number in the bubble while it turns back into the chevron", () => {
    publishUnreadConversations(12);
    publishUnreadConversations(0);
    expect(shown()).toEqual({ digits: "0", text: "12", label: "Back to Inbox" });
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
