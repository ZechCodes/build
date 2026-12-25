// A PDF in the attachment preview (#583), read by the real PDF.js under the
// policy production serves: a normal one, a long one, ones that will not open
// and one that tries to act.

import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { file, parts, PLAN, SCREENS, settled } from "./attachmentPreviewSeed.mjs";
import { serveHtmlPreviewPage } from "./htmlPreviewShellFixture.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { productionCsp } from "./productionCsp.mjs";
import { brokenPdf, hostilePdf, lockedPdf, mixedPdf, reportPdf } from "../pdfFixtures.mjs";

const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);
const [PHONE, DESKTOP] = SCREENS;

const pdf = (name, bytes) => file(name, "application/pdf", bytes);
const REPORT = pdf("quarterly-report.pdf", reportPdf(12));
const LONG = pdf("manual.pdf", reportPdf(400));

/** Post the files on a page with production's policy, on it and on the worker,
 *  and collect whatever the policy refused, was asked of anyone else, or
 *  interrupted the reader. */
async function post(page, basePath, files, { surface = "chat", theme } = {}) {
  const { origin } = new URL(page.url());
  const seen = { refused: [], outside: [], dialogs: [], asked: [] };
  await page.exposeFunction("__policyRefused", (what) => {
    // The test server's own reload socket, which no build has.
    if (!what.startsWith("connect-src ws://127.0.0.1:0/")) seen.refused.push(what);
  });
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation",
    ({ violatedDirective, blockedURI }) => window.__policyRefused(`${violatedDirective} ${blockedURI}`)));
  page.context().on("request", (request) => {
    const url = request.url();
    seen.asked.push(url);
    if (!url.startsWith(`${origin}/`) && !/^(blob|data):/.test(url)) seen.outside.push(url);
  });
  page.on("dialog", (dialog) => {
    seen.dialogs.push(dialog.message());
    return dialog.dismiss();
  });
  await page.route((url) => /pdf\.worker/.test(url.pathname), async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": productionCsp } });
  });
  const url = `${origin}/pdf-preview`;
  await serveHtmlPreviewPage(page, url, "<!doctype html><html><head></head><body></body></html>");
  await page.goto(url);
  await mountPostedAttachments(page, basePath, surface, files, { theme, preserveDocument: true });
  await wirePosted(page);
  return seen;
}

const nothingHappened = ({ refused, outside, dialogs }) => expect({ refused, outside, dialogs }).toEqual({ refused: [], outside: [], dialogs: [] });

/** The numbers of the pages that are drawn, with something on them. */
const drawnPages = (page) => page.locator(".pdf-page").evaluateAll((pages) => pages.flatMap((element, at) => {
  const canvas = element.querySelector("canvas");
  if (!canvas?.width) return [];
  const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  return data.some((value, index) => index % 4 < 3 && value < 128) ? [at + 1] : [];
}));
const drawn = (page, number) => expect.poll(() => drawnPages(page), { timeout: 10_000 }).toContain(number);
const pageWidth = (page) => page.locator(".pdf-page").first().evaluate((element) => element.getBoundingClientRect().width);

/** Until the first page is drawn for the size it is shown at, not stretched. */
const sharp = (page) => expect.poll(() => page.locator(".pdf-page canvas").first()
  .evaluate((canvas) => canvas.width / canvas.clientWidth)).toBeGreaterThan(0.98);

/** Where on the screen the middle of page `number` is. */
const middleOfPage = (page, number) => page.locator(".pdf-page").nth(number - 1).evaluate((element) => {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2 };
});

for (const surface of ["chat", "task comment"]) {
  for (const view of SCREENS) {
    it(`${surface} on a ${view.screen} reads a PDF, zooms it and saves it`, async () => {
      await withPage(async ({ page, basePath }) => {
        const theme = surface === "chat" ? "dark" : "light";
        const shot = (name) => captureLayout(page, `task583-${surface.replace(" ", "-")}-${view.screen}-${name}.png`);
        const { dialog, body, open } = parts(page);
        const seen = await post(page, basePath, [REPORT], { surface, theme });
        await open(REPORT.name).click();
        await settled(page);
        await drawn(page, 1);
        await dialog.getByText("Page 1 of 12").waitFor();
        await page.mouse.move(0, 0);
        await shot("pdf");
        expect(await body.evaluate((node) => node.scrollWidth <= node.clientWidth), "a page fits the width").toBe(true);
        const buttons = await dialog.locator(".pdf-zoom").evaluateAll((all) => all.map((one) => one.getBoundingClientRect().toJSON()));
        expect(Math.min(...buttons.map((one) => Math.min(one.height, one.width)))).toBeGreaterThanOrEqual(view.hasTouch ? 44 : 32);
        expect(Math.max(...buttons.map((one) => one.right))).toBeLessThanOrEqual(view.width);

        const fitted = await pageWidth(page);
        await dialog.getByRole("button", { name: "Zoom in" }).click();
        await dialog.getByRole("button", { name: "Zoom in" }).click();
        await dialog.getByText("150%").waitFor();
        expect(await pageWidth(page)).toBeCloseTo(fitted * 1.5, 0);
        await sharp(page);
        await page.mouse.move(0, 0);
        await shot("pdf-zoomed");
        await dialog.getByRole("button", { name: "150%, fit to width" }).click();
        expect(await pageWidth(page)).toBeCloseTo(fitted, 0);

        const [download] = await Promise.all([page.waitForEvent("download"), dialog.locator(".thread-lightbox-download").click()]);
        expect(download.suggestedFilename()).toBe(REPORT.name);
        nothingHappened(seen);
      }, view);
    }, 60_000);
  }
}

