/** @vitest-environment jsdom */
// The pill of categories under a conversation's header and the panel it opens
// (#231, for tasks and #212's agent chat). Chromium holds the geometry and the
// motion (test/browser/floatingPanelsLayout.test.js).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountFloatingPanels } from "../src/core/floatingPanels.js";

const SUBTASKS = { id: "subtasks", label: "Sub-tasks", icon: "<svg></svg>", count: 3 };
const WAITING = { id: "waiting", label: "Prerequisites", icon: "<svg></svg>", count: 1 };

let root, host, panels, painted, opened;
const pills = () => [...host.querySelectorAll("[data-floating-panel]")];
const pill = (id) => host.querySelector(`[data-floating-panel="${id}"]`);
const region = () => host.querySelector('[role="region"]');
const clip = () => region().parentElement;
const body = () => host.querySelector("[data-floating-panels-body]");
const titleButton = () => host.querySelector("[data-floating-panels-switch]");
const menuItems = () => [...document.querySelectorAll(".popup-menu .mi")];
const key = (target, name, over = {}) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...over });
  target.dispatchEvent(event);
  return event;
};
const field = () => document.querySelector("textarea");

function mount(categories = [SUBTASKS, WAITING]) {
  panels = mountFloatingPanels(host, {
    label: "Task relationships",
    paintPanel(target, id) { painted.push(id); target.textContent = `${id} rows`; },
    onOpenChange: (id) => opened.push(id),
  });
  panels.sync(categories);
}

beforeEach(() => {
  painted = [];
  opened = [];
  document.body.innerHTML = '<div id="root"><header></header><div id="host"></div><div id="scroll"></div><textarea></textarea></div><button id="elsewhere"></button>';
  root = document.querySelector("#root");
  host = document.querySelector("#host");
});
afterEach(() => { panels?.dispose(); panels = null; });

