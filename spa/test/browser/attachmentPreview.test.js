// Reading posted files in the preview (#582), on both surfaces that share it:
// what each kind looks like on a phone and a desktop.

import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { FILES, parts, PLAN, SCREENS, settled } from "./attachmentPreviewSeed.mjs";
import { serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";

const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);

const boxesOf = (page) => page.evaluate(() => {
  const box = (selector) => {
    const rect = document.querySelector(selector)?.getBoundingClientRect();
    return rect?.width ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height } : null;
  };
  return Object.fromEntries(Object.entries({
    dialog: ".thread-lightbox", close: ".thread-lightbox-close", download: ".thread-lightbox-download",
    count: ".thread-lightbox-count", previous: ".thread-lightbox-prev", next: ".thread-lightbox-next",
    head: ".attachment-document-title", body: ".attachment-document-body",
  }).map(([name, selector]) => [name, box(selector)]));
});

const apart = (one, other) => one.right <= other.left || other.right <= one.left || one.bottom <= other.top || other.bottom <= one.top;

async function expectReadable(page, { width, height, screen }) {
  await settled(page);
  const { dialog, head, body, ...controls } = await boxesOf(page);
  if (screen === "phone") {
    expect({ left: dialog.left, right: dialog.right, top: dialog.top, bottom: dialog.bottom })
      .toEqual({ left: 0, right: width, top: 0, bottom: height });
  }
  const drawn = Object.entries(controls).filter(([, box]) => box);
  drawn.forEach(([name, box], at) => {
    expect(apart(box, head), `${name} is clear of the title`).toBe(true);
    expect(box.bottom, `${name} is above the document`).toBeLessThanOrEqual(body.top);
    expect(box.bottom, `${name} shares the title row`).toBeGreaterThan(head.top);
    expect(box.right, `${name} is on the screen`).toBeLessThanOrEqual(dialog.right);
    drawn.slice(at + 1).forEach(([other, its]) => expect(apart(box, its), `${name} is clear of ${other}`).toBe(true));
  });
  expect(await page.locator(".thread-lightbox").evaluate((node) => [
    getComputedStyle(node).borderWidth,
    getComputedStyle(node.querySelector(".attachment-document-head")).borderBottomWidth,
    getComputedStyle(node.querySelector(".thread-lightbox-stage")).borderTopWidth,
  ])).toEqual(["0px", "0px", "0px"]);
  expect(body.height).toBeGreaterThan(height * 0.6);
  expect(await page.locator(".thread-lightbox").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
}

/** Where the Preview/Source switch is, and how each side of it is drawn. */
const switchOf = (page) => page.locator(".attachment-document [role=tab]").evaluateAll((tabs) => tabs.map((tab) => {
  const { left, top, height } = tab.getBoundingClientRect();
  return { place: [left, top], height, border: getComputedStyle(tab).borderTopColor, chosen: tab.getAttribute("aria-selected") === "true" };
}));

const chosenBorder = (tabs) => tabs.find((tab) => tab.chosen).border;

const textSize = (locator) => locator.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));

for (const width of [320, 900]) {
  for (const theme of ["light", "dark"]) {
    it(`fits a document and its controls at ${width}px in ${theme}`, async () => {
      const view = { width, height: 720, hasTouch: width === 320, screen: width === 320 ? "phone" : "desktop" };
      await withPage(async ({ page, basePath }) => {
        await mountPostedAttachments(page, basePath, "chat", FILES, { theme });
        await wirePosted(page);
        const { dialog, open, tab } = parts(page);
        await open(PLAN.name).click();
        await dialog.getByRole("heading", { name: "Release plan" }).waitFor();
        await expectReadable(page, view);
        await tab("Source").click();
        await expectReadable(page, view);
        const tools = await dialog.locator(".attachment-document-controls").boundingBox();
        expect(tools.x + tools.width).toBeLessThanOrEqual(width);
      }, view);
    }, 30_000);
  }
}

for (const surface of ["chat", "task comment"]) {
  for (const view of SCREENS) {
    for (const theme of ["dark", "light"]) {
      it(`${surface} on a ${view.screen} reads each kind of file, ${theme}`, async () => {
        await withPage(async ({ page, basePath }) => {
          const shot = (name) => captureLayout(page, `task582-${surface.replace(" ", "-")}-${view.screen}-${theme}-${name}.png`);
          const { dialog, body, next, open, tab } = parts(page);
          await serveHtmlPreviewShell(page);
          await mountPostedAttachments(page, basePath, surface, FILES, { theme });
          await wirePosted(page);
          await shot("chips");
          expect(await page.locator(".thread-attachment-open svg").count()).toBe(4);

          await open(PLAN.name).click();
          await dialog.getByRole("heading", { name: "Release plan" }).waitFor();
          await expectReadable(page, view);
          expect(await textSize(body.locator("p").first())).toBeGreaterThanOrEqual(15);
          // A relative link has nowhere to go, and a picture is not fetched.
          expect(await body.locator("a, img").count()).toBe(0);
          await page.mouse.move(0, 0);
          await shot("markdown");
          const before = await switchOf(page);
          await tab("Source").click();
          await body.locator(".fsrc-ln").first().waitFor();
          await page.mouse.move(0, 0);
          await expectReadable(page, view);
          const after = await switchOf(page);
          expect(after.map((one) => one.place), "the switch stays under the finger").toEqual(before.map((one) => one.place));
          for (const tabs of [before, after]) {
            expect(tabs.filter((one) => one.border === chosenBorder(tabs)), "the chosen side is marked").toHaveLength(1);
            expect(Math.min(...tabs.map((one) => one.height))).toBeGreaterThanOrEqual(view.hasTouch ? 44 : 24);
          }
          expect(chosenBorder(after)).toBe(chosenBorder(before));
          await shot("markdown-source");

          await next.click();
          const frame = page.frameLocator(".thread-lightbox iframe.fhtml-shell").frameLocator("iframe");
          await frame.locator("#marker").waitFor();
          await expectReadable(page, view);
          await shot("html");

          await next.click();
          await body.getByText("import asyncio").waitFor();
          await expectReadable(page, view);
          expect(await textSize(body.locator(".fsrc-code").first())).toBeGreaterThanOrEqual(13);
          expect(await body.locator(".token").count()).toBeGreaterThan(0);
          expect(await body.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(view.screen === "phone");
          await shot("code");
          await dialog.getByRole("button", { name: "Wrap long lines" }).click();
          expect(await body.evaluate((node) => node.scrollWidth <= node.clientWidth), "wrapped").toBe(true);

          await next.click();
          await body.getByText("check 0 passed").waitFor();
          await expectReadable(page, view);
          expect(await body.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
          await shot("text");
        }, view);
      }, 60_000);
    }
  }
}
