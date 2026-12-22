// A voice recorder with no microphone behind it: `move` puts it in a phase.
import { vi } from "vitest";

const IDLE = { phase: "idle", recording: null, error: "", startedAt: null };
export const voiceFile = new File(["sound"], "voice-message.webm", { type: "audio/webm" });
export const RECORDING = { phase: "recording", startedAt: 0 };
export const READY = { ...IDLE, phase: "ready", recording: { file: voiceFile, durationMs: 4200 } };

export function fakeRecorder() {
  const listeners = new Set();
  let current = IDLE;
  const move = (next) => { current = { ...IDLE, ...next }; listeners.forEach((listener) => listener(current)); };
  return {
    move, listeners,
    state: () => current, stream: () => ({}),
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    start: vi.fn(), stop: vi.fn(async () => {}), discard: vi.fn(() => move({})),
  };
}

/** What jsdom lacks for a recording to be shown and played. */
export function mockVoiceBrowser() {
  HTMLMediaElement.prototype.pause = vi.fn();
  HTMLCanvasElement.prototype.getContext = () => null;
  URL.createObjectURL = vi.fn(() => "blob:voice");
  URL.revokeObjectURL = vi.fn();
}
