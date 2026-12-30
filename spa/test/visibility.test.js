// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { onSyncReturn, whenVisible } from "../src/core/visibility.js";

const setHidden = (hidden) =>
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });

it("counts one return per absence and ignores quick window switches and hidden focus", () => {
  setHidden(false);
  const back = vi.fn();
  const stop = onSyncReturn(back);
  vi.useFakeTimers();
  try {
    const away = (ms) => {
      window.dispatchEvent(new Event("blur"));
      vi.setSystemTime(Date.now() + ms);
    };
    const focus = () => window.dispatchEvent(new Event("focus"));
    away(100);
    focus();
    setHidden(true);
    away(10_000);
    focus();
    expect(back).not.toHaveBeenCalled();
    setHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));
    focus();
    expect(back).toHaveBeenCalledTimes(1);
    away(10_000);
    document.dispatchEvent(new Event("visibilitychange"));
    focus();
    expect(back).toHaveBeenCalledTimes(2);
    away(10_000);
    focus();
    focus();
    expect(back).toHaveBeenCalledTimes(3);
    stop();
    away(10_000);
    focus();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(back).toHaveBeenCalledTimes(3);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

describe("whenVisible", () => {
  it("runs the wrapped function while the page is visible", () => {
    setHidden(false);
    const fn = vi.fn();
    whenVisible(fn)("arg");
    expect(fn).toHaveBeenCalledWith("arg");
  });

  it("skips the wrapped function while the page is hidden", () => {
    setHidden(true);
    const fn = vi.fn();
    whenVisible(fn)();
    expect(fn).not.toHaveBeenCalled();
  });

  it("resumes once the page is visible again", () => {
    const fn = vi.fn();
    const gated = whenVisible(fn);
    setHidden(true);
    gated();
    setHidden(false);
    gated();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

it("ignores a window blur into an iframe while the page retains focus", () => {
  setHidden(false);
  const frame = document.body.appendChild(document.createElement("iframe"));
  frame.focus();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const back = vi.fn();
  const stop = onSyncReturn(back);
  vi.useFakeTimers();
  try {
    window.dispatchEvent(new Event("blur"));
    vi.setSystemTime(Date.now() + 90_000);
    window.dispatchEvent(new Event("focus"));
    expect(back).not.toHaveBeenCalled();
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    vi.setSystemTime(Date.now() + 90_000);
    window.dispatchEvent(new Event("focus"));
    expect(back).toHaveBeenCalledExactlyOnceWith("focus");
  } finally {
    stop();
    vi.useRealTimers();
    focus.mockRestore();
    frame.remove();
  }
});
