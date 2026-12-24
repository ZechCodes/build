// @vitest-environment jsdom
// #417: opening the reply box takes height from the task conversation. A reader
// at its end stays there, so the message they then send is still followed.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepEndInView } from "../src/core/keepEndInView.js";

let resized, disconnect;

beforeEach(() => {
  disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback) { resized = callback; }
    observe() {}
    disconnect() { disconnect(); }
  });
});
afterEach(() => vi.unstubAllGlobals());

function standing({ scrollTop, clientHeight = 300 }) {
  const scroller = document.createElement("div");
  let height = clientHeight;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => 1000 },
    clientHeight: { get: () => height },
  });
  scroller.scrollTop = scrollTop;
  return { scroller, resize(next) { height = next; resized(); } };
}

it("keeps a reader at the end there through every step of a resize", () => {
  const { scroller, resize } = standing({ scrollTop: 700 });
  const stop = keepEndInView(scroller, () => true);
  resize(250);
  expect(scroller.scrollTop).toBe(1000); // the browser stops this at the end
  scroller.scrollTop = 750;
  resize(200);
  expect(scroller.scrollTop).toBe(1000);
  stop();
  expect(disconnect).toHaveBeenCalledOnce();
});

it.each([
  ["reading back", { scrollTop: 400 }, true],
  ["not yet placed", { scrollTop: 700 }, false],
  ["in a view that was not laid out", { scrollTop: 700, clientHeight: 0 }, true],
])("leaves a reader who is %s alone", (_where, place, ready) => {
  const { scroller, resize } = standing(place);
  keepEndInView(scroller, () => ready);
  resize(250);
  expect(scroller.scrollTop).toBe(place.scrollTop);
});
