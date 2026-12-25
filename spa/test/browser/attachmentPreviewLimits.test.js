// What a file in the attachment preview (#582) is allowed to do when it is
// hostile, wrongly named, oversized or out of reach, and how the preview
// scrolls, closes and holds the keyboard.

import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { CODE, file, FILES, LOG, parts, SCREENS, settled } from "./attachmentPreviewSeed.mjs";
import { serveHtmlPreviewPage, serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";

const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);

it("scrolls a document without moving the page behind it, and Back closes it where the reader was", async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, body, open } = parts(page);
    await mountPostedAttachments(page, basePath, "chat", FILES);
    await page.addStyleTag({ content: "#surface::after{content:'';display:block;height:3000px}" });
    await wirePosted(page);
    await open(LOG.name).click();
    await settled(page);
    const box = await body.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let turn = 0; turn < 30; turn += 1) await page.mouse.wheel(0, 2000);
    await expect.poll(() => body.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1)).toBe(true);
    expect(await page.locator("#surface").evaluate((node) => node.scrollTop)).toBe(0);

    const url = page.url();
    await page.evaluate(() => history.back());
    await dialog.waitFor({ state: "detached" });
    expect(page.url()).toBe(url);
    expect(await open(LOG.name).evaluate((node) => document.activeElement === node)).toBe(true);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("keeps the keyboard inside, through a page in a frame", async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, open } = parts(page);
    await serveHtmlPreviewShell(page);
    await mountPostedAttachments(page, basePath, "chat", [file("links.html", "text/html", '<a id="only" href="#here">One link</a>')]);
    await wirePosted(page);
    await open("links.html").click();
    const link = page.frameLocator("iframe.fhtml-shell").frameLocator("iframe").locator("#only");
    await link.waitFor();
    await settled(page);
    await link.focus();
    await page.keyboard.press("Tab");
    await expect.poll(() => dialog.getByRole("button", { name: "Close preview" }).evaluate((node) => document.activeElement === node)).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }, SCREENS[1]);
}, 30_000);

it("gives a hostile page nothing of the app, the network or the top window", async () => {
  await withPage(async ({ page, basePath }) => {
    const origin = new URL(page.url()).origin;
    const url = `${origin}/attachment-preview-hostile`;
    const { dialog, open } = parts(page);
    await serveHtmlPreviewShell(page);
    await serveHtmlPreviewPage(page, url, "<!doctype html><html><head></head><body></body></html>");
    const reached = [];
    await page.route((asked) => asked.pathname.startsWith("/probe-"), (route) => {
      reached.push(route.request().url());
      return route.fulfill({ status: 204 });
    });
    await page.route(`${origin}/sentinel`, (route) => route.fulfill({ status: 204 }));
    await page.goto(url);
    const hostile = file("invoice.html", "application/octet-stream", `<!doctype html><p id="marker">Invoice</p>
      <img src="${origin}/probe-image"><link rel="stylesheet" href="${origin}/probe-style">
      <script>
        const note = (name, act) => { try { act(); document.body.dataset[name] = "allowed"; } catch (error) { document.body.dataset[name] = error.name; } };
        note("parentPage", () => void parent.document.body);
        note("topPage", () => void top.document.body);
        note("storage", () => void localStorage.length);
        note("topAway", () => { top.location = "${origin}/probe-top"; });
        fetch("${origin}/probe-fetch").then(() => { document.body.dataset.fetch = "allowed"; }, () => { document.body.dataset.fetch = "blocked"; });
      </script>
      <a href="${origin}/probe-link" target="_top">Pay</a>
      <button id="popup">Open</button>
      <form action="${origin}/probe-form" method="post" target="_top"><button>Send</button></form>
      <script>
        document.getElementById("popup").addEventListener("click", () => {
          let opened;
          try { opened = String(window.open("${origin}/probe-popup")); } catch (error) { opened = error.name; }
          document.body.dataset.opened = opened;
        });
      </script>`);
    await mountPostedAttachments(page, basePath, "chat", [hostile], { preserveDocument: true });
    await wirePosted(page);
    await open(hostile.name).click();
    const frame = page.frameLocator("iframe.fhtml-shell").frameLocator("iframe");
    await frame.locator("#marker").waitFor();
    await settled(page);
    const seen = () => frame.locator("body").evaluate((node) => ({ ...node.dataset }));
    await expect.poll(async () => (await seen()).fetch).toBe("blocked");
    expect(await seen()).toMatchObject({ parentPage: "SecurityError", topPage: "SecurityError", storage: "SecurityError" });
    await frame.getByRole("button", { name: "Open" }).click();
    await expect.poll(async () => (await seen()).opened).toBe("null");
    expect(page.context().pages()).toHaveLength(1);
    await frame.getByRole("link", { name: "Pay" }).click();
    await frame.getByRole("button", { name: "Send" }).click();
    expect(await page.evaluate(async () => (await fetch("/sentinel")).status)).toBe(204);
    expect(reached).toEqual([]);
    expect(page.url()).toBe(url);
    expect(await dialog.isVisible()).toBe(true);
  }, SCREENS[1]);
}, 30_000);