for (const view of SCREENS) {
  it(`holds only the pages near the ${view.screen} of a long PDF`, async () => {
    await withPage(async ({ page, basePath }) => {
      const { dialog, body, open } = parts(page);
      await post(page, basePath, [LONG]);
      await open(LONG.name).click();
      await settled(page);
      await drawn(page, 1);
      let most = 0;
      for (const part of [0.1, 0.35, 0.6, 1]) {
        await body.evaluate((node, part) => { node.scrollTop = node.scrollHeight * part; }, part);
        const words = await dialog.locator(".pdf-count").innerText();
        await expect.poll(async () => {
          const pages = await drawnPages(page);
          most = Math.max(most, await page.locator(".pdf-page canvas").count());
          return pages.length > 0 && pages.every((number) => number > 2);
        }, { timeout: 10_000 }).toBe(true);
        expect(words).toMatch(/of 400$/);
      }
      await drawn(page, 400);
      await dialog.getByText("Page 400 of 400").waitFor();
      expect(most).toBeLessThanOrEqual(8);
      await captureLayout(page, `task583-${view.screen}-long-end.png`);
      // Going back draws again what was given up.
      await body.evaluate((node) => { node.scrollTop = 0; });
      await drawn(page, 1);
      expect(await drawnPages(page)).not.toContain(400);
    }, view);
  }, 60_000);

  for (const [name, bytes, words] of [
    ["locked.pdf", lockedPdf(), "This PDF is password-protected"],
    ["broken.pdf", brokenPdf(), "This PDF is damaged and can’t be opened"],
    ["not-a.pdf", Buffer.from("Just some words."), "This PDF is damaged and can’t be opened"],
  ]) {
    it(`says why ${name} stays shut on a ${view.screen}, and still saves it`, async () => {
      await withPage(async ({ page, basePath }) => {
        const { dialog, open } = parts(page);
        const seen = await post(page, basePath, [pdf(name, bytes)]);
        await open(name).click();
        await dialog.getByText(words).waitFor();
        expect(await dialog.getByRole("button", { name: "Retry" }).count()).toBe(0);
        await captureLayout(page, `task583-${view.screen}-${name}.png`);
        const [download] = await Promise.all([page.waitForEvent("download"), dialog.locator(".thread-lightbox-download").click()]);
        expect(download.suggestedFilename()).toBe(name);
        await expect.poll(() => page.workers().length, { message: "its worker is gone" }).toBe(0);
        nothingHappened(seen);
      }, view);
    }, 30_000);
  }

  it(`gives a PDF with scripts, links and a form nothing to act on, on a ${view.screen}`, async () => {
    await withPage(async ({ page, basePath }) => {
      const { origin } = new URL(page.url());
      const { dialog, body, open } = parts(page);
      const hostile = pdf("invoice.pdf", hostilePdf(origin));
      const seen = await post(page, basePath, [hostile]);
      await open(hostile.name).click();
      await settled(page);
      await drawn(page, 1);
      const box = await page.locator(".pdf-page").first().boundingBox();
      // Every link and field the page declares, pressed.
      for (const [across, down] of [[0.3, 0.3], [0.3, 0.47], [0.5, 0.1], [0.8, 0.4]]) {
        await page.mouse.click(box.x + box.width * across, box.y + box.height * down);
      }
      expect(await body.locator("a, form, input, button, iframe, textarea").count()).toBe(0);
      expect(await page.evaluate(() => window.pwned)).toBeUndefined();
      expect(seen.asked.filter((url) => url.includes("/probe-"))).toEqual([]);
      expect(page.context().pages()).toHaveLength(1);
      expect(page.url()).toBe(`${origin}/pdf-preview`);
      expect(await dialog.isVisible()).toBe(true);
      nothingHappened(seen);
    }, view);
  }, 30_000);
}

it("loads PDF.js for a PDF and for nothing else", async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, open } = parts(page);
    const seen = await post(page, basePath, [PLAN, REPORT]);
    await open(PLAN.name).click();
    await dialog.getByRole("heading", { name: "Release plan" }).waitFor();
    expect(seen.asked.filter((url) => /pdf(js|Preview|\.worker)/i.test(url))).toEqual([]);
    await dialog.getByRole("button", { name: "Next attachment" }).click();
    await drawn(page, 1);
    expect(seen.asked.some((url) => /pdf\.worker/.test(url))).toBe(true);
    expect(page.workers()).toHaveLength(1);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await expect.poll(() => page.workers().length).toBe(0);
  }, DESKTOP);
}, 30_000);

