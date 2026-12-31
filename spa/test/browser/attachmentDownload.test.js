// Downloading what was posted (#353), on both surfaces that share the preview:
// the names and bytes Chromium saves, and where the control sits.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";

const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);

const design = (path) => readFile(new URL(`../../../design/${path}`, import.meta.url));
const ONE_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const posted = (path, name, mime, bytes, savedAs = name) => ({ path, name, mime, bytes, savedAs });
const SHOT = posted("/store/aa.png", "board desktop.png", "image/png", await design("tasks-dashboard/tasks111-desktop-dark.png"));
const DOT = posted("/store/bb.png", "..\\shots/dot.png", "image/png", ONE_PIXEL, "dot.png");
// Over one wire range, so it arrives in pages.
const CLIP = posted("/store/cc.webm", "drag.webm", "video/webm", await design("landing-review/mobile-animatic.webm"));
const MEMO = posted("/store/dd.m4a", "voice note.m4a", "audio/mp4", Buffer.from(Array.from({ length: 4096 }, (_, at) => at % 256)));
const FILES = [SHOT, DOT, CLIP, MEMO];

const SCREENS = [
  { screen: "phone", width: 320, height: 720, hasTouch: true, press: (target) => target.tap() },
  { screen: "desktop", width: 1440, height: 900, hasTouch: false, press: (target) => target.click() },
];
const SURFACES = ["chat", "task comment"];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const wireOf = (files) => files.map(({ path, name, mime, bytes }) => (
  { path, name, mime, size: bytes.length, content: bytes.toString("base64") }));

async function expectSaved(download, file) {
  expect(download.suggestedFilename()).toBe(file.savedAs);
  const bytes = await buffer(await download.createReadStream());
  expect({ size: bytes.length, sha256: sha256(bytes) }).toEqual({ size: file.bytes.length, sha256: sha256(file.bytes) });
}

async function saves(page, file, act) {
  const [download] = await Promise.all([page.waitForEvent("download"), act()]);
  await expectSaved(download, file);
}

const recordDownloads = (page) => {
  const downloads = [];
  page.on("download", (download) => downloads.push(download));
  return downloads;
};

const recordFaults = (page) => {
  const faults = [];
  page.on("pageerror", (error) => faults.push(String(error)));
  return faults;
};

const parts = (page) => {
  const dialog = page.locator(".thread-lightbox");
  return {
    dialog,
    download: dialog.locator(".thread-lightbox-download"),
    close: dialog.getByRole("button", { name: "Close preview" }),
    previous: dialog.getByRole("button", { name: "Previous attachment" }),
    next: dialog.getByRole("button", { name: "Next attachment" }),
    count: dialog.locator(".thread-lightbox-count"),
    media: dialog.locator(".thread-lightbox-stage :is(img, video)"),
    tile: (index) => page.locator("button.thread-attachment-preview").nth(index),
  };
};

const mediaReady = (page) => page.waitForFunction(() => {
  const media = document.querySelector(".thread-lightbox-stage :is(img, video)");
  return media?.naturalWidth > 0 || media?.readyState >= 1;
});
/** The dialog opens with a reveal; its controls are measured once it is still. */
const settled = (page) => page.waitForFunction(() => {
  const box = document.querySelector(".thread-lightbox")?.getBoundingClientRect();
  const now = box && [box.x, box.y, box.width, box.height].join();
  const still = now && window.__lastBox === now ? (window.__still || 0) + 1 : 0;
  window.__lastBox = now;
  window.__still = still;
  return still > 20;
});

