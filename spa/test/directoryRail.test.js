// @vitest-environment jsdom
// A checkout's two faces — what changed, and what is there — as a rail of icons
// down the left edge of the surface. It is the shell's own column (#dir-rail),
// not a row inside the commit list, so it stands at every width and a pane that
// remounts under it never takes it with it.
//
// Here is the markup and the behaviour; paneLayout.test.js holds the CSS half.

import { describe, expect, it, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DIRECTORY_TABS,
  PROJECT_TABS,
  SIDEBAR_COLLAPSED_KEY,
  WORKSPACE_TABS,
  directoryRailHtml,
  paintDirectoryRail,
  paintFaceCount,
  releaseDirectoryRail,
} from "../src/core/directoryRail.js";

const mount = (options = {}) => {
  const host = document.createElement("nav");
  document.body.appendChild(host);
  const onSelect = vi.fn();
  paintDirectoryRail(host, { active: "changes", onSelect, ...options });
  return {
    host,
    onSelect,
    tabs: () => [...host.querySelectorAll("[data-tab]")],
    toggle: () => host.querySelector("[data-sidebar-toggle]"),
  };
};

const press = (element, key) => element.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));

describe("the directory rail's markup", () => {
  it.each([
    [PROJECT_TABS, ["Tasks", "Changes", "Files"]],
    [WORKSPACE_TABS, ["Changes", "Files", "Tasks"]],
  ])("keeps workspace face names in titles and accessible names", (tabs, names) => {
    const host = document.createElement("nav");
    host.innerHTML = directoryRailHtml(tabs, tabs[0].id);
    const buttons = [...host.querySelectorAll('[role="tab"]')];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(names);
    expect(buttons.map((button) => button.title)).toEqual(names);
  });

  it("offers what changed before what is there, each as an icon beside its word", () => {
    expect(DIRECTORY_TABS.map((tab) => tab.id)).toEqual(["changes", "files"]);
    const host = document.createElement("nav");
    host.innerHTML = directoryRailHtml(DIRECTORY_TABS, "changes");
    const [changes, files] = [...host.querySelectorAll("[data-tab]")];
    // The sheet hides the word where the row has no room for it, so the tooltip
    // and the accessible name carry it too.
    expect(changes.querySelector(".dirtab-label").textContent).toBe("Changes");
    expect(changes.querySelector("svg")).toBeTruthy();
    expect(changes.innerHTML).toContain("git-graph");
    expect(changes.getAttribute("title")).toBe("Changes");
    expect(changes.getAttribute("aria-label")).toBe("Changes");
    expect(files.getAttribute("aria-label")).toBe("Files");
    expect(files.innerHTML).toContain('class="lucide lucide-folder"');
  });

  it("says which face the surface is standing on, to the eye and to the reader", () => {
    const host = document.createElement("nav");
    host.innerHTML = directoryRailHtml(DIRECTORY_TABS, "files");
    const [changes, files] = [...host.querySelectorAll("[data-tab]")];
    expect(files.classList.contains("active")).toBe(true);
    expect(files.getAttribute("aria-selected")).toBe("true");
    expect(changes.getAttribute("aria-selected")).toBe("false");
    // One stop on the rail, not one per tab: the arrows move within it.
    expect(files.getAttribute("tabindex")).toBe("0");
    expect(changes.getAttribute("tabindex")).toBe("-1");
  });
});

