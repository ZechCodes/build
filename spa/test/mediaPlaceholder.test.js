// @vitest-environment jsdom
// The one card every surface shows where a picture is not there to be shown
// (#461): its three states, what a failed fetch makes of it, and how it covers
// a live <img> so the browser's broken-picture box never does.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { coverMedia } from "../src/core/mediaCover.js";
import { LOADING, mediaCardHtml, mediaFailure, NOT_LOADED, undecodableMedia, WAITING } from "../src/core/mediaPlaceholder.js";
import { attachPreviewMedia, isPicturePath, showMediaCard } from "../src/core/previewMedia.js";

const draw = (state, card) => {
  document.body.innerHTML = mediaCardHtml(state, card);
  return document.querySelector(".media-card");
};
const words = (card) => card.querySelector(".media-card-state").textContent;

beforeEach(() => { document.body.innerHTML = ""; });

describe("the card", () => {
  it.each([
    ["loading", LOADING, "Loading…", false],
    ["waiting", WAITING, "Waiting for your computer", false],
    ["failed", NOT_LOADED, "Could not be loaded", true],
  ])("says %s in words, with the name once and the size", (phase, state, text, retry) => {
    const card = draw(state, { name: "shot.png", size: "10 KB" });
    expect(card.dataset.mediaPhase).toBe(phase);
    expect(words(card)).toBe(text);
    expect(card.textContent.split("shot.png")).toHaveLength(2);
    expect(card.querySelector(".media-card-size").textContent).toBe("10 KB");
    expect(card.querySelector(".media-card-icon svg")).toBeTruthy();
    expect(card.querySelector("button")?.getAttribute("aria-label")).toBe(retry ? "Retry shot.png" : undefined);
  });

  it("escapes a hostile name wherever it is written", () => {
    const card = draw(NOT_LOADED, { name: '"><img src=x onerror=alert(1)>' });
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector(".media-card-name").title).toBe('"><img src=x onerror=alert(1)>');
  });
});

describe("what a failed fetch says", () => {
  it("waits when nothing carried the request", () => {
    expect(mediaFailure(new Error("your device went offline"))).toBe(WAITING);
    expect(mediaFailure(Object.assign(new Error("timed out"), { timedOut: true }))).toBe(WAITING);
  });

  it.each([
    "not an attachment on this conversation", "not an attachment on this task", "No such file or directory (os error 2)",
  ])("says the file is gone, with no Retry: %s", (message) => {
    const card = draw(mediaFailure(new Error(message)), { name: "gone.png" });
    expect(words(card)).toBe("This file no longer exists");
    expect(card.querySelector("button")).toBeNull();
  });

  it("offers Retry for any other refusal", () => {
    expect(mediaFailure(new Error("permission denied"))).toBe(NOT_LOADED);
    expect(mediaFailure(undefined)).toBe(NOT_LOADED);
  });
});

describe("covering a live picture", () => {
  const picture = (tag = "img") => {
    document.body.innerHTML = `<p><${tag}></${tag}><b>after</b></p>`;
    return document.querySelector(tag);
  };
  const card = () => document.querySelector(".media-card");

  it("shows loading until the picture is here", () => {
    const image = picture();
    coverMedia(image, { loading: true, name: "a.png", onRetry() {} });
    expect(image.nextElementSibling).toBe(card());
    image.dispatchEvent(new Event("load"));
    expect(card()).toBeNull();
    expect(document.querySelector("p").innerHTML).toBe("<img><b>after</b>");
  });

  it("shows no card for bytes that are already held", () => {
    const image = picture();
    coverMedia(image, { name: "a.png", onRetry() {} });
    expect(card()).toBeNull();
  });

  it.each([["img", "image"], ["video", "video"]])("says an undecodable %s cannot be shown", (tag, kind) => {
    const element = picture(tag);
    coverMedia(element, { name: "a.bin", onRetry() {} });
    element.setAttribute("src", "blob:a");
    element.dispatchEvent(new Event("error"));
    expect(words(card())).toBe(undecodableMedia(kind).reason);
  });

  it("retries once, says loading, and keeps the keyboard where it was", () => {
    const image = picture();
    const onRetry = vi.fn();
    coverMedia(image, { name: "a.png", onRetry });
    image.setAttribute("src", "blob:a");
    image.dispatchEvent(new Event("error"));
    const followed = vi.fn();
    document.querySelector("p").addEventListener("click", followed);
    card().querySelector("button").click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(followed).not.toHaveBeenCalled();
    expect(words(card())).toBe("Loading…");
    expect(document.activeElement).toBe(card());
    expect(document.querySelectorAll(".media-card")).toHaveLength(1);
  });

  it("leaves a player with no picture alone", () => {
    const audio = picture("audio");
    coverMedia(audio, { loading: true, name: "a.mp3", onRetry() {} });
    expect(card()).toBeNull();
  });
});

describe("a file's preview", () => {
  it("knows a picture or a video by its name, and not audio", () => {
    expect(["a/b.PNG", "c.svg", "d.mov"].every(isPicturePath)).toBe(true);
    expect(["a.mp3", "png", "a.md", "", undefined].some(isPicturePath)).toBe(false);
  });

  it("names the file, not its folders, and says its size", () => {
    document.body.innerHTML = "<div></div>";
    const pane = document.querySelector("div");
    showMediaCard(pane, "docs/a.png", WAITING, () => {});
    expect(pane.querySelector(".media-card-name").textContent).toBe("a.png");

    pane.innerHTML = '<img alt="">';
    const image = pane.querySelector("img");
    attachPreviewMedia(image, [btoa("junk")], { path: "docs/a.png", file: { mime: "image/png", size: 2048 }, onRetry() {} });
    expect(image.getAttribute("src")).toMatch(/^blob:/);
    image.dispatchEvent(new Event("error"));
    expect(pane.querySelector(".media-card-size").textContent).toBe("2 KB");
  });
});
