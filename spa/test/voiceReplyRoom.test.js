// What the answers of one reply share, so that they fit the model together (#1976).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bytesAsRead, packedList } from "../src/core/voiceAgent/listAnswers.js";
import { AT_ONCE } from "../src/core/voiceAgent/replyRoom.js";
import { createToolDispatch } from "../src/core/voiceAgent/toolDispatch.js";

const ROOM = 4096;
/** What marks one answer off from the next, at most. */
const BETWEEN = 32;
/** An answer this short never has to wait for the others. */
const SHORT = 480;
const rows = (count, name = "Harbor") => Array.from({ length: count }, (_, at) => ({ id: `task_${at + 1}`, name: `${name} ${at + 1}` }));
const together = (answers) => answers.reduce((sum, answer) => sum + bytesAsRead(answer), 0) + BETWEEN * (answers.length - 1);

let tools;
beforeEach(() => {
  vi.useFakeTimers();
  tools = createToolDispatch({ handler: ({ work }, controls) => work(controls), signal: new AbortController().signal,
    isLive: () => true, isHeld: () => false, isRegistered: () => true });
});
afterEach(() => { vi.useRealTimers(); });

let made = 0;
/** One call of a reply, and what it was answered once it was. */
function call(work, responseId = "resp_1") {
  const entry = { id: `call_${made += 1}`, answer: null };
  entry.done = tools.dispatch({ id: entry.id, responseId, work }).then((answer) => { entry.answer = answer; });
  return entry;
}
const after = (ms, value) => new Promise((done) => { setTimeout(done, ms, value); });
const list = (all, { loading = 0 } = {}) => async ({ fit }) => {
  await after(loading);
  return fit((limit) => packedList(all, { limit }));
};
const change = (value, sending = 0) => () => after(sending, value);
const answersOf = (calls) => calls.map(({ answer }) => answer);
const pass = (ms) => vi.advanceTimersByTimeAsync(ms);

it("gives a lookup on its own all the room", async () => {
  const lone = call(list(rows(400)));
  await pass(200);
  expect(lone.answer).toEqual(packedList(rows(400)));
  expect(bytesAsRead(lone.answer)).toBeGreaterThan(ROOM - 60);
});

it("answers a short lookup at once", async () => {
  const short = call(list(rows(3)));
  await pass(1);
  expect(short.answer).toEqual(packedList(rows(3)));
});

/** What goes with every request the user makes, `rows(count)` long. */
const urgent = (all) => async ({ fit }) => fit((limit) => packedList(all, { limit }), AT_ONCE);

it("answers what can't wait at once, and leaves three more calls a short answer each", async () => {
  const first = call(urgent(rows(60)));
  await pass(1);
  expect(first.answer).toEqual(packedList(rows(60)));
  expect(bytesAsRead(first.answer)).toBeGreaterThan(SHORT * 4);
  const others = Array.from({ length: 3 }, () => call(list(rows(300))));
  await pass(200);
  for (const answer of answersOf(others)) expect(bytesAsRead(answer)).toBeGreaterThan(SHORT - 60);
  expect(together([first.answer, ...answersOf(others)])).toBeLessThanOrEqual(ROOM);
});

it("lets what can't wait take no room that calls already made need", async () => {
  const others = Array.from({ length: 7 }, () => call(change({ status: "sent" }, 400)));
  const last = call(urgent(rows(60)));
  await pass(100);
  expect(last.answer).toBeNull();
  await pass(400);
  expect(together([last.answer, ...answersOf(others)])).toBeLessThanOrEqual(ROOM);
});

it("lets even what can't wait wait when it is long", async () => {
  const lone = call(urgent(rows(400)));
  await pass(100);
  expect(lone.answer).toBeNull();
  await pass(100);
  expect(lone.answer).toEqual(packedList(rows(400)));
});

it.each(["Harbor", "灯台の修理計画", "מגדלור הנמל", "ท่าเรือประภาคาร", "🗼🚢⚓"])("shares the room between six long lists of names like %s", async (name) => {
  const calls = Array.from({ length: 6 }, () => call(list(rows(300, name))));
  await pass(200);
  const answers = answersOf(calls);
  expect(together(answers)).toBeLessThanOrEqual(ROOM);
  for (const answer of answers) {
    expect(answer.total).toBe(300);
    expect(answer.rows.length).toBeGreaterThan(2);
    expect(answer.next_offset).toBe(answer.rows.length);
    expect(answer.note).toBe(`${300 - answer.rows.length} more not shown. Ask again with offset ${answer.rows.length}.`);
  }
});

