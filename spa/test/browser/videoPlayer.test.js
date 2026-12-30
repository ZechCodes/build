import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { file } from "./attachmentPreviewSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";

// The existing VP8 recording lets Chromium decode and seek real frames.
const clip = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
const files = [
  file("recording.webm", "video/webm", clip),
  file("companion.txt", "text/plain", "Gallery companion"),
];
const lightbox = ".thread-lightbox";
const attachmentVideo = lightbox + " video";
const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);

async function mountGallery(page, basePath, { refusals, touch = false } = {}) {
  page.setDefaultTimeout(8000);
  await mountPostedAttachments(page, basePath, "chat", files);
  if (refusals !== undefined) await watchAutoplay(page, refusals);
  await wirePosted(page);
  const open = page.getByRole("button", { name: "Play recording.webm" });
  if (touch) await open.tap();
  else await open.click();
}

it("leaves the posted thumbnail still and opens the video with loop off", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountGallery(page, basePath, { refusals: 0 });
    const video = page.locator(attachmentVideo);
    await video.waitFor();
    expect(await video.evaluate((node) => node.controls)).toBe(false);
    expect(await button(page, "Loop").getAttribute("aria-pressed")).toBe("false");
    const thumbnail = page.locator(".thread-attachment-video");
    await expect.poll(() => thumbnail.evaluate((node) => node.readyState)).toBeGreaterThanOrEqual(1);
    expect(await thumbnail.evaluate((node) => [node.paused, node.controls, node.currentTime])).toEqual([true, false, 0]);
    await expect.poll(() => page.evaluate(() => window.__playAttempts)).toEqual([false]);
  });
}, 30_000);

const player = (page) => page.locator(".video-player");
const controls = (page) => player(page).locator(".video-player-controls");
const button = (page, name) => controls(page).getByRole("button", { name, exact: true });
const slider = (page, name) => controls(page).getByRole("slider", { name });
const state = (video) => video.evaluate(({ paused, muted, volume, currentTime, duration, ended, loop, error }) => ({
  paused, muted, volume, currentTime, duration, ended, loop, error: error?.code ?? null,
}));
const expectPlaying = (video, playing) => expect.poll(async () => !(await state(video)).paused).toBe(playing);

async function watchAutoplay(page, refusals) {
  await page.evaluate((count) => {
    const play = HTMLMediaElement.prototype.play;
    window.__playAttempts = [];
    HTMLMediaElement.prototype.play = function () {
      if (this.tagName === "VIDEO") {
        window.__playAttempts.push(this.muted);
        if (window.__playAttempts.length <= count) {
          return Promise.reject(new DOMException("Autoplay disallowed", "NotAllowedError"));
        }
      }
      return play.call(this);
    };
  }, refusals);
}

for (const refusals of [0, 1, 2]) {
  it(`tries sound first, with ${refusals} autoplay refusals`, async () => {
    await withPage(async ({ page, basePath }) => {
      await mountGallery(page, basePath, { refusals });
      const video = page.locator(attachmentVideo);
      const readAttempts = () => page.evaluate(() => window.__playAttempts);
      await expect.poll(readAttempts).toEqual(refusals ? [false, true] : [false]);
      await expectPlaying(video, refusals < 2);
      expect((await state(video)).error).toBeNull();
      expect(await page.locator(lightbox).getByRole("alert").count()).toBe(0);
      if (refusals === 1) {
        const unmute = button(page, "Unmute");
        const label = unmute.locator(".video-player-unmute");
        await label.waitFor();
        expect(await label.textContent()).toBe("Unmute");
        await unmute.click();
        expect((await state(video)).muted).toBe(false);
      }
      if (refusals === 2) {
        expect((await state(video)).muted).toBe(false);
        await button(page, "Play").click();
        await expectPlaying(video, true);
      }
    });
  }, 30_000);
}

it("keeps reduced-motion video paused and restarts a real video when loop is enabled", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountGallery(page, basePath, { refusals: 0 });
    const video = page.locator(attachmentVideo);
    await expect.poll(async () => Number.isFinite((await state(video)).duration)).toBe(true);
    expect(await page.evaluate(() => window.__playAttempts)).toEqual([]);
    expect((await state(video)).paused).toBe(true);
    expect(await button(page, "Loop").getAttribute("aria-pressed")).toBe("false");

    await button(page, "Loop").click();
    expect(await button(page, "Loop").getAttribute("aria-pressed")).toBe("true");
    await video.evaluate((node) => { node.currentTime = node.duration - 0.35; });
    await expect.poll(async () => (await state(video)).currentTime).toBeGreaterThan(25);
    await button(page, "Play").click();
    await expect.poll(async () => {
      const { paused, currentTime, ended } = await state(video);
      return !paused && !ended && currentTime > 0 && currentTime < 2;
    }).toBe(true);

    const original = await video.elementHandle();
    await page.locator(lightbox).getByRole("button", { name: "Next attachment" }).click();
    await page.locator(lightbox).getByText("Gallery companion").waitFor();
    expect(await player(page).count()).toBe(0);
    expect(await original.evaluate((node) => node.paused)).toBe(true);

    await page.locator(lightbox).getByRole("button", { name: "Previous attachment" }).click();
    await button(page, "Loop").waitFor();
    expect(await button(page, "Loop").getAttribute("aria-pressed")).toBe("true");
    await button(page, "Play").click();
    await expectPlaying(video, true);
    const reopened = await video.elementHandle();
    await page.keyboard.press("Escape");
    await page.locator(lightbox).waitFor({ state: "detached" });
    expect(await reopened.evaluate((node) => node.paused)).toBe(true);

    await page.getByRole("button", { name: "Play recording.webm" }).click();
    expect(await button(page, "Loop").getAttribute("aria-pressed")).toBe("true");
  });
}, 30_000);

