// How much of a held conversation the panel draws (#158).
//
// The record holds everything the reader ever widened into, thousands of items
// on a busy agent, and the panel used to build a row for every one of them on
// open. It draws the newest entries now, a folded run counting once, and more
// as the reader asks.

import { describe, expect, it } from "vitest";
import {
  EARLIER_ENTRY_KEY,
  TIMELINE_SLICE_SIZE,
  createTimelineSlice,
  sliceTimeline,
} from "../src/core/timelineSlice.js";
import { acknowledgeProvisionalItem, mergeThreadItems, provisionalThreadItem, timelineEntries } from "../src/core/thread.js";

const said = (sequence, role = "agent") => ({
  type: "message",
  data: { sequence, id: `m-${sequence}`, role, body: `said ${sequence}` },
});
const call = (sequence) => ({ type: "event", data: { sequence, event: "tool_use", summary: `Read ${sequence}.js` } });

const messages = (count, from = 1) => Array.from({ length: count }, (_, index) => said(from + index));

/** A conversation of `turns` messages, each followed by a run of `calls` tool
 *  calls: two entries a turn, however many calls the run holds. */
const turnsWithRuns = (turns, calls) =>
  Array.from({ length: turns }, (_, turn) => {
    const base = turn * (calls + 1) + 1;
    return [said(base), ...Array.from({ length: calls }, (_, index) => call(base + 1 + index))];
  }).flat();

const keysOf = (built) => built.entries.map((entry) => entry.key);
/** The conversation's own entries: not the row above them, nor the lines
 *  ruled between them (Unread, and the first of each day), which are drawn
 *  over the slice and count for nothing in it. */
const isRuledLine = (key) => key === "unread" || key.startsWith("date:");
const drawnKeys = (built) => keysOf(built).filter((key) => key !== EARLIER_ENTRY_KEY && !isRuledLine(key));

/** Build the way the panel does: slice with what it remembers, then settle. */
const paint = (items, slice, options = {}) => {
  const built = timelineEntries(items, "Claude Code", "th-1", [], { slice: slice.request(), ...options });
  slice.settle(built.sliced);
  return built;
};

