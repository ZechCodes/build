import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const MODULES = { lightbox: "src/core/threadAttachmentLightbox.js" };
const { withPage } = await useLayoutSession([], [Object.values(MODULES)]);
const icon = await readFile(new URL("../../public/icon-192.png", import.meta.url), "base64");
const inter = await readFile(new URL("../../node_modules/@fontsource/inter/files/inter-latin-500-normal.woff2", import.meta.url), "base64");
const longName = "Screenshot 2026-12-26 at 11.58.42 AM — attachment preview for the Saturday release.png";
const controls = ".thread-lightbox-count, .thread-lightbox-action, .thread-lightbox-step, .thread-lightbox-close";

async function openImage(page, basePath, theme, action, image = icon) {
  await mountLayout(page, '<main><button type="button">Open image attachment</button></main>', {
    basePath,
    styles: `@font-face { font-family:Inter; font-weight:500; src:url(data:font/woff2;base64,${inter}) format("woff2"); }`,
  });
  await page.evaluate(() => document.fonts.load("500 13px Inter"));
  await loadBrowserModules(page, MODULES, basePath);
  await page.evaluate(({ theme, image, longName, action }) => {
    document.documentElement.dataset.theme = theme;
    const { openAttachmentLightbox } = window.__layoutModules.lightbox;
    const trigger = document.querySelector("main button");
    const source = () => ({
      pages: [image],
      mime: "image/png",
    });
    const options = action === "Download" ? { downloadable: true } : { onRemove() {} };
    trigger.onclick = () => openAttachmentLightbox([
      { trigger, name: longName, kind: "image", source },
      { trigger, name: "after.png", kind: "image", source },
    ], 0, options);
  }, { theme, image, longName, action });
  await page.getByRole("button", { name: "Open image attachment" }).click();
  await page.waitForFunction(() => document.querySelector(".thread-lightbox-image")?.naturalWidth > 0);
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
}

for (const width of [320, 390, 720, 1440]) {
  for (const theme of ["light", "dark"]) {
    it(`fits the full toolbar around a long filename at ${width}px in ${theme}`, async () => {
      const action = theme === "light" ? "Download" : "Remove";
      await withPage(async ({ page, basePath }) => {
        await openImage(page, basePath, theme, action);
        await captureLayout(page, `${width}-${theme}.png`);

        const dialog = page.getByRole("dialog", { name: `Image preview: ${longName}` });
        const title = page.locator(".thread-lightbox-filename");
        expect(await title.getAttribute("title")).toBe(longName);
        const minimumPrefix = width === 320 ? 8 : 15;
        const displayed = await title.textContent();
        expect(displayed.startsWith(longName.slice(0, minimumPrefix))).toBe(true);
        if (width !== 720 || displayed !== longName) expect(displayed).toMatch(/^.*[^\s]…\.png$/u);
        const { box, fits } = await title.evaluate((node) => ({
          box: node.getBoundingClientRect().toJSON(),
          fits: node.scrollWidth <= node.clientWidth,
        }));
        expect(fits).toBe(true);
        const dialogBox = await dialog.boundingBox();
        expect(dialogBox.width).toBe(width <= 720 ? width : 420);
        expect(dialogBox.x).toBeGreaterThanOrEqual(0);
        expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(width);
        expect(box.x).toBeGreaterThanOrEqual(dialogBox.x);
        expect(box.right).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
        const button = dialog.getByRole("button", { name: `${action} ${longName}` });
        expect(await button.locator("span").isVisible()).toBe(width > 720);
        if (width <= 720) {
          const size = await button.boundingBox();
          expect([size.width, size.height]).toEqual([36, 36]);
        }
        const toolbar = await dialog.locator(controls).evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().toJSON()));
        expect(toolbar).toHaveLength(5);
        for (const control of toolbar) {
          expect(control.x).toBeGreaterThanOrEqual(dialogBox.x);
          expect(control.right).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
          expect(control.right <= box.left || control.left >= box.right ||
            control.bottom <= box.top || control.top >= box.bottom).toBe(true);
        }
        if (width === 390 && theme === "light") {
          await page.setViewportSize({ width: 320, height: 844 });
          await title.filter({ hasNotText: displayed }).waitFor();
          expect(await title.textContent()).toMatch(/^Screensh[^\s]*…\.png$/u);
          await page.setViewportSize({ width, height: 844 });
          await title.filter({ hasText: displayed }).waitFor();
        }
        await dialog.getByRole("button", { name: "Next attachment" }).click();
        await page.getByRole("dialog", { name: "Image preview: after.png" }).waitFor();
        await title.filter({ hasText: "after.png" }).waitFor();
        await page.getByRole("button", { name: "Previous attachment" }).click();
        await title.filter({ hasText: longName.slice(0, minimumPrefix) }).waitFor();
      }, { width, height: width <= 720 ? 844 : 900, hasTouch: width <= 720 });
    });
  }
}

it("keeps a large desktop image wide and shows the full filename", async () => {
  const largeImage = await readFile(new URL("../../../design/tasks-dashboard/tasks111-desktop-dark.png", import.meta.url), "base64");
  await withPage(async ({ page, basePath }) => {
    await openImage(page, basePath, "dark", "Download", largeImage);
    const dialog = page.getByRole("dialog", { name: `Image preview: ${longName}` });
    const box = await dialog.boundingBox();
    expect(box.width).toBeGreaterThan(420);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(1440);
    expect(await page.locator(".thread-lightbox-filename").textContent()).toBe(longName);
    await captureLayout(page, "1440-dark-large.png");
  }, { width: 1440, height: 900 });
});