it("seeks, toggles playback, mute, loop and fullscreen from the focused desktop player", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountGallery(page, basePath);
    const video = page.locator(attachmentVideo);
    const seek = slider(page, "Seek");
    await expect.poll(async () => Number.isFinite((await state(video)).duration)).toBe(true);

    await player(page).focus();
    await page.keyboard.press("ArrowRight");
    expect((await state(video)).currentTime).toBeCloseTo(5, 1);
    await page.keyboard.press("ArrowLeft");
    expect((await state(video)).currentTime).toBeCloseTo(0, 1);
    await page.keyboard.press("Space");
    await expectPlaying(video, true);
    await page.keyboard.press("k");
    await expectPlaying(video, false);
    await page.keyboard.press("m");
    expect((await state(video)).muted).toBe(true);
    await page.keyboard.press("m");
    expect((await state(video)).muted).toBe(false);
    await page.keyboard.press("l");
    expect(await button(page, "Loop").getAttribute("aria-pressed")).toBe("true");
    await page.keyboard.press("f");
    await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
    await page.keyboard.press("f");
    await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);

    await seek.press("End");
    const { duration, currentTime } = await state(video);
    expect(currentTime).toBeCloseTo(duration, 1);
    await expect.poll(() => controls(page).locator(".video-player-time").textContent()).toMatch(/0:26.*0:26/);
    await slider(page, "Volume").press("Home");
    expect((await state(video)).volume).toBe(0);
    await slider(page, "Volume").press("End");
    expect((await state(video)).volume).toBe(1);

    await page.locator(lightbox).getByRole("button", { name: "Close preview" }).focus();
    await page.keyboard.press("ArrowRight");
    await page.locator(lightbox).getByText("Gallery companion").waitFor();
    await page.keyboard.press("ArrowLeft");
    await video.waitFor();
    await page.keyboard.press("Escape");
    await page.locator(lightbox).waitFor({ state: "detached" });
  }, { width: 1440, height: 900 });
}, 30_000);

it("fades controls during playback and brings them back on pointer movement, focus and pause", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountGallery(page, basePath);
    const video = page.locator(attachmentVideo);
    const shown = () => controls(page).evaluate((node) => Number(getComputedStyle(node).opacity));
    const expectShown = () => expect.poll(shown, { timeout: 6000 }).toBe(1);
    const expectFaded = () => expect.poll(shown, { timeout: 6000 }).toBe(0);
    await expectPlaying(video, true);
    await page.mouse.move(0, 0);
    await expectFaded();

    await video.hover();
    await expectShown();
    await expectFaded();
    await slider(page, "Seek").focus();
    await expectShown();
    await expectPlaying(video, true);

    await video.click();
    await expectPlaying(video, false);
    await expectShown();
    await video.click();
    await expectPlaying(video, true);
  }, { width: 1440, height: 900 });
}, 30_000);

for (const width of [390, 320]) {
  it(`has usable controls and video taps at ${width}px`, async () => {
    await withPage(async ({ page, basePath }) => {
      await mountGallery(page, basePath, { touch: true });
      const video = page.locator(attachmentVideo);
      const shown = () => controls(page).evaluate((node) => Number(getComputedStyle(node).opacity));
      await expectPlaying(video, true);
      await expect.poll(shown, { timeout: 6000 }).toBe(0);
      await video.tap();
      await expectPlaying(video, false);
      await expect.poll(shown).toBe(1);

      const targets = await controls(page).locator("button, input").evaluateAll((nodes) => nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return { name: node.getAttribute("aria-label"), x, y, width, height };
      }));
      expect(targets).toHaveLength(6);
      for (const target of targets) {
        expect(target.width, target.name).toBeGreaterThanOrEqual(40);
        expect(target.height, target.name).toBeGreaterThanOrEqual(40);
        expect(target.x, target.name).toBeGreaterThanOrEqual(0);
        expect(target.x + target.width, target.name).toBeLessThanOrEqual(width);
        expect(target.y, target.name).toBeGreaterThanOrEqual(0);
        expect(target.y + target.height, target.name).toBeLessThanOrEqual(844);
      }

      const seek = slider(page, "Seek");
      const track = await seek.boundingBox();
      await seek.tap({ position: { x: track.width * 0.7, y: track.height / 2 } });
      expect((await state(video)).currentTime).toBeGreaterThan(10);
      await button(page, "Loop").tap();
      expect((await state(video)).loop).toBe(true);
      await captureLayout(page, `846-video-loop-${width}.png`);
      await button(page, "Mute").tap();
      expect((await state(video)).muted).toBe(true);
      await button(page, "Play").tap();
      await expectPlaying(video, true);
    }, { width, height: 844, hasTouch: true });
  }, 30_000);
}