describe("the slice a conversation is drawn from", () => {
  it("keeps the newest entries and a row above them that shows more", () => {
    const built = paint(messages(200), createTimelineSlice());

    expect(drawnKeys(built)).toHaveLength(TIMELINE_SLICE_SIZE);
    expect(drawnKeys(built)[0]).toBe(String(200 - TIMELINE_SLICE_SIZE + 1));
    expect(drawnKeys(built).at(-1)).toBe("200");
    expect(keysOf(built)[0]).toBe(EARLIER_ENTRY_KEY);
    expect(built.sliced.hidden).toBe(200 - TIMELINE_SLICE_SIZE);
    // The title still counts the whole conversation, not what is drawn of it.
    expect(built.itemCount).toBe(200);
  });

  it("counts a folded run of activity as one entry, however many calls it holds", () => {
    const built = paint(turnsWithRuns(100, 5), createTimelineSlice());

    expect(drawnKeys(built)).toHaveLength(TIMELINE_SLICE_SIZE);
    const runs = built.entries.filter((entry) => entry.html.includes("thread-activity-group"));
    expect(runs).toHaveLength(TIMELINE_SLICE_SIZE / 2);
  });

  it("shows the next entries above the floor each time the reader asks", () => {
    const slice = createTimelineSlice();
    const items = messages(200);
    paint(items, slice);

    slice.showEarlier();
    const built = paint(items, slice);

    expect(drawnKeys(built)).toHaveLength(2 * TIMELINE_SLICE_SIZE);
    expect(drawnKeys(built)[0]).toBe(String(200 - 2 * TIMELINE_SLICE_SIZE + 1));
    expect(slice.hasHiddenEntries()).toBe(true);
  });

  it("hands the ask to the bridge once the cache is drawn to its start", () => {
    const slice = createTimelineSlice();
    const items = messages(90);
    paint(items, slice);
    slice.showEarlier();

    const drawnWhole = paint(items, slice);
    expect(drawnKeys(drawnWhole)).toHaveLength(90);
    // Nothing left above in the cache: the next ask is the load-older fetch.
    expect(slice.hasHiddenEntries()).toBe(false);
    expect(keysOf(drawnWhole)).not.toContain(EARLIER_ENTRY_KEY);

    // Unless the bridge holds more, and then the row stays to ask for it.
    const withMoreOnBridge = paint(items, slice, { olderOnBridge: true });
    expect(keysOf(withMoreOnBridge)[0]).toBe(EARLIER_ENTRY_KEY);
  });

  it("grows at the bottom when a push lands, and never drops its top", () => {
    const slice = createTimelineSlice();
    const first = paint(messages(200), slice);
    const top = drawnKeys(first)[0];

    const afterPush = paint(messages(205), slice);

    expect(drawnKeys(afterPush)[0]).toBe(top);
    expect(drawnKeys(afterPush)).toHaveLength(TIMELINE_SLICE_SIZE + 5);
  });

  it.each([null, undefined])("keeps an expanded slice across an unassigned %s append and repaints", (sequence) => {
    const slice = createTimelineSlice();
    const items = messages(500);
    paint(items, slice);
    slice.showEarlier();
    const before = drawnKeys(paint(items, slice));
    const pending = provisionalThreadItem({ operationId: "send-1", message: { body: "pending" } });
    pending.data.sequence = sequence;
    items.push(pending);

    for (let repaint = 0; repaint < 3; repaint += 1) {
      const after = drawnKeys(paint(items, slice));
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after).toHaveLength(121);
      expect(slice.drawnFloor()).toBe(381);
    }
  });

  it("keeps the expanded slice through acknowledgement, reordering and the real echo", () => {
    const slice = createTimelineSlice();
    let items = messages(500);
    paint(items, slice);
    slice.showEarlier();
    paint(items, slice);
    const pending = provisionalThreadItem({ operationId: "send-1", message: { body: "pending" } });
    items = mergeThreadItems(items, [pending, said(502)]);
    expect(drawnKeys(paint(items, slice))).toHaveLength(122);
    items = acknowledgeProvisionalItem(items, "send-1", 501);
    expect(drawnKeys(paint(items, slice))).toEqual(Array.from({ length: 122 }, (_, i) => String(i + 381)));
    items = mergeThreadItems(items, [{ ...said(501, "user"), data: { ...said(501, "user").data, operation_id: "send-1" } }]);
    expect(drawnKeys(paint(items, slice))).toEqual(Array.from({ length: 122 }, (_, i) => String(i + 381)));
  });

  it("remembers an expanded history with no assigned sequences through appends and settlement", () => {
    const slice = createTimelineSlice({ size: 3 });
    let items = Array.from({ length: 8 }, (_, i) => provisionalThreadItem({ operationId: `send-${i}`, message: { body: `pending ${i}` } }));
    paint(items, slice);
    slice.showEarlier();
    expect(drawnKeys(paint(items, slice))).toHaveLength(6);
    items.push(provisionalThreadItem({ operationId: "send-8" }));
    expect(drawnKeys(paint(items, slice))).toHaveLength(7);
    items = items.map((item, i) => ({ ...item, data: { ...item.data, sequence: i + 1 } }));
    expect(drawnKeys(paint(items, slice))).toEqual(["3", "4", "5", "6", "7", "8", "9"]);
  });

  it("includes a real append sorted before a slice containing only pending rows", () => {
    const slice = createTimelineSlice({ size: 3 });
    const pending = Array.from({ length: 8 }, (_, i) => provisionalThreadItem({ operationId: `send-${i}` }));
    let items = [...messages(500), ...pending];
    paint(items, slice);
    slice.showEarlier();
    expect(drawnKeys(paint(items, slice))).toHaveLength(6);
    items = mergeThreadItems(items, [said(501)]);
    const built = paint(items, slice);
    expect(drawnKeys(built)).toContain("501");
    for (const item of pending.slice(2)) expect(built.entries.some((entry) => entry.item?.data.operation_id === item.data.operation_id)).toBe(true);
  });

  it("keeps hidden acknowledgements hidden while showing genuinely new real appends", () => {
    const slice = createTimelineSlice({ size: 3 });
    let items = Array.from({ length: 8 }, (_, i) => provisionalThreadItem({ operationId: `send-${i}` }));
    paint(items, slice);
    items = acknowledgeProvisionalItem(items, "send-0", 1);
    const acknowledged = paint(items, slice);
    expect(drawnKeys(acknowledged)).toHaveLength(3);
    expect(drawnKeys(acknowledged)).not.toContain("1");
    items = mergeThreadItems(items, [said(2)]);
    expect(drawnKeys(paint(items, slice))).toContain("2");
  });

  it("keeps every drawn pending row when acknowledgements reorder them", () => {
    const slice = createTimelineSlice({ size: 3 });
    let items = Array.from({ length: 8 }, (_, i) => provisionalThreadItem({ operationId: `send-${i}` }));
    paint(items, slice);
    slice.showEarlier();
    paint(items, slice);
    items = acknowledgeProvisionalItem(items, "send-7", 1);
    const built = paint(items, slice);
    for (let i = 2; i < 8; i += 1) expect(built.entries.some((entry) => entry.item?.data.operation_id === `send-${i}`)).toBe(true);
  });

  it.each([null, undefined, NaN])("ignores a missing reach target %s", (target) => {
    const slice = createTimelineSlice();
    paint(messages(500), slice);
    const request = slice.request();
    slice.reachDown(target);
    expect(slice.request()).toEqual(request);
    expect(drawnKeys(paint(messages(500), slice))).toHaveLength(60);
  });

  it.each([null, undefined, NaN])("does not invent ownership for an unassigned sequence %s", (sequence) => {
    const pending = provisionalThreadItem({ operationId: "send-1" });
    const built = paint([...messages(500), pending], createTimelineSlice());
    expect(built.entryKeyOf(sequence)).toBeNull();
    expect(built.entryKeyOf(0)).toBeNull();
  });

  it("keeps a run that older history extended upwards, as one row", () => {
    // The floor was the run's start, 5, before a page above it joined 2-4 on.
    const entries = [
      { key: "1", from: 1, through: 1 },
      { key: "2", from: 2, through: 12 },
      { key: "13", from: 13, through: 13 },
    ];

    const sliced = sliceTimeline(entries, { floor: 5 });

    expect(sliced.entries.map((entry) => entry.key)).toEqual(["2", "13"]);
    expect(sliced.floor).toBe(2);
  });

  it("tells a row above the old floor from a run that only grew upwards", () => {
    const slice = createTimelineSlice();
    const calls = (from, count) => Array.from({ length: count }, (_, index) => call(from + index));
    const settle = (items) => {
      slice.showEarlier(); // as the rail does for every page it reads
      slice.settle(timelineEntries(items, "Claude Code", "th-1", [], { slice: slice.request() }).sliced);
    };
    settle([...calls(21, 5), said(26)]);

    settle([...calls(11, 15), said(26)]);
    expect(slice.drawsRowAbove(21)).toBe(false);

    settle([said(10), ...calls(11, 15), said(26)]);
    expect(slice.drawsRowAbove(21)).toBe(true);
    slice.reset();
    expect(slice.drawsRowAbove(21)).toBe(false);
  });

  it("reaches down to the unread line, wherever the floor stood", () => {
    const slice = createTimelineSlice();
    const built = paint(messages(200), slice, { unreadFrom: 50 });

    expect(drawnKeys(built)[0]).toBe("50");
    expect(keysOf(built)).toContain("unread");
    // And that is the floor now: the next paint does not take it back.
    expect(drawnKeys(paint(messages(200), slice))[0]).toBe("50");
  });

  it("reaches down to a sequence asked for, and holds there", () => {
    const slice = createTimelineSlice();
    const items = messages(200);
    paint(items, slice);

    slice.reachDown(7);
    expect(drawnKeys(paint(items, slice))[0]).toBe("7");
    expect(drawnKeys(paint(items, slice))[0]).toBe("7");
  });

  it("reaches a sequence folded under a call as the call's own row", () => {
    const slice = createTimelineSlice();
    const items = [call(1), { type: "event", data: { sequence: 2, parent_sequence: 1, event: "tool_use", summary: "Read 2.js" } }, ...messages(100, 3)];
    paint(items, slice);

    slice.reachDown(2);
    expect(drawnKeys(paint(items, slice))[0]).toBe("1");
  });

  it("draws everything for a caller that asks for no slice", () => {
    const built = timelineEntries(messages(200), "Claude Code", "th-1", []);

    expect(keysOf(built)).toHaveLength(200);
    expect(keysOf(built)).not.toContain(EARLIER_ENTRY_KEY);
  });

  it("maps every one of the reader's messages in the tick column, drawn or not", () => {
    const items = Array.from({ length: 200 }, (_, index) => said(index + 1, index % 2 ? "agent" : "user"));
    const built = paint(items, createTimelineSlice());

    expect(built.userTicks).toHaveLength(100);
  });
});