for (const [part, viewer] of [
  ["viewer", (url) => /pdfPreview.*\.js$/.test(url.pathname)],
  ["worker", (url) => /pdf\.worker/.test(url.pathname)],
]) it(`offers Retry when its ${part} could not be loaded, and does not blame the file`, async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, open } = parts(page);
    await post(page, basePath, [REPORT]);
    await page.route(viewer, (route) => route.abort());
    await open(REPORT.name).click();
    await dialog.getByText("The PDF viewer could not be loaded").waitFor();
    expect(await page.locator(".pdf-page").count(), "nothing read it on the page instead").toBe(0);
    await page.unroute(viewer);
    await dialog.getByRole("button", { name: "Retry" }).click();
    await drawn(page, 1);
  }, PHONE);
}, 30_000);

it("gives each page its own shape, and keeps the reader's place as they are read", async () => {
  await withPage(async ({ page, basePath }) => {
    const { body, open } = parts(page);
    await post(page, basePath, [pdf("mixed.pdf", mixedPdf())]);
    await open("mixed.pdf").click();
    await settled(page);
    for (const number of [1, 2, 3]) {
      await page.locator(".pdf-page").nth(number - 1).scrollIntoViewIfNeeded();
      await drawn(page, number);
    }
    const shapes = await page.locator(".pdf-page").evaluateAll((pages) => pages.map((one) => {
      const { width, height } = one.getBoundingClientRect();
      return Math.round((width / height) * 100) / 100;
    }));
    expect(shapes).toEqual([0.77, 2, 3.06]);
    await captureLayout(page, "task583-mixed-sizes.png");
    expect(await body.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  }, DESKTOP);
}, 30_000);

it("pinches about the point between the fingers, and does not step to the next file", async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, body, open } = parts(page);
    await post(page, basePath, [REPORT, PLAN]);
    await open(REPORT.name).click();
    await settled(page);
    await drawn(page, 1);
    const fitted = await pageWidth(page);
    const session = await page.context().newCDPSession(page);
    const touch = (type, ...points) => session.send("Input.dispatchTouchEvent", {
      type, touchPoints: points.map(([x, y], id) => ({ x, y, id })),
    });
    const from = await middleOfPage(page, 1);
    const spread = (by) => [[from.x - by, from.y], [from.x + by, from.y]];
    await touch("touchStart", ...spread(40));
    for (const by of [55, 70, 85, 100]) await touch("touchMove", ...spread(by));
    await touch("touchEnd");
    await expect.poll(() => pageWidth(page)).toBeCloseTo(fitted * 2.5, -1);
    const held = await middleOfPage(page, 1);
    expect(Math.abs(held.x - from.x)).toBeLessThan(4);
    expect(Math.abs(held.y - from.y)).toBeLessThan(4);
    expect(await page.evaluate(() => window.visualViewport.scale), "the page round it stays").toBe(1);
    await sharp(page);
    await captureLayout(page, "task583-phone-pinched.png");

    // Closed again past the least, one finger after the other.
    const at = await middleOfPage(page, 1);
    await touch("touchStart", [at.x - 150, at.y], [at.x + 150, at.y]);
    await touch("touchMove", [at.x - 20, at.y], [at.x + 20, at.y]);
    await touch("touchMove", [at.x - 5, at.y], [at.x + 5, at.y]);
    await touch("touchEnd");
    await dialog.getByText("50%").waitFor();
    await dialog.getByText("1 of 2", { exact: true }).waitFor();
    expect(await body.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  }, PHONE);
}, 30_000);

it("zooms at the pointer with Ctrl and the wheel, and scrolls without it", async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, body, open } = parts(page);
    await post(page, basePath, [REPORT]);
    await open(REPORT.name).click();
    await settled(page);
    await drawn(page, 1);
    const box = await body.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 200);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => body.evaluate((node) => node.scrollTop)).toBeGreaterThan(200);
    await dialog.getByText("100%").waitFor();
    const pointer = { x: box.x + 300, y: box.y + 200 };
    await page.mouse.move(pointer.x, pointer.y);
    const under = () => page.evaluate(({ x, y }) => {
      const element = document.elementsFromPoint(x, y).find((one) => one.matches(".pdf-page"));
      const { left, top, width, height } = element.getBoundingClientRect();
      return [element.getAttribute("aria-label"), (x - left) / width, (y - top) / height];
    }, pointer);
    const before = await under();
    await page.keyboard.down("Control");
    for (let turn = 0; turn < 3; turn += 1) await page.mouse.wheel(0, -20);
    await page.keyboard.up("Control");
    await dialog.getByText("182%").waitFor();
    const after = await under();
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBeCloseTo(before[1], 2);
    expect(after[2]).toBeCloseTo(before[2], 2);
  }, DESKTOP);
}, 30_000);
