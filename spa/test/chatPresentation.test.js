// @vitest-environment jsdom
// What a conversation's furniture says (#1664): the day a stretch of it was
// said on, the time on each message, and who is speaking.

import { describe, expect, it } from "vitest";
import {
  CHAT_RUN_GAP_MS,
  chatAvatarHtml,
  chatClockLabel,
  chatDateDividerHtml,
  chatDateLabel,
  chatDayKey,
  chatMessageHeadHtml,
  chatTimeHtml,
  chatUnreadDividerHtml,
  continuesSpeakerRun,
  refreshChatTimes,
  rowTimeHtml,
  rowTimeLabel,
} from "../src/core/chatPresentation.js";

const at = (year, month, day, hour = 12, minute = 0) => new Date(year, month - 1, day, hour, minute);
const dom = (html) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
};

describe("the day a message was said on", () => {
  it("is the reader's own calendar day", () => {
    expect(chatDayKey(at(2026, 12, 5, 23, 59))).toBe("2026-12-05");
    expect(chatDayKey(at(2026, 12, 6, 0, 0))).toBe("2026-12-06");
  });

  it("is nothing for a time nobody recorded", () => {
    expect(chatDayKey(null)).toBe("");
    expect(chatDayKey("not a date")).toBe("");
  });

  it("is named the way a person would name it", () => {
    const now = at(2026, 12, 15);
    expect(chatDateLabel("2026-12-15", now)).toBe("Today");
    expect(chatDateLabel("2026-12-14", now)).toBe("Yesterday");
    expect(chatDateLabel("2026-12-11", now)).toBe("Fri, Dec 11");
    expect(chatDateLabel("2025-12-11", now)).toBe("Thu, Dec 11, 2025");
  });

  it("reads yesterday across a month and a year", () => {
    expect(chatDateLabel("2026-12-31", at(2027, 1, 1))).toBe("Yesterday");
  });

  it("is ruled as a separator that carries its day", () => {
    const line = dom(chatDateDividerHtml("2026-12-14", at(2026, 12, 15))).firstElementChild;
    expect(line.getAttribute("role")).toBe("separator");
    expect(line.classList.contains("chat-divider-date")).toBe(true);
    expect(line.dataset.chatDay).toBe("2026-12-14");
    expect(line.textContent).toBe("Yesterday");
  });
});

describe("the unread divider", () => {
  it("says Unread", () => {
    const line = dom(chatUnreadDividerHtml()).firstElementChild;
    expect(line.getAttribute("role")).toBe("separator");
    expect(line.classList.contains("chat-divider-unread")).toBe(true);
    expect(line.textContent).toBe("Unread");
  });
});

describe("the time on a message", () => {
  const now = at(2026, 12, 15, 14, 30);

  it("counts minutes inside the hour and is a clock time after it", () => {
    expect(chatClockLabel(new Date(now.getTime() - 20_000), now)).toBe("Now");
    expect(chatClockLabel(new Date(now.getTime() - 8 * 60_000), now)).toBe("8m");
    expect(chatClockLabel(at(2026, 12, 15, 10, 12), now)).toBe("10:12 AM");
    expect(chatClockLabel(at(2026, 12, 14, 16, 5), now)).toBe("4:05 PM");
  });

  it("is a clock time for a message stamped ahead of this clock", () => {
    expect(chatClockLabel(at(2026, 12, 15, 14, 31), now)).toBe("2:31 PM");
  });

  it("is nothing for a time nobody recorded", () => {
    expect(chatClockLabel("", now)).toBe("");
    expect(chatTimeHtml(undefined, now)).toBe("");
  });

  it("carries the instant, so the label can advance without a repaint", () => {
    const sent = new Date(now.getTime() - 8 * 60_000);
    const host = dom(chatTimeHtml(sent.toISOString(), now));
    const time = host.querySelector("time[data-chat-clock]");
    expect(time.getAttribute("datetime")).toBe(sent.toISOString());
    expect(time.textContent).toBe("8m");
    const node = time.firstChild;
    refreshChatTimes(host, now.getTime() + 2 * 60_000);
    expect(time.textContent).toBe("10m");
    expect(time.firstChild).toBe(node);
  });

  it("renames a day line when the day turns over", () => {
    const host = dom(chatDateDividerHtml("2026-12-15", at(2026, 12, 15)));
    refreshChatTimes(host, at(2026, 12, 16).getTime());
    expect(host.textContent).toBe("Yesterday");
  });
});

