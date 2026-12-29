import { describe, expect, it, vi } from "vitest";
import { createRequestLimits, REQUEST_LIMITS } from "../src/core/voiceAgent/requestLimits.js";
import { stopSummary } from "../src/core/voiceAgent/stopSummary.js";
import { steadyCall } from "./voiceRequest.js";

const refused = { error: "invalid_arguments" };
const read = { status: "looked_up" };
const times = (count, run) => Array.from({ length: count }, (_, at) => run(at));

function limits() {
  const onStop = vi.fn();
  const { begin, run } = createRequestLimits({ onStop });
  let made = 0;
  const call = (answer, { responseId = `resp_${made}`, ...rest } = {}) =>
    run({ id: `call_${made += 1}`, responseId, ...rest }, async () => typeof answer === "function" ? answer() : answer);
  /** A tool that changes something, as the dispatch runs one. */
  const change = (parts, effect, options) => {
    const work = (request) => request.change(parts, effect, steadyCall());
    return run({ id: `call_${made += 1}`, responseId: `resp_${made}`, ...options }, work);
  };
  return { begin, call, change, onStop };
}

async function inTurn(count, run) {
  const answers = [];
  for (let at = 0; at < count; at += 1) answers.push(await run(at));
  return answers;
}

describe("refusals in a row", () => {
  it("answers the first ones, and ends the turn instead of answering the last", async () => {
    const { call, onStop } = limits();
    expect(await inTurn(REQUEST_LIMITS.refusals, () => call(refused))).toEqual([refused, refused, undefined]);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "call_3" }), { limit: "refusals", done: [] });
  });

  it("starts counting again after a call that worked", async () => {
    const { call, onStop } = limits();
    for (const answer of [refused, refused, read, refused, refused, { status: "opened" }, refused, refused]) {
      expect(await call(answer)).toEqual(answer);
    }
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each(["declined", "held", "cancelled", "interrupted", "no_room"])("doesn't count %s, which is no mistake of the model's", async (error) => {
    const { call, onStop } = limits();
    expect(await inTurn(6, () => call({ error }))).toEqual(times(6, () => ({ error })));
    expect(onStop).not.toHaveBeenCalled();
  });

  it.each(["ambiguous", "open_chat_changed", "open_project_changed", "user_must_ask", "part_not_heard"])(
    "lets the model be told once that the user has to settle %s, and counts calling again", async (error) => {
      const { call, onStop } = limits();
      const answers = await inTurn(4, () => call({ error }));
      expect(answers.map((answer) => answer?.error)).toEqual([error, error, error, undefined]);
      expect(onStop).toHaveBeenCalledOnce();
    });

  it("counts calls refused together as one try", async () => {
    const { call, onStop } = limits();
    for (const responseId of ["a", "b"]) {
      expect(await Promise.all(times(4, () => call(refused, { responseId })))).toEqual(times(4, () => refused));
    }
    expect(onStop).not.toHaveBeenCalled();
    await Promise.all(times(4, () => call(refused, { responseId: "c" })));
    expect(onStop).toHaveBeenCalledOnce();
  });

  it("doesn't count a try in which another call worked, whichever finished first", async () => {
    const { call, onStop } = limits();
    const slow = () => new Promise((done) => { setTimeout(done, 5, read); });
    await call(refused);
    await call(refused);
    expect(await Promise.all([call(refused, { responseId: "c" }), call(slow, { responseId: "c" })])).toEqual([refused, read]);
    expect(await Promise.all([call(read, { responseId: "d" }), call(refused, { responseId: "d" })])).toEqual([read, refused]);
    expect(onStop).not.toHaveBeenCalled();
  });
});

