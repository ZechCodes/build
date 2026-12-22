// @vitest-environment jsdom
// When a scroll shuts the shared popup menu. A scroll event trails the scroll
// that caused it, so one can land just after the menu opened over a list that
// has already come to rest (#206).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPopupMenu } from "../src/core/popupMenu.js";

let menu, list, owner, onOpenChange, top;
const popup = () => document.querySelector('[role="menu"]');
const scrolled = (target = list) => target.dispatchEvent(new Event("scroll"));

beforeEach(() => {
  document.body.innerHTML = '<div id="list"><button>Actions</button></div>';
  list = document.querySelector("#list");
  owner = list.firstElementChild;
  top = 100;
  owner.getBoundingClientRect = () => new DOMRect(20, top, 30, 30);
  onOpenChange = vi.fn();
  menu = createPopupMenu(document, { title: "Actions", className: "test-menu", onChoose: vi.fn(), onOpenChange });
  owner.focus();
  menu.show(owner, [{ id: "one", label: "One" }, { id: "two", label: "Two" }], () => ({ x: 0, y: 0 }));
});
afterEach(() => { menu.dispose(); document.body.innerHTML = ""; });

it("stays open, with its focus, through a late scroll event that moved nothing", () => {
  const focused = document.activeElement;
  scrolled();
  scrolled(document);
  expect(popup()).not.toBeNull();
  expect(menu.owner()).toBe(owner);
  expect(document.activeElement).toBe(focused);
  expect(focused.dataset.action).toBe("one");
  expect(onOpenChange).toHaveBeenCalledTimes(1);
});

it("shuts when a scroll moves its owner, even after a late event", () => {
  scrolled();
  top -= 40;
  scrolled();
  expect(popup()).toBeNull();
  expect(onOpenChange).toHaveBeenLastCalledWith(owner, false);
});

it("shuts on a scroll once its owner has gone", () => {
  owner.remove();
  scrolled();
  expect(popup()).toBeNull();
});

it("measures the owner afresh each time it opens", () => {
  menu.close();
  top = 300;
  menu.show(owner, [{ id: "one", label: "One" }], () => ({ x: 0, y: 0 }));
  scrolled();
  expect(popup()).not.toBeNull();
});