describe("the time on a past action", () => {
  const now = at(2026, 12, 15, 14, 30);
  const before = (minutes) => new Date(now.getTime() - minutes * 60_000);

  it.each([
    [before(0.5), "Now"], [before(4), "4m"], [before(59), "59m"], [before(60), "1h"], [before(23 * 60), "23h"],
    [before(24 * 60), "1d"], [before(6 * 24 * 60), "6d"], [at(2026, 12, 1), "Dec 1"], [at(2025, 12, 1), "Dec 1, 2025"],
    ["not a date", ""], [null, ""],
  ])("shortens %s to %s", (when, label) => {
    expect(rowTimeLabel(when, now)).toBe(label);
  });

  it("keeps the whole time on hover, and draws nothing for a time nobody recorded", () => {
    const time = dom(rowTimeHtml(before(4).toISOString(), now)).firstElementChild;
    expect(time.textContent).toBe("4m");
    expect(time.title).toContain("2026");
    expect(time.title).toContain("2:26");
    expect(rowTimeHtml("", now)).toBe("");
  });

  it("advances in place", () => {
    const host = dom(rowTimeHtml(before(4).toISOString(), now));
    const node = host.firstElementChild.firstChild;
    refreshChatTimes(host, now.getTime() + 60 * 60_000);
    expect(host.textContent).toBe("1h");
    expect(host.firstElementChild.firstChild).toBe(node);
  });
});

describe("who is speaking", () => {
  it("names the speaker and the time in one head", () => {
    const head = dom(chatMessageHeadHtml({ name: "<Claude>", timeHtml: "<time>8m</time>" })).firstElementChild;
    expect(head.classList.contains("chat-msg-head")).toBe(true);
    expect(head.querySelector(".chat-author").textContent).toBe("<Claude>");
    expect(head.querySelector("time").textContent).toBe("8m");
  });

  it("draws a person glyph for explicit user identity", () => {
    const avatar = dom(chatAvatarHtml({ kind: "user", initial: "z" })).firstElementChild;
    expect(avatar.matches(".chat-avatar.is-user[aria-hidden=true]")).toBe(true);
    expect(avatar.querySelector("svg.lucide-user")).not.toBeNull();
  });

  it("draws an agent as the harness it runs on", () => {
    const avatar = dom(chatAvatarHtml({ kind: "harness", provider: "claude" })).firstElementChild;
    expect(avatar.classList.contains("is-harness")).toBe(true);
    expect(avatar.querySelector("[data-harness-icon]").dataset.harnessIcon).toBe("claude");
  });

  it("falls back to an initial for a harness it has no mark for", () => {
    const avatar = dom(chatAvatarHtml({ kind: "harness", provider: "", initial: "agent" })).firstElementChild;
    expect(avatar.classList.contains("is-harness")).toBe(false);
    expect(avatar.textContent).toBe("A");
  });
});

describe("a run of one speaker", () => {
  const said = (speaker, createdAt) => ({ speaker, createdAt });
  const start = at(2026, 12, 15, 10, 0).getTime();

  it("continues while the same speaker goes on inside ten minutes", () => {
    expect(continuesSpeakerRun(said("agent", start), said("agent", start + CHAT_RUN_GAP_MS - 1))).toBe(true);
  });

  it("starts again for another speaker, a long pause, or a new day", () => {
    expect(continuesSpeakerRun(said("user", start), said("agent", start + 1000))).toBe(false);
    expect(continuesSpeakerRun(said("agent", start), said("agent", start + CHAT_RUN_GAP_MS))).toBe(false);
    expect(continuesSpeakerRun(
      said("agent", at(2026, 12, 15, 23, 58).getTime()),
      said("agent", at(2026, 12, 16, 0, 1).getTime()),
    )).toBe(false);
  });

  it("starts again when either time is unknown, and at the top", () => {
    expect(continuesSpeakerRun(null, said("agent", start))).toBe(false);
    expect(continuesSpeakerRun(said("agent", null), said("agent", start))).toBe(false);
    expect(continuesSpeakerRun(said("agent", start), said("agent", undefined))).toBe(false);
  });
});