it.each(["native", "fallback"])("renders paged media with the %s base64 decoder", async (decoder) => {
  await withPage(async ({ page, basePath }) => {
    const nativeAvailable = await page.evaluate((decoder) => {
      if (decoder === "fallback") delete Uint8Array.fromBase64;
      const decode = Uint8Array.fromBase64;
      if (!decode) return false;
      window.__nativeBase64Calls = 0;
      Uint8Array.fromBase64 = function (...args) {
        window.__nativeBase64Calls++;
        return decode.apply(this, args);
      };
      return true;
    }, decoder);
    expect(nativeAvailable).toBe(decoder === "native");

    const { dialog, next, tile } = parts(page);
    await mountPostedAttachments(page, basePath, "chat", wireOf([SHOT, CLIP]));
    await wirePosted(page);
    await tile(0).click();
    await page.waitForFunction(() => document.querySelector(".thread-lightbox img")?.naturalWidth > 0);
    await next.click();
    await page.waitForFunction(() => document.querySelector(".thread-lightbox video")?.readyState >= 2);
    expect(await dialog.locator("video").isVisible()).toBe(true);
    const videoReads = await page.evaluate((path) => window.__reads.filter((read) => read.path === path).length, CLIP.path);
    expect(videoReads).toBeGreaterThan(1);

    if (decoder === "native") {
      // The stand-in bridge itself calls the native decoder once per read.
      const appDecodes = await page.evaluate(() => window.__nativeBase64Calls - window.__reads.length);
      expect(appDecodes).toBeGreaterThan(0);
    }

    const errorName = await page.evaluate(async () => {
      const load = async () => ({ offset: 0, size: 1, content_b64: "YQ=!" });
      try { await window.__layoutModules.pages.readThreadAttachment(load, "broken.png", true); }
      catch (error) { return error.name; }
    });
    expect(errorName).toBe("InvalidCharacterError");
  });
}, 30_000);

/** Runs in the page: which of a chip and its download icon a scrolling
 *  ancestor or the window still cuts off. */
const outsideItsRow = (chip) => {
  const frames = [{ left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight }];
  for (let node = chip.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowX !== "visible") frames.push(node.getBoundingClientRect());
  }
  const cutOff = (part) => {
    const box = part.getBoundingClientRect();
    return frames.some((frame) => box.left < frame.left - 1 || box.right > frame.right + 1
      || box.top < frame.top - 1 || box.bottom > frame.bottom + 1);
  };
  return [chip, chip.querySelector(".thread-attachment-download svg")].filter(cutOff).map((part) => part.outerHTML);
};

const apart = (one, other) => one.x + one.width <= other.x || other.x + other.width <= one.x
  || one.y + one.height <= other.y || other.y + other.height <= one.y;

async function expectClearToolbar(page, { width, hasTouch }) {
  const { dialog, download, close, previous, next, count, media } = parts(page);
  const names = ["download", "close", "previous", "next", "count", "media"];
  const boxes = await Promise.all([download, close, previous, next, count, media].map((part) => part.boundingBox()));
  const [button, ...others] = boxes;
  others.forEach((box, at) => {
    // On a desktop a wide picture runs under the steps, never the toolbar.
    expect(apart(button, box), `Download is clear of ${names[at + 1]}: ${JSON.stringify([button, box])}`).toBe(true);
  });
  expect(button.x).toBeGreaterThanOrEqual(0);
  expect(button.x + button.width).toBeLessThanOrEqual(width);
  expect(await download.getAttribute("aria-label")).toMatch(/^Download /);
  expect(await download.locator("span").isVisible()).toBe(width > 720);
  if (hasTouch) expect(button.height).toBeGreaterThanOrEqual(36);
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), "nothing runs off the side").toBe(true);
}

// Wait for Chromium to finish a touch swipe without starting a fling.
// A tap during the synthetic fling would cancel it instead of clicking Download.
async function swipeLeft(page) {
  const box = await page.locator(".thread-lightbox-stage").boundingBox();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.synthesizeScrollGesture", {
      x: box.x + box.width * 0.8,
      y: box.y + box.height / 2,
      xDistance: -box.width * 0.6,
      gestureSourceType: "touch",
      preventFling: true,
    });
  } finally {
    await cdp.detach();
  }
}

