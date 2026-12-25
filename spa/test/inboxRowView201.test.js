// @vitest-environment jsdom
// #201: task rows say their board column beside their numbers and activity,
// and no Inbox row carries a last-activity clock.
import { describe, expect, it } from "vitest";
import { inboxRowHtml, inboxRowPresentation } from "../src/core/inboxRowView.js";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const task = (fields = {}) => ({ key: "task:1", kind: "task", title: "Validate SPA cache", number: 145,
  parent: { number: 106 }, statusLabel: "In progress", facts: "Assigned", unreadCount: 0, lastMessageMs: NOW - 60_000, ...fields });
const chat = (fields = {}) => ({ key: "chat:1", kind: "chat", name: "Project Agent", provider: "codex",
  unreadCount: 0, lastMessageMs: NOW - 1000, ...fields });
const present = (row, view = {}) => inboxRowPresentation(row, { group: "project:a", showProject: false, now: NOW, ...view });
const dom = (row, view) => {
  const host = document.createElement("div");
  host.innerHTML = inboxRowHtml(present(row, view));
  return host.firstElementChild;
};
const context = (row, view) => dom(row, view).querySelector(".conversation-context").textContent;

describe("task rows say their board column (#201)", () => {
  it("puts the column between the numbers and the activity", () => {
    expect(context(task())).toBe("#106 › #145 · In progress · Assigned");
  });

  it("tells In review apart from Assigned as the status changes", () => {
    expect(context(task({ statusLabel: "In review", facts: "Assigned" }))).toBe("#106 › #145 · In review · Assigned");
    expect(context(task({ statusLabel: "Ready", facts: "" }))).toBe("#106 › #145 · Ready");
  });

  it("does not say the same word twice", () => {
    expect(context(task({ statusLabel: "In review", factList: ["Assigned", "In review"], facts: "Assigned · In review" }))).toBe("#106 › #145 · In review · Assigned");
    expect(context(task({ statusLabel: "Done", facts: "", done: true }), { group: "idle", showProject: true }))
      .toBe("Done · #106 › #145");
  });

  it("says the column in the status grouping too", () => {
    expect(context(task({ project: "Build" }), { group: "idle", showProject: true }))
      .toBe("Build · #106 › #145 · In progress · Assigned");
  });

  it("keeps a project, device or column that shares a word verbatim (#202)", () => {
    expect(context(task({ project: "Ready", statusLabel: "Ready", facts: "Assigned" }), { group: "idle", showProject: true }))
      .toBe("Ready · #106 › #145 · Ready · Assigned");
    expect(context(task({ project: "Build", deviceName: "In review", statusLabel: "In review", facts: "" }), { group: "idle", showProject: true }))
      .toBe("Build In review · #106 › #145 · In review");
  });

  it("does not split a label that contains the separator (#202)", () => {
    expect(context(task({ project: "Ops · Infra", statusLabel: "QA · Ready", facts: "Assigned" }), { group: "idle", showProject: true }))
      .toBe("Ops · Infra · #106 › #145 · QA · Ready · Assigned");
  });

  it("drops only a fact that repeats the column (#202)", () => {
    expect(context(task({ statusLabel: "Assigned", factList: ["Assigned", "Blocked"], facts: "Assigned · Blocked" })))
      .toBe("#106 › #145 · Assigned · Blocked");
    expect(context(task({ statusLabel: "In review", factList: ["Waiting on #12 · In review"], facts: "Waiting on #12 · In review" })))
      .toBe("#106 › #145 · In review · Waiting on #12 · In review");
  });

  it("keeps a chat row's context verbatim (#202)", () => {
    expect(context(chat({ project: "Ready", detail: "Ready", facts: "Ready" }), { group: "idle", showProject: true }))
      .toBe("Ready · Ready · Ready");
  });

  it("leaves a row with no column as it was", () => {
    expect(context(task({ statusLabel: null }))).toBe("#106 › #145 · Assigned");
  });
});

describe("no Inbox row shows a last-activity time (#201)", () => {
  it.each([["task", task()], ["chat", chat()]])("a %s row has no clock", (_kind, row) => {
    expect(present(row)).not.toHaveProperty("clock");
    expect(dom(row).querySelector("time")).toBeNull();
  });

  it("drops the meta cell when there is no badge or working mark, so the name takes the space", () => {
    expect(dom(chat()).querySelector(".conversation-meta")).toBeNull();
  });

  it("keeps the unread badge, the working mark and the actions", () => {
    expect(dom(chat({ unreadCount: 3 })).querySelector(".conversation-meta .conversation-count").textContent).toBe("3");
    expect(dom(chat({ working: true })).querySelector(".conversation-meta .conversation-working")).not.toBeNull();
    expect(dom(task(), { optionsFor: () => [{ id: "unwatch", label: "Stop watching", icon: "" }] })
      .querySelector('[data-row-action="unwatch"]')).not.toBeNull();
  });
});
