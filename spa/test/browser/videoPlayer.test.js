import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { contrast } from "../themeTokens.js";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { file } from "./attachmentPreviewSeed.mjs";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

// The existing VP8 recording lets Chromium decode and seek real frames.
const clip = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
const files = [
  file("recording.webm", "video/webm", clip),
  file("companion.txt", "text/plain", "Gallery companion"),
];
const lightbox = ".thread-lightbox";
const attachmentVideo = lightbox + " video";
const FILE_VIDEO_MODULES = {
  filePreview: "src/core/filePreview.js",
  media: "src/core/previewMedia.js",
};
const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES, Object.values(FILE_VIDEO_MODULES)]);

async function mountGallery(page, basePath, { refusals, touch = false, theme } = {}) {
  page.setDefaultTimeout(8000);
  await mountPostedAttachments(page, basePath, "chat", files, { theme });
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

const hasFocusRing = (locator) => locator.evaluate((node) => {
  const style = getComputedStyle(node);
  return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
});

it("keeps pointer focus quiet and shows a keyboard ring on every player control", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountGallery(page, basePath);
    const video = page.locator(attachmentVideo);
    await expect.poll(async () => Number.isFinite((await state(video)).duration)).toBe(true);
    expect(await hasFocusRing(player(page))).toBe(false);

    await page.locator(".thread-lightbox-download").focus();
    await page.keyboard.press("Tab");
    expect(await hasFocusRing(player(page))).toBe(true);
    // A click on the video refocuses a wrapper that already has keyboard focus.
    await video.click();
    expect(await hasFocusRing(player(page))).toBe(false);
    await expectPlaying(video, true);
    await button(page, "Pause").click();
    expect(await hasFocusRing(button(page, "Play"))).toBe(false);
    const seek = slider(page, "Seek");
    await page.keyboard.press("Shift+Tab");
    expect(await hasFocusRing(seek)).toBe(true);
    await seek.click();
    expect(await hasFocusRing(seek)).toBe(false);

    await page.emulateMedia({ forcedColors: "active" });
    // Forced colours remove the dimming gradient. Keep text on the page
    // underneath from showing through the file name and gallery controls.
    await expect.poll(() => page.locator(".modal-scrim").evaluate((node) => getComputedStyle(node).backgroundColor))
      .toMatch(/^rgb\(/);
    for (const control of [button(page, "Play"), button(page, "Mute"), slider(page, "Volume"),
      button(page, "Loop"), button(page, "Fullscreen")]) {
      await page.keyboard.press("Tab");
      expect(await control.evaluate((node) => node === document.activeElement)).toBe(true);
      expect(await hasFocusRing(control)).toBe(true);
    }
  }, { width: 1440, height: 900 });
}, 30_000);

it("keeps button and slider chrome clear on hover and press", async () => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountGallery(page, basePath);
    await expect.poll(async () => Number.isFinite((await state(page.locator(attachmentVideo))).duration)).toBe(true);
    const loop = button(page, "Loop");
    const expectPlain = async (control) => {
      expect(await control.evaluate((node) => {
        const { backgroundColor, borderWidth, boxShadow } = getComputedStyle(node);
        return { backgroundColor, borderWidth, boxShadow };
      })).toEqual({ backgroundColor: "rgba(0, 0, 0, 0)", borderWidth: "0px", boxShadow: "none" });
    };
    for (const control of [loop, slider(page, "Seek"), slider(page, "Volume")]) {
      await control.hover();
      expect(await control.evaluate((node) => node.matches(":hover"))).toBe(true);
      await expectPlain(control);
      await page.mouse.down();
      await expectPlain(control);
      await page.mouse.up();
    }
    expect(await loop.getAttribute("aria-pressed")).toBe("true");
    await loop.hover();
    await expectPlain(loop);
  }, { width: 1440, height: 900 });
}, 30_000);

// Sample the painted track and the cores of the glyphs. A white frame is
// the brightest possible backing for the light controls in either theme.
async function whiteFrameContrast(page) {
  const png = await page.screenshot({ scale: "css", animations: "disabled" });
  const samples = await controls(page).evaluate(async (bar, data) => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const hex = (rgb) => "#" + Array.from(rgb.slice(0, 3), (v) => v.toString(16).padStart(2, "0")).join("");
    const bounds = (selector) => bar.querySelector(selector).getBoundingClientRect();
    const colours = (selector) => {
      const { x, y, width, height } = bounds(selector);
      const pixels = context.getImageData(x, y, width, height).data;
      const result = new Set();
      for (let i = 0; i < pixels.length; i += 4) result.add(hex(pixels.subarray(i, i + 3)));
      return [...result];
    };
    const { x, y, width, height } = bounds(".video-player-seek");
    const at = (fraction, offset) => hex(context.getImageData(x + width * fraction, y + height / 2 + offset, 1, 1).data);
    return {
      glass: at(0.75, -8), filled: at(0.25, 0), empty: at(0.75, 0),
      time: colours(".video-player-time"), unmute: colours(".video-player-unmute"),
      loop: colours('[aria-pressed="true"] .video-player-icon'),
    };
  }, png.toString("base64"));
  const ratio = (colour) => contrast(samples.glass, colour);
  for (const label of ["time", "unmute", "loop"]) {
    expect(Math.max(...samples[label].map(ratio)), label).toBeGreaterThanOrEqual(label === "loop" ? 3 : 4.5);
  }
  for (const track of ["filled", "empty"]) expect(ratio(samples[track]), track).toBeGreaterThanOrEqual(3);
}