describe("the directory rail", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("lays the faces out as a horizontal tablist", () => {
    const { host, tabs } = mount();
    const list = host.querySelector("[role='tablist']");
    expect(list.getAttribute("aria-orientation")).toBe("horizontal");
    // The tablist owns the tabs and nothing else: the sidebar toggle beside it
    // is a button of the rail, not a cell of the list.
    expect([...list.children]).toEqual(tabs());
  });

  it("reports the face that was pressed", () => {
    const { onSelect, tabs } = mount();
    tabs()[1].click();
    expect(onSelect).toHaveBeenCalledWith("files");
  });

  it("walks the rail with the arrows, wrapping at either end", () => {
    const { onSelect, tabs } = mount();
    tabs()[0].focus();
    press(tabs()[0], "ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith("files");
    expect(document.activeElement).toBe(tabs()[1]);
    press(tabs()[1], "ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith("changes");
    press(tabs()[0], "ArrowLeft");
    expect(onSelect).toHaveBeenLastCalledWith("files");
  });

  it("jumps to either end of the rail", () => {
    const { onSelect, tabs } = mount();
    tabs()[0].focus();
    press(tabs()[0], "End");
    expect(onSelect).toHaveBeenLastCalledWith("files");
    press(tabs()[1], "Home");
    expect(onSelect).toHaveBeenLastCalledWith("changes");
  });

  it("leaves a key it does not answer for to the page", () => {
    const { onSelect, tabs } = mount();
    press(tabs()[0], "ArrowDown");
    expect(onSelect).not.toHaveBeenCalled();
  });

  // A press changes the route, and the surface answers by painting the rail
  // again for the new face. That paint rewrites the cells, so the one the
  // keyboard was standing on is gone; the keyboard has to be handed the cell
  // that took its place, or the second arrow lands on nothing (measured in the
  // browser: ArrowRight worked once, ArrowLeft then did nothing).
  it("keeps the keyboard on the rail when a press repaints it", () => {
    const host = document.createElement("nav");
    document.body.appendChild(host);
    const onSelect = vi.fn((tab) => paintDirectoryRail(host, { active: tab, onSelect }));
    paintDirectoryRail(host, { active: "changes", onSelect });
    host.querySelector("[data-tab=changes]").focus();
    press(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(host.querySelector("[data-tab=files]"));
    press(document.activeElement, "ArrowLeft");
    expect(onSelect).toHaveBeenLastCalledWith("changes");
    expect(document.activeElement).toBe(host.querySelector("[data-tab=changes]"));
  });

  it("repaints in place, with only the faces the directory has", () => {
    const { host, onSelect } = mount();
    paintDirectoryRail(host, { tabs: DIRECTORY_TABS.filter((tab) => tab.id === "files"), active: "files", onSelect });
    const tabs = [...host.querySelectorAll("[data-tab]")];
    expect(tabs.map((tab) => tab.dataset.tab)).toEqual(["files"]);
    tabs[0].click();
    expect(onSelect).toHaveBeenCalledWith("files");
  });
});

// The pane's list column — the file tree, the commit rail — folds away from one
// control at the end of the navigation, so the detail can take the whole width.
// One state for the rail, whichever face is showing, kept in this browser.
describe("the sidebar toggle", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
  });

  it("ends the row, a button outside the tablist, reachable by Tab", () => {
    const { host, toggle } = mount();
    const button = toggle();
    expect(host.lastElementChild).toBe(button);
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.hasAttribute("role")).toBe(false);
    expect(button.hasAttribute("tabindex")).toBe(false);
    expect(button.closest("[role='tablist']")).toBeNull();
    // Icon-only, like the faces above it: the words are its name and tooltip.
    expect(button.textContent.trim()).toBe("");
    expect(button.querySelector("svg")).toBeTruthy();
  });

  it("starts expanded, and says what pressing it does", () => {
    const { host, toggle } = mount();
    expect(host.dataset.sidebar).toBe("expanded");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-label")).toBe("Collapse sidebar");
    expect(toggle().getAttribute("title")).toBe("Collapse sidebar");
    expect(toggle().innerHTML).toContain("panel-left-close");
  });

  it("collapses and expands the sidebar, keeping the control's words in step", () => {
    const { host, toggle } = mount();
    toggle().click();
    expect(host.dataset.sidebar).toBe("collapsed");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().getAttribute("aria-label")).toBe("Expand sidebar");
    expect(toggle().getAttribute("title")).toBe("Expand sidebar");
    expect(toggle().innerHTML).toContain("panel-left-open");
    toggle().click();
    expect(host.dataset.sidebar).toBe("expanded");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-label")).toBe("Collapse sidebar");
  });

  it("keeps the keyboard on the control it pressed", () => {
    const { toggle } = mount();
    toggle().focus();
    toggle().click();
    expect(document.activeElement).toBe(toggle());
  });

  it("changes no face when it is pressed", () => {
    const { onSelect, toggle } = mount();
    toggle().click();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("is not in the arrow ring: the arrows walk the faces and never land on it", () => {
    const { onSelect, tabs, toggle } = mount({ active: "files" });
    tabs()[1].focus();
    press(tabs()[1], "ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith("changes");
    expect(document.activeElement).toBe(tabs()[0]);
    press(tabs()[0], "End");
    expect(document.activeElement).toBe(tabs()[1]);
    onSelect.mockClear();
    toggle().focus();
    press(toggle(), "ArrowLeft");
    press(toggle(), "Home");
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(toggle());
  });

  it("remembers the choice in this browser, under one key", () => {
    const { toggle } = mount();
    toggle().click();
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("true");
    toggle().click();
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("false");
    expect(localStorage.length).toBe(1);
  });

  it("paints the remembered choice, on a new rail and on a repaint for the other face", () => {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "true");
    const { host, onSelect, toggle } = mount();
    expect(host.dataset.sidebar).toBe("collapsed");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    toggle().click();
    // One state per rail, not per face: switching faces repaints the rail and
    // the choice stands.
    paintDirectoryRail(host, { active: "files", onSelect });
    expect(host.dataset.sidebar).toBe("expanded");
    expect(toggle().getAttribute("aria-label")).toBe("Collapse sidebar");
    toggle().click();
    paintDirectoryRail(host, { active: "changes", onSelect });
    expect(host.dataset.sidebar).toBe("collapsed");
    expect(toggle().getAttribute("aria-label")).toBe("Expand sidebar");
  });

  it("keeps the keyboard on the control across a repaint of the rail", () => {
    const { host, onSelect, toggle } = mount();
    toggle().focus();
    paintDirectoryRail(host, { active: "files", onSelect });
    expect(document.activeElement).toBe(toggle());
  });

  it("paints both faces and an expanded toggle when the browser denies the store itself", () => {
    // A denied origin throws on READING localStorage, before there is an
    // object whose getItem could be guarded (SecurityError).
    const own = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      const { host, tabs, toggle } = mount();
      expect(tabs().map((tab) => tab.dataset.tab)).toEqual(["changes", "files"]);
      expect(host.dataset.sidebar).toBe("expanded");
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
      toggle().click();
      expect(host.dataset.sidebar).toBe("collapsed");
    } finally {
      if (own) Object.defineProperty(globalThis, "localStorage", own);
      else delete globalThis.localStorage;
    }
  });

  it("works for the mount when this browser keeps nothing", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const { host, toggle } = mount({ storage: blocked });
    expect(host.dataset.sidebar).toBe("expanded");
    toggle().click();
    expect(host.dataset.sidebar).toBe("collapsed");
  });
});

