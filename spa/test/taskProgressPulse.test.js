/** @vitest-environment jsdom */
// #577: every dash under way is on the same beat, whenever it was drawn.
import { expect, it } from "vitest";
import { syncTaskProgressPulse } from "../src/core/taskProgressPulse.js";

const started = (host, animationName, animations) => {
  const dash = host.appendChild(document.createElement("span"));
  dash.getAnimations = () => animations;
  dash.dispatchEvent(Object.assign(new Event("animationstart", { bubbles: true }), { animationName }));
};

it("puts each pulse on the document's clock and leaves other animations alone", () => {
  const host = document.createElement("div");
  const release = syncTaskProgressPulse(host);
  const pulse = { animationName: "task-progress-pulse", startTime: 740 };
  const other = { animationName: "arrive", startTime: 740 };
  started(host, "task-progress-pulse", [pulse, other]);
  started(host, "arrive", [other]);
  expect(pulse.startTime).toBe(0);
  expect(other.startTime).toBe(740);

  release();
  const late = { animationName: "task-progress-pulse", startTime: 900 };
  started(host, "task-progress-pulse", [late]);
  expect(late.startTime).toBe(900);
});
