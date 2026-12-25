import { describe, expect, it, vi } from "vitest";
import { createUserMarkJump } from "../src/core/userMarkJump.js";

/** A history read by hand: `reach(floor)` lands a page, `end(outcome)` ends it. */
function standJump({ lands = () => true } = {}) {
  const loads = [];
  const load = vi.fn((reached) => new Promise((resolve) => loads.push({
    reach: (floor) => { if (reached(floor)) resolve("loaded"); },
    end: resolve,
  })));
  const land = vi.fn(lands), showLoading = vi.fn(), notify = vi.fn();
  return { jump: createUserMarkJump({ load, land, showLoading, notify }), loads, load, land, showLoading, notify };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("going to a message that is not loaded", () => {
  it("shows the marker loading and lands once the history reaches it", async () => {
    const { jump, loads, land, showLoading, notify } = standJump();
    void jump.to(40);
    expect(showLoading).toHaveBeenLastCalledWith(40);
    loads[0].reach(60);
    await settled();
    expect(land).not.toHaveBeenCalled();
    loads[0].reach(38);
    await settled();
    expect(showLoading).toHaveBeenLastCalledWith(null);
    expect(land).toHaveBeenCalledExactlyOnceWith(40);
    expect(notify).not.toHaveBeenCalled();
  });

  it("says a failed load failed, and tries again on the next press", async () => {
    const { jump, loads, land, showLoading, notify } = standJump();
    void jump.to(40);
    loads[0].end("failed");
    await settled();
    expect(showLoading).toHaveBeenLastCalledWith(null);
    expect(notify).toHaveBeenCalledExactlyOnceWith("Could not load that message", "Press its marker to try again.");
    void jump.to(40);
    loads[1].reach(40);
    await settled();
    expect(land).toHaveBeenCalledExactlyOnceWith(40);
  });

  it("goes to the marker pressed last", async () => {
    const { jump, loads, load, land } = standJump();
    void jump.to(40);
    void jump.to(10);
    expect(load).toHaveBeenCalledTimes(1);
    loads[0].reach(30);
    await settled();
    expect(land).not.toHaveBeenCalled();
    loads[0].reach(5);
    await settled();
    if (loads[1]) { loads[1].reach(5); await settled(); }
    expect(land).toHaveBeenCalledExactlyOnceWith(10);
  });

  it("moves nothing after the reader went elsewhere", async () => {
    const left = standJump();
    void left.jump.to(40);
    left.loads[0].end("left");
    await settled();
    const cancelled = standJump();
    void cancelled.jump.to(40);
    cancelled.jump.cancel();
    cancelled.loads[0].end("failed");
    await settled();
    for (const { land, notify, showLoading } of [left, cancelled]) {
      expect(land).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(showLoading).toHaveBeenLastCalledWith(null);
    }
  });

  it("says a message that is gone is gone", async () => {
    const { jump, loads, notify } = standJump({ lands: () => false });
    void jump.to(40);
    loads[0].end("loaded");
    await settled();
    expect(notify.mock.calls[0][0]).toBe("That message is no longer in this conversation");
  });

  it("tells whoever asked when it has ended, however it ended", async () => {
    const { jump, loads, land } = standJump();
    const ends = [];
    const ask = (sequence, how) => jump.to(sequence, how).then((outcome) => ends.push([sequence, outcome]));
    const elsewhere = vi.fn(() => true);
    void ask(40);
    void ask(10, { land: elsewhere });
    await settled();
    expect(ends).toEqual([[40, "left"]]);
    loads[0].reach(5);
    await settled();
    loads[1]?.reach(5);
    await settled();
    expect(ends).toEqual([[40, "left"], [10, "loaded"]]);
    expect(elsewhere).toHaveBeenCalledExactlyOnceWith(10);
    expect(land).not.toHaveBeenCalled();
    void ask(3);
    jump.cancel();
    await settled();
    expect(ends.at(-1)).toEqual([3, "left"]);
  });

  it("marks no marker as loading for a jump that did not start at one", async () => {
    const { jump, loads, showLoading, notify } = standJump();
    void jump.to(40, { land: () => true, again: "Press the button to try again." });
    expect(showLoading).not.toHaveBeenCalledWith(40);
    loads[0].end("failed");
    await settled();
    expect(notify).toHaveBeenCalledExactlyOnceWith("Could not load that message", "Press the button to try again.");
  });
});