// #174: "Tasks moved to the rail as an icon along with the settings. Making the
// left rail the workspace navigation." A workspace's rail is Changes, Files and
// Tasks, with Settings and the sidebar toggle after them.
describe("the workspace's rail", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
  });

  const mountWorkspace = (options = {}) => {
    const onOpen = vi.fn();
    const mounted = mount({ tabs: WORKSPACE_TABS, settings: { onOpen }, ...options });
    return { ...mounted, onOpen, settings: () => mounted.host.querySelector("[data-rail-settings]") };
  };

  it("lists Changes, Files and Tasks, Tasks as an icon wearing a count bubble", () => {
    expect(WORKSPACE_TABS.map((tab) => tab.id)).toEqual(["changes", "files", "tasks"]);
    const { tabs } = mountWorkspace();
    const tasks = tabs()[2];
    expect(tasks.getAttribute("aria-label")).toBe("Tasks");
    expect(tasks.innerHTML).toContain("lucide-square-check");
    expect(tasks.innerHTML).not.toContain("circle");
    expect(tasks.querySelector(".badge.dirtab-count")).not.toBeNull();
    // Changes and Files carry no count.
    expect(tabs()[0].querySelector(".badge")).toBeNull();
  });

  it("stands Settings after the faces, outside the tablist, before the sidebar toggle", () => {
    const { host, tabs, settings, toggle } = mountWorkspace();
    expect([...host.querySelector("[role='tablist']").children]).toEqual(tabs());
    expect(settings().getAttribute("aria-label")).toBe("Workspace settings");
    expect(settings().innerHTML).toContain("lucide-settings");
    expect(settings().closest("[role='tablist']")).toBeNull();
    expect(host.lastElementChild).toBe(toggle());
    expect(settings().querySelector(".dirtab-label").textContent).toBe("Settings");
  });

  it("opens the settings from its cog, and changes no face doing it", () => {
    const { onOpen, onSelect, settings } = mountWorkspace();
    settings().click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("walks Changes, Files and Tasks with the arrows, and never lands on Settings", () => {
    const { onSelect, tabs } = mountWorkspace();
    tabs()[1].focus();
    press(tabs()[1], "ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith("tasks");
    press(tabs()[2], "ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith("changes");
  });

  // A bridge that carries no tasks hides the Tasks face; the arrows walk the
  // faces that are drawn.
  it("skips a hidden face", () => {
    const { onSelect, tabs } = mountWorkspace();
    tabs()[2].hidden = true;
    tabs()[1].focus();
    press(tabs()[1], "ArrowRight");
    expect(onSelect).toHaveBeenLastCalledWith("changes");
    press(tabs()[0], "End");
    expect(onSelect).toHaveBeenLastCalledWith("files");
  });

  it("marks Tasks as the face the workspace is standing on", () => {
    const { tabs } = mountWorkspace({ active: "tasks" });
    expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
  });

  it("is drawn with no Settings where the surface names none, as the branch checkout does", () => {
    const { host } = mount();
    expect(host.querySelector("[data-rail-settings]")).toBeNull();
  });

  // A CSS fact jsdom cannot see: `.dirtab` sets display, which beats the UA's
  // [hidden] rule, so a hidden face needs a rule of its own.
  it("hides a hidden face by its own rule, because the cell sets display", () => {
    const css = readFileSync(resolve("src/styles/shell.css"), "utf8");
    expect(css).toMatch(/\.dirtab \{[^}]*display:flex/);
    expect(css).toMatch(/\.dirtab\[hidden\] \{[^}]*display:none/);
    expect(css).toMatch(/\.dirtab-count:empty \{[^}]*display:none/);
  });
});

// #274: a project stands on the same rail — Tasks, Changes and Files, then its
// Settings — and no sidebar toggle, having no list column to fold.
describe("the project's rail", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
  });

  const mountProject = () => {
    const onOpen = vi.fn();
    const mounted = mount({ tabs: PROJECT_TABS, active: "tasks", settings: { onOpen, label: "Project settings" }, sidebar: false });
    return { ...mounted, onOpen, settings: () => mounted.host.querySelector("[data-rail-settings]") };
  };

  it("lists the project's three faces", () => {
    expect(PROJECT_TABS.map((tab) => tab.id)).toEqual(["tasks", "changes", "files"]);
    const { tabs } = mountProject();
    expect(tabs().map((tab) => tab.getAttribute("aria-label"))).toEqual(["Tasks", "Changes", "Files"]);
    expect(tabs()[0].querySelector(".badge.dirtab-count")).not.toBeNull();
  });

  it("names its own settings, and draws no sidebar toggle", () => {
    const { host, settings, toggle, onOpen } = mountProject();
    expect(settings().getAttribute("aria-label")).toBe("Project settings");
    expect(toggle()).toBeNull();
    expect(host.dataset.sidebar).toBeUndefined();
    settings().click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

// Where the header has no room for a row (styles/shell.css) the same cells hang
// from one trigger, as a menu of icons and words.
describe("the navigation menu", () => {
  beforeEach(() => {
    document.body.innerHTML = '<button id="elsewhere"></button>';
    localStorage.clear();
  });

  const mountMenu = (options = {}) => {
    const onOpen = vi.fn();
    const mounted = mount({ tabs: WORKSPACE_TABS, settings: { onOpen }, ...options });
    const trigger = () => mounted.host.querySelector("[data-rail-menu]");
    const settings = () => mounted.host.querySelector("[data-rail-settings]");
    return { ...mounted, onOpen, trigger, settings, isOpen: () => mounted.host.dataset.menu === "open" };
  };

  it("names the open face on its trigger and holds every face and Settings", () => {
    const { host, trigger, settings, tabs, isOpen } = mountMenu({ active: "files" });
    expect(trigger().getAttribute("aria-label")).toBe("Navigation menu, Files");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().innerHTML).toContain("lucide-folder");
    const menu = host.querySelector(`#${trigger().getAttribute("aria-controls")}`);
    expect([...tabs(), settings()].every((cell) => menu.contains(cell))).toBe(true);
    // The list column's toggle works the page, so it stays in reach outside.
    expect(menu.contains(host.querySelector("[data-sidebar-toggle]"))).toBe(false);
    expect(isOpen()).toBe(false);
  });

  it("opens onto the open face and gives the keyboard back on Escape", () => {
    const { host, trigger, tabs, isOpen } = mountMenu({ active: "files" });
    trigger().click();
    expect(isOpen()).toBe(true);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("[role='tablist']").getAttribute("aria-orientation")).toBe("vertical");
    expect(document.activeElement).toBe(tabs()[1]);
    press(document.activeElement, "Escape");
    expect(isOpen()).toBe(false);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("[role='tablist']").getAttribute("aria-orientation")).toBe("horizontal");
    expect(document.activeElement).toBe(trigger());
  });

  it("walks every item with up and down, and opens none of them doing it", () => {
    const { trigger, tabs, settings, onSelect } = mountMenu({ active: "tasks" });
    trigger().click();
    press(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(settings());
    press(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(tabs()[0]);
    press(document.activeElement, "End");
    expect(document.activeElement).toBe(settings());
    press(document.activeElement, "ArrowUp");
    expect(document.activeElement).toBe(tabs()[2]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("closes on a selection, with the keyboard on the trigger across the repaint", () => {
    const { host, trigger, tabs, onSelect, isOpen } = mountMenu();
    onSelect.mockImplementation((active) => paintDirectoryRail(host, { tabs: WORKSPACE_TABS, active, onSelect }));
    trigger().click();
    tabs()[1].click();
    expect(onSelect).toHaveBeenCalledWith("files");
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-label")).toBe("Navigation menu, Files");
  });

  it("closes before opening the settings", () => {
    const { trigger, settings, onOpen, isOpen } = mountMenu();
    trigger().click();
    settings().click();
    expect(isOpen()).toBe(false);
    expect(onOpen).toHaveBeenCalledWith(settings());
  });

  it("closes on a press or a focus outside, and leaves the keyboard there", () => {
    const { trigger, isOpen } = mountMenu();
    const elsewhere = document.querySelector("#elsewhere");
    trigger().click();
    elsewhere.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    expect(isOpen()).toBe(false);
    trigger().click();
    elsewhere.focus();
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(elsewhere);
  });

  it("stays open, on the same item, when the surface repaints under it", () => {
    const { host, trigger, tabs, onSelect, isOpen } = mountMenu();
    trigger().click();
    press(document.activeElement, "ArrowDown");
    paintDirectoryRail(host, { tabs: WORKSPACE_TABS, active: "changes", onSelect });
    expect(isOpen()).toBe(true);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(tabs()[1]);
  });

  it("does not outlive the surface that opened it", async () => {
    const { host, trigger, isOpen } = mountMenu();
    trigger().click();
    releaseDirectoryRail(host);
    await Promise.resolve();
    expect(isOpen()).toBe(false);
    expect(host.children).toHaveLength(0);
  });

  it("says a face's count on the trigger too", () => {
    const { host, tabs, trigger } = mountMenu();
    paintFaceCount(tabs()[2], 4);
    expect(tabs()[2].querySelector(".dirtab-count").textContent).toBe("4");
    expect(trigger().querySelector(".dirtab-count").textContent).toBe("4");
    paintFaceCount(tabs()[2], 0);
    expect([...host.querySelectorAll(".dirtab-count")].map((badge) => badge.textContent)).toEqual(["", ""]);
  });

  it("announces the mark and full count on the Tasks tab and menu button, then restores both names", () => {
    const { tabs, trigger } = mountMenu();
    const tab = tabs()[2];
    const controls = [tab, trigger()];
    const names = controls.map((control) => control.getAttribute("aria-label"));
    paintFaceCount(tab, 123, { asks: 0, updates: 1 });
    controls.forEach((control, index) => {
      expect(control.querySelector(".dirtab-count").textContent).toBe("!99+");
      expect(control.getAttribute("aria-label")).toBe(`${names[index]}, 1 update, 123 unread`);
    });
    paintFaceCount(tab, 0);
    expect(controls.map((control) => control.getAttribute("aria-label"))).toEqual(names);
  });

  it("counts on a cell the rail has since let go", () => {
    const { host, tabs } = mountMenu();
    const cell = tabs()[2];
    host.innerHTML = "";
    paintFaceCount(cell, 4);
    expect(cell.querySelector(".dirtab-count").textContent).toBe("4");
  });

  it("marks Settings as the page where the surface stands on it", () => {
    const { trigger, settings } = mountMenu({ active: null, settings: { onOpen: vi.fn(), current: true } });
    expect(settings().getAttribute("aria-current")).toBe("page");
    expect(settings().classList.contains("active")).toBe(true);
    expect(trigger().getAttribute("aria-label")).toBe("Navigation menu, Settings");
    expect(trigger().innerHTML).toContain("lucide-settings");
  });
});
