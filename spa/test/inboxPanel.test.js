// @vitest-environment jsdom
// The panels over the Inbox: what opens them, what closes them, and where the
// focus goes. Real pointers and layout are browser/inboxPanels.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInboxPanel } from "../src/core/inboxPanel.js";
import { HOVER_LEAVE_MS, HOVER_OPEN_MS } from "../src/core/hoverOpen.js";

let filter, search;
const at = (selector) => document.querySelector(selector);
const point = (type, target, init = {}) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "mouse" });
  target.dispatchEvent(event);
};
const hover = (target, init) => point("pointerover", target, { relatedTarget: document.body, ...init });
const key = (target, init) => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

function panel(name, extra = {}) {
  const button = at(`#${name}`);
  const made = createInboxPanel({ button, label: name, className: `${name}-panel`,
    focusTarget: () => made.element.querySelector("input"), ...extra });
  made.element.innerHTML = '<input type="text"><button type="button">Choice</button>';
  at("#inbox-header").append(made.element);
  return { ...made, button };
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.useFakeTimers();
  document.body.innerHTML = `<div id="inbox-rail"><div id="inbox-header"><button id="filter"><svg></svg></button>
    <button id="search"></button></div><div id="inbox-list"><button id="row"></button></div></div><textarea id="composer"></textarea>`;
  filter = panel("filter");
  search = panel("search", { focusOnHover: true });
});
afterEach(() => {
  filter.close();
  search.close();
  vi.useRealTimers();
});

describe("hover", () => {
  it("opens after one second of rest and not before", () => {
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS - 1);
    expect(filter.isOpen()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(HOVER_OPEN_MS).toBe(1000);
    expect(filter.isOpen()).toBe(true);
  });

  it("keeps counting while the mouse moves within the button", () => {
    hover(filter.button);
    vi.advanceTimersByTime(600);
    hover(filter.button.querySelector("svg"));
    vi.advanceTimersByTime(400);
    expect(filter.isOpen()).toBe(true);
  });

  it.each([
    ["another part of the page", () => hover(at("#row"))],
    ["out of the window", () => point("pointerout", filter.button, { relatedTarget: null })],
  ])("does not open once the mouse has gone to %s", (_place, leave) => {
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS - 1);
    leave();
    vi.advanceTimersByTime(HOVER_OPEN_MS * 2);
    expect(filter.isOpen()).toBe(false);
  });

  it.each(["touch", "pen"])("never counts a %s as hovering", (pointerType) => {
    hover(filter.button, { pointerType });
    vi.advanceTimersByTime(HOVER_OPEN_MS * 2);
    expect(filter.isOpen()).toBe(false);
  });

  it("stays open while the mouse crosses into the panel, and closes once it leaves both", () => {
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    hover(at("#row"));
    vi.advanceTimersByTime(HOVER_LEAVE_MS - 1);
    hover(filter.element);
    vi.advanceTimersByTime(HOVER_LEAVE_MS * 3);
    expect(filter.isOpen()).toBe(true);
    hover(at("#row"));
    vi.advanceTimersByTime(HOVER_LEAVE_MS);
    expect(filter.isOpen()).toBe(false);
  });

  it("keeps a panel that has been used open when the mouse leaves", () => {
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    point("pointerdown", filter.element.querySelector("button"));
    hover(at("#row"));
    vi.advanceTimersByTime(HOVER_LEAVE_MS * 3);
    expect(filter.isOpen()).toBe(true);
  });

  it("keeps the panel and gives it the focus when its button is clicked after hovering", () => {
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    filter.button.click();
    expect(filter.isOpen()).toBe(true);
    expect(document.activeElement).toBe(filter.element.querySelector("input"));
    hover(at("#row"));
    vi.advanceTimersByTime(HOVER_LEAVE_MS * 3);
    expect(filter.isOpen()).toBe(true);
    filter.button.click();
    expect(filter.isOpen()).toBe(false);
  });

  it("does not open a second time after a click closed it under the mouse", () => {
    hover(filter.button);
    point("pointerdown", filter.button);
    filter.button.click();
    filter.button.click();
    vi.advanceTimersByTime(HOVER_OPEN_MS * 2);
    expect(filter.isOpen()).toBe(false);
  });

  it("leaves the focus alone, except in search when nobody is typing", () => {
    at("#composer").focus();
    hover(search.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    expect(search.isOpen()).toBe(true);
    expect(document.activeElement).toBe(at("#composer"));
    search.close();
    at("#composer").blur();
    hover(at("#row"));
    hover(search.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    expect(document.activeElement).toBe(search.element.querySelector("input"));
  });

  it("does not replace a panel somebody is typing in", () => {
    search.button.click();
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS * 2);
    expect(filter.isOpen()).toBe(false);
    expect(search.isOpen()).toBe(true);
  });
});

describe("open and close", () => {
  it("opens at once on a click and says so on the button", () => {
    filter.button.click();
    expect(filter.isOpen()).toBe(true);
    expect(filter.button.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(filter.element.querySelector("input"));
  });

  it("closes the open panel when another opens", () => {
    filter.button.click();
    search.button.click();
    expect([filter.isOpen(), search.isOpen()]).toEqual([false, true]);
  });

  it("closes on a press outside, not on one inside", () => {
    filter.button.click();
    point("pointerdown", filter.element);
    expect(filter.isOpen()).toBe(true);
    point("pointerdown", at("#row"));
    expect(filter.isOpen()).toBe(false);
  });

  it("keeps Tab within the panel but closes when WebKit tabs out with no related target", () => {
    filter.button.click();
    const choice = filter.element.querySelector("button");
    key(document.activeElement, { key: "Tab" });
    choice.focus();
    vi.advanceTimersByTime(0);
    expect(filter.isOpen()).toBe(true);
    key(choice, { key: "Tab" });
    choice.blur();
    vi.advanceTimersByTime(0);
    expect(filter.isOpen()).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("closes on Escape and returns the focus to its button", () => {
    filter.button.click();
    key(document.activeElement);
    expect(filter.isOpen()).toBe(false);
    expect(document.activeElement).toBe(filter.button);
  });

  it("closes a hovered panel on Escape without taking the caret from a composer", () => {
    at("#composer").focus();
    hover(filter.button);
    vi.advanceTimersByTime(HOVER_OPEN_MS);
    expect(key(at("#composer")).defaultPrevented).toBe(true);
    expect(filter.isOpen()).toBe(false);
    expect(document.activeElement).toBe(at("#composer"));
  });

  it("leaves Escape to an input method that is composing", () => {
    search.button.click();
    key(document.activeElement, { isComposing: true });
    expect(search.isOpen()).toBe(true);
  });
});
