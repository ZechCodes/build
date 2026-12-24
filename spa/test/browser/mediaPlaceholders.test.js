// Pictures that are not here yet, or never will be (#461): the placeholder
// card in Chromium on each surface, at phone and desktop widths, in light and
// dark. The browser's own broken-picture box must never be drawn.

import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ATTACHMENT_DOWNLOAD_MODULES, mountPostedAttachments, wirePosted } from "./attachmentDownloadSeed.mjs";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const FILE_MODULES = {
  files: "src/views/files.js", review: "src/core/taskReviewFiles.js",
  images: "src/core/markdownImages.js", markdown: "src/core/markdown.js",
};
const { withPage } = await useLayoutSession([], [ATTACHMENT_DOWNLOAD_MODULES, Object.values(FILE_MODULES)]);

const PICTURE = await readFile(new URL("../../../design/tasks-dashboard/tasks111-desktop-dark.png", import.meta.url));
const TALL_PICTURE = await readFile(new URL("../../../design/chat-menu/after-dark-mobile.png", import.meta.url));
const JUNK = Buffer.from("this is not a picture");
const LONG_NAME = "a very long screenshot name that no phone could ever show in full, taken on Thursday.png";
const post = (path, name, bytes, mime = "image/png") => ({ path, name, mime, size: bytes.length, content: bytes.toString("base64") });
const SLOW = post("/store/slow.png", LONG_NAME, PICTURE);
const AWAY = post("/store/away.png", "away.png", PICTURE);
const REFUSED = post("/store/refused.png", "refused.png", PICTURE);
const GONE = post("/store/gone.png", "gone.png", PICTURE);
const BROKEN = post("/store/broken.png", "broken.png", JUNK);
const CLIP = post("/store/clip.webm", "clip.webm", JUNK, "video/webm");

const WIDE = post("/store/wide.png", "wide.png", PICTURE);
const TALL = post("/store/tall.png", "tall.png", TALL_PICTURE);

const SCREENS = [
  { screen: "phone", width: 320, height: 720, hasTouch: true },
  { screen: "desktop", width: 1440, height: 900, hasTouch: false },
];

/** Every picture the browser is drawing without having one to draw. */
const brokenPictures = (page) => page.evaluate(() => [...document.images]
  .filter((image) => image.checkVisibility({ visibilityProperty: true }) && !(image.complete && image.naturalWidth))
  .map((image) => image.outerHTML));
const setTheme = (page, theme) => page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
const cardNamed = (scope, name) => scope.locator(".media-card").filter({ hasText: name });

async function captureBothThemes(page, name) {
  for (const theme of ["dark", "light"]) {
    await setTheme(page, theme);
    await page.waitForTimeout(400); // the loading card fades in
    await captureLayout(page, `461-${name}-${theme}.png`);
  }
}

async function expectInsideCard(card) {
  expect(await card.evaluate((node) => {
    const frame = node.getBoundingClientRect();
    return [...node.querySelectorAll(".media-card-name, .media-card-note, button")].filter((part) => {
      const box = part.getBoundingClientRect();
      return box.left < frame.left || box.right > frame.right || box.top < frame.top || box.bottom > frame.bottom;
    }).map((part) => part.outerHTML);
  }), "everything on the card fits it").toEqual([]);
}

/** A tile waiting for its picture is its card and nothing else. */
const tilesTallerThanTheirCard = (page) => page.evaluate(() => [...document.querySelectorAll(".thread-attachment-figure:has(.media-card)")]
  .filter((figure) => figure.offsetHeight !== figure.querySelector(".media-card").offsetHeight)
  .map((figure) => `${figure.className}: ${figure.offsetHeight}px`));

/** The viewer's own buttons that lie over what its card says. */
const buttonsOverCard = (stage) => stage.evaluate((node) => {
  const parts = [...node.querySelectorAll(".media-card-icon, .media-card-name, .media-card-note, .media-card-retry")];
  const over = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  return [...document.querySelectorAll(".thread-lightbox button:not(.media-card-retry)")]
    .filter((button) => button.checkVisibility() && parts.some((part) => over(button.getBoundingClientRect(), part.getBoundingClientRect())))
    .map((button) => button.className);
});
const roomUnderCard = (dialog) => dialog.evaluate((node) =>
  node.getBoundingClientRect().bottom - node.querySelector(".media-card").getBoundingClientRect().bottom);

