// @vitest-environment jsdom
// #1967: a greyed side is out of reach but for the controls marked to stay
// usable over its shade, and using one of those does not turn to the side.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setFocusedSide, focusedSide, watchFocusedSide } from "../src/core/focusedSide.js";
import { createShadeCover } from "../src/core/shadeCover.js";

let cover;
let onLostFocus;
const at = (id) => document.getElementById(id);
const inertIds = () => [...document.querySelectorAll("[inert]")].map((node) => node.id);
const afterMutations = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const mark = (on) => at("voice").toggleAttribute("data-over-shade", on);

beforeEach(() => {
  document.body.innerHTML = `<div id="view">
    <div id="head"><div id="bar"><button id="agents"></button><div id="slot"><div id="voice"><button id="mute"></button></div></div></div><nav id="rail"></nav></div>
    <main id="body"><button id="tool"></button></main>
    <div id="shade"></div></div>`;
  onLostFocus = vi.fn();
  cover = createShadeCover(at("view"), at("shade"), onLostFocus);
});
afterEach(() => cover.lift());

it("covers each part of the side whole while nothing in it stays usable", () => {
  cover.cover();
  expect(inertIds()).toEqual(["head", "body"]);
  cover.lift();
  expect(inertIds()).toEqual([]);
});

it("covers everything beside a control that stays usable", () => {
  mark(true);
  cover.cover();
  expect(inertIds()).toEqual(["agents", "rail", "body"]);
  cover.lift();
  expect(inertIds()).toEqual([]);
  expect(document.querySelectorAll("[data-shade-way]").length).toBe(0);
});

it("follows a control that starts and stops being usable, and a redraw around it", async () => {
  cover.cover();
  mark(true);
  await afterMutations();
  expect(inertIds()).toEqual(["agents", "rail", "body"]);

  at("agents").remove();
  at("slot").insertAdjacentHTML("beforebegin", '<button id="redrawn"></button>');
  await afterMutations();
  expect(inertIds()).toEqual(["redrawn", "rail", "body"]);

  mark(false);
  await afterMutations();
  expect(inertIds()).toEqual(["head", "body"]);
  cover.lift();
  mark(true);
  await afterMutations();
  expect(inertIds()).toEqual([]);
});

it("keeps focus on a control that stays usable, and gives it up only when that control is covered", async () => {
  mark(true);
  at("mute").focus();
  cover.cover();
  expect(document.activeElement).toBe(at("mute"));
  expect(onLostFocus).not.toHaveBeenCalled();
  mark(false);
  await afterMutations();
  expect(document.activeElement).toBe(document.body);
  expect(onLostFocus).toHaveBeenCalledTimes(1);
});

it("leaves alone what was inert before the shade came", () => {
  at("rail").toggleAttribute("inert", true);
  mark(true);
  cover.cover();
  cover.lift();
  expect(inertIds()).toEqual(["rail"]);
});

it.each(["click", "focusin", "keydown", "input"])("does not take a %s on a usable control as a turn to its side", (type) => {
  const stop = watchFocusedSide();
  const send = () => at("mute").dispatchEvent(new Event(type, { bubbles: true }));
  mark(true);
  setFocusedSide("chat");
  send();
  expect(focusedSide()).toBe("chat");
  mark(false);
  send();
  expect(focusedSide()).toBe("page");
  stop();
});