describe("the bar", () => {
  it("names each category with its count, in the order it was given", () => {
    mount();
    expect(host.hidden).toBe(false);
    expect(pills().map((button) => button.getAttribute("aria-label"))).toEqual(["Sub-tasks, 3", "Prerequisites, 1"]);
    expect(pills().map((button) => button.querySelector(".floating-pill-count").textContent)).toEqual(["3", "1"]);
    expect(pill("waiting").title).toBe("Prerequisites");
    expect(host.querySelector('[role="group"]').getAttribute("aria-label")).toBe("Task relationships");
  });

  it("opens the first category with the chevron and closes whichever is open", () => {
    mount();
    const toggle = host.querySelector("[data-floating-panels-toggle]");
    toggle.click();
    expect(panels.openId()).toBe("subtasks");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    pill("waiting").click();
    toggle.click();
    expect(panels.openId()).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("goes away with its last category and comes back with the next", () => {
    mount([]);
    expect(host.hidden).toBe(true);
    panels.sync([WAITING]);
    expect(host.hidden).toBe(false);
    expect(pills()).toHaveLength(1);
  });

  it("keeps a button's element and focus while its count changes", () => {
    mount();
    const button = pill("subtasks");
    button.focus();
    panels.sync([{ ...SUBTASKS, count: 4 }, WAITING]);
    expect(pill("subtasks")).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Sub-tasks, 4");
  });

  it("escapes the names it is given", () => {
    mount([{ ...SUBTASKS, label: '<img src=x onerror="1">' }]);
    panels.open("subtasks");
    expect(host.querySelector("img")).toBeNull();
  });
});

describe("opening and closing", () => {
  it("opens the pressed category, and a second press closes it", () => {
    mount();
    expect(clip().inert).toBe(true);
    pill("subtasks").click();
    expect(panels.openId()).toBe("subtasks");
    expect(clip().inert).toBe(false);
    expect(region().getAttribute("aria-label")).toBe("Sub-tasks");
    expect(body().textContent).toBe("subtasks rows");
    expect(pill("subtasks").getAttribute("aria-expanded")).toBe("true");
    expect(pill("subtasks").getAttribute("aria-controls")).toBe(region().id);
    expect(pill("waiting").getAttribute("aria-expanded")).toBe("false");

    pill("subtasks").click();
    expect(panels.openId()).toBeNull();
    expect(clip().inert).toBe(true);
    expect(pill("subtasks").getAttribute("aria-expanded")).toBe("false");
    expect(opened).toEqual(["subtasks", null]);
  });

  it("switches in place when another category is pressed, with a fresh body", () => {
    mount();
    pill("subtasks").click();
    const first = body();
    pill("waiting").click();
    expect(panels.openId()).toBe("waiting");
    expect(body()).not.toBe(first);
    expect(body().textContent).toBe("waiting rows");
    expect(opened).toEqual(["subtasks", "waiting"]);
  });

  it("keeps the open body between syncs and asks for it to be painted again", () => {
    mount();
    panels.open("subtasks");
    const kept = body();
    kept.append(document.createElement("i"));
    painted = [];
    const paint = vi.fn();
    panels.dispose();
    panels = mountFloatingPanels(host, { label: "x", paintPanel: paint });
    panels.sync([SUBTASKS]);
    panels.open("subtasks");
    const element = body();
    element.innerHTML = "<b>held</b>";
    panels.sync([{ ...SUBTASKS, count: 9 }]);
    expect(paint).toHaveBeenLastCalledWith(element, "subtasks");
    expect(body()).toBe(element);
    expect(element.innerHTML).toBe("<b>held</b>");
  });

  it("paints nothing while it is closed, and ignores a category it does not have", () => {
    mount();
    panels.sync([SUBTASKS, WAITING]);
    panels.open("nowhere");
    expect(painted).toEqual([]);
    expect(panels.openId()).toBeNull();
  });

  it("returns focus from the panel when its category disappears", () => {
    mount();
    panels.open("waiting");
    titleButton().focus();
    panels.sync([SUBTASKS]);
    expect(document.activeElement).toBe(pill("subtasks"));
  });

  it("closes when the open category empties", () => {
    mount();
    panels.open("waiting");
    panels.sync([SUBTASKS]);
    expect(panels.openId()).toBeNull();
    expect(opened).toEqual(["waiting", null]);
  });

  it("keeps keyboard focus on the chevron when closing", () => {
    mount();
    panels.open("waiting");
    const close = host.querySelector("[data-floating-panels-toggle]");
    close.focus();
    close.click();
    expect(panels.openId()).toBeNull();
    expect(document.activeElement).toBe(close);
  });
});

describe("Escape", () => {
  it("closes from the reply box and leaves the caret there", () => {
    mount();
    panels.open("subtasks");
    field().focus();
    const event = key(field(), "Escape");
    expect(panels.openId()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(field());
  });

  it("closes when nothing holds the focus, ahead of the page's own handlers", () => {
    mount();
    panels.open("subtasks");
    const seen = vi.fn((event) => event.defaultPrevented);
    document.addEventListener("keydown", seen);
    key(document.body, "Escape");
    document.removeEventListener("keydown", seen);
    expect(panels.openId()).toBeNull();
    expect(seen).toHaveReturnedWith(true);
  });

  it.each([
    ["something nearer took it", () => {
      field().addEventListener("keydown", (event) => event.preventDefault(), { once: true });
      return key(field(), "Escape");
    }],
    ["text is being composed", () => key(field(), "Escape", { isComposing: true })],
    ["it was pressed in another part of the page", () => key(document.querySelector("#elsewhere"), "Escape")],
  ])("stays open when %s", (_name, press) => {
    mount();
    panels.open("subtasks");
    press();
    expect(panels.openId()).toBe("subtasks");
  });

  it("is left alone while the panel is closed", () => {
    mount();
    expect(key(field(), "Escape").defaultPrevented).toBe(false);
  });
});

describe("the reply box", () => {
  it("keeps the caret when a category is pressed", () => {
    mount();
    field().focus();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    pill("subtasks").dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });

  it("does not close the panel by taking focus or by typing", () => {
    mount();
    panels.open("subtasks");
    field().focus();
    field().dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector("#scroll").click();
    expect(panels.openId()).toBe("subtasks");
  });
});

describe("the title", () => {
  it("offers every category and switches to the one chosen", () => {
    mount();
    panels.open("subtasks");
    expect(titleButton().hidden).toBe(false);
    titleButton().click();
    expect(titleButton().getAttribute("aria-expanded")).toBe("true");
    expect(menuItems().map((item) => item.querySelector(".mt").textContent)).toEqual(["Sub-tasks", "Prerequisites"]);
    menuItems()[1].click();
    expect(panels.openId()).toBe("waiting");
    expect(document.activeElement).toBe(titleButton());
    expect(titleButton().textContent.trim()).toBe("Prerequisites");
  });

  it("closes only the menu on the first Escape", () => {
    mount();
    panels.open("subtasks");
    titleButton().click();
    key(document.activeElement, "Escape");
    expect(menuItems()).toHaveLength(0);
    expect(panels.openId()).toBe("subtasks");
  });

  it("is plain text when there is nothing to switch to", () => {
    mount();
    panels.open("subtasks");
    titleButton().click();
    panels.sync([SUBTASKS]);
    expect(menuItems()).toHaveLength(0);
    expect(titleButton().hidden).toBe(true);
    expect(host.querySelector("[data-floating-panels-title]").textContent).toBe("Sub-tasks");
    expect(host.querySelector("[data-floating-panels-title]").hidden).toBe(false);
  });
});

it("takes everything it added away again", () => {
  mount();
  panels.open("subtasks");
  panels.dispose();
  expect(host.childElementCount).toBe(0);
  expect(key(field(), "Escape").defaultPrevented).toBe(false);
  expect(() => panels.sync([SUBTASKS])).not.toThrow();
  expect(host.childElementCount).toBe(0);
  expect(root.isConnected).toBe(true);
});
