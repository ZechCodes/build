// Reading posted files in the preview (#582), on both surfaces that share it:
// what each kind looks like on a phone and a desktop, and what a file that is
// hostile, wrongly named, oversized or out of reach is allowed to do.

import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { serveHtmlPreviewPage, serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";

const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES]);

const file = (name, mime, content) => {
  const bytes = Buffer.from(content);
  return { path: `/store/${name}`, name, mime, size: bytes.length, content: bytes.toString("base64") };
};

const PLAN = file("release-plan.md", "text/markdown", `# Release plan

Ship the previews on **Saturday**, once each check is green.

- [x] Markdown, HTML, code and text
- [ ] PDF

| Step | Owner |
| --- | --- |
| Review | Zech |
| Roll | Build |

\`\`\`js
const ready = checks.every((check) => check.passed);
\`\`\`

See [the notes](./notes.md) and ![the board](./board.png).

${"The preview reads like any other document in Build. ".repeat(40)}
`);
const PAGE = file("report.html", "application/octet-stream", `<!doctype html><title>Report</title>
<style>body{font:16px sans-serif;margin:24px;background:#fff;color:#222}h1{color:#2456a6}</style>
<h1 id="marker">Coverage report</h1><p>Every module is over the line.</p>
<table border="1" cellpadding="8"><tr><th>Module</th><th>Lines</th></tr><tr><td>Preview</td><td>98%</td></tr></table>`);
const CODE = file("server.py", "text/plain", `import asyncio\n\n\n${Array.from({ length: 120 }, (_, at) =>
  `async def handler_${at}(request, *, retries=${at}):\n    return await respond(request, "handled by number ${at}", retries)`).join("\n\n")}\n`);
const LOG = file("verification.log", "text/plain", Array.from({ length: 200 }, (_, at) =>
  `12:00:${String(at % 60).padStart(2, "0")} check ${at} passed after reading the whole of its input from the cache`).join("\n"));
const FILES = [PLAN, PAGE, CODE, LOG];

const SCREENS = [
  { screen: "phone", width: 390, height: 844, hasTouch: true },
  { screen: "desktop", width: 1440, height: 900, hasTouch: false },
];

const parts = (page) => {
  const dialog = page.locator(".thread-lightbox");
  return {
    dialog,
    body: dialog.locator(".attachment-document-body"),
    next: dialog.getByRole("button", { name: "Next attachment" }),
    open: (name) => page.getByRole("button", { name: `Open ${name}` }),
    tab: (name) => dialog.getByRole("tab", { name }),
  };
};

/** Still, drawn, and past the dialog's reveal. */
const settled = async (page) => {
  await page.locator(".attachment-document").waitFor();
  await page.waitForFunction(() => document.getAnimations().every((one) => one.playState !== "running"));
};

const boxesOf = (page) => page.evaluate(() => {
  const box = (selector) => {
    const rect = document.querySelector(selector)?.getBoundingClientRect();
    return rect?.width ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height } : null;
  };
  return Object.fromEntries(Object.entries({
    dialog: ".thread-lightbox", close: ".thread-lightbox-close", download: ".thread-lightbox-download",
    count: ".thread-lightbox-count", previous: ".thread-lightbox-prev", next: ".thread-lightbox-next",
    head: ".attachment-document-head", body: ".attachment-document-body",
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
    expect(box.bottom, `${name} is above the document`).toBeLessThanOrEqual(head.top + 1);
    expect(box.right, `${name} is on the screen`).toBeLessThanOrEqual(dialog.right);
    drawn.slice(at + 1).forEach(([other, its]) => expect(apart(box, its), `${name} is clear of ${other}`).toBe(true));
  });
  expect(body.height).toBeGreaterThan(height * 0.6);
  expect(await page.locator(".thread-lightbox").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
}

const textSize = (locator) => locator.evaluate((node) => parseFloat(getComputedStyle(node).fontSize));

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
          await shot("markdown");
          await tab("Source").click();
          await body.locator(".fsrc-ln").first().waitFor();
          await expectReadable(page, view);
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
      <button onclick="this.dataset.opened = String(window.open('${origin}/probe-popup'))">Open</button>
      <form action="${origin}/probe-form" method="post" target="_top"><button>Send</button></form>`);
    await mountPostedAttachments(page, basePath, "chat", [hostile], { preserveDocument: true });
    await wirePosted(page);
    await open(hostile.name).click();
    const frame = page.frameLocator("iframe.fhtml-shell").frameLocator("iframe");
    await frame.locator("#marker").waitFor();
    const seen = () => frame.locator("body").evaluate((node) => ({ ...node.dataset }));
    await expect.poll(async () => (await seen()).fetch).toBe("blocked");
    expect(await seen()).toMatchObject({ parentPage: "SecurityError", topPage: "SecurityError", storage: "SecurityError" });
    await frame.getByRole("link", { name: "Pay" }).click();
    await frame.getByRole("button", { name: "Open" }).click();
    expect(await frame.getByRole("button", { name: "Open" }).getAttribute("data-opened")).toBe("null");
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
