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