describe("the same change twice", () => {
  const filed = { status: "filed", number: 7 };
  const task = (title, project = "garden") => ["create_task", project, title];

  it("makes it once, and answers a repeat with the first result", async () => {
    const { change } = limits();
    const effect = vi.fn(async () => filed);
    expect(await change(task("Water the plants"), effect)).toEqual(filed);
    expect(await change(task("Water the plants"), effect))
      .toEqual({ status: "already_done", repeated: true, first_result: filed, note: expect.stringMatching(/already done/u) });
    expect(effect).toHaveBeenCalledOnce();
  });

  it.each(["  water  the\nplants ", "WATER THE PLANTS", "Water\u00a0the plants", "Wa\u200bter the plants", "Ｗater the plants"])(
    "sees through case, blanks and invisible characters: %j", async (title) => {
      const { change } = limits();
      const effect = vi.fn(async () => filed);
      await change(task("Water the plants"), effect);
      expect(await change(task(title), effect)).toMatchObject({ status: "already_done" });
      expect(effect).toHaveBeenCalledOnce();
    });

  it("tells apart another target, other content and another tool", async () => {
    const { change } = limits();
    const effect = vi.fn(async () => filed);
    for (const parts of [task("Water"), task("Water", "shed"), task("Rake"), ["send_instruction", "garden", "Water"], ["create_task", "garden water", ""]]) {
      expect(await change(parts, effect)).toEqual(filed);
    }
  });

  it("says a first try with an unknown outcome is unknown, and doesn't try again", async () => {
    const { change } = limits();
    const effect = vi.fn(async () => ({ status: "unknown" }));
    await change(task("Water"), effect);
    expect(await change(task("Water"), effect)).toEqual({ status: "unknown", repeated: true, note: expect.stringMatching(/unknown/u) });
    expect(effect).toHaveBeenCalledOnce();
  });

  it("lets a change that didn't happen be tried again", async () => {
    const { change } = limits();
    const effect = vi.fn().mockResolvedValueOnce({ error: "unavailable" }).mockResolvedValueOnce(filed);
    expect(await change(task("Water"), effect)).toEqual({ error: "unavailable" });
    expect(await change(task("Water"), effect)).toEqual(filed);
  });

  it("makes it once when both calls come together", async () => {
    const { change } = limits();
    const first = Promise.withResolvers();
    const effect = vi.fn(() => first.promise);
    const both = [change(task("Water"), effect), change(task("water"), effect)];
    await Promise.resolve();
    first.resolve(filed);
    expect((await Promise.all(both)).map(({ status }) => status)).toEqual(["filed", "already_done"]);
    expect(effect).toHaveBeenCalledOnce();
  });

  it("ends a turn that only repeats itself", async () => {
    const { change, onStop } = limits();
    const effect = vi.fn(async () => filed);
    const answers = await inTurn(4, () => change(task("Water"), effect));
    expect(answers.map((answer) => answer?.status)).toEqual(["filed", "already_done", "already_done", undefined]);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit: "refusals", done: ["filed"] });
  });

  it("makes it again when the user asks again", async () => {
    const { begin, change } = limits();
    const effect = vi.fn(async () => filed);
    await change(task("Water"), effect);
    begin();
    expect(await change(task("Water"), effect)).toEqual(filed);
  });
});

describe("changes and calls in one request", () => {
  const file = (change, at) => change(["create_task", "garden", `Task ${at}`], async () => ({ status: "filed" }));

  it("makes as many changes as the limit, and ends the turn at the next", async () => {
    const { change, onStop } = limits();
    expect(await inTurn(REQUEST_LIMITS.changes, (at) => file(change, at))).toEqual(times(REQUEST_LIMITS.changes, () => ({ status: "filed" })));
    expect(onStop).not.toHaveBeenCalled();
    const effect = vi.fn();
    expect(await change(["create_task", "garden", "One more"], effect)).toBeUndefined();
    expect(effect).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit: "changes", done: times(REQUEST_LIMITS.changes, () => "filed") });
  });

  it("keeps to the limit for calls that come together, after the others finish", async () => {
    const { change, onStop } = limits();
    const effect = vi.fn(() => new Promise((done) => { setTimeout(done, 5, { status: "filed" }); }));
    const answers = await Promise.all(times(REQUEST_LIMITS.changes + 3, (at) =>
      change(["create_task", "garden", `Task ${at}`], effect, { responseId: "one" })));
    expect(answers.filter(Boolean)).toHaveLength(REQUEST_LIMITS.changes);
    expect(effect).toHaveBeenCalledTimes(REQUEST_LIMITS.changes);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit: "changes", done: times(REQUEST_LIMITS.changes, () => "filed") });
  });

  it("makes one more when one of the changes under way fails", async () => {
    const { change, onStop } = limits();
    const slow = (value) => () => new Promise((done) => { setTimeout(done, 5, value); });
    const together = { responseId: "one" };
    const answers = await Promise.all([
      change(["create_task", "garden", "Fails"], slow({ error: "failed" }), together),
      ...times(REQUEST_LIMITS.changes, (at) => change(["create_task", "garden", `Task ${at}`], slow({ status: "filed" }), together)),
    ]);
    expect(answers).toEqual([{ error: "failed" }, ...times(REQUEST_LIMITS.changes, () => ({ status: "filed" }))]);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("counts only changes that happened", async () => {
    const { change, call, onStop } = limits();
    for (let at = 0; at < 9; at += 1) {
      expect(await change(["create_task", "garden", `Failed ${at}`], async () => ({ error: "declined" }))).toEqual({ error: "declined" });
    }
    expect(await inTurn(REQUEST_LIMITS.changes, (at) => file(change, at))).not.toContain(undefined);
    expect(await call(read)).toEqual(read);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("allows a long chain of lookups, and ends one that doesn't stop", async () => {
    const { call, onStop } = limits();
    expect(await inTurn(REQUEST_LIMITS.calls, () => call(read))).toEqual(times(REQUEST_LIMITS.calls, () => read));
    const work = vi.fn(() => read);
    expect(await call(work)).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit: "calls", done: [] });
  });

  it.each([
    ["refusals", REQUEST_LIMITS.refusals, refused],
    ["calls", REQUEST_LIMITS.calls, read],
  ])("waits for a change under way before it ends a turn for %s, and counts it", async (limit, count, answer) => {
    const { change, call, onStop } = limits();
    const slow = Promise.withResolvers();
    const filing = change(["create_task", "garden", "Slow"], () => slow.promise);
    const calls = inTurn(count, () => call(answer));
    await new Promise((done) => { setTimeout(done, 5); });
    expect(onStop).not.toHaveBeenCalled();
    slow.resolve({ status: "filed" });
    expect(await filing).toEqual({ status: "filed" });
    await calls;
    // The change worked, so refusals made beside it no longer end the turn.
    if (limit === "calls") expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit, done: ["filed"] });
    else expect(onStop).not.toHaveBeenCalled();
  });

  it("counts a change as unknown when its call was cut off before it finished", async () => {
    const onStop = vi.fn();
    const { run } = createRequestLimits({ onStop });
    await run({ id: "cut", responseId: "cut" }, async (request) => {
      void request.change(["create_task", "garden", "Slow"], () => new Promise(() => {}));
      return { error: "interrupted" };
    });
    for (const id of ["a", "b", "c"]) await run({ id, responseId: id }, async () => refused);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(expect.anything(), { limit: "refusals", done: ["unknown"] });
  });

  it("does nothing more until the user asks for something, however often the model calls", async () => {
    const { begin, call, onStop } = limits();
    await inTurn(3, () => call(refused));
    const work = vi.fn(() => read);
    expect(await call(work, { responseId: "same" })).toBeUndefined();
    expect(await call(work, { responseId: "same" })).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledTimes(2);
    begin();
    expect(await call(work)).toEqual(read);
  });

  it("counts a call the user interrupted toward the request it came from", async () => {
    const { begin, call, onStop } = limits();
    await inTurn(2, () => call(refused));
    const late = Promise.withResolvers();
    const old = call(() => late.promise);
    begin();
    late.resolve(refused);
    expect(await old).toBeUndefined();
    expect(await inTurn(2, () => call(refused))).toEqual([refused, refused]);
    expect(onStop).toHaveBeenCalledOnce();
  });
});

