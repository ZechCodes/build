// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { bindVideoPlayer, videoPlayerHtml } from "../src/core/videoPlayer.js";

function inlineVideo() {
  document.body.innerHTML = videoPlayerHtml("fvideo");
  const video = document.querySelector("video");
  video.pause = vi.fn();
  return video;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("hides an ignored volume slider but keeps mute and wrapper fullscreen on desktop-mode iPad", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh) Safari");
  vi.spyOn(HTMLMediaElement.prototype, "volume", "set").mockImplementation(() => {});
  const video = inlineVideo();
  video.parentElement.requestFullscreen = vi.fn().mockResolvedValue();
  video.webkitEnterFullscreen = vi.fn();
  video.play = vi.fn().mockResolvedValue();
  const dispose = bindVideoPlayer(video);
  expect(document.querySelector('[aria-label="Volume"]').hidden).toBe(true);
  const mute = document.querySelector('[aria-label="Mute"]');
  expect(mute.hidden).toBe(false);
  mute.click();
  expect(video.muted).toBe(true);
  document.querySelector('[aria-label="Fullscreen"]').click();
  expect(video.parentElement.requestFullscreen).toHaveBeenCalledOnce();
  expect(video.webkitEnterFullscreen).not.toHaveBeenCalled();
  dispose();
});

it("falls back to video fullscreen without requestFullscreen even when volume is writable", () => {
  const video = inlineVideo();
  video.parentElement.requestFullscreen = undefined;
  video.webkitEnterFullscreen = vi.fn();
  video.play = vi.fn().mockResolvedValue();
  const dispose = bindVideoPlayer(video);
  expect(document.querySelector('[aria-label="Volume"]').hidden).toBe(false);
  document.querySelector('[aria-label="Fullscreen"]').click();
  expect(video.webkitEnterFullscreen).toHaveBeenCalledOnce();
  dispose();
});

it("does not start muted playback if the audible attempt is refused after dismissal", async () => {
  const video = inlineVideo();
  const attempt = Promise.withResolvers();
  video.play = vi.fn(() => attempt.promise);
  const dispose = bindVideoPlayer(video);
  expect(video.play).toHaveBeenCalledOnce();
  dispose();
  attempt.reject(new DOMException("blocked", "NotAllowedError"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(video.play).toHaveBeenCalledOnce();
  expect(video.muted).toBe(false);
});

it("updates the elapsed label and progress during a drag, before the next decoded frame", () => {
  const video = inlineVideo();
  video.play = vi.fn().mockResolvedValue();
  Object.defineProperty(video, "duration", { value: 100 });
  const dispose = bindVideoPlayer(video);
  const seek = document.querySelector('[aria-label="Seek"]');
  seek.value = "72";
  seek.dispatchEvent(new Event("input"));
  expect(seek.getAttribute("aria-valuetext")).toBe("1:12 of 1:40");
  expect(document.querySelector(".video-player-time").textContent).toBe("1:12 / 1:40");
  expect(seek.style.getPropertyValue("--video-range-position")).toBe("72%");
  dispose();
});

function playbackClock({ reduced = false } = {}) {
  const video = inlineVideo();
  const pending = new Map();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((paint) => {
    pending.set(++nextFrame, paint);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => pending.delete(id));
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener() {} }));
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  Object.defineProperty(video, "duration", { value: 100 });
  Object.defineProperty(video, "paused", { value: false });
  Object.defineProperty(video, "readyState", { value: video.HAVE_FUTURE_DATA });
  video.play = vi.fn().mockResolvedValue();
  const dispose = bindVideoPlayer(video);
  const seek = document.querySelector('[aria-label="Seek"]');
  const signal = (type) => video.dispatchEvent(new Event(type));
  const frame = (seconds) => {
    video.currentTime = seconds;
    const paints = [...pending.values()];
    pending.clear();
    for (const paint of paints) paint();
  };
  return { video, pending, dispose, seek, signal, frame };
}

it("paints fractional playback positions without rewriting the labels each frame", () => {
  const { dispose, seek, signal, frame } = playbackClock();
  const time = document.querySelector(".video-player-time");
  const writeLabel = vi.spyOn(seek, "setAttribute");
  const writeText = vi.spyOn(time, "textContent", "set");
  signal("playing");
  frame(1);
  frame(1.25);
  frame(1.5);
  expect(seek.value).toBe("1.5");
  expect(seek.style.getPropertyValue("--video-range-position")).toBe("1.5%");
  expect(writeLabel.mock.calls.filter(([name]) => name === "aria-valuetext"))
    .toEqual([["aria-valuetext", "0:01 of 1:40"]]);
  expect(writeText).toHaveBeenCalledExactlyOnceWith("0:01 / 1:40");
  frame(0.25);
  expect(seek.value).toBe("0.25");
  expect(time.textContent).toBe("0:00 / 1:40");
  dispose();
});

it("suspends frames during buffering, seeking, pause, end, hiding and disposal", () => {
  const { video, pending, dispose, signal } = playbackClock();
  for (const event of ["waiting", "seeking", "pause", "ended"]) {
    signal("playing");
    expect(pending.size).toBe(1);
    signal(event);
    expect(pending.size).toBe(0);
  }
  signal("playing");
  vi.mocked(Object.getOwnPropertyDescriptor(document, "hidden").get).mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(pending.size).toBe(0);
  signal("playing");
  expect(pending.size).toBe(0);
  vi.mocked(Object.getOwnPropertyDescriptor(document, "hidden").get).mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(pending.size).toBe(1);
  dispose();
  signal("playing");
  expect(pending.size).toBe(0);
  expect(video.pause).toHaveBeenCalledOnce();
});

it("keeps a dragged scrubber at the requested position through playback updates", () => {
  const { video, dispose, seek, signal, frame } = playbackClock();
  signal("playing");
  seek.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  seek.value = "72";
  seek.dispatchEvent(new Event("input"));
  frame(12);
  signal("timeupdate");
  expect(seek.value).toBe("72");
  document.dispatchEvent(new Event("pointerup", { bubbles: true }));
  signal("seeked");
  frame(73);
  expect(video.currentTime).toBe(73);
  expect(seek.value).toBe("73");
  dispose();
});

it("keeps timeupdate-based progress with reduced motion", () => {
  const { dispose, seek, signal, frame, pending } = playbackClock({ reduced: true });
  signal("playing");
  expect(pending.size).toBe(0);
  frame(5);
  expect(seek.value).toBe("0");
  signal("timeupdate");
  expect(seek.value).toBe("5");
  dispose();
});

it("tracks pointer focus until keyboard navigation takes over", () => {
  const video = inlineVideo();
  video.play = vi.fn().mockResolvedValue();
  const player = video.parentElement;
  const dispose = bindVideoPlayer(video);
  video.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  video.click();
  expect(document.activeElement).toBe(player);
  expect(player.classList.contains("video-player-pointer-focus")).toBe(true);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  expect(player.classList.contains("video-player-pointer-focus")).toBe(false);
  dispose();
});

it("suspends frame paints when the bar fades and catches up when revealed", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { video, pending, dispose, seek, frame } = playbackClock();
    const player = video.parentElement;
    expect(pending.size).toBe(1);
    vi.advanceTimersByTime(2100);
    expect(player.classList.contains("video-player-controls-hidden")).toBe(true);
    expect(pending.size).toBe(0);
    frame(4.5);
    player.dispatchEvent(new Event("pointermove"));
    expect(seek.value).toBe("4.5");
    expect(pending.size).toBe(1);
    dispose();
  } finally {
    vi.useRealTimers();
  }
});
