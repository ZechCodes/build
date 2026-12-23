import { describe, expect, it, vi } from "vitest";
import { OLDER_PAGES_PER_ASK, WALK, walkOlderPages } from "../src/core/olderPageWalk.js";

/** A conversation held from `floor` down, 20 messages to a page. */
function conversation({ floor = 1000, start = 1, rowAt = -Infinity, step = 20 } = {}) {
  const held = { floor };
  const readPage = vi.fn(async () => {
    held.floor = Math.max(start, held.floor - step);
    return true;
  });
  return {
    held,
    walk: { readPage, floor: () => held.floor, hasOlder: () => held.floor > start, reached: () => held.floor <= rowAt },
  };
}

describe("walking back through older pages", () => {
  it("stops at the first page that reaches what was asked for", async () => {
    const { walk } = conversation({ rowAt: 990 });
    expect(await walkOlderPages(walk)).toBe(WALK.reached);
    expect(walk.readPage).toHaveBeenCalledTimes(1);
  });

  it("reads past pages that reach nothing", async () => {
    const { walk } = conversation({ rowAt: 945 });
    expect(await walkOlderPages(walk)).toBe(WALK.reached);
    expect(walk.readPage).toHaveBeenCalledTimes(3);
  });

  it("stops where the conversation starts", async () => {
    const { walk } = conversation({ floor: 30 });
    expect(await walkOlderPages(walk)).toBe(WALK.exhausted);
    expect(walk.readPage).toHaveBeenCalledTimes(2);
  });

  it("does not ask for the same page twice when the floor stands still", async () => {
    const { walk } = conversation({ step: 0 });
    expect(await walkOlderPages(walk)).toBe(WALK.stalled);
    expect(walk.readPage).toHaveBeenCalledTimes(1);
  });

  it("stops at its cap, and another ask carries on from there", async () => {
    const { walk, held } = conversation();
    expect(await walkOlderPages(walk)).toBe(WALK.capped);
    expect(walk.readPage).toHaveBeenCalledTimes(OLDER_PAGES_PER_ASK);
    const reachedFloor = held.floor;
    expect(await walkOlderPages({ ...walk, limit: 1 })).toBe(WALK.capped);
    expect(held.floor).toBe(reachedFloor - 20);
  });

  it("ends on a page that did not land", async () => {
    const { walk } = conversation();
    walk.readPage.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await walkOlderPages({ ...walk, floor: vi.fn().mockReturnValueOnce(3).mockReturnValueOnce(2) })).toBe(WALK.stopped);
    expect(walk.readPage).toHaveBeenCalledTimes(2);
  });
});
