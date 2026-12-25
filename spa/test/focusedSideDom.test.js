// @vitest-environment jsdom
// #470: which side the reader is on. A press, typing or a tab into a side
// turns to it; hovering, scrolling, the list, menus and the shade do not.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { focusedSide, setFocusedSide, subscribeFocusedSide, watchFocusedSide } from "../src/core/focusedSide.js";

let stop;
beforeEach(() => {
  document.body.innerHTML = `<aside id="inbox-rail"><button id="row"></button></aside>
    <section id="conversation-host"><textarea id="draft"></textarea><div data-mismatch-shade><button id="shade"></button></div></section>
    <div id="view"><p id="words"></p><button id="tool"></button></div><div class="tbmenu"><button id="menu"></button></div>`;
  stop = watchFocusedSide();
});
afterEach(() => stop());
const at = (id) => document.getElementById(id);
const send = (id, type) => at(id).dispatchEvent(new Event(type, { bubbles: true }));

it("starts on the page", () => expect(focusedSide()).toBe("page"));

it.each(["click", "focusin", "keydown", "input"])("follows a %s into either side", (type) => {
  send("draft", type);
  expect(focusedSide()).toBe("chat");
  send("tool", type);
  expect(focusedSide()).toBe("page");
});

it("follows a press on plain words", () => {
  setFocusedSide("chat");
  send("words", "click");
  expect(focusedSide()).toBe("page");
});

it.each(["pointermove", "pointerover", "mouseover", "wheel", "scroll", "pointerdown", "touchstart", "touchmove"])("ignores a %s", (type) => {
  send("draft", type);
  expect(focusedSide()).toBe("page");
});

it.each(["row", "menu", "shade"])("ignores a press on the %s", (id) => {
  setFocusedSide("chat");
  send(id, "click");
  expect(focusedSide()).toBe("chat");
});

it("tells its listeners only of a change", () => {
  const listener = vi.fn();
  const leave = subscribeFocusedSide(listener);
  send("tool", "click");
  expect(listener).not.toHaveBeenCalled();
  send("draft", "click");
  send("draft", "keydown");
  expect(listener).toHaveBeenCalledTimes(1);
  leave();
});

// #532: a greyed side keeps its nav, which the reader may pass through.
it("turns to a greyed side on a press in its nav, not on focus passing through it", () => {
  at("view").insertAdjacentHTML("afterbegin", '<div id="view-head"><button id="crumb"></button></div>');
  setFocusedSide("chat");
  at("view").toggleAttribute("data-greyed", true);
  send("crumb", "focusin");
  send("crumb", "keydown");
  expect(focusedSide()).toBe("chat");
  send("crumb", "click");
  expect(focusedSide()).toBe("page");
  at("view").toggleAttribute("data-greyed", false);
  setFocusedSide("chat");
  send("crumb", "focusin");
  expect(focusedSide()).toBe("page");
});

// #1967: voice's Mute and Stop act for the whole window, wherever they stand.
it.each(["click", "focusin", "keydown", "input"])("does not take a %s on a control marked to act for the window as a turn", (type) => {
  at("tool").setAttribute("data-over-shade", "");
  setFocusedSide("chat");
  send("tool", type);
  expect(focusedSide()).toBe("chat");
  at("tool").removeAttribute("data-over-shade");
  send("tool", type);
  expect(focusedSide()).toBe("page");
});
