import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { file, PLAN } from "./attachmentPreviewSeed.mjs";
import { mountComposer } from "./composerSurfaceHarness.mjs";
import { captureLayout, useLayoutSession, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);
const PHONE = { width: 440, height: 956, hasTouch: true };
const INSETS = { top: 62, bottom: 34 };
const HEADER = 48;
const portrait = await readFile(new URL("../../../design/tasks-row/after-390-dark.png", import.meta.url));
const clip = await readFile(new URL("../../../design/landing-review/mobile-animatic.webm", import.meta.url));
const PHOTO = file("inbox.png", "image/png", portrait);
const VIDEO = file("walkthrough.webm", "video/webm", clip);
const close = ".thread-lightbox-close";
const name = ".thread-lightbox-filename";
const download = ".thread-lightbox-download";

async function phoneChrome(page, withBar = true) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: INSETS });
  await cdp.detach();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(({ top, withBar }) => {
    // CDP supplies the env() values but leaves the OS status bar unpainted.
    document.body.insertAdjacentHTML("afterbegin", `<div aria-hidden="true" style="position:fixed;z-index:200;
      inset:0 0 auto;height:env(safe-area-inset-top);background:#151515"></div>`);
    document.body.style.paddingTop = `${top}px`;
    if (withBar) document.body.insertAdjacentHTML("beforeend", '<div id="phone-bottom-bar" style="position:fixed;inset:auto 0 0"></div>');
  }, { top: INSETS.top, withBar });
}

async function mountSent(page, basePath, files, withBar = true) {
  await mountPostedAttachments(page, basePath, "chat", files);
  await phoneChrome(page, withBar);
  await wirePosted(page);
  await page.locator("button[data-attachment-kind][data-attachment-path]").first().tap();
}

async function expectPressable(page, selectors, limit) {
  for (const selector of selectors) {
    const control = page.locator(selector);
    const { x, y, width, height } = await control.boundingBox();
    expect(y, `${selector} below the status bar`).toBeGreaterThanOrEqual(INSETS.top);
    expect(y + height, `${selector} above the bottom edge`).toBeLessThanOrEqual(limit);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + width).toBeLessThanOrEqual(PHONE.width);
    expect(await control.evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), `${selector} receives a tap`).toBe(true);
  }
}

async function expectPreviewFits(page, selectors, { withBar = true, media } = {}) {
  const limit = withBar ? PHONE.height - 45 - INSETS.bottom : PHONE.height;
  if (withBar) expect((await page.locator("#phone-bottom-bar").boundingBox()).y).toBe(limit);
  await expectPressable(page, selectors, limit);
  const dialog = await page.locator(".thread-lightbox").boundingBox();
  expect([dialog.y, dialog.height]).toEqual([0, limit]);
  if (!media) return;
  const contentBottom = withBar ? limit : limit - INSETS.bottom;
  const contentTop = INSETS.top + HEADER;
  const box = await page.locator(media).boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(contentTop - 0.5);
  expect(box.y + box.height).toBeLessThanOrEqual(contentBottom + 0.5);
  expect(box.y + box.height / 2).toBeCloseTo((contentTop + contentBottom) / 2, 0);
  expect(box.x + box.width / 2).toBeCloseTo(PHONE.width / 2, 0);
}

async function waitForPicture(page) {
  await page.waitForFunction(() => document.querySelector(".thread-lightbox-image")?.naturalWidth > 0);
}

it.each([true, false])("fits and operates a posted image gallery with the phone bar shown: %s", async (withBar) => {
  await withPage(async ({ page, basePath }) => {
    const second = file("second.png", "image/png", portrait);
    await mountSent(page, basePath, [PHOTO, second], withBar);
    await waitForPicture(page);
    if (withBar) await captureLayout(page, "2217-sent-image-440x956.png");
    const previous = ".thread-lightbox-prev";
    const next = ".thread-lightbox-next";
    await expectPreviewFits(page, [close, name, download, previous, next, ".thread-lightbox-count"],
      { withBar, media: ".thread-lightbox-image" });
    const [saved] = await Promise.all([page.waitForEvent("download"), page.locator(download).tap()]);
    expect(saved.suggestedFilename()).toBe(PHOTO.name);
    await page.locator(next).tap();
    await page.getByText("2 of 2", { exact: true }).waitFor();
    await page.locator(previous).tap();
    await page.getByText("1 of 2", { exact: true }).waitFor();
    await page.locator(close).tap();
    await page.locator(".thread-lightbox").waitFor({ state: "detached" });
  }, PHONE);
});

it("fits a draft preview and removes the staged picture on the phone", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountComposer(page, basePath, "agent thread");
    await phoneChrome(page);
    await page.locator(".composer-attach .caret").tap();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator('.composer-attach [data-action="files"]').tap()]);
    await chooser.setFiles({ name: "draft.png", mimeType: "image/png", buffer: portrait });
    await page.locator(".composer-chip-thumb").waitFor();
    await page.locator(".composer-chip").tap();
    await waitForPicture(page);
    await captureLayout(page, "2217-draft-image-440x956.png");
    await expectPreviewFits(page, [close, name, ".thread-lightbox-remove"], { media: ".thread-lightbox-image" });
    await page.getByRole("button", { name: "Remove draft.png" }).tap();
    await page.locator(".thread-lightbox").waitFor({ state: "detached" });
    await page.locator(".composer-chip").waitFor({ state: "detached" });
  }, { ...PHONE, plugins: [deviceShim] });
}, 25_000);

it("fits a posted video and its controls above the phone bar", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountSent(page, basePath, [VIDEO]);
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-video")?.readyState >= 2);
    await expectPreviewFits(page, [close, name, download, '[data-player-action="play"]'], { media: ".thread-lightbox-video" });
    await page.getByRole("button", { name: "Play", exact: true }).tap();
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-video")?.currentTime > 0);
    await page.locator(close).tap();
    await page.locator(".thread-lightbox").waitFor({ state: "detached" });
  }, PHONE);
});

it("fits a reading view and its controls above the phone bar", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountSent(page, basePath, [PLAN]);
    await page.getByRole("heading", { name: "Release plan" }).waitFor();
    await expectPreviewFits(page, [close, download, ".attachment-document-name", '.attachment-document [role="tab"]:last-child']);
    const body = await page.locator(".attachment-document-body").boundingBox();
    expect(body.y + body.height).toBe((await page.locator("#phone-bottom-bar").boundingBox()).y);
    await page.getByRole("tab", { name: "Source" }).tap();
    await page.locator(".attachment-document-body .fsrc-ln").first().waitFor();
    await page.locator(close).tap();
    await page.locator(".thread-lightbox").waitFor({ state: "detached" });
  }, PHONE);
});
