// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { createInboxHeader } from "../src/core/inboxHeader.js";
import { chooseKind, chosenLabel, offered, toggleFilter } from "./fixtures/inboxFilterControls.js";

const menu = { devices: [{ id: "d1", name: "Laptop" }, { id: "d2", name: "Server" }],
  projects: [{ key: "d1/p", deviceId: "d1", name: "Build", shownDevice: "Laptop" }, { key: "d2/p", deviceId: "d2", name: "Build", shownDevice: "Server" }],
  filters: { deviceIds: [], projectKeys: [], kinds: [] }, matchCount: 12 };
let calls;
const options = (extra = {}) => ({ create: calls.create, mountSearch: calls.mountSearch,
  onFilter: calls.filter, onReset: calls.reset, onGrouping: calls.group, ...extra });
const kind = () => document.querySelector('[data-inbox-filter="kind"]');
const panel = () => document.querySelector(".inbox-filter-panel");

beforeEach(() => {
  const element = Object.assign(document.createElement("div"), { className: "inbox-panel search-stub" });
  calls = { create: vi.fn(), search: { element, close: vi.fn() }, mountSearch: vi.fn(() => calls.search), filter: vi.fn(), reset: vi.fn(), group: vi.fn() };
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
    .toEqual(["inbox-views", "inbox-title", "inbox-tool", "inbox-panel inbox-filter-panel", "inbox-tool", "inbox-panel search-stub",
      "inbox-add", "inbox-divider", "inboxLayoutSlot"]);
  const heading = host.querySelector("h2.inbox-title");
  expect(heading.textContent).toBe("Inbox");
  expect(heading.closest("[aria-live], [role=status]")).toBeNull();
  const search = host.querySelector("[data-inbox-search]");
  expect(search.getAttribute("aria-keyshortcuts")).toBe("Control+K Meta+K");
  expect(calls.mountSearch).toHaveBeenCalledWith(search);
  host.querySelector("#inbox-add button").click();
  host.querySelector('[data-inbox-create="task"]').click();
  expect(calls.create).toHaveBeenCalledWith("task", host.querySelector("#inbox-add button"));
});