for (const surface of ["chat", "task comment"]) {
  for (const { screen, ...view } of SCREENS) {
    it(`${surface} on a ${screen} shows a card for every picture it does not have`, async () => {
      await withPage(async ({ page, basePath }) => {
        const wire = [SLOW, AWAY, REFUSED, GONE, BROKEN, CLIP];
        await mountPostedAttachments(page, basePath, surface, wire);
        await page.evaluate(() => {
          window.__failing = new Set(["/store/away.png", "/store/refused.png", "/store/gone.png"]);
          window.__refusals = { "/store/away.png": "your device went offline", "/store/gone.png": "not an attachment on this task" };
        });
        expect(await brokenPictures(page), "before anything is asked for").toEqual([]);
        await wirePosted(page, { held: [SLOW.path] });

        const said = {
          [LONG_NAME]: "Loading…",
          "away.png": "Waiting for your computer",
          "refused.png": "Could not be loaded",
          "gone.png": "This file no longer exists",
          "broken.png": "This picture can’t be opened",
          "clip.webm": "This video can’t be played here",
        };
        for (const [name, words] of Object.entries(said)) {
          await cardNamed(page, name).getByText(words).waitFor();
          await expectInsideCard(cardNamed(page, name));
        }
        expect(await brokenPictures(page)).toEqual([]);
        expect(await tilesTallerThanTheirCard(page)).toEqual([]);
        expect(await page.locator(".media-card-retry").count()).toBe(3);
        expect(await page.evaluate(() => document.querySelector("#surface").scrollWidth <= innerWidth), "nothing widens the page").toBe(true);
        await captureBothThemes(page, `${surface.replace(" ", "-")}-${screen}-start`);
        await cardNamed(page, "gone.png").scrollIntoViewIfNeeded();
        await captureBothThemes(page, `${surface.replace(" ", "-")}-${screen}-more`);

        const retry = page.getByRole("button", { name: "Retry refused.png" });
        if (view.hasTouch) expect((await retry.boundingBox()).height).toBeGreaterThanOrEqual(44);
        await page.evaluate(() => window.__failing.delete("/store/refused.png"));
        await retry.focus();
        await page.keyboard.press("Enter");
        await cardNamed(page, "refused.png").waitFor({ state: "detached" });
        expect(await page.locator('img[data-attachment-path="/store/refused.png"]').evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
        expect(await brokenPictures(page)).toEqual([]);
      }, view);
    }, 60_000);

    it(`${surface} on a ${screen} keeps the reader's place when a picture takes its card's`, async () => {
      await withPage(async ({ page, basePath }) => {
        await mountPostedAttachments(page, basePath, surface, [SLOW]);
        await page.evaluate(() => document.querySelector("#surface").insertAdjacentHTML("beforeend",
          '<div data-key="reading" style="height:3000px">What the reader is on</div>'));
        await wirePosted(page, { held: [SLOW.path] });
        const top = () => page.locator('[data-key="reading"]').evaluate((node) => node.getBoundingClientRect().top);
        await page.evaluate(() => { const host = document.querySelector("#surface"); host.scrollTop = host.scrollHeight - host.clientHeight - 900; });
        const before = await top();
        await page.evaluate((path) => window.__release(path), SLOW.path);
        await page.locator(".media-card").waitFor({ state: "detached" });
        await page.waitForTimeout(100);
        expect(Math.abs(await top() - before)).toBeLessThanOrEqual(1);
      }, view);
    }, 60_000);

    it(`${surface} on a ${screen} gives a picture the size the browser would, and holds that place without it`, async () => {
      await withPage(async ({ page, basePath }) => {
        await mountPostedAttachments(page, basePath, surface, [WIDE, TALL]);
        await wirePosted(page);
        await page.waitForFunction(() => document.querySelectorAll("img.thread-attachment-image[style]").length === 2);
        const sizes = await page.evaluate(() => [...document.querySelectorAll("img.thread-attachment-image")].map((image) => {
          const size = () => [image.getBoundingClientRect().width, image.getBoundingClientRect().height];
          const drawn = size();
          const place = image.getAttribute("style");
          image.removeAttribute("style");
          const natural = size();
          image.setAttribute("style", place);
          image.removeAttribute("src");
          return { drawn, natural, held: size() };
        }));
        for (const { drawn, natural, held } of sizes) {
          drawn.forEach((side, index) => expect(Math.abs(side - natural[index])).toBeLessThanOrEqual(1));
          expect(held).toEqual(drawn);
        }
        expect(sizes[1].drawn[1], "a tall picture stops at the cap, border included").toBeLessThanOrEqual(320);
      }, view);
    }, 60_000);
  }
}

for (const { screen, ...view } of SCREENS) {
  it(`the full-screen viewer on a ${screen} says what became of a picture`, async () => {
    await withPage(async ({ page, basePath }) => {
      const dialog = page.locator(".thread-lightbox");
      const stage = dialog.locator(".thread-lightbox-stage");
      await mountPostedAttachments(page, basePath, "chat", [SLOW, AWAY, REFUSED, BROKEN]);
      await page.evaluate(() => {
        window.__failing = new Set(["/store/away.png", "/store/refused.png"]);
        window.__refusals = { "/store/away.png": "your device went offline" };
      });
      await wirePosted(page, { held: [SLOW.path] });
      await cardNamed(page, "broken.png").getByText("can’t be opened").waitFor();
      await page.locator("button.thread-attachment-preview").first().click();
      for (const [name, words] of [["loading", "Loading…"], ["waiting", "Waiting for your computer"],
        ["failed", "Could not be loaded"], ["undecodable", "This picture can’t be opened"]]) {
        await stage.getByText(words).waitFor();
        await expectInsideCard(stage.locator(".media-card"));
        expect(await brokenPictures(page)).toEqual([]);
        await captureBothThemes(page, `viewer-${screen}-${name}`);
        // Measured now that the dialog has finished opening.
        expect(await buttonsOverCard(stage), "nothing covers the words").toEqual([]);
        expect(await roomUnderCard(dialog)).toBeGreaterThanOrEqual(8);
        if (name !== "undecodable") await page.keyboard.press("ArrowRight");
      }
      await page.keyboard.press("ArrowLeft");
      await stage.getByText("Could not be loaded").waitFor();
      await page.evaluate(() => window.__failing.clear());
      await stage.getByRole("button", { name: "Retry refused.png" }).click();
      await stage.locator("img").waitFor();
      expect(await brokenPictures(page)).toEqual([]);
    }, view);
  }, 60_000);

  it(`Markdown on a ${screen} covers a web picture only after it is asked for`, async () => {
    await withPage(async ({ page, basePath }) => {
      const requests = [];
      let answer = "hold";
      let release;
      await page.route("https://images.test/**", async (route) => {
        requests.push(route.request().url());
        if (answer === "hold") await new Promise((resolve) => { release = resolve; });
        if (answer === "fail") return route.abort();
        return route.fulfill({ body: PICTURE, contentType: "image/png" });
      });
      await mountLayout(page, '<main class="markdown" style="padding:16px"></main>', { basePath, styles: "body{display:block}" });
      await loadBrowserModules(page, FILE_MODULES, basePath);
      await page.evaluate(() => {
        const { images, markdown } = window.__layoutModules;
        document.querySelector("main").innerHTML = markdown.markdownHtml("Before ![Board](https://images.test/a.png) after");
        images.installMarkdownImages(document);
      });
      expect(await page.locator(".media-card").count()).toBe(0);
      expect(requests).toEqual([]);
      await page.locator("button.md-image-load").click();
      await page.locator(".media-card").getByText("Loading…").waitFor();
      await expect.poll(() => requests.length).toBe(1);
      expect(await brokenPictures(page)).toEqual([]);
      await captureBothThemes(page, `markdown-${screen}-loading`);
      answer = "fail";
      release();
      await page.locator(".media-card").getByText("Could not be loaded").waitFor();
      expect(await brokenPictures(page)).toEqual([]);
      await captureBothThemes(page, `markdown-${screen}-failed`);
      answer = "send";
      await page.getByRole("button", { name: "Retry Board" }).click();
      await page.locator(".media-card").waitFor({ state: "detached" });
      expect(await page.locator("main img").evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
    }, view);
  }, 60_000);

  for (const surface of ["files", "review"]) {
    it(`${surface} on a ${screen} shows the card in place of the preview`, async () => {
      await withPage(async ({ page, basePath }) => {
        await mountLayout(page, '<main id="pane" style="height:100vh"></main>', { basePath, styles: "body{display:block;margin:0}" });
        await loadBrowserModules(page, FILE_MODULES, basePath);
        await page.evaluate(({ surface, picture, junk }) => {
          window.__answer = "hold";
          const read = async () => {
            while (window.__answer === "hold") await new Promise((resolve) => setTimeout(resolve, 20));
            if (window.__answer.error) throw new Error(window.__answer.error);
            const content = window.__answer === "junk" ? junk : picture;
            return { path: "shots/a.png", mime: "image/png", size: 40960, truncated: false, revision: window.__answer, content_b64: content };
          };
          const callRpc = async (method, params) => (method === "fs.tree" || params.mode === "tree"
            ? { path: params.path, entries: [] } : read());
          const host = document.querySelector("#pane");
          const mounts = {
            files: () => window.__layoutModules.files.renderFilesTab(host, { scope: { project_id: "p" }, callRpc, openAt: { path: "shots/a.png" } }),
            review: () => window.__layoutModules.review.mountTaskReviewFiles(host, {
              deviceId: "d", projectId: "p", taskId: "t", workspaceId: "w", snapshot: { id: "s" },
              directory: { id: "dir", source_id: "src", is_git: true, status: "git", head: "abc" }, callRpc, path: "shots/a.png",
            }),
          };
          mounts[surface]();
        }, { surface, picture: PICTURE.toString("base64"), junk: JUNK.toString("base64") });
        const card = page.locator("#pane .media-card");
        const expectState = async (words, name) => {
          await card.getByText(words).waitFor();
          await expectInsideCard(card);
          expect(await brokenPictures(page)).toEqual([]);
          await captureBothThemes(page, `${surface}-${screen}-${name}`);
        };
        const retryWith = async (answer) => {
          await page.evaluate((next) => { window.__answer = next; }, answer);
          await page.getByRole("button", { name: "Retry a.png" }).click();
        };
        await expectState("Loading…", "loading");
        await page.evaluate(() => { window.__answer = { error: "permission denied" }; });
        await expectState("Could not be loaded", "failed");
        await retryWith("junk");
        await expectState("This picture can’t be opened", "undecodable");
        await retryWith("picture");
        await card.waitFor({ state: "detached" });
        await expect.poll(() => page.locator("#pane img").evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
      }, view);
    }, 60_000);
  }
}
