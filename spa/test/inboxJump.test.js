// @vitest-environment jsdom
// The grouped Inbox's jump button, over a list whose places are given (#541).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderInboxGroups } from "../src/core/inboxGroupView.js";

const ROW = 50, VIEW = 200;
let list, model, frames;
const button = () => list.querySelector(".inbox-jump");
const scroller = () => list.querySelector(".inbox-scroll");
const chat = (key, unreadCount = 0, alerts = undefined) => ({ kind: "chat", key, name: key, project: "Build", unreadCount, alerts });
const quiet = (name, count) => Array.from({ length: count }, (_, index) => chat(`${name}-${index}`));
const nextFrame = () => { const due = frames; frames = []; due.forEach((run) => run()); };

function draw() {
  renderInboxGroups(list, model);
  nextFrame();
}

/** Every heading and listed row is 50px tall, in document order. */
function placed(element) {
  const lines = [...list.querySelectorAll(".conversation-heading, .conversation-row")];
  const line = lines.indexOf(element.closest(".conversation-row") || element.closest(".conversation-heading"));
  const top = line < 0 ? 0 : line * ROW - scroller().scrollTop;
  return { top, bottom: top + (line < 0 ? VIEW : ROW), height: line < 0 ? VIEW : ROW };
}

function scrollTo(top) {
  scroller().scrollTop = top;
  scroller().dispatchEvent(new Event("scroll"));
  nextFrame();
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run) => frames.push(run));
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () { return placed(this); });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(VIEW);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => list.querySelectorAll(".conversation-heading, .conversation-row").length * ROW);
  document.body.innerHTML = '<div id="inbox-list"></div>';
  list = document.querySelector("#inbox-list");
  const noop = () => {};
  model = { groups: { "project:a": [chat("top", 2), ...quiet("a", 12)], "project:b": [...quiet("b", 4), chat("end", 0, { asks: 1, updates: 0 })] },
    metadata: new Map([["project:a", { label: "A" }], ["project:b", { label: "B" }]]), headingAlerts: new Map(),
    expanded: new Set(["project:a", "project:b"]), activeKey: null, hiddenUnread: 0,
    onToggle: noop, onOpen: noop, onClear: noop, onMarkRead: noop, renderTask: noop };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("shows one button at the edge of the closest entry, wearing its bubble", () => {
  draw();
  expect(button().hidden).toBe(false);
  expect(button().dataset.edge).toBe("below");
  expect(button().getAttribute("aria-label")).toBe("Jump to next question below");
  expect(button().querySelector(".conversation-count").className).toContain("alert-ask");
  scrollTo(250);
  expect(button().dataset.edge).toBe("above");
  expect(button().getAttribute("aria-label")).toBe("Jump to next unread above");
  expect(button().querySelector(".conversation-count").textContent).toBe("2");
  expect(list.querySelectorAll(".inbox-jump")).toHaveLength(1);
});

it("names both parts of a question with unread messages", () => {
  model.groups["project:b"].at(-1).unreadCount = 3;
  draw();
  expect(button().getAttribute("aria-label")).toBe("Jump to next question below, 1 question, 3 unread");
  expect(button().querySelector(".conversation-count").textContent).toBe("?3");
});

it("measures nothing again while the list only scrolls", () => {
  draw();
  const measured = Element.prototype.getBoundingClientRect.mock.calls.length;
  for (const top of [50, 100, 400]) scrollTo(top);
  expect(Element.prototype.getBoundingClientRect.mock.calls.length).toBe(measured);
});

it("leaves out a collapsed project, its heading included", () => {
  model.expanded = new Set(["project:a"]);
  model.headingAlerts.set("project:b", { asks: 1, updates: 0 });
  draw();
  expect(button().hidden).toBe(true);
});

it("never leads to a project's heading, which has no bubble while open and says its own while folded", () => {
  model.groups["project:b"] = quiet("b", 5);
  draw();
  expect(button().hidden).toBe(true);
  model.expanded.delete("project:b");
  model.headingAlerts.set("project:b", { asks: 0, updates: 1 });
  draw();
  expect(list.querySelector('[data-inbox-group="project:b"] .conversation-heading-bubble').textContent).toBe("!");
  expect(button().hidden).toBe(true);
});

it("scrolls and opens nothing, then hands the focus on when none is left", () => {
  model.onOpen = vi.fn();
  model.groups["project:a"][0] = chat("top");
  draw();
  button().focus();
  button().click();
  expect(scroller().scrollTop).toBeGreaterThan(0);
  expect(model.onOpen).not.toHaveBeenCalled();
  expect(button().hidden).toBe(true);
  expect(document.activeElement.dataset.conversationKey).toBe("end");
});

it("keeps the focus on the button when it changes edge", () => {
  draw();
  button().focus();
  button().click();
  expect(button().dataset.edge).toBe("above");
  expect(document.activeElement).toBe(button());
});

it("goes when the last one is read elsewhere", () => {
  model.groups["project:a"][0] = chat("top");
  draw();
  button().focus();
  model.groups["project:b"] = [...quiet("b", 4), chat("end")];
  draw();
  expect(button().hidden).toBe(true);
  expect(document.activeElement).toBe(list.querySelector(".conversation-heading"));
});

it("stands in no other layout", () => {
  model.metadata = undefined;
  model.groups = { unread: [...quiet("a", 12), chat("end", 1)], working: [], idle: [], snoozed: [], done: [], closed: [] };
  model.expanded = new Set(["unread"]);
  draw();
  expect(button().hidden).toBe(true);
});