it("leaves what a short list does not need to the long ones", async () => {
  const [long, ...short] = [call(list(rows(400))), ...[2, 3, 4].map((count) => call(list(rows(count))))];
  await pass(200);
  expect(answersOf(short).map(({ rows: shown }) => shown.length)).toEqual([2, 3, 4]);
  expect(together(answersOf([long, ...short]))).toBeLessThanOrEqual(ROOM);
  expect(together(answersOf([long, ...short]))).toBeGreaterThan(ROOM - 60);
});

it("never cuts what a change came to, however many long lists come with it", async () => {
  const filed = { status: "filed", number: 7, project: "Harbor Site".repeat(20), note: "x".repeat(300) };
  const calls = [...Array.from({ length: 5 }, () => call(list(rows(300)))), call(change(filed)), call(change({ status: "unknown" }, 900)),
    call(change({ status: "already_done", first_result: filed }))];
  await pass(1_000);
  const answers = answersOf(calls);
  expect(answers.slice(5)).toEqual([filed, { status: "unknown" }, { status: "already_done", first_result: filed }]);
  expect(answers.slice(0, 5).every(({ total, note }) => total === 300 && /more not shown/u.test(note))).toBe(true);
  expect(together(answers)).toBeLessThanOrEqual(ROOM);
});

it("shares the room between calls that come one after another", async () => {
  const calls = [];
  for (let at = 0; at < 6; at += 1) {
    calls.push(call(list(rows(300))));
    await pass(100);
  }
  expect(answersOf(calls)).toEqual(calls.map(() => null));
  await pass(100);
  expect(together(answersOf(calls))).toBeLessThanOrEqual(ROOM);
  expect(answersOf(calls).every(({ rows: shown }) => shown.length > 2)).toBe(true);
});

it("waits for a slow lookup without using up the time of the others", async () => {
  const quick = call(list(rows(300)));
  const slow = call(list(rows(300), { loading: 11_900 }));
  const stuck = call(() => after(60_000));
  await pass(11_950);
  expect(answersOf([quick, slow])).toEqual([null, null]);
  await pass(100);
  expect(stuck.answer).toEqual({ error: "expired" });
  expect(together(answersOf([quick, slow, stuck]))).toBeLessThanOrEqual(ROOM);
  expect(quick.answer.rows.length).toBeGreaterThan(20);
  expect(slow.answer.rows.length).toBeGreaterThan(20);
});

it("does not wait for a question on screen, and keeps room for what it comes to", async () => {
  const asked = call(({ waitForUser }) => waitForUser(() => after(30_000, { status: "filed", number: 7, note: "x".repeat(400) })));
  const lists = [1, 2].map(() => call(list(rows(300))));
  await pass(200);
  expect(lists.every(({ answer }) => answer?.total === 300)).toBe(true);
  await pass(30_000);
  expect(asked.answer).toMatchObject({ status: "filed" });
  expect(together(answersOf([asked, ...lists]))).toBeLessThanOrEqual(ROOM);
});

it("says what a call that comes too late has left to ask for", async () => {
  call(list(rows(400)));
  await pass(200);
  const late = call(list(rows(400)));
  await pass(200);
  expect(late.answer).toEqual({ status: "looked_up", total: 400, rows: [], next_offset: 0, note: "400 more not shown. Ask again with offset 0." });
});

it("starts afresh with the next reply", async () => {
  const first = call(list(rows(400)), "resp_1");
  await pass(200);
  const next = call(list(rows(400)), "resp_2");
  await pass(200);
  expect(next.answer).toEqual(first.answer);
});

it("shares only between the calls that still want an answer", async () => {
  const kept = call(list(rows(400)));
  const dropped = [1, 2, 3].map(() => call(list(rows(400), { loading: 5_000 })));
  await pass(200);
  expect(kept.answer).toBeNull();
  for (const { id } of dropped) tools.retire(id, "interrupted");
  await pass(1);
  expect(dropped.every(({ answer }) => answer.error === "interrupted")).toBe(true);
  expect(bytesAsRead(kept.answer)).toBeGreaterThan(3_500);
});
