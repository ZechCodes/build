// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInboxMotion, motionTiming } from "../src/core/inboxMotion.js";

let reduced;
let preference;

function standAt(element, top) {
  element.getBoundingClientRect = () => ({ top });
}

/** A section with a Web Animations stand-in that records what it was asked. */
function section(top) {
  const element = document.createElement("section");
  document.body.append(element);
  standAt(element, top);
  element.played = [];
  element.animate = vi.fn((keyframes, timing) => {
    const animation = { keyframes, timing, cancel: vi.fn(() => animation.oncancel?.()) };
    element.played.push(animation);
    return animation;
  });
  return element;
}

beforeEach(() => {
  reduced = false;
  preference = { get matches() { return reduced; }, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  window.matchMedia = vi.fn(() => preference);
});

afterEach(() => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute("style");
  delete window.matchMedia;
});

it("reads its pace from the motion tokens and falls back to the agreed values", () => {
  const element = section(0);
  expect(motionTiming(element, "fast")).toEqual({ duration: 120, easing: "cubic-bezier(.2,0,0,1)" });
  expect(motionTiming(element, "panel").duration).toBe(190);
  document.documentElement.style.setProperty("--motion-panel", ".3s");
  document.documentElement.style.setProperty("--motion-fast", "80ms");
  document.documentElement.style.setProperty("--motion-ease", "linear");
  expect(motionTiming(element, "panel")).toEqual({ duration: 300, easing: "linear" });
  expect(motionTiming(element, "fast").duration).toBe(80);
  reduced = true;
  expect(motionTiming(element, "panel").duration).toBe(0);
});

it("sends a moved section from where it stood and leaves an unmoved one alone", () => {
  const motion = createInboxMotion();
  const [moved, still] = [section(400), section(40)];
  const play = motion.capture([moved, still]);
  standAt(moved, 100);
  play(new Set([moved]));
  expect(still.animate).not.toHaveBeenCalled();
  expect(moved.played[0].keyframes).toEqual([{ transform: "translateY(300px)" }, { transform: "none" }]);
  expect(moved.played[0].timing.duration).toBe(190);
  expect(moved.classList.contains("inbox-travelling")).toBe(true);
  moved.played[0].onfinish();
  expect(moved.classList.contains("inbox-travelling")).toBe(false);
});

it("turns back from where an interrupted move stands", () => {
  const motion = createInboxMotion();
  const moved = section(400);
  const out = motion.capture([moved]);
  standAt(moved, 100);
  out(new Set([moved]));
  standAt(moved, 250); // half way, as displayed
  const back = motion.capture([moved]);
  expect(moved.played[0].cancel).toHaveBeenCalledTimes(1);
  expect(moved.classList.contains("inbox-travelling")).toBe(false);
  standAt(moved, 400);
  back();
  expect(moved.played[1].keyframes[0]).toEqual({ transform: "translateY(-150px)" });
});

it("moves nothing under reduced motion and ends a running move when it turns on", () => {
  const motion = createInboxMotion();
  const moved = section(400);
  const play = motion.capture([moved]);
  standAt(moved, 100);
  play();
  const [event, turnedOn] = preference.addEventListener.mock.calls[0];
  expect(event).toBe("change");
  turnedOn({ matches: false });
  expect(moved.played[0].cancel).not.toHaveBeenCalled();
  turnedOn({ matches: true });
  expect(moved.played[0].cancel).toHaveBeenCalledTimes(1);
  expect(preference.removeEventListener).toHaveBeenCalledWith("change", turnedOn);
  reduced = true;
  const again = motion.capture([moved]);
  standAt(moved, 400);
  again();
  expect(moved.played).toHaveLength(1);
  expect(motion.appear(moved)).toBeNull();
});

it("changes the list without motion where the browser cannot animate or read the easing", () => {
  const motion = createInboxMotion();
  const plain = document.createElement("section");
  document.body.append(plain);
  standAt(plain, 400);
  const play = motion.capture([plain]);
  standAt(plain, 100);
  expect(() => play(new Set([plain]))).not.toThrow();
  expect(plain.classList.contains("inbox-travelling")).toBe(false);
  const strict = section(0);
  strict.animate = vi.fn(() => { throw new TypeError("easing"); });
  expect(motion.pulse(strict)).toBeNull();
});
