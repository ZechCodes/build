// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInboxRowReveal } from "../src/core/inboxRowReveal.js";

let scroll, row, reveal, pressed;

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<div class="inbox-scroll">
    <div class="conversation-row" data-key="r">
      <button data-conversation-key="r">Read</button>
      <div data-row-actions><button data-row-action="snooze" aria-haspopup="menu">Snooze</button></div>
    </div></div>`;
  scroll = document.querySelector(".inbox-scroll");
  row = scroll.querySelector("[data-conversation-key]");
  pressed = vi.fn();
  const optionsFor = () => [{ id: "snooze", options: [{ id: "hour", label: "One hour" }] }];
  reveal = createInboxRowReveal(scroll, { modelOf: () => ({ rowActions: { optionsFor } }), onPressChange: pressed });
});
afterEach(() => {
  reveal.dispose();
  vi.useRealTimers();
});

const fire = (target, type) => target.dispatchEvent(new MouseEvent(type, {
  bubbles: true, cancelable: true, detail: 1, clientX: 50, clientY: 50,
}));

it("holds motion through release and gives a still press back to the moved row", () => {
  const opened = vi.fn();
  row.addEventListener("click", opened);
  fire(row, "pointerdown");
  row.getBoundingClientRect = () => ({ left: 0, right: 200, top: 100, bottom: 150 });
  fire(scroll, "pointerup");
  fire(scroll, "click");
  expect(opened).toHaveBeenCalledTimes(1);
  expect(pressed.mock.calls).toEqual([[true]]);
  vi.runOnlyPendingTimers();
  expect(pressed.mock.calls).toEqual([[true], [false]]);
});

it("releases motion when a scroll cancels the press or the window loses focus", () => {
  fire(row, "pointerdown");
  fire(scroll, "pointercancel");
  fire(row, "pointerdown");
  window.dispatchEvent(new Event("blur"));
  expect(pressed.mock.calls).toEqual([[true], [false], [true], [false]]);
});

it("keeps an open menu attached to its moving button through scroll correction", () => {
  const button = scroll.querySelector("[data-row-action]");
  reveal.press(button);
  const menu = document.querySelector(".inbox-row-menu");
  const focused = document.activeElement;
  button.getBoundingClientRect = () => ({ top: 100, bottom: 130, right: 200 });
  reveal.repositionMenu();
  scroll.dispatchEvent(new Event("scroll"));
  expect(menu.isConnected).toBe(true);
  expect(menu.style.top).toBe("134px");
  expect(document.activeElement).toBe(focused);
  fire(focused, "pointerdown");
  expect(pressed).toHaveBeenCalledWith(true);
});
