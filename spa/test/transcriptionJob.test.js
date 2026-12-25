import { describe, expect, it, vi } from "vitest";
import { runTranscription } from "../src/core/transcriptionJob.js";

const RUNNING = { job_id: "job", state: "running" };
const DONE = { job_id: "job", state: "done", text: "words" };
/** A machine that gives these answers, in order, to start and status. */
const machine = (...answers) => vi.fn(async (method) => {
  if (method === "transcription.cancel") return {};
  const next = answers.length > 1 ? answers.shift() : answers[0];
  if (next instanceof Error) throw next;
  return next;
});
const run = (call, options) => runTranscription(call, { audio: "QUJD", pollMs: 1, ...options });
const calls = (call, method) => call.mock.calls.filter(([asked]) => asked === method).map(([, params]) => params);

describe("one transcription", () => {
  it("asks about the job until its text is there", async () => {
    const call = machine(RUNNING, RUNNING, DONE);
    await expect(run(call)).resolves.toBe("words");
    expect(calls(call, "transcription.start")).toEqual([{ audio_b64: "QUJD" }]);
    expect(calls(call, "transcription.status")).toEqual([{ job_id: "job" }, { job_id: "job" }]);
    expect(calls(call, "transcription.cancel")).toEqual([]);
  });

  it("tests the saved settings with no audio", async () => {
    const call = machine({ ...DONE, text: "" });
    await expect(run(call, { audio: undefined })).resolves.toBe("");
    expect(calls(call, "transcription.start")).toEqual([{}]);
  });

  it("throws the machine's own reason", async () => {
    const call = machine({ job_id: null, state: "failed", code: "busy", message: "Two are running." });
    await expect(run(call)).rejects.toMatchObject({ message: "Two are running.", code: "busy" });
  });

  it("waits through a lost connection, but not for ever", async () => {
    const lost = new Error("offline");
    await expect(run(machine(RUNNING, lost, lost, DONE))).resolves.toBe("words");
    const call = machine(RUNNING, lost);
    await expect(run(call)).rejects.toThrow("did not say how the transcription went");
    expect(calls(call, "transcription.cancel")).toEqual([{ job_id: "job" }]);
  });

  it("gives up at once on a job the machine no longer knows", async () => {
    const call = machine(RUNNING, Object.assign(new Error("gone"), { code: "not_found" }));
    await expect(run(call)).rejects.toThrow("did not say how the transcription went");
    expect(calls(call, "transcription.status")).toHaveLength(1);
  });

  it("stops the job when aborted, even while it was starting", async () => {
    const waiting = new AbortController();
    const call = machine(RUNNING);
    const running = run(call, { signal: waiting.signal, pollMs: 10_000 });
    await Promise.resolve();
    waiting.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(calls(call, "transcription.cancel")).toEqual([{ job_id: "job" }]);
  });
});
