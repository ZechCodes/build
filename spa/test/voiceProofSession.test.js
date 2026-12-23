import { describe, expect, it, vi } from "vitest";
import { createVoiceProofSession } from "../src/core/voiceAgent/proofSession.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function setup({ current = () => true, allowed = () => true } = {}) {
  let capture;
  let delivery;
  const permission = deferred();
  const socket = deferred();
  const audio = {
    ready: permission.promise, startCapture: vi.fn(), stop: vi.fn(), cut: vi.fn(), play: vi.fn(() => true),
  };
  const stream = { close: vi.fn(), sendAudio: vi.fn(() => true), consumed: vi.fn(() => true) };
  const startAudio = vi.fn((options) => { capture = options; return audio; });
  const open = vi.fn((options) => { delivery = options; return socket.promise; });
  const state = vi.fn();
  const proof = createVoiceProofSession({
    startAudio, allowed, captureAuthority: () => ({ open, current }), state,
  });
  return { proof, state, audio, stream, permission, socket, startAudio, open,
    capture: () => capture, delivery: () => delivery };
}

async function connect(run) {
  const started = run.proof.start("device");
  run.permission.resolve();
  run.socket.resolve(run.stream);
  await started;
}

const pcm = new Uint8Array([42, 0]);

describe("voice proof lifetime", () => {
  it("requires explicit Start, the scoping gate and current authority before prompting or opening", async () => {
    for (const args of [{ allowed: () => false }, { current: () => false }]) {
      const run = setup(args);
      expect(run.startAudio).not.toHaveBeenCalled();
      expect(run.open).not.toHaveBeenCalled();
      await run.proof.start("device");
      expect(run.startAudio).not.toHaveBeenCalled();
      expect(run.open).not.toHaveBeenCalled();
    }
  });

  it("starts audio on the gesture and opens a stream only after permission", async () => {
    const run = setup();
    const started = run.proof.start("device");
    expect(run.startAudio).toHaveBeenCalledOnce();
    expect(run.open).not.toHaveBeenCalled();
    run.permission.reject(new Error("mic_denied"));
    await started;
    expect(run.open).not.toHaveBeenCalled();
    expect(run.audio.stop).toHaveBeenCalledOnce();
    expect(run.state).toHaveBeenLastCalledWith("mic_denied");
  });

  it("releases pending permission on Stop and drops a late answer", async () => {
    const run = setup();
    const started = run.proof.start("device");
    run.proof.stop();
    run.proof.stop();
    expect(run.audio.stop).toHaveBeenCalledOnce();
    run.permission.resolve();
    await started;
    expect(run.open).not.toHaveBeenCalled();
    expect(run.audio.startCapture).not.toHaveBeenCalled();
  });

  it("keeps sending input during output, flushes a cut and forwards rendered credit", async () => {
    const run = setup();
    await connect(run);
    expect(run.audio.startCapture).toHaveBeenCalledOnce();
    expect(run.delivery().onAudio(pcm, 4)).toBe(true);
    expect(run.capture().onCapture(pcm)).toBe(true);
    expect(run.audio.play).toHaveBeenCalledWith(pcm, 4);
    expect(run.stream.sendAudio).toHaveBeenCalledWith(pcm);
    run.delivery().onCut();
    expect(run.audio.cut).toHaveBeenCalledOnce();
    expect(run.capture().onConsumed(4, false)).toBe(true);
    expect(run.stream.consumed).toHaveBeenCalledWith(4, false);
  });

  it("aborts immediately on scope loss and closes a late stream", async () => {
    let current = true;
    const run = setup({ current: () => current });
    const started = run.proof.start("device");
    run.permission.resolve();
    await vi.waitFor(() => expect(run.open).toHaveBeenCalledOnce());
    current = false;
    run.proof.recheck();
    expect(run.delivery().signal.aborted).toBe(true);
    expect(run.audio.stop).toHaveBeenCalledOnce();
    run.socket.resolve(run.stream);
    await started;
    expect(run.stream.close).toHaveBeenCalledOnce();
    expect(run.audio.startCapture).not.toHaveBeenCalled();
    expect(run.state).toHaveBeenLastCalledWith("scope_ended");
  });

  it("closes only the voice path when it ends, and fences late handoffs", async () => {
    const run = setup();
    await connect(run);
    run.delivery().onEnd("busy");
    expect(run.audio.stop).toHaveBeenCalledOnce();
    expect(run.stream.close).toHaveBeenCalledOnce();
    expect(run.capture().onCapture(pcm)).toBe(false);
    expect(run.delivery().onAudio(pcm, 1)).toBe(false);
    expect(run.state).toHaveBeenLastCalledWith("busy");
  });
});
