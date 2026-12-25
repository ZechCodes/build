import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageJump } from "../src/core/messageJump.js";
import { createUserMarkJump } from "../src/core/userMarkJump.js";

/** A chat holding messages `from` to `to`, drawn or still opening. */
function standChat({ from = 80, to = 100, drawn = true, loads = "loaded" } = {}) {
  const chat = { from, to, drawn, open: true, at: null };
  const load = vi.fn(async () => { if (loads === "loaded") chat.from = 1; return loads; });
  const land = vi.fn((sequence) => {
    if (!chat.drawn || sequence < chat.from || sequence > chat.to || sequence === 7) return false;
    chat.at = sequence;
    return true;
  });
  const notify = vi.fn(), marker = vi.fn(() => true);
  const jump = createUserMarkJump({ load, land: marker, showLoading: vi.fn(), notify });
  const go = createMessageJump({
    jump, load, land, holds: (sequence) => chat.drawn && chat.to >= sequence,
    visit: () => () => chat.open,
  });
  return { chat, load, land, notify, jump, marker, go: (sequence) => go({ sequence }) };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("going to an alert's message", () => {
  it("goes straight to one that is there", async () => {
    const { chat, load, go } = standChat();
    await go(90);
    expect(chat.at).toBe(90);
    expect(load).not.toHaveBeenCalled();
  });

  it("reads history for one that is not loaded", async () => {
    const { chat, load, notify, go } = standChat();
    await go(20);
    expect([chat.at, load.mock.calls.length, notify.mock.calls.length]).toEqual([20, 1, 0]);
  });

  it("waits for a chat that is still opening, or has not heard of the message yet", async () => {
    for (const early of [{ drawn: false }, { to: 89 }]) {
      const { chat, load, go } = standChat(early);
      const going = go(90);
      await vi.advanceTimersByTimeAsync(2000);
      expect([chat.at, load.mock.calls.length]).toEqual([null, 0]);
      Object.assign(chat, { drawn: true, to: 100 });
      await vi.advanceTimersByTimeAsync(500);
      await going;
      expect(chat.at).toBe(90);
    }
  });

  it("says so when the message never comes, cannot be read or is gone", async () => {
    const never = standChat({ to: 89 });
    const going = never.go(90);
    await vi.advanceTimersByTimeAsync(20_000);
    await going;
    expect(never.notify).toHaveBeenCalledExactlyOnceWith("Could not load that message", "Press Go to message to try again.");
    const failed = standChat({ loads: "failed" });
    await failed.go(20);
    expect(failed.notify.mock.calls[0][0]).toBe("Could not load that message");
    const gone = standChat();
    await gone.go(7);
    expect(gone.notify.mock.calls[0][0]).toBe("That message is no longer in this conversation");
  });

  it("stops without a word when the reader leaves the chat, or presses a marker", async () => {
    const left = standChat({ drawn: false });
    const going = left.go(90);
    left.chat.open = false;
    await vi.advanceTimersByTimeAsync(500);
    await going;
    expect([left.chat.at, left.notify.mock.calls.length]).toEqual([null, 0]);
    const other = standChat({ to: 89 });
    const replaced = other.go(90);
    void other.jump.to(20);
    await vi.advanceTimersByTimeAsync(500);
    await replaced;
    expect(other.marker).toHaveBeenCalledExactlyOnceWith(20);
    expect(other.notify).not.toHaveBeenCalled();
  });
});
