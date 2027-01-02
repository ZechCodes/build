import { expect, it } from "vitest";
import { createTaskTimelineVisit } from "../src/core/taskTimelineReading.js";

const comment = (id, kind = "agent") => ({ key: `tc-${id}`, type: "comment", actor: { kind } });
const view = (rows, read = 10, extra = {}) => ({
  task: { watched: true, unread_count: 0, read_through: `tc-${read}`, ...extra }, rows,
});

it("keeps a divider through read receipts, but starts the next unread burst at its own first comment", () => {
  const visit = createTaskTimelineVisit();
  const rows = [comment(10)];
  visit.take(view(rows));
  expect(visit.boundary()).toBeNull();
  rows.push(comment(11, "user"), comment(12), comment(13));
  visit.take(view(rows));
  expect(visit.boundary()).toBe("12");
  visit.take(view(rows, 12));
  rows.push(comment(14));
  visit.take(view(rows, 12));
  expect(visit.boundary()).toBe("12");
  visit.take(view(rows, 14));
  expect(visit.boundary()).toBe("12");
  rows.push(comment(15));
  visit.take(view(rows, 14));
  expect(visit.boundary()).toBe("15");
});

it("waits for older task history before placing Unread, even when a newer comment arrives", () => {
  const visit = createTaskTimelineVisit();
  const rows = [comment(14)];
  const partial = () => ({ ...view(rows, 10, { unread_count: rows.length + 3 }), partial: true, head: rows.at(-1).key });
  visit.take(partial());
  rows.push(comment(15));
  visit.take(partial());
  expect(visit.pending()).toBe(true);
  expect(visit.boundary()).toBeNull();
  visit.take(view([comment(10), comment(11), comment(12), comment(13), ...rows]));
  expect(visit.boundary()).toBe("11");
});

it("opens a watched task with known unread at the first unread entry even before a read receipt exists", () => {
  const visit = createTaskTimelineVisit();
  visit.take(view([comment(10), comment(11)], 10, { read_through: null, watch_started_after: "tc-10", unread_count: 1 }));
  expect(visit.first()).toBe(false);
  expect(visit.boundary()).toBe("11");
});

it("keeps the description visible if a first visit has a count but no eligible unread entry", () => {
  const visit = createTaskTimelineVisit();
  visit.take(view([comment(11, "user")], 10, { read_through: null, unread_count: 1 }));
  expect(visit.first()).toBe(true);
  expect(visit.boundary()).toBeNull();
});
