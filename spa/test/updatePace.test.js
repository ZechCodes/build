// @vitest-environment jsdom
// #2033: updates that arrive on their own are taken up together, never later
// than the longest wait, and never at the cost of what the user does.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LONGEST_WAIT_MS, USER_ACTS_MS, createPace } from "../src/core/updatePace.js";

let pace, runs;

/** Ask every `every` ms for `lasting` ms, and answer when it ran. */
function stream({ every, lasting }) {
  runs = [];
  for (let passed = 0; passed < lasting; passed += every) {
    pace.soon();
    vi.advanceTimersByTime(every);
  }
  return runs;
}

/** The longest any ask went unanswered, for asks that never stop coming. */
const longestGap = (times) => Math.max(...times.slice(1).map((time, index) => time - times[index]));

// One clock for the file: when the user last acted outlives a case.
beforeAll(() => { vi.useFakeTimers(); });
afterAll(() => { vi.useRealTimers(); });

beforeEach(() => {
  document.body.innerHTML = '<button>Done</button><textarea></textarea><div tabindex="0"></div>';
  runs = [];
  pace = createPace(() => runs.push(performance.now()));
  // What an earlier case pressed is long past.
  vi.advanceTimersByTime(USER_ACTS_MS * 2);
});

afterEach(() => { pace.stop(); });

describe("updates nobody asked for", () => {
  it("takes up one on its own at once, and nothing after it", () => {
    pace.soon();
    expect(runs).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(runs).toHaveLength(1);
  });

  it("takes up everything that arrives behind it together", () => {
    for (let ask = 0; ask < 50; ask += 1) pace.soon();
    expect(runs).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(runs).toHaveLength(2);
  });

  it.each([1, 10, 40, 100, 240])("keeps taking up a stream that never stops, asked every %i ms", (every) => {
    const lasting = 30_000;
    const times = stream({ every, lasting });
    expect(longestGap(times)).toBeLessThanOrEqual(LONGEST_WAIT_MS);
    expect(performance.now() - times.at(-1)).toBeLessThanOrEqual(LONGEST_WAIT_MS);
    // And no more often than that, but for the first few.
    expect(times.length).toBeLessThanOrEqual(lasting / LONGEST_WAIT_MS + 5);
  });

  it("isn't held back by what was run at once just before it, as while a page mounts", () => {
    for (let ask = 0; ask < 6; ask += 1) pace.now();
    runs = [];
    pace.soon();
    vi.advanceTimersByTime(16);
    expect(runs).toHaveLength(1);
  });

  it("answers at once again after a quiet moment", () => {
    stream({ every: 10, lasting: 2000 });
    vi.advanceTimersByTime(LONGEST_WAIT_MS * 2);
    runs = [];
    pace.soon();
    expect(runs).toHaveLength(1);
  });

  it("needs no animation frame, which a hidden tab doesn't get", () => {
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    stream({ every: 10, lasting: 1000 });
    expect(runs.length).toBeGreaterThan(3);
    expect(frames).not.toHaveBeenCalled();
    frames.mockRestore();
  });

  it("drops what is waiting when it is stopped", () => {
    pace.soon();
    pace.soon();
    pace.stop();
    vi.advanceTimersByTime(10_000);
    expect(runs).toHaveLength(1);
  });
});

describe("what the user does", () => {
  /** A burst with an update waiting behind it. */
  function waiting() {
    stream({ every: 10, lasting: 1000 });
    runs = [];
    pace.soon();
    expect(runs).toHaveLength(0);
  }

  it("is taken up at once, together with what was waiting", () => {
    waiting();
    pace.now();
    expect(runs).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(runs).toHaveLength(1);
  });

  it.each([
    ["a press", () => document.querySelector("button").click()],
    ["a finger lifted", () => document.querySelector("button").dispatchEvent(new Event("pointerup", { bubbles: true }))],
    ["Enter in a field", () => key("textarea", "Enter")],
    ["a shortcut", () => key("div", "e")],
  ])("takes up what arrives behind %s at once", (_, act) => {
    waiting();
    document.querySelector("button").addEventListener("click", (event) => event.stopPropagation());
    act();
    pace.soon();
    expect(runs).toHaveLength(1);
    pace.soon();
    expect(runs).toHaveLength(2);
    vi.advanceTimersByTime(USER_ACTS_MS);
    runs = [];
    for (let ask = 0; ask < 10; ask += 1) pace.soon();
    expect(runs).toHaveLength(1);
  });

  it("typing alone hurries nothing", () => {
    waiting();
    key("textarea", "e");
    pace.soon();
    expect(runs).toHaveLength(0);
  });
});

const key = (selector, name) =>
  document.querySelector(selector).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
