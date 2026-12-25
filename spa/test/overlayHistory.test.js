/** @vitest-environment jsdom */
// Back closes what covers the page (#582), and closing it any other way takes
// its history entry back off, so the next Back goes where it always did.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOnBack } from "../src/core/overlayHistory.js";

const popped = () => new Promise((resolve) => window.addEventListener("popstate", () => setTimeout(resolve, 0), { once: true }));

let releases;
const cover = (close) => {
  const release = closeOnBack(close);
  releases.push(release);
  return release;
};
/** An overlay that has been up long enough to have its entry. */
const covered = async (close) => {
  const release = cover(close);
  await vi.waitFor(() => expect(window.history.state.overlay).toBeTruthy());
  return release;
};

beforeEach(() => {
  releases = [];
  window.history.pushState({ place: "chat" }, "");
});
afterEach(async () => {
  releases.forEach((release) => release());
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe("closeOnBack", () => {
  it("closes on Back and stays on the page it covered", async () => {
    const close = vi.fn();
    const address = window.location.href;
    await covered(close);
    expect(window.history.state.place, "the page's own state is kept").toBe("chat");
    const gone = popped();
    window.history.back();
    await gone;
    expect(close).toHaveBeenCalledOnce();
    expect(window.location.href).toBe(address);
    expect(window.history.state).toEqual({ place: "chat" });
  });

  it("takes its entry off when it is closed another way", async () => {
    const close = vi.fn();
    const release = await covered(close);
    const gone = popped();
    release();
    await gone;
    expect(window.history.state).toEqual({ place: "chat" });
    expect(close).not.toHaveBeenCalled();
  });

  it("does not let one closing take down the next to open", async () => {
    const next = vi.fn();
    const first = await covered(vi.fn());
    const gone = popped();
    first();
    cover(next);
    await gone;
    expect(next).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(window.history.state.overlay).toBeTruthy());
    const back = popped();
    window.history.back();
    await back;
    expect(next).toHaveBeenCalledOnce();
  });

  it("closes, and leaves history alone, when a link moves the page on", async () => {
    const close = vi.fn();
    const release = await covered(close);
    window.location.hash = "#/elsewhere";
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    const back = vi.spyOn(window.history, "back");
    release();
    expect(back).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#/elsewhere");
    back.mockRestore();
  });

  it("keeps the chat that was opened in its entry", async () => {
    const release = await covered(vi.fn());
    window.history.replaceState(window.history.state, "", "#/chat/other");
    const back = vi.spyOn(window.history, "back");
    release();
    expect(back).not.toHaveBeenCalled();
    back.mockRestore();
    expect(window.location.hash).toBe("#/chat/other");
    expect(window.history.state, "the mark is gone").toEqual({ place: "chat" });
  });
});
