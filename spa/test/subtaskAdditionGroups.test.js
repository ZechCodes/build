// Nearby `subtask_added` events read as one row (#385): which rows join, what
// the joined row says, and that the wire's own rows are left alone.
import { describe, expect, it } from "vitest";
import { event, comment } from "./trackerWireFixture.js";
import { groupSubtaskAdditions, rowKeysOf } from "../src/core/subtaskAdditionGroups.js";
import { eventSentence, timelineRows } from "../src/core/trackerTimeline.js";

const at = (clock) => `2026-12-23T${clock}`;
const added = (number, clock, payload = {}) => event({
  id: `te-${number}`, kind: "subtask_added", actor: { kind: "build" }, at: at(clock),
  payload: { task_id: `task-${number}`, number, later: false, ...payload },
});
const grouped = (entries, options) => groupSubtaskAdditions(timelineRows(entries), options);
const said = (entries, options) => grouped(entries, options).map((row) => (row.type === "comment" ? "comment" : eventSentence(row)));

describe("grouping subtask additions", () => {
  it("reads the reported five additions as one row, stamped by the last", () => {
    const rows = grouped([added(1891, "15:28:10"), added(1892, "15:28:40"), added(1893, "15:29:01"),
      added(1894, "15:29:20"), added(1895, "15:29:50")]);
    expect(rows.map((row) => eventSentence(row))).toEqual(["#1891, #1892, #1893, #1894, and #1895 added as subtasks"]);
    expect(rows[0]).toMatchObject({ key: "te-1891", at: at("15:29:50") });
    expect(rowKeysOf(rows[0])).toEqual(["te-1891", "te-1892", "te-1893", "te-1894", "te-1895"]);
  });

  it("joins two with and, and leaves one alone", () => {
    expect(said([added(1, "10:00:00"), added(2, "10:00:01")])).toEqual(["#1 and #2 added as subtasks"]);
    const rows = timelineRows([added(1, "10:00:00")]);
    expect(groupSubtaskAdditions(rows)[0]).toBe(rows[0]);
  });

  it("measures two minutes from the first addition, not the previous one", () => {
    expect(said([added(1, "10:00:00"), added(2, "10:01:30"), added(3, "10:02:00"), added(4, "10:02:01")]))
      .toEqual(["#1, #2, and #3 added as subtasks", "#4 added as subtask"]);
  });

  it("breaks at a comment, another event and a different later status", () => {
    expect(said([added(1, "10:00:00"), comment({ id: "tc-1", created_at: at("10:00:01") }), added(2, "10:00:02")]))
      .toEqual(["#1 added as subtask", "comment", "#2 added as subtask"]);
    expect(said([added(1, "10:00:00"), event({ id: "te-x", kind: "reopened", at: at("10:00:01") }), added(2, "10:00:02")]))
      .toHaveLength(3);
    expect(said([added(1, "10:00:00"), added(2, "10:00:01", { later: true }), added(3, "10:00:02", { later: true })]))
      .toEqual(["#1 added as subtask", "#2 and #3 added as subtasks for later"]);
  });

  it("breaks at midnight, the unread boundary and wherever the surface draws a line", () => {
    const night = [event({ ...added(1, "23:59:30"), at: "2026-12-23T23:59:30" }), event({ ...added(2, "00:00:10"), at: "2026-12-24T00:00:10" })];
    expect(grouped(night)).toHaveLength(2);
    const pair = [added(1, "10:00:00"), added(2, "10:00:01")];
    expect(grouped(pair, { boundary: "2" })).toHaveLength(2);
    expect(grouped(pair, { divides: () => true })).toHaveLength(2);
  });

  it("leaves out what it cannot time or name", () => {
    expect(grouped([added(1, "10:00:00"), added(2, "10:00:01", { number: null })])).toHaveLength(2);
    expect(grouped([event({ ...added(1, "10:00:00"), at: "" }), added(2, "10:00:01")])).toHaveLength(2);
  });

  it("leaves the wire's rows as they were", () => {
    const rows = timelineRows([added(1, "10:00:00"), added(2, "10:00:01")]);
    const before = structuredClone(rows);
    groupSubtaskAdditions(rows);
    expect(rows).toEqual(before);
  });
});
