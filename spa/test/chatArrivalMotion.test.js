// @vitest-environment jsdom
// What arrives while the reader watches eases in; nothing else moves (#1664).
//
// A conversation paints from the cache, pages older rows in above, and catches
// up on a backlog. None of that is news, and none of it may move. A row that
// lands at the tail of a conversation already on screen is.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paintThreadEntries, timelineEntries } from "../src/core/thread.js";

const said = (sequence, role = "agent") => ({
  type: "message",
  data: { sequence, role, body: `message ${sequence}`, created_at: new Date(Date.UTC(2026, 6, 24, 12, sequence)).toISOString() },
});
const range = (from, through) => Array.from({ length: through - from + 1 }, (_, index) => said(from + index, index % 2 ? "agent" : "user"));

let host;
const paint = (items) => paintThreadEntries(host, timelineEntries(items, "Claude", "thread-1", []));
const entering = () => [...host.querySelectorAll(".chat-enter")];

beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>';
  host = document.querySelector("#host");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("rows arriving in a conversation", () => {
  it("do not move on the first paint, however many there are", () => {
    paint(range(1, 6));
    expect(entering()).toHaveLength(0);
  });

  it("do not move when the same rows are painted again", () => {
    paint(range(1, 6));
    paint(range(1, 6));
    expect(entering()).toHaveLength(0);
  });

  it("leave no pending arrival when a panel reopens immediately", () => {
    paint(range(1, 6));
    host.hidden = true;
    paint(range(1, 7));
    host.hidden = false;
    expect(entering()).toHaveLength(0);
  });

  it("ease in at the tail of a conversation already on screen", () => {
    paint(range(1, 6));
    paint(range(1, 7));
    const arrived = entering();
    expect(arrived).toHaveLength(1);
    expect(arrived[0]).toBe(host.querySelector(".thread-items").lastElementChild);
  });

  it("do not move when older rows are paged in above", () => {
    paint(range(5, 9));
    paint(range(1, 9));
    expect(entering()).toHaveLength(0);
  });

  it("do not move when a backlog lands at once", () => {
    paint(range(1, 4));
    paint(range(1, 12));
    expect(entering()).toHaveLength(0);
  });

  it("do not move when a conversation that said nothing gets its rows", () => {
    // "No conversation yet." is a row too, and the cache filling in behind it
    // is not something that happened in front of the reader.
    paint([]);
    paint(range(1, 1));
    expect(entering()).toHaveLength(0);
  });

  it("do not move when another conversation's rows take the place over", () => {
    paint(range(1, 6));
    paint(range(20, 21));
    expect(entering()).toHaveLength(0);
  });

  it("let go of a row whose motion never ran, so showing it later does not play it", () => {
    // A hidden panel runs no animation and so ends none; the class left on
    // would play the moment the panel was shown.
    vi.useFakeTimers();
    paint(range(1, 6));
    paint(range(1, 7));
    const [row] = entering();
    vi.advanceTimersByTime(1000);
    expect(row.classList.contains("chat-enter")).toBe(false);
  });

  it("let go of the row once it has arrived, so moving it later does not play it again", () => {
    paint(range(1, 6));
    paint(range(1, 7));
    const [row] = entering();
    row.dispatchEvent(new Event("animationend"));
    expect(row.classList.contains("chat-enter")).toBe(false);
  });
});

describe("the arrival's stylesheet", () => {
  const styles = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = styles.match(/\n\.chat-enter \{[^}]*\}/)?.[0] || "";

  it("runs on the shared motion tokens and leaves nothing behind when it ends", () => {
    expect(rule).toContain("var(--motion-panel, 190ms)");
    expect(rule).toContain("var(--motion-ease, cubic-bezier(.2,0,0,1))");
    // A filled animation would keep a transform on the row for good.
    expect(rule).not.toMatch(/forwards|both/);
  });

  it("moves nothing: the row fades in where it stands", () => {
    // Not even a transform. A row that slid into place would overlap its
    // neighbours while it did, and the rows on screen are held steady to
    // within half a pixel as one arrives (browser/threadNoticeFolds.test.js).
    const frames = styles.match(/@keyframes chat-enter \{[\s\S]*?\}\s*\}/)?.[0] || "";
    expect(frames).toContain("opacity:0");
    expect(frames).not.toMatch(/transform|translate|height|margin|padding|max-/);
  });

  it("stands still for a reader who asked for less motion", () => {
    expect(styles).toMatch(/@media \(prefers-reduced-motion: ?reduce\) \{[^}]*\.chat-enter \{ animation:none; \}/);
  });
});

describe("a run's disclosure", () => {
  const styles = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const mark = styles.match(/\n\.thread-activity-group-toggle::before \{[^}]*\}/)?.[0] || "";

  it("turns its mark with a transition, which a second press reverses from where it is", () => {
    expect(mark).toContain("transition:transform var(--motion-fast, 120ms) var(--motion-ease, cubic-bezier(.2,0,0,1))");
    expect(mark).not.toMatch(/animation/);
    expect(styles).toMatch(/\n\.thread-activity-group-toggle\[aria-expanded="true"\]::before \{ transform:rotate\(45deg\); \}/);
  });

  it("keeps the whole row pressable: the mark is not the overlay", () => {
    expect(styles).toMatch(/\n\.thread-activity-group-toggle::after \{ content:""; position:absolute; inset:0; z-index:1; \}/);
  });

  it("turns at once for a reader who asked for less motion", () => {
    expect(styles).toMatch(/@media \(prefers-reduced-motion: ?reduce\) \{[^}]*\.thread-activity-group-toggle::before \{ transition:none; \}/);
  });
});