it("offers no search button to a shell that has no search", () => {
  const { host } = hosted({ mountSearch: null });
  expect(host.querySelector("[data-inbox-search]")).toBeNull();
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

it("opens the filter panel from its button with focus in it, and Escape hands focus back", () => {
  const { host } = hosted();
  const button = host.querySelector("[data-inbox-filter-open]");
  expect(panel().hidden).toBe(true);
  button.click();
  expect(panel().hidden).toBe(false);
  expect(panel().getAttribute("role")).toBe("dialog");
  expect(panel().getAttribute("aria-label")).toBe("Filter inbox");
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(panel().querySelector('[data-inbox-filter="project"] .fmenu-press'));
  const outer = vi.fn();
  document.body.addEventListener("keydown", outer);
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  document.body.removeEventListener("keydown", outer);
  expect(outer).not.toHaveBeenCalled();
  expect(panel().hidden).toBe(true);
  expect(document.activeElement).toBe(button);
});

it("lists projects, type and devices in that order, named but without visible labels", () => {
  hosted();
  const controls = [...panel().querySelectorAll(".inbox-filter-row select, .inbox-filter-row .fmenu-press")];
  expect(controls.map((control) => control.getAttribute("aria-label"))).toEqual(["Projects", "Type", "Devices"]);
  expect(panel().querySelector("label")).toBeNull();
  expect([...kind().options].map(({ value, text }) => [value, text]))
    .toEqual([["", "Chats & Tasks"], ["chat", "Chats only"], ["task", "Tasks only"]]);
  expect([chosenLabel("project"), chosenLabel("device")]).toEqual(["All Projects", "All Devices"]);
});

it("says what a selector has chosen beside its name", () => {
  const { header } = hosted();
  header.paint({ visible: true, activeCount: 1, menu: { ...menu, filters: { ...menu.filters, deviceIds: ["d2", "d1"] } } });
  const press = document.querySelector('[data-inbox-filter="device"] .fmenu-press');
  expect(document.getElementById(press.getAttribute("aria-describedby")).textContent).toBe("Server & 1 more");
});

it("offers the projects of the chosen devices and reports each choice as a list", () => {
  const { header } = hosted();
  expect(offered("device")).toEqual(["Laptop", "Server"]);
  expect(offered("project")).toEqual(["Build Laptop", "Build Server"]);
  chooseKind("task");
  expect(calls.filter).toHaveBeenLastCalledWith("kind", ["task"]);
  chooseKind("");
  expect(calls.filter).toHaveBeenLastCalledWith("kind", []);
  toggleFilter("project", "d1/p");
  expect(calls.filter).toHaveBeenLastCalledWith("project", ["d1/p"]);
  toggleFilter("project", "d2/p");
  expect(calls.filter).toHaveBeenLastCalledWith("project", ["d1/p", "d2/p"]);
  header.paint({ visible: true, activeCount: 2, menu: { ...menu, filters: { deviceIds: ["d2"], projectKeys: ["d2/p"], kinds: [] }, matchCount: 1 } });
  expect(offered("project")).toEqual(["Build Server"]);
  expect([chosenLabel("project"), chosenLabel("device")]).toEqual(["Build · Server", "Server"]);
  expect(panel().querySelector("[data-inbox-filter-count]").textContent).toBe("1 conversation");
});

it("closes an open list before the panel on Escape", () => {
  const { host } = hosted();
  host.querySelector("[data-inbox-filter-open]").click();
  const project = document.querySelector('[data-inbox-filter="project"]');
  const escape = () => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  project.querySelector(".fmenu-press").click();
  escape();
  expect(project.querySelector(".fmenu-pop").hidden).toBe(true);
  expect(panel().hidden).toBe(false);
  expect(document.activeElement).toBe(project.querySelector(".fmenu-press"));
  escape();
  expect(panel().hidden).toBe(true);
});

it("counts what the filters leave and resets them all at once", () => {
  hosted();
  expect(panel().querySelector("[data-inbox-filter-count]").textContent).toBe("12 conversations");
  panel().querySelector("[data-inbox-filter-reset]").click();
  expect(calls.reset).toHaveBeenCalledOnce();
});

it("keeps an open list, its query and its rows across paints", () => {
  const { header } = hosted();
  const project = document.querySelector('[data-inbox-filter="project"]');
  project.querySelector(".fmenu-press").click();
  const search = project.querySelector(".fmenu-search");
  search.value = "buil";
  search.dispatchEvent(new Event("input", { bubbles: true }));
  const first = project.querySelector('[role="option"]');
  header.paint({ visible: true, activeCount: 0, menu: { ...menu, matchCount: 3 } });
  expect(project.querySelector(".fmenu-pop").hidden).toBe(false);
  expect(search.value).toBe("buil");
  expect(document.activeElement).toBe(search);
  expect(project.querySelector('[role="option"]')).toBe(first);
});

it("closes its panels when the Inbox is no longer shown", () => {
  const { host, header } = hosted();
  host.querySelector("[data-inbox-filter-open]").click();
  header.paint({ visible: false, activeCount: 0, menu });
  expect(panel().hidden).toBe(true);
  expect(calls.search.close).toHaveBeenCalledWith({ returnFocus: false });
});

it("switches grouping directly, keeping the title, focus and filters in place", () => {
  const { header, host } = hosted();
  const button = host.querySelector("[data-inbox-filter-open]");
  const views = host.firstElementChild;
  const heading = views.nextElementSibling;
  expect(heading.nextElementSibling).toBe(button);
  expect(views.getAttribute("role")).toBe("radiogroup");
  const radios = [...views.querySelectorAll('input[type="radio"]')];
  expect(radios.map((radio) => radio.title)).toEqual(["Group by status", "Group by project"]);
  for (const radio of radios) expect(radio.getAttribute("aria-label")).toBe(radio.title);
  expect([...views.querySelectorAll("svg")].map((icon) => icon.getAttribute("class")))
    .toEqual(["lucide lucide-inbox", "lucide lucide-folders"]);
  const [status, project] = radios;
  expect(status.checked).toBe(true);
  project.focus();
  project.click();
  expect(calls.group).toHaveBeenCalledWith("projects");
  expect(calls.filter).not.toHaveBeenCalled();
  header.paint({ face: "projects", visible: true, activeCount: 0, menu: { ...menu, matchCount: 2 } });
  expect(document.activeElement).toBe(project);
  expect(panel().hidden).toBe(true);
  expect(project.checked).toBe(true);
  expect(status.checked).toBe(false);
  expect(heading.textContent).toBe("Projects");
  expect(button.querySelector(".inbox-filter-count").hidden).toBe(true);
  button.click();
  panel().querySelector("[data-inbox-filter-reset]").click();
  expect(project.checked).toBe(true);
  expect(calls.group).toHaveBeenCalledOnce();
});

it("offers New workspace on the first paint if grouping by Project supports it", () => {
  const { host } = hosted({}, { face: "projects", workspace: true });
  expect(host.querySelector("h2.inbox-title").textContent).toBe("Projects");
  expect(host.querySelector(".inbox-views :checked").value).toBe("projects");
  const add = host.querySelector("#inbox-add button");
  const workspace = host.querySelector('[role="menu"] [data-inbox-create="workspace"]');
  expect(workspace?.textContent).toContain("New workspace");
  add.click();
  workspace.click();
  expect(calls.create).toHaveBeenCalledWith("workspace", add);
});

it("rolls only a requested grouping change, leaving repaints and cache changes quiet", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const animate = vi.fn(() => ({ cancel: vi.fn(), reverse: vi.fn() }));
  const original = Element.prototype.animate;
  Element.prototype.animate = animate;
  try {
    const { host, header } = hosted({}, { face: "projects" });
    const heading = host.querySelector("h2");
    const paint = face => header.paint({ visible: true, activeCount: 0, menu, face });
    paint("inbox");
    expect(heading.textContent).toBe("Inbox");
    expect(animate).not.toHaveBeenCalled();
    host.querySelector('[value="projects"]').click();
    paint("inbox"); // an unrelated update while the saved choice is in flight
    expect(animate).not.toHaveBeenCalled();
    paint("projects");
    expect(heading.textContent).toBe("Projects");
    const roll = heading.querySelector('[aria-hidden="true"]');
    expect(roll).not.toBeNull();
    expect(animate).toHaveBeenCalled();
    animate.mockClear();
    paint("projects");
    expect(heading.querySelector('[aria-hidden="true"]')).toBe(roll);
    paint("inbox"); // a change from a different tab
    expect(heading.textContent).toBe("Inbox");
    expect(heading.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  } finally {
    if (original) Element.prototype.animate = original;
    else delete Element.prototype.animate;
  }
});
