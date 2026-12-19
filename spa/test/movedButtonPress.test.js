// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepPressOnMovedButton } from "../src/core/movedButtonPress.js";

let host, button, clicked, stop;

const standAt = (node, left, top) => {
  node.getBoundingClientRect = () => ({ left, top, right: left + 30, bottom: top + 30 });
};
const fire = (target, type, x, y, over = {}) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y, ...over }));

beforeEach(() => {
  document.body.innerHTML = '<div id="host"><button><span>+</span></button><div class="empty"></div></div><p></p>';
  host = document.querySelector("#host");
  button = host.querySelector("button");
  clicked = vi.fn();
  button.addEventListener("click", clicked);
  standAt(button, 100, 700);
  stop = keepPressOnMovedButton(host);
});
afterEach(() => stop());

it("gives the click to a pressed button that moved from under a still pointer", () => {
  fire(button.firstChild, "pointerdown", 110, 710);
  standAt(button, 100, 400);
  fire(host, "click", 110, 710);
  expect(clicked).toHaveBeenCalledTimes(1);
});

it("gives it back when the release lands outside the host", () => {
  fire(button, "pointerdown", 110, 710);
  standAt(button, 100, 900);
  fire(document.querySelector("p"), "click", 110, 710);
  expect(clicked).toHaveBeenCalledTimes(1);
});

it("does not let the control under the release act as well", () => {
  const other = host.querySelector(".empty");
  const otherClicked = vi.fn();
  other.addEventListener("click", otherClicked);
  fire(button, "pointerdown", 110, 710);
  standAt(button, 100, 400);
  fire(other, "click", 110, 710);
  expect(otherClicked).not.toHaveBeenCalled();
  expect(clicked).toHaveBeenCalledTimes(1);
});

it("keeps the press through a click from the keyboard or a script", () => {
  fire(button, "pointerdown", 110, 710);
  host.querySelector(".empty").click();
  standAt(button, 100, 400);
  fire(host, "click", 110, 710);
  expect(clicked).toHaveBeenCalledTimes(1);
});

it("leaves an ordinary click to the browser", () => {
  fire(button, "pointerdown", 110, 710);
  fire(button, "click", 110, 710);
  expect(clicked).toHaveBeenCalledTimes(1);
});

it.each([
  ["the pointer left the button itself", { at: [40, 710], moved: false }],
  ["the pointer was dragged while the button moved", { at: [40, 710], moved: true }],
  ["the button still stands under the pointer", { at: [110, 710], moved: false }],
])("cancels the press when %s", (_case, { at, moved }) => {
  fire(button, "pointerdown", 110, 710);
  if (moved) standAt(button, 100, 400);
  fire(host, "click", ...at);
  expect(clicked).not.toHaveBeenCalled();
});

it.each([
  ["a press with another mouse button", () => fire(button, "pointerdown", 110, 710, { button: 2 })],
  ["a press the browser cancelled", () => { fire(button, "pointerdown", 110, 710); fire(button, "pointercancel", 110, 710); }],
  ["a press outside the host", () => fire(document.querySelector("p"), "pointerdown", 110, 710)],
])("ignores %s", (_case, press) => {
  press();
  standAt(button, 100, 400);
  fire(host, "click", 110, 710);
  expect(clicked).not.toHaveBeenCalled();
});

it("ignores a button that was removed or disabled during the press", () => {
  fire(button, "pointerdown", 110, 710);
  button.remove();
  fire(host, "click", 110, 710);
  host.append(button);
  fire(button, "pointerdown", 110, 710);
  standAt(button, 100, 400);
  button.disabled = true;
  fire(host, "click", 110, 710);
  expect(clicked).not.toHaveBeenCalled();
});

it("answers one press once, and none after it is stopped", () => {
  fire(button, "pointerdown", 110, 710);
  standAt(button, 100, 400);
  fire(host, "click", 110, 710);
  fire(host, "click", 110, 710);
  expect(clicked).toHaveBeenCalledTimes(1);
  stop();
  fire(button, "pointerdown", 110, 410);
  standAt(button, 100, 700);
  fire(host, "click", 110, 410);
  expect(clicked).toHaveBeenCalledTimes(1);
});
