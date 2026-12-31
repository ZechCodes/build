import { describe, it, expect } from "vitest";
import {
  compactAgentMessage,
  defaultDetail,
  detailFromRecord,
  detailMenuGroup,
  detailToRecord,
  toggledDetail,
  digestsAtDetailLevel,
  itemIsShownAt,
  itemsAtDetailLevel,
  readThroughHiddenItems,
} from "../src/core/conversationDetail.js";

const message = (sequence, data = {}) => ({ type: "message", data: { sequence, role: "agent", ...data } });
const userSaid = (sequence) => message(sequence, { role: "user", body: "hi" });
const agentSaid = (sequence) => message(sequence, { role: "agent", body: "on it" });
const arrived = (sequence) => message(sequence, { role: "user", from_agent: { id: "other", topic: "Deploy" } });
const sentOut = (sequence) => message(sequence, { role: "agent", sent_to: { id: "other", topic: "Deploy" } });
const fromBuild = (sequence) => message(sequence, { role: "user", body: "The Build bridge restarted.", from_build: true });
const toolCall = (sequence) => ({ type: "tool_use", data: { sequence, event: "tool_use", summary: "read file" } });
const committed = (sequence) => ({ type: "committed", data: { sequence, event: "committed", summary: "abc123" } });

const all = { activity: true, otherAgents: true };
const messages = { activity: false, otherAgents: true };
const dialogue = { activity: false, otherAgents: false };
const compact = { activity: true, otherAgents: false };

describe("the switches on a conversation", () => {
  it("offers two independent switches", () => {
    const { options } = detailMenuGroup(compact);
    expect(options).toEqual([
      { id: "detail:activity", label: "Activity", selected: true, switch: true },
      { id: "detail:otherAgents", label: "Messages with other agents", selected: false, switch: true },
    ]);
    expect(toggledDetail(compact, "detail:activity")).toEqual(dialogue);
    expect(toggledDetail(compact, "detail:otherAgents")).toEqual(all);
    expect(toggledDetail(compact, "detail:unknown")).toBeNull();
    expect(toggledDetail(compact, "shells")).toBeNull();
  });

  it("treats compact messages as visible rows without changing the cache", () => {
    const items = [toolCall(1), arrived(2), sentOut(3), agentSaid(4), userSaid(5)];
    expect(itemsAtDetailLevel(items, compact)).toBe(items);
    expect(items.map(item => compactAgentMessage(item, compact))).toEqual([false, true, true, false, false]);
    for (const detail of [all, messages, dialogue]) {
      expect(items.some(item => compactAgentMessage(item, detail))).toBe(false);
    }
    expect(readThroughHiddenItems(1, items, compact)).toBe(1);
    expect(readThroughHiddenItems(2, items, compact)).toBe(2);
    expect(readThroughHiddenItems(3, items, compact)).toBe(3);
  });

  it.each([{ alert: { kind: "ask" } }, { alert: { kind: "update" } }, { options: ["Yes"] },
    { task_action: { action: "created" } }, { from_build: true },
  ])("leaves special rows alone even with a sender (%j)", data => {
    expect(compactAgentMessage(message(1, { from_agent: { id: "other" }, ...data }), compact)).toBe(false);
  });

  it("shows everything at 'all'", () => {
    const items = [toolCall(1), committed(2), arrived(3), sentOut(4), agentSaid(5), userSaid(6)];
    expect(itemsAtDetailLevel(items, all)).toEqual(items);
  });

  it("drops activity and leaves every message at 'all messages'", () => {
    const items = [toolCall(1), committed(2), arrived(3), sentOut(4), agentSaid(5), userSaid(6)];
    expect(itemsAtDetailLevel(items, messages).map((item) => item.data.sequence)).toEqual([3, 4, 5, 6]);
  });

  it("keeps only this agent's words and the reader's at 'agent only'", () => {
    const items = [toolCall(1), committed(2), arrived(3), sentOut(4), agentSaid(5), userSaid(6)];
    expect(itemsAtDetailLevel(items, dialogue).map((item) => item.data.sequence)).toEqual([5, 6]);
  });

  it("reads a message that arrived and one that was sent out as correspondence alike", () => {
    expect(itemIsShownAt(arrived(1), messages)).toBe(true);
    expect(itemIsShownAt(sentOut(1), messages)).toBe(true);
    expect(itemIsShownAt(arrived(1), dialogue)).toBe(false);
    expect(itemIsShownAt(sentOut(1), dialogue)).toBe(false);
  });

  it("reads every kind of event as activity, not only tool calls", () => {
    expect(itemIsShownAt(committed(1), all)).toBe(true);
    expect(itemIsShownAt(committed(1), messages)).toBe(false);
    expect(itemIsShownAt(committed(1), dialogue)).toBe(false);
  });

  /// The restart notice is an instruction to the agent, the same as anything
  /// the reader types. A level that hid it would hide the thing the agent is
  /// acting on and leave the conversation unreadable — and "Agent only" is the
  /// level a project agent opens at, which is exactly where these arrive.
  it("keeps a notice Build wrote at every level", () => {
    const items = [toolCall(1), arrived(2), sentOut(3), fromBuild(4), userSaid(5)];

    expect(itemsAtDetailLevel(items, all).map((item) => item.data.sequence)).toContain(4);
    expect(itemsAtDetailLevel(items, messages).map((item) => item.data.sequence)).toContain(4);
    expect(itemsAtDetailLevel(items, dialogue).map((item) => item.data.sequence)).toEqual([4, 5]);
  });

  it("reads a notice Build wrote as this conversation's own, not as correspondence", () => {
    expect(itemIsShownAt(fromBuild(1), dialogue)).toBe(true);
    expect(itemIsShownAt(fromBuild(1), messages)).toBe(true);
    expect(itemIsShownAt(fromBuild(1), all)).toBe(true);
  });

  it("totals activity only where activity is drawn", () => {
    const digests = [{ from_sequence: 2, through_sequence: 9, rows: 8 }];
    expect(digestsAtDetailLevel(digests, all)).toBe(digests);
    expect(digestsAtDetailLevel(digests, compact)).toBe(digests);
    expect(digestsAtDetailLevel(digests, messages)).toEqual([]);
    expect(digestsAtDetailLevel(digests, dialogue)).toEqual([]);
  });

  it("hands 'all' the very items it was given, uncopied", () => {
    const items = [agentSaid(1)];
    expect(itemsAtDetailLevel(items, all)).toBe(items);
  });
});

