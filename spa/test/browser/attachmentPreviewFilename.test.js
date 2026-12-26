import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const MODULES = { lightbox: "src/core/threadAttachmentLightbox.js" };
const { withPage } = await useLayoutSession([], [Object.values(MODULES)]);
const icon = await readFile(new URL("../../public/icon-192.png", import.meta.url), "base64");
const longName = "Screenshot 2026-12-26 at 11.58.42 AM — attachment preview for the Saturday release.png";
const controls = ".thread-lightbox-count, .thread-lightbox-action, .thread-lightbox-step, .thread-lightbox-close";

async function openImage(page, basePath, theme, action) {
  await mountLayout(page, '<main><button type="button">Open image attachment</button></main>', { basePath });
  await loadBrowserModules(page, MODULES, basePath);
  await page.evaluate(({ theme, icon, longName, action }) => {
    document.documentElement.dataset.theme = theme;
    const { openAttachmentLightbox } = window.__layoutModules.lightbox;
    const trigger = document.querySelector("main button");
    const source = () => ({
      pages: [icon],
      mime: "image/png",
    });
    const options = action === "Download" ? { downloadable: true } : { onRemove() {} };
    trigger.onclick = () => openAttachmentLightbox([
      { trigger, name: longName, kind: "image", source },
      { trigger, name: "after.png", kind: "image", source },
    ], 0, options);
  }, { theme, icon, longName, action });
  await page.getByRole("button", { name: "Open image attachment" }).click();
  await page.waitForFunction(() => document.querySelector(".thread-lightbox-image")?.naturalWidth > 0);
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
}

for (const width of [320, 390, 1440]) {
  for (const theme of ["light", "dark"]) {
    it(`fits the full toolbar around a long filename at ${width}px in ${theme}`, async () => {
      const action = theme === "light" ? "Download" : "Remove";
      await withPage(async ({ page, basePath }) => {
        await openImage(page, basePath, theme, action);
        await captureLayout(page, `${width}-${theme}.png`);

        const dialog = page.getByRole("dialog", { name: `Image preview: ${longName}` });
        expect(await dialog.isVisible()).toBe(true);
        const title = page.locator(".thread-lightbox-filename");
        expect(await title.getAttribute("title", { timeout: 1000 })).toBe(longName);
        expect(await title.textContent()).toBe(longName);
        const { box, extension, clipped } = await title.evaluate((node) => {
          const [stem, suffix] = node.children;
          return {
            box: node.getBoundingClientRect().toJSON(),
            extension: {
              text: suffix.textContent, fits: suffix.scrollWidth <= suffix.clientWidth,
              ...suffix.getBoundingClientRect().toJSON(),
            },
            clipped: stem.scrollWidth > stem.clientWidth && getComputedStyle(stem).textOverflow === "ellipsis",
          };
        });
        expect(clipped).toBe(true);
        expect(extension.text).toBe(".png");
        expect(extension.fits).toBe(true);
        expect(extension.left).toBeGreaterThan(box.left);
        expect(extension.right).toBeLessThanOrEqual(box.right);
        const dialogBox = await dialog.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(dialogBox.x);
        expect(box.right).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
        const toolbar = await dialog.locator(controls).evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().toJSON()));
        expect(toolbar).toHaveLength(5);
        for (const control of toolbar) {
          expect(control.x).toBeGreaterThanOrEqual(dialogBox.x);
          expect(control.right).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
          expect(control.right <= box.left || control.left >= box.right ||
            control.bottom <= box.top || control.top >= box.bottom).toBe(true);
        }
        await dialog.getByRole("button", { name: "Next attachment" }).click();
        await page.getByRole("dialog", { name: "Image preview: after.png" }).waitFor();
        await title.filter({ hasText: "after.png" }).waitFor();
        await page.getByRole("button", { name: "Previous attachment" }).click();
        await title.filter({ hasText: longName }).waitFor();
      }, { width, height: width < 720 ? 844 : 900, hasTouch: width < 720 });
    });
  }
}