it("offers only the download of a file that is not what its name says", async () => {
  await withPage(async ({ page, basePath }) => {
    const { dialog, next, open } = parts(page);
    const picture = file("notes.txt", "text/plain", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    const latin = file("latin.md", "application/octet-stream", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x21]));
    await mountPostedAttachments(page, basePath, "chat", [picture, latin]);
    await wirePosted(page);
    await open(picture.name).click();
    const refused = dialog.getByText("This file can’t be previewed");
    await refused.waitFor();
    expect(await dialog.getByRole("button", { name: "Retry" }).count()).toBe(0);
    await captureLayout(page, "task582-not-text.png");
    await next.click();
    await dialog.getByText("2 of 2").waitFor();
    await refused.waitFor();
    const [download] = await Promise.all([page.waitForEvent("download"), dialog.locator(".thread-lightbox-download").click()]);
    expect(download.suggestedFilename()).toBe("latin.md");
  }, SCREENS[0]);
}, 30_000);

for (const surface of ["chat", "task comment"]) {
  it(`${surface} reads the start of an oversized file, stays quick, and downloads all of it`, async () => {
    await withPage(async ({ page, basePath }) => {
      const { dialog, body, open } = parts(page);
      const line = "const total = items.reduce((sum, item) => sum + item.price, 0); // running\n";
      const big = file("bundle.js", "text/plain", line.repeat(45_000));
      await mountPostedAttachments(page, basePath, surface, [big]);
      await wirePosted(page);
      await page.evaluate(() => {
        window.__long = 0;
        new PerformanceObserver((list) => list.getEntries().forEach(({ duration }) => { window.__long = Math.max(window.__long, duration); }))
          .observe({ type: "longtask" });
      });
      await open(big.name).click();
      await body.locator(".fsrc-ln").first().waitFor();
      await settled(page);
      expect(await dialog.locator(".attachment-document-notice").innerText()).toMatch(/^Showing the first 1(\.0)? MB of 3\.\d MB/);
      expect(await page.evaluate(() => window.__reads.length)).toBe(1);
      expect(await body.locator("tr").count()).toBeLessThan(5_000);
      const before = await body.locator("tr").count();
      await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
      await expect.poll(() => body.locator("tr").count()).toBeGreaterThan(before);
      // A loose bound: the machine running this is a busy one.
      expect(await page.evaluate(() => window.__long)).toBeLessThan(2_000);
      await captureLayout(page, `task582-${surface.replace(" ", "-")}-oversized.png`);
      const [download] = await Promise.all([page.waitForEvent("download"), dialog.locator(".thread-lightbox-download").click()]);
      expect(download.suggestedFilename()).toBe("bundle.js");
      expect(await page.evaluate(() => window.__reads.length)).toBeGreaterThan(1);
    }, SCREENS[0]);
  }, 60_000);

  it(`${surface} waits for a computer that is away, and reads what it holds without one`, async () => {
    await withPage(async ({ page, basePath }) => {
      const { dialog, open } = parts(page);
      await mountPostedAttachments(page, basePath, surface, FILES);
      await page.evaluate((path) => {
        window.__failing.add(path);
        window.__refusals[path] = "your device went offline";
      }, CODE.path);
      await wirePosted(page);
      await open(LOG.name).click();
      await dialog.getByText("check 0 passed").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.evaluate((path) => window.__failing.add(path), LOG.path);
      await open(LOG.name).click();
      await dialog.getByText("check 0 passed").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });

      await open(CODE.name).click();
      await dialog.locator('.media-card[data-media-phase="waiting"]').waitFor();
      await captureLayout(page, `task582-${surface.replace(" ", "-")}-waiting.png`);
    }, SCREENS[0]);
  }, 30_000);
}
