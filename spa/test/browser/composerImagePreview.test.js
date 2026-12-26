import { expect, it } from "vitest";
import { mountComposer } from "./composerSurfaceHarness.mjs";
import { withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const picture = (name) => ({ name, mimeType: "image/png", buffer: PNG });

const SCREENS = [
  { screen: "phone", width: 320, height: 720, hasTouch: true, press: (target) => target.tap() },
  { screen: "desktop", width: 1440, height: 900, hasTouch: false, press: (target) => target.click() },
];

const POSTED = {
  type: "comment", id: "tc-posted", task_id: "task-1", author: { kind: "user" }, body: "Posted picture", refs: [],
  created_at: "2026-09-23T21:40:00Z",
  attachments: [{ path: "/store/posted.png", name: "posted.png", mime: "image/png", size: PNG.length }],
};

async function pick(page, press, files) {
  const picking = page.waitForEvent("filechooser");
  await press(page.locator(".composer-attach .caret"));
  await press(page.locator('.composer-attach [data-action="files"]'));
  await (await picking).setFiles(files);
}

async function attach(page, press, files) {
  await pick(page, press, files);
  await page.locator(".composer-chip-thumb").nth(files.length - 1).waitFor();
}

const focusedOn = (target) => target.evaluate((node) => document.activeElement === node);

for (const surface of ["task comment", "new task", "agent thread"]) {
  for (const { screen, press, ...view } of SCREENS) {
    it(`${surface} on a ${screen} previews a staged picture in one press and removes it from there`, async () => {
      await withLayoutPage(async ({ page, basePath }) => {
        await mountComposer(page, basePath, surface);
        await attach(page, press, ["one.png", "two.png", "three.png"].map(picture));
        const tile = page.locator('.composer-chip[data-composer-tip="two.png"]');
        const preview = page.getByRole("dialog", { name: "Image preview: two.png" });
        const remove = preview.getByRole("button", { name: "Remove two.png" });
        const close = preview.getByRole("button", { name: "Close preview" });
        const popover = page.locator(".composer-file-popover");
        const scrolls = () => page.locator(".composer-previews").evaluate((row) => [row.scrollLeft, window.scrollY]);

        expect(await page.locator(".composer-tray button").count(), "nothing stands beside the tiles").toBe(3);

        const before = await scrolls();
        await press(tile);
        const shown = preview.locator("img");
        await shown.waitFor();
        await expect.poll(() => shown.evaluate((image) => image.naturalWidth)).toBe(1);
        expect(await popover.count()).toBe(0);
        const [bin, cross, image] = await Promise.all([remove, close, shown].map((part) => part.boundingBox()));
        expect(cross.x - (bin.x + bin.width), "Remove stands well clear of Close").toBeGreaterThanOrEqual(48);
        expect(image.y, "Remove stands clear of the picture").toBeGreaterThanOrEqual(bin.y + bin.height);
        expect(await remove.locator("span").isVisible()).toBe(view.width > 720);
        expect(await preview.getByRole("button", { name: /Download/ }).count(), "a draft is not downloaded").toBe(0);
        if (view.hasTouch) {
          expect(await page.evaluate(() => matchMedia("(pointer:coarse)").matches)).toBe(true);
          expect(Math.min(bin.width, bin.height)).toBeGreaterThanOrEqual(36);
        }
        await press(close);
        await preview.waitFor({ state: "detached" });
        expect(await focusedOn(tile)).toBe(true);
        expect(await scrolls()).toEqual(before);

        for (const key of ["Enter", "Space"]) {
          await tile.press(key);
          await preview.waitFor();
          await page.keyboard.press("Escape");
          await preview.waitFor({ state: "detached" });
          expect(await focusedOn(tile), `focus after ${key}`).toBe(true);
        }

        await press(tile);
        await preview.waitFor();
        await page.locator(".modal-scrim").click({ position: { x: 4, y: 4 } });
        await preview.waitFor({ state: "detached" });
        expect(await page.locator(".composer-chip").count(), "closing keeps every picture").toBe(3);

        await press(tile);
        await press(remove);
        await preview.waitFor({ state: "detached" });
        await expect.poll(() => tile.count()).toBe(0);
        expect(await page.locator(".composer-chip").count()).toBe(2);
        expect(await preview.count()).toBe(0);
        expect(await focusedOn(page.locator("#composer-host .composer textarea"))).toBe(true);

        const one = page.locator('.composer-chip[data-composer-tip="one.png"]');
        await one.focus();
        await page.keyboard.press("Enter");
        const onePreview = page.getByRole("dialog", { name: "Image preview: one.png" });
        await expect.poll(() => focusedOn(onePreview.getByRole("button", { name: "Close preview" }))).toBe(true);
        await page.keyboard.press("Tab");
        expect(await focusedOn(onePreview.getByRole("button", { name: "Remove one.png" }))).toBe(true);
        await page.keyboard.press("Enter");
        await expect.poll(() => one.count()).toBe(0);
      }, { ...view, plugins: [deviceShim] });
    }, 25_000);
  }
}

for (const { screen, press, ...view } of SCREENS) {
  it(`a posted task picture on a ${screen} opens in one press`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountComposer(page, basePath, "task comment", [POSTED]);
      await press(page.locator("button.thread-attachment-preview"));
      await page.getByRole("dialog", { name: "Image preview: posted.png" }).waitFor();
      expect(await page.locator(".thread-lightbox-remove").count(), "a posted picture has no removal").toBe(0);
      expect(await page.locator(".composer-file-popover").count()).toBe(0);
    }, { ...view, plugins: [deviceShim] });
  }, 25_000);
}

for (const { screen, press, ...view } of SCREENS) {
  it(`a staged picture that cannot be opened never looks broken on a ${screen}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountComposer(page, basePath, "agent thread");
      await pick(page, press, [{ name: "torn.png", mimeType: "image/png", buffer: Buffer.from("not a picture") }]);
      const tile = page.getByRole("button", { name: /torn\.png.*This picture can’t be opened/ });
      await tile.waitFor();
      expect(await tile.locator("img").count()).toBe(0);
      expect(await tile.locator(".composer-chip-glyph").isVisible()).toBe(true);
      await press(tile);
      const preview = page.getByRole("dialog", { name: "Image preview: torn.png" });
      await preview.getByText("This picture can’t be opened").waitFor();
      expect(await preview.locator("img:visible").count()).toBe(0);
      expect(await preview.getByRole("button", { name: "Remove torn.png" }).isVisible()).toBe(true);
    }, { ...view, plugins: [deviceShim] });
  }, 25_000);
}
