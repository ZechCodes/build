// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { createInboxHeader } from "../src/core/inboxHeader.js";

const menu = { devices: [{ id: "d1", name: "Laptop" }, { id: "d2", name: "Server" }],
  projects: [{ key: "d1/p", deviceId: "d1", name: "Build" }, { key: "d2/p", deviceId: "d2", name: "Build", clash: true, deviceName: "Server" }],
  filters: { deviceId: null, projectKey: null, kind: null }, matchCount: 12 };
let calls;
const options = (extra = {}) => ({ create: calls.create, jump: calls.jump, onFilter: calls.filter, onReset: calls.reset, onGrouping: calls.group, ...extra });
const select = (name) => document.querySelector(`[data-inbox-filter="${name}"]`);
const choose = (name, value) => {
  select(name).value = value;
  select(name).dispatchEvent(new Event("change", { bubbles: true }));
};
const popover = () => document.querySelector(".inbox-filter-menu");

beforeEach(() => {
  calls = { create: vi.fn(), jump: vi.fn(), filter: vi.fn(), reset: vi.fn(), group: vi.fn() };
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

function hosted(extra, firstPaint) {
  document.body.innerHTML = '<div id="inbox-rail"><div id="inbox-header" class="inbox-head"></div><div id="inbox-list"></div></div>';
  const host = document.querySelector("#inbox-header");
  const header = createInboxHeader(options({ host, ...extra }));
  header.paint({ list: document.querySelector("#inbox-list"), visible: true, activeCount: 0, menu, ...firstPaint });
  return { host, header };
}

it("fills the shell's header in one row and leaves a slot for the layout menu", () => {
  const { host } = hosted();
  expect([...host.children].map((child) => child.id || child.className || Object.keys(child.dataset)[0]))
    .toEqual(["inbox-title", "inbox-filter", "inbox-tool", "inbox-add", "inbox-divider", "inboxLayoutSlot"]);
  expect(host.querySelector(".inbox-title").textContent.trim()).toBe("Inbox");
  const jump = host.querySelector("[data-inbox-jump]");
  expect(jump.getAttribute("aria-keyshortcuts")).toBe("Control+K Meta+K");
  jump.click();
  expect(calls.jump).toHaveBeenCalledWith(jump);
  host.querySelector("#inbox-add button").click();
  host.querySelector('[data-inbox-create="task"]').click();
  expect(calls.create).toHaveBeenCalledWith("task", host.querySelector("#inbox-add button"));
});

it("offers no jump button to a shell that has no jump menu", () => {
  const { host } = hosted({ jump: null });
  expect(host.querySelector("[data-inbox-jump]")).toBeNull();
});

it("keeps a shell without a header host as it is and stands its own row above the list", () => {
  document.body.innerHTML = `<div class="inbox-head"><button id="views"></button><div id="inbox-add" hidden></div><button id="collapse"></button></div>
    <div id="inbox-list"></div>`;
  const base = document.querySelector(".inbox-head");
  const list = document.querySelector("#inbox-list");
  const header = createInboxHeader(options({ host: null }));
  header.paint({ list, visible: true, activeCount: 0, menu });
  expect([...base.children].map((child) => child.id)).toEqual(["views", "inbox-add", "collapse"]);
  expect(base.querySelector("#inbox-add").hidden).toBe(false);
  const row = list.previousElementSibling;
  expect(row.className).toBe("inbox-toolbar");
  expect(row.querySelector("[data-inbox-filter-open]")).not.toBeNull();
  header.paint({ list, visible: false, activeCount: 0, menu });
  expect(row.hidden).toBe(true);
  expect(base.querySelector("#inbox-add").hidden).toBe(true);
});

it("shows how many filters are active on the filter button", () => {
  const { host, header } = hosted();
  const button = host.querySelector("[data-inbox-filter-open]");
  const badge = button.querySelector(".inbox-filter-count");
  expect(badge.hidden).toBe(true);
  expect(button.getAttribute("aria-label")).toBe("Filter inbox");
  header.paint({ visible: true, activeCount: 2, menu });
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe("2");
  expect(button.getAttribute("aria-label")).toBe("Filter inbox, 2 active");
});

it("opens the filter popover beside its button with focus in it, and Escape hands focus back", () => {
  const { host } = hosted();
  const button = host.querySelector("[data-inbox-filter-open]");
  expect(popover().hidden).toBe(true);
  expect(popover().closest("#inbox-rail")).not.toBeNull();
  button.click();
  expect(popover().hidden).toBe(false);
  expect(popover().getAttribute("role")).toBe("dialog");
  expect(popover().getAttribute("aria-label")).toBe("Filter inbox");
  expect(popover().querySelector("h2")).toBeNull();
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(popover().querySelector("[data-inbox-group-by]"));
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
  const outer = vi.fn();
  document.body.addEventListener("keydown", outer);
  document.activeElement.dispatchEvent(escape);
  document.body.removeEventListener("keydown", outer);
  expect(outer).not.toHaveBeenCalled();
  expect(popover().hidden).toBe(true);
  expect(document.activeElement).toBe(button);
});

it("closes the popover from its icon, Done or an outside press", () => {
  const { host } = hosted();
  const button = host.querySelector("[data-inbox-filter-open]");
  button.click();
  button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  button.click();
  expect(popover().hidden).toBe(true);
  expect(document.activeElement).toBe(button);
  button.click();
  popover().querySelector("[data-inbox-filter-done]").click();
  expect(popover().hidden).toBe(true);
  button.click();
  popover().dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(popover().hidden).toBe(false);
  document.querySelector("#inbox-list").dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(popover().hidden).toBe(true);
});

it("offers every device, the projects of the chosen device and both types, and reports each choice", () => {
  const { header } = hosted();
  expect([...select("device").options].map((option) => option.text)).toEqual(["All devices", "Laptop", "Server"]);
  expect([...select("project").options].map((option) => option.text)).toEqual(["All projects", "Build", "Build · Server"]);
  expect([...select("kind").options].map((option) => [option.value, option.text]))
    .toEqual([["", "All types"], ["chat", "Chats"], ["task", "Tasks"]]);
  choose("kind", "task");
  expect(calls.filter).toHaveBeenCalledWith("kind", "task");
  choose("device", "");
  expect(calls.filter).toHaveBeenCalledWith("device", null);
  header.paint({ visible: true, activeCount: 2, menu: { ...menu, filters: { deviceId: "d2", projectKey: "d2/p", kind: null }, matchCount: 1 } });
  expect([...select("project").options].map((option) => option.value)).toEqual(["", "d2/p"]);
  expect(select("device").value).toBe("d2");
  expect(select("project").value).toBe("d2/p");
  expect(popover().querySelector("[data-inbox-filter-count]").textContent).toBe("1 conversation");
});

it("counts what the filters leave and resets them all at once", () => {
  hosted();
  expect(popover().querySelector("[data-inbox-filter-count]").textContent).toBe("12 conversations");
  popover().querySelector("[data-inbox-filter-reset]").click();
  expect(calls.reset).toHaveBeenCalledOnce();
});

it("keeps the selects mounted across paints", () => {
  const { header } = hosted();
  const device = select("device");
  const first = device.options[1];
  header.paint({ visible: true, activeCount: 0, menu: { ...menu, matchCount: 3 } });
  expect(select("device")).toBe(device);
  expect(device.options[1]).toBe(first);
});

it("closes the popover when the Inbox is no longer shown", () => {
  const { host, header } = hosted();
  host.querySelector("[data-inbox-filter-open]").click();
  header.paint({ visible: false, activeCount: 0, menu });
  expect(popover().hidden).toBe(true);
});

it("changes grouping with the same title, filter controls and focus", () => {
  const { header, host } = hosted();
  const button = host.querySelector("[data-inbox-filter-open]");
  button.click();
  const group = popover().querySelector("[data-inbox-group-by]");
  expect([...group.options].map(({ text }) => text)).toEqual(["Status", "Project"]);
  expect(group.value).toBe("inbox");
  group.focus();
  group.value = "projects";
  group.dispatchEvent(new Event("change", { bubbles: true }));
  expect(calls.group).toHaveBeenCalledWith("projects");
  expect(calls.filter).not.toHaveBeenCalled();
  header.paint({ face: "projects", visible: true, activeCount: 0, menu: { ...menu, matchCount: 2 } });
  expect(document.activeElement).toBe(group);
  expect(popover().hidden).toBe(false);
  expect(group.value).toBe("projects");
  expect(host.querySelector(".inbox-title").textContent).toBe("Inbox");
  expect(button.getAttribute("aria-label")).toBe("Filter inbox");
  expect(button.querySelector(".inbox-filter-count").hidden).toBe(true);
  expect(select("kind").closest("label").hidden).toBe(false);
  expect(popover().querySelector("[data-inbox-filter-count]").textContent).toBe("2 conversations");
  popover().querySelector("[data-inbox-filter-reset]").click();
  expect(group.value).toBe("projects");
});

it("offers New workspace on the first paint if grouping by Project supports it", () => {
  const { host } = hosted({}, { face: "projects", workspace: true });
  const add = host.querySelector("#inbox-add button");
  const workspace = host.querySelector('[role="menu"] [data-inbox-create="workspace"]');
  expect(workspace?.textContent).toContain("New workspace");
  add.click();
  workspace.click();
  expect(calls.create).toHaveBeenCalledWith("workspace", add);
});