describe("the markup a slice builds", () => {
  /** Items whose markup reports being written: the reader's message body and a
   *  call's links are read by the row's html and by nothing else. */
  const counted = () => {
    const reads = { count: 0 };
    const counting = (item, field) => {
      Object.defineProperty(item.data, field, {
        enumerable: true,
        get: () => {
          reads.count += 1;
          return field === "links" ? [] : `said ${item.data.sequence}`;
        },
      });
      return item;
    };
    return { reads, counting };
  };

  it("writes a row's markup only for the entries it draws", () => {
    const { reads, counting } = counted();
    const items = Array.from({ length: 500 }, (_, index) => {
      const item = { type: "message", data: { sequence: index + 1, id: `m-${index + 1}`, role: "agent" } };
      return counting(item, "body");
    });

    const built = paint(items, createTimelineSlice());
    built.entries.forEach((entry) => entry.html);

    expect(reads.count).toBe(TIMELINE_SLICE_SIZE);
  });

  it("reads sent and received bodies once each for folding, Copy and markup", () => {
    const { reads, counting } = counted();
    const other = { id: "helper", owner: { kind: "project", id: "project", name: "Build" } };
    const sent = said(1), received = said(2, "user");
    sent.data.sent_to = other;
    received.data.from_agent = other;
    const built = paint([sent, received].map(item => counting(item, "body")), createTimelineSlice());
    expect(reads.count).toBe(0);
    built.entries.forEach(entry => entry.html);
    expect(reads.count).toBe(2);
  });

  it("builds only the newest five rows of a closed tail and all its rows when opened", () => {
    const { reads, counting } = counted();
    const items = [said(1), ...Array.from({ length: 40 }, (_, index) => counting(call(index + 2), "links"))];

    const shut = timelineEntries(items, "Claude Code", "th-1", [], { slice: createTimelineSlice().request() });
    const [, run] = shut.entries;
    expect(run.html).toContain("See 35 past actions");
    expect(run.html).not.toContain("thread-activity-group-list");
    expect(reads.count).toBe(5);

    const open = timelineEntries(items, "Claude Code", "th-1", [], {
      slice: createTimelineSlice().request(),
      openRuns: new Set(["2"]),
    });
    expect(open.entries[1].html).toContain("thread-activity-group-list");
    expect(reads.count).toBe(45);
  });
});
