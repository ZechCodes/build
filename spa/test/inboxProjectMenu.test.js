// @vitest-environment jsdom
// A project group's ⋯ opens its actions as a popup menu over the list (#204),
// not as a strip of buttons inside the heading.
import { beforeEach, expect, it, vi } from "vitest";
import { closeInboxRowMenu, renderInboxGroups } from "../src/core/inboxGroupView.js";

const ID = "project:dev-1/p1";
const row = { kind: "chat", key: "a", name: "Agent", project: "Build" };
let list, model, chosen;
const section = () => list.querySelector(`[data-inbox-group="${ID}"]`);
const tools = () => section().querySelector("[data-project-tools]");
const menu = () => document.querySelector(".inbox-project-menu");
const press = (element, key) => element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

beforeEach(() => {
  document.body.innerHTML = '<div id="inbox-list"></div>';
  list = document.querySelector("#inbox-list");
  chosen = vi.fn();
  list.addEventListener("inbox-project-action", (event) => chosen(event.detail));
  model = { groups: { [ID]: [row] }, hiddenUnread: 0, expanded: new Set([ID]),
    metadata: new Map([[ID, { projectKey: "dev-1/p1", label: "Build", actions: true }]]),
    onToggle: vi.fn(), onOpen: vi.fn(), onClear: vi.fn(), renderTask: (_, render) => render() };
  renderInboxGroups(list, model);
});

it("draws only the ⋯ menu button in the heading, named for its project", () => {
  expect(section().querySelectorAll("button:not(.conversation-heading):not([data-conversation-key]):not([data-row-menu])"))
    .toHaveLength(1);
  expect(tools().getAttribute("aria-haspopup")).toBe("menu");
  expect(tools().getAttribute("aria-expanded")).toBe("false");
  expect(tools().getAttribute("aria-label")).toBe("Actions for Build");
  expect(section().querySelector("[data-project-tool-list], [data-project-hide]")).toBeNull();
});

it("opens a vertical menu of every project action without folding the group", () => {
  tools().click();
  expect(tools().getAttribute("aria-expanded")).toBe("true");
  expect(menu().parentElement).toBe(document.body);
  expect(menu().getAttribute("role")).toBe("menu");
  expect([...menu().querySelectorAll("[role=menuitem]")].map((item) => item.textContent))
    .toEqual(["Open Workspaces", "Chat", "New workspace", "Hide"]);
  expect(document.activeElement).toBe(menu().querySelector("[data-action=workspaces]"));
  expect(model.onToggle).not.toHaveBeenCalled();
  tools().click();
  expect(menu()).toBeNull();
  expect(tools().getAttribute("aria-expanded")).toBe("false");
});

it.each([["workspaces"], ["chat"], ["create"], ["hide"]])("hands %s to the Inbox for the project and shuts", (action) => {
  tools().click();
  menu().querySelector(`[data-action=${action}]`).click();
  expect(chosen).toHaveBeenCalledWith({ action, projectKey: "dev-1/p1" });
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(tools());
});

it("walks with the arrows, takes Enter, and gives focus back on Escape", () => {
  press(tools(), "ArrowDown");
  expect(menu()).not.toBeNull();
  press(document.activeElement, "ArrowDown");
  expect(document.activeElement.dataset.action).toBe("chat");
  press(document.activeElement, "End");
  expect(document.activeElement.dataset.action).toBe("hide");
  press(document.activeElement, "Escape");
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(tools());
  expect(tools().getAttribute("aria-expanded")).toBe("false");
  press(tools(), "ArrowUp");
  press(document.activeElement, "Enter");
  expect(chosen).toHaveBeenCalledWith({ action: "workspaces", projectKey: "dev-1/p1" });
});

it("shuts on an outside press, a scroll that moves the ⋯, a repaint that drops the project, and a hidden pane", () => {
  tools().click();
  document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  expect(menu()).toBeNull();
  tools().click();
  list.dispatchEvent(new Event("scroll"));
  expect(menu()).not.toBeNull();
  tools().getBoundingClientRect = () => new DOMRect(0, -40, 30, 30);
  list.dispatchEvent(new Event("scroll"));
  expect(menu()).toBeNull();
  tools().click();
  renderInboxGroups(list, model);
  expect(tools().getAttribute("aria-expanded")).toBe("true");
  closeInboxRowMenu(list);
  expect(menu()).toBeNull();
  tools().click();
  renderInboxGroups(list, { ...model, groups: {}, metadata: new Map() });
  expect(menu()).toBeNull();
  expect(chosen).not.toHaveBeenCalled();
});

it("keeps one menu open at a time between a row and its project", () => {
  const option = { id: "unwatch", label: "Watch", toggled: true, description: "" };
  model.rowMenu = { optionsFor: (key) => (key === "t" ? [option] : []), onChoose: vi.fn() };
  model.groups[ID] = [row, { kind: "task", key: "t", name: "#7 Ship it", title: "Ship it", number: 7, project: "Build" }];
  renderInboxGroups(list, model);
  tools().click();
  section().querySelector("[data-row-menu]").click();
  expect(menu()).toBeNull();
  expect(document.querySelectorAll(".popup-menu")).toHaveLength(1);
  expect(tools().getAttribute("aria-expanded")).toBe("false");
});