describe("a task that two calls of a request change", () => {
  /** One request, and a way for one of its calls to change a task. */
  function sharing() {
    let request;
    createRequestLimits({ onStop: () => {} }).run({ id: "call_1" }, (current) => { request = current; return read; });
    const changeTask = (run, call) => request.once(["task-7", "done"], { ready: Promise.resolve(), run, statusOf: ({ status }) => status }, call);
    return { changeTask, request };
  }

  it("is changed once, and counts for the second call as whatever the first sent", async () => {
    const { changeTask, request } = sharing();
    const [first, second, third] = times(3, () => steadyCall({ shares: vi.fn() }));
    const run = vi.fn(async () => ({ status: "status_changed" }));
    expect(await Promise.all([changeTask(run, first), changeTask(run, second)])).toEqual(times(2, () => ({ status: "status_changed" })));
    await request.earlier(["task-7", "done"], third);
    expect(run).toHaveBeenCalledOnce();
    expect(first.shares).not.toHaveBeenCalled();
    for (const { shares } of [second, third]) expect(shares).toHaveBeenCalledExactlyOnceWith(first);
  });

  it("is the second call's own to change once the first did nothing", async () => {
    const { changeTask, request } = sharing();
    const [first, second] = times(2, () => steadyCall({ shares: vi.fn() }));
    await changeTask(async () => ({ status: null }), first);
    expect(request.earlier(["task-7", "done"], second)).toBeUndefined();
    expect(await changeTask(async () => ({ status: "status_changed" }), second)).toEqual({ status: "status_changed" });
    expect(second.shares).not.toHaveBeenCalled();
  });
});

describe("what the user is told", () => {
  it.each([
    [{ limit: "changes", done: times(10, () => "filed") }, "Voice stopped after filing 10 tasks", /limit of 10 changes/u],
    [{ limit: "refusals", done: [] }, "Voice stopped without changing anything", /refused/u],
    [{ limit: "calls", done: times(30, () => "opened") }, "Voice stopped after opening 30 pages", /too many steps/u],
    [{ limit: "changes", done: ["filed", "delivered", "queued", "opened"] },
      "Voice stopped after filing 1 task, sending 2 messages and opening 1 page", /limit/u],
    [{ limit: "refusals", done: ["answered", "verdict_sent", "draft_saved", "status_changed", "assigned"] },
      "Voice stopped after saving 1 task draft, making 1 status change, assigning 1 task, answering 1 request and submitting 1 review", /refused/u],
    [{ limit: "refusals", done: ["unknown"] }, "Voice stopped after trying 1 change that Build could not confirm", /refused/u],
  ])("says how much was done, why it stopped and that voice is still on: %j", (stopped, text, why) => {
    const summary = stopSummary(stopped);
    expect(summary.text).toBe(text);
    expect(summary.detail).toMatch(why);
    expect(summary.detail).toMatch(/Voice is still on/u);
  });
});