for (const surface of SURFACES) {
  for (const { screen, press, ...view } of SCREENS) {
    const shot = (name) => `task353-${surface.replace(" ", "-")}-${screen}-${name}.png`;

    it(`${surface} on a ${screen} saves what the preview shows, and its audio in one press`, async () => {
      await withPage(async ({ page, basePath }) => {
        const faults = recordFaults(page);
        const { dialog, download, next, media, tile } = parts(page);
        await mountPostedAttachments(page, basePath, surface, wireOf(FILES));
        await wirePosted(page);
        await page.waitForFunction(() => [...document.querySelectorAll("img.thread-attachment-image")].every((image) => image.naturalWidth > 0));
        const chip = page.getByRole("button", { name: "Download voice note.m4a, 4 KB" });
        expect(await chip.locator(".thread-attachment-download svg").isVisible()).toBe(true);
        await captureLayout(page, shot("tiles"));

        await press(tile(0));
        await mediaReady(page);
        await settled(page);
        await expectClearToolbar(page, view);
        await captureLayout(page, shot("picture"));
        const readsBefore = await page.evaluate(() => window.__reads.length);
        await saves(page, SHOT, () => press(download));
        expect(await page.evaluate(() => window.__reads.length), "held bytes are not read again").toBe(readsBefore);

        await (view.hasTouch ? swipeLeft(page) : page.keyboard.press("ArrowRight"));
        await dialog.getByText("2 of 3").waitFor();
        await mediaReady(page);
        await settled(page);
        await expectClearToolbar(page, view);
        await captureLayout(page, shot("small-picture"));
        await saves(page, DOT, () => press(download));

        await press(next);
        await dialog.getByText("3 of 3").waitFor();
        await mediaReady(page);
        await settled(page);
        await expectClearToolbar(page, view);
        await captureLayout(page, shot("video"));
        await saves(page, CLIP, () => press(download));
        expect(await page.evaluate((path) => window.__reads.filter((read) => read.path === path).length, CLIP.path)).toBeGreaterThan(1);
        expect(await media.isVisible(), "the preview stays open").toBe(true);

        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        await saves(page, MEMO, () => press(chip));
        expect(await dialog.count()).toBe(0);
        expect(faults).toEqual([]);
      }, view);
    }, 60_000);
  }

  it(`${surface} keeps Download clear in a long list on a phone`, async () => {
    await withPage(async ({ page, basePath }) => {
      const { dialog, tile } = parts(page);
      const many = Array.from({ length: 12 }, (_, at) => ({ ...DOT, path: `/store/many-${at}.png` }));
      await mountPostedAttachments(page, basePath, surface, wireOf(many));
      await wirePosted(page);
      await tile(9).click();
      await dialog.getByText("10 of 12").waitFor();
      await mediaReady(page);
      await settled(page);
      await expectClearToolbar(page, SCREENS[0]);
    }, SCREENS[0]);
  }, 60_000);

  it(`${surface} saves a slow item once when it lands, and nothing the reader left`, async () => {
    await withPage(async ({ page, basePath }) => {
      const faults = recordFaults(page);
      const downloads = recordDownloads(page);
      const { dialog, download, next, previous, tile } = parts(page);
      await mountPostedAttachments(page, basePath, surface, wireOf(FILES));
      await wirePosted(page, { held: [SHOT.path, CLIP.path] });
      await tile(0).click();
      await download.click();
      await expect.poll(() => download.getAttribute("aria-busy")).toBe("true");
      await next.click();
      await dialog.getByText("2 of 3").waitFor();
      expect(await download.getAttribute("aria-busy")).toBeNull();
      await page.evaluate((path) => window.__release(path), SHOT.path);
      await previous.click();
      await mediaReady(page);
      expect(downloads, "a press left behind saves nothing").toHaveLength(0);

      await previous.click();
      await dialog.getByText("3 of 3").waitFor();
      await download.click();
      await download.click();
      await saves(page, CLIP, () => page.evaluate((path) => window.__release(path), CLIP.path));
      await page.waitForTimeout(200);
      expect(downloads).toHaveLength(1);
      expect(await download.getAttribute("aria-busy")).toBeNull();
      expect(faults).toEqual([]);
    }, SCREENS[1]);
  }, 60_000);

  it(`${surface} drops a waiting download as soon as the preview is dismissed`, async () => {
    await withPage(async ({ page, basePath }) => {
      const faults = recordFaults(page);
      const downloads = recordDownloads(page);
      const { dialog, download, tile } = parts(page);
      await mountPostedAttachments(page, basePath, surface, wireOf(FILES));
      await wirePosted(page, { held: [SHOT.path] });
      await tile(0).click();
      await settled(page);
      await download.click();
      await expect.poll(() => download.getAttribute("aria-busy")).toBe("true");
      // One task holds the exit, so the bytes land inside it however slow the machine.
      const held = await page.evaluate(async (path) => {
        const box = document.querySelector(".thread-lightbox");
        box.querySelector(".thread-lightbox-close").click();
        const exits = () => [box, box.parentElement].flatMap((node) => node.getAnimations());
        while (!exits().length) await new Promise(requestAnimationFrame);
        const paused = exits();
        paused.forEach((animation) => animation.pause());
        window.__release(path);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const stillThere = box.isConnected;
        paused.forEach((animation) => animation.play());
        return stillThere;
      }, SHOT.path);
      expect(held, "the bytes landed before the exit finished").toBe(true);
      await dialog.waitFor({ state: "detached" });
      await page.waitForTimeout(200);
      expect(downloads).toHaveLength(0);
      expect(faults).toEqual([]);
    }, SCREENS[1]);
  }, 60_000);

  it(`${surface} is downloaded from the keyboard`, async () => {
    await withPage(async ({ page, basePath }) => {
      const { dialog, download, close, tile } = parts(page);
      const focused = (target) => target.evaluate((node) => document.activeElement === node);
      await mountPostedAttachments(page, basePath, surface, wireOf(FILES));
      await wirePosted(page);
      await tile(0).focus();
      await page.keyboard.press("Enter");
      await mediaReady(page);
      await expect.poll(() => focused(close)).toBe(true);
      await page.keyboard.press("Tab");
      expect(await focused(download)).toBe(true);
      expect(await page.getByRole("button", { name: "Download board desktop.png" }).count()).toBe(1);
      await saves(page, SHOT, () => page.keyboard.press("Enter"));
      await saves(page, SHOT, () => page.keyboard.press("Space"));
      expect(await focused(download)).toBe(true);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      expect(await focused(tile(0))).toBe(true);
      const chip = page.locator("button.thread-attachment");
      for (let stop = 0; stop < 3; stop += 1) await page.keyboard.press("Tab");
      expect(await focused(chip), "Tab reaches the audio after the three previews").toBe(true);
      await expect.poll(() => chip.evaluate(outsideItsRow), "the chip and its icon scroll fully into view").toEqual([]);
      await captureLayout(page, `task353-${surface.replace(" ", "-")}-desktop-audio-focused.png`);
      await saves(page, MEMO, () => page.keyboard.press("Enter"));
    }, SCREENS[1]);
  }, 60_000);

  it(`${surface} says when a file cannot be downloaded, and can be asked again`, async () => {
    await withPage(async ({ page, basePath }) => {
      const faults = recordFaults(page);
      const downloads = recordDownloads(page);
      const { dialog, download, tile } = parts(page);
      const chip = page.locator("button.thread-attachment");
      await mountPostedAttachments(page, basePath, surface, wireOf(FILES));
      await page.evaluate((paths) => paths.forEach((path) => window.__failing.add(path)), [SHOT.path, MEMO.path]);
      await wirePosted(page);
      await chip.click();
      await page.getByRole("alert").getByText("Could not download voice note.m4a").waitFor();
      await tile(0).click();
      await dialog.getByRole("alert").getByText("Could not be loaded").waitFor();
      await download.click();
      await dialog.getByRole("alert").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      expect(downloads).toHaveLength(0);

      await page.evaluate((path) => window.__failing.delete(path), MEMO.path);
      await saves(page, MEMO, () => chip.click());
      expect(faults).toEqual([]);
    }, SCREENS[1]);
  }, 60_000);
}
