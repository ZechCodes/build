import { expect, it, vi } from "vitest";
import { releaseVoiceRecorder, voiceRecorderFor } from "../src/core/voiceRecordings.js";

const recorder = (phase) => ({ state: () => ({ phase }) });

it("gives a task its own recorder back for as long as it holds a recording", () => {
  const create = vi.fn(() => recorder("ready"));
  const first = voiceRecorderFor("task-a", create);
  releaseVoiceRecorder("task-a");
  expect(voiceRecorderFor("task-a", create)).toBe(first);
  expect(voiceRecorderFor("task-b", create)).not.toBe(first);
});

it("forgets a recorder that holds nothing", () => {
  const create = vi.fn(() => recorder("idle"));
  voiceRecorderFor("task-c", create);
  releaseVoiceRecorder("task-c");
  voiceRecorderFor("task-c", create);
  expect(create).toHaveBeenCalledTimes(2);
});