it("keeps glass controls legible over white in both themes and fits one desktop row", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountGallery(page, basePath, { refusals: 1 });
    const video = page.locator(attachmentVideo);
    await expectPlaying(video, true);
    await button(page, "Unmute").waitFor();
    await video.evaluate((video) => {
      video.pause();
      video.currentTime = video.duration / 2;
      video.style.visibility = "hidden";
      video.parentElement.style.background = "white";
    });
    await button(page, "Loop").click();
    const bar = controls(page);
    expect((await bar.boundingBox()).height).toBeLessThan(60);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
      await whiteFrameContrast(page);
      const filter = await bar.evaluate((node) => getComputedStyle(node).backdropFilter);
      expect(filter).toContain("blur(");
      expect(filter).toContain("saturate(");
    }
  }, { width: 1440, height: 900 });
}, 30_000);

it("uses a solid bar for forced colours, reduced transparency or no backdrop filter", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountGallery(page, basePath, { refusals: 2 });
    const expectSolid = async () => {
      const style = await controls(page).evaluate((node) => {
        const { backgroundColor, backdropFilter } = getComputedStyle(node);
        return { backgroundColor, backdropFilter };
      });
      expect(style.backgroundColor).toMatch(/^rgb\(/);
      expect(style.backdropFilter).toBe("none");
    };
    await page.emulateMedia({ forcedColors: "active" });
    await expectSolid();
    await page.emulateMedia({ forcedColors: "none" });
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
    await expectSolid();
    await session.send("Emulation.setEmulatedMedia", { features: [] });
    expect(await controls(page).evaluate((node) => getComputedStyle(node).backgroundColor)).toMatch(/^rgba\(/);
    // Simulate a browser that skips the progressive enhancement.
    await page.evaluate(() => {
      for (const sheet of document.styleSheets) {
        for (let i = sheet.cssRules.length - 1; i >= 0; i--) {
          const rule = sheet.cssRules[i];
          if (rule instanceof CSSSupportsRule && rule.conditionText.includes("backdrop-filter")) sheet.deleteRule(i);
        }
      }
    });
    await expectSolid();
  });
}, 30_000);

it("fits the floating bar inside a very short video with the Unmute prompt", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountGallery(page, basePath, { refusals: 1 });
    const video = page.locator(attachmentVideo);
    await video.evaluate((node) => { node.style.height = "48px"; });
    const unmute = button(page, "Unmute");
    await unmute.waitFor();
    expect(await unmute.locator(".video-player-icon").isVisible()).toBe(true);
    const bar = await controls(page).boundingBox();
    const bounds = await video.boundingBox();
    expect(bar.height).toBeGreaterThanOrEqual(80);
    expect(bar.height).toBeLessThan(100);
    expect(bar.x).toBeGreaterThan(bounds.x);
    expect(bar.y - bounds.y).toBeGreaterThanOrEqual(50);
    expect(bar.x + bar.width).toBeLessThan(bounds.x + bounds.width);
    expect(bar.y + bar.height).toBeLessThan(bounds.y + bounds.height);
    const layout = await controls(page).evaluate((node) => ({
      available: node.clientWidth,
      used: node.scrollWidth,
      targets: Array.from(node.querySelectorAll("button, input"), (control) =>
        [control.getAttribute("aria-label"), control.getBoundingClientRect().width]),
    }));
    expect(layout.used, JSON.stringify(layout)).toBeLessThanOrEqual(layout.available);
  }, { width: 320, height: 844, hasTouch: true });
}, 30_000);

it("keeps the shared Files and review player usable in a narrow pane", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main id="file-preview"></main>', {
      basePath, styles: "#file-preview { width:245px; }",
    });
    await loadBrowserModules(page, FILE_VIDEO_MODULES, basePath);
    await watchAutoplay(page, 1);
    await page.evaluate(({ mime, size, content }) => {
      const { filePreview, media } = window.__layoutModules;
      document.documentElement.dataset.theme = "light";
      const host = document.querySelector("#file-preview");
      host.innerHTML = filePreview.mediaPreviewHtml("video");
      const video = host.querySelector("video");
      video.style.height = "48px";
      media.attachPreviewMedia(video, [content], {
        path: "recording.webm", file: { mime, size }, onRetry() {},
      });
    }, files[0]);
    await expectPlaying(page.locator(".fvideo"), true);
    await button(page, "Unmute").waitFor();
    const bar = await controls(page).boundingBox();
    const video = await page.locator(".fvideo").boundingBox();
    expect(bar.y).toBeGreaterThan(video.y);
    expect(bar.y + bar.height).toBeLessThan(video.y + video.height);
    expect(await controls(page).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await button(page, "Unmute").click();
    expect((await state(page.locator(".fvideo"))).muted).toBe(false);
  }, { width: 900, height: 720 });
}, 30_000);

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
      await mountGallery(page, basePath, { touch: true, theme: width === 320 ? "light" : "dark" });
      const video = page.locator(attachmentVideo);
      const shown = () => controls(page).evaluate((node) => Number(getComputedStyle(node).opacity));
      await expectPlaying(video, true);
      await expect.poll(shown, { timeout: 6000 }).toBe(0);
      expect(await hasFocusRing(player(page))).toBe(false);
      await video.tap();
      expect(await hasFocusRing(player(page))).toBe(false);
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
      const loop = button(page, "Loop");
      expect(await hasFocusRing(loop)).toBe(false);
      expect(await loop.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.backgroundColor, style.borderWidth, getComputedStyle(node, "::after").content];
      })).toEqual(["rgba(0, 0, 0, 0)", "0px", '""']);
      await captureLayout(page, `846-video-loop-${width}.png`);
      await button(page, "Mute").tap();
      expect((await state(video)).muted).toBe(true);
      await button(page, "Play").tap();
      await expectPlaying(video, true);
    }, { width, height: 844, hasTouch: true });
  }, 30_000);
}
