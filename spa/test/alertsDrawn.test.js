// @vitest-environment jsdom
// Which alerts the user can see on the page (#2023).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { alertsDrawnIn, drawsAlert, markDrawn } from "../src/core/alertsDrawn.js";

const box = (top, bottom, left = 0, right = 300) => ({ top, bottom, left, right, width: right - left, height: bottom - top });
const at = (element, ...edges) => { element.getBoundingClientRect = () => box(...edges); return element; };
const drawnIn = (pane) => [...alertsDrawnIn(document.querySelector(pane))];
const drawn = () => drawnIn("#pane").length > 0;
const words = () => document.querySelector("[data-draws-alert]");

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(box(0, 40));
  document.body.innerHTML = `<div id="pane"><section><p${drawsAlert({ id: "al-1" })}>Three tries or five?</p></section></div>
    <div id="other"><p${drawsAlert({ id: "al-2" })}>Which queue?</p></div>`;
});
afterEach(() => { vi.restoreAllMocks(); });

it("finds the alerts by their IDs, in the part of the page asked about", () => {
  expect(drawnIn("#pane")).toEqual(["al-1"]);
  expect(drawnIn("body")).toEqual(["al-1", "al-2"]);
  expect(drawnIn("#gone")).toEqual([]);
});

it("marks nothing without an alert, and escapes the ID", () => {
  expect(drawsAlert(null)).toBe("");
  expect(drawsAlert({ id: '"><b>' })).toBe(' data-draws-alert="&quot;&gt;&lt;b&gt;"');
});

it("goes by the alert an element was last given", () => {
  markDrawn(words(), { id: "al-3" });
  expect(drawnIn("#pane")).toEqual(["al-3"]);
});

it.each([
  ["hidden", (part) => { part.hidden = true; }],
  ["folded away", (part) => { part.inert = true; part.setAttribute("inert", ""); }],
  ["on its way out", (part) => part.setAttribute("data-exiting", "")],
  ["a new message still folded to its first words", (part) => part.classList.add("thread-arrival-folded")],
])("leaves out what is %s", (_, putAway) => {
  putAway(document.querySelector("section"));
  expect(drawn()).toBe(false);
});

it("leaves out what the style sheet hides", () => {
  words().checkVisibility = () => false;
  expect(drawn()).toBe(false);
});

it.each([["above", [-40, 0]], ["below", [window.innerHeight, window.innerHeight + 40]], ["beside", [0, 40, window.innerWidth, window.innerWidth + 300]], ["of no size", [10, 10]]])(
  "leaves out what stands %s in the window", (_, edges) => {
    at(words(), ...edges);
    expect(drawn()).toBe(false);
  });

it("leaves out what is scrolled out of the list around it, and counts a part of it in sight", () => {
  const list = at(document.querySelector("section"), 100, 400);
  at(words(), 60, 100);
  expect(drawn()).toBe(true);
  list.style.overflow = "auto";
  expect(drawn()).toBe(false);
  at(words(), 60, 101);
  expect(drawn()).toBe(true);
});