describe("the saved choice for one conversation", () => {
  it("uses dialogue for a project agent and everything elsewhere", () => {
    expect(defaultDetail("project")).toEqual(dialogue);
    for (const kind of ["workspace", "branch", "task", undefined]) expect(defaultDetail(kind)).toEqual(all);
  });

  it.each([["all", all], ["messages", messages], ["agent", dialogue]])("carries over %s", (level, detail) => {
    expect(detailFromRecord({ level })).toEqual(detail);
    expect(detailToRecord(detail)).toEqual({ ...detail, level });
  });

  it("keeps the compact choice, leaving every message accessible on older clients", () => {
    expect(detailToRecord(compact)).toEqual({ ...compact, level: "all" });
    expect(detailFromRecord(detailToRecord(compact))).toEqual(compact);
  });

  it("ignores malformed preferences and accepts a later write from an old client", () => {
    expect(detailFromRecord({ level: "unexpected" })).toBeNull();
    expect(detailFromRecord({ activity: "false", otherAgents: false })).toBeNull();
    expect(detailFromRecord({ level: "messages" })).toEqual(messages);
  });
});

describe("what a hidden item does to how far the reader has read", () => {
  const conversation = [agentSaid(10), toolCall(11), toolCall(12), agentSaid(13), toolCall(14)];

  it("absorbs the hidden items that follow the last row the reader reached", () => {
    expect(readThroughHiddenItems(10, conversation, dialogue)).toBe(12);
  });

  it("stops at the first drawn row the reader has not reached", () => {
    expect(readThroughHiddenItems(10, [agentSaid(10), toolCall(11), agentSaid(12), toolCall(13)], dialogue)).toBe(11);
  });

  it("absorbs a hidden tail, so the badge can clear at the end of a conversation", () => {
    expect(readThroughHiddenItems(13, conversation, dialogue)).toBe(14);
  });

  it("moves nothing when nothing has been read", () => {
    expect(readThroughHiddenItems(0, conversation, dialogue)).toBe(0);
  });

  it("moves nothing at 'all', where every item was drawn", () => {
    expect(readThroughHiddenItems(10, conversation, all)).toBe(10);
  });

  it("absorbs correspondence the same way activity is absorbed", () => {
    expect(readThroughHiddenItems(10, [agentSaid(10), arrived(11), sentOut(12), userSaid(13)], dialogue)).toBe(12);
  });

  it("leaves items with no sequence out of the reckoning", () => {
    const items = [agentSaid(10), { type: "tool_use", data: { event: "tool_use" } }, toolCall(11)];
    expect(readThroughHiddenItems(10, items, dialogue)).toBe(11);
  });

  it("survives an empty conversation", () => {
    expect(readThroughHiddenItems(10, [], dialogue)).toBe(10);
    expect(readThroughHiddenItems(10, null, dialogue)).toBe(10);
  });
});
