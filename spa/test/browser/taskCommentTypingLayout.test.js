// #153: typing into the task page's comment box moved the page's scroll. The
// real page is mounted from the cache in Chromium and typed into one key at
// a time while scrolled into the timeline, each key waiting out the draft's
// write so its echo through the cache has painted.

import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { installClock, passCollapseDelay } from "./composerCollapse.mjs";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const SHELL = '<div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div>';
const STYLES = (basePath) => `@import url("${basePath}src/styles/tasks.css");
  @import url("${basePath}src/styles/surfaces.css");
  html, body { height:100%; margin:0; } body { display:block; } #tabbody { height:100%; }`;

/** A task long enough that the comment box sits a long scroll down. */
const longTask = () => {
  const task = structuredClone(answer.result.task);
  const timeline = Array.from({ length: 24 }, (_, at) => ({
    type: "comment",
    id: `tc-${String(at).padStart(4, "0")}`,
    author: { kind: "user" },
    body: `Comment ${at}.\n\nA second paragraph so each row takes some room on a phone and a desk.`,
    created_at: `2026-09-19T10:${String(at).padStart(2, "0")}:00Z`,
    // Screenshots, the way #146's comments carry them: their bytes are a
    // round trip away, so a page that rebuilt its rows would lose their height.
    attachments: at % 3 ? [] : [{ name: `shot-${at}.png`, path: `/store/shot-${at}.png`, mime: "image/png", size: 1 }],
  }));
  return { task, timeline };
};

const settleMotion = (locator) => locator.evaluate((node) =>
  Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))));

const composerLayout = (field) => field.evaluate((node) => {
  const panel = node.closest(".composer");
  const attach = panel.querySelector(".composer-attach .caret");
  const send = panel.querySelector('button[type="submit"]');
  const bounds = node.getBoundingClientRect();
  const clip = attach.getBoundingClientRect();
  const button = send.getBoundingClientRect();
  const frame = panel.getBoundingClientRect();
  return {
    height: frame.height,
    inline: bounds.right <= clip.left && bounds.top <= clip.top && bounds.bottom >= clip.bottom
      && Math.abs(clip.top - button.top) < 1,
    stacked: bounds.bottom <= clip.top && frame.right - bounds.right <= 8
      && Math.abs(clip.top - button.top) < 1,
  };
});

const scrollerTops = (page) => page.evaluate(() => ({
  pane: document.querySelector("#task-pane").scrollTop,
  document: document.scrollingElement.scrollTop,
}));

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  it(`keeps the ${label} scroll still while typing into the comment box`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await installClock(page);
      await mountLayout(page, SHELL, { basePath, styles: STYLES(basePath) });
      await loadBrowserModules(page, { cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js" }, basePath);
      await page.evaluate(async (record) => {
        const { cache, taskPage } = window.__layoutModules;
        await cache.writeTasksRecord("dev-1", "proj-1", { tasks: [record.task], columns: [] });
        await cache.writeTaskRecord("dev-1", "proj-1", record.task.id, record);
        window.__typingPage = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
          deviceId: "dev-1", projectId: "proj-1", projectKey: "dev-1|proj-1", taskId: record.task.id,
          feed: () => ({ projects: [], workspaces: [], items: [] }),
          // The bridge answers only for the screenshots' bytes; the page itself
          // paints from the cache alone.
          callRpc: async (method) => {
            if (method === "tasks.attach") return new Promise((resolve) => { window.__finishAttachment = resolve; });
            if (method !== "tasks.attachment") return new Promise(() => {});
            const canvas = new OffscreenCanvas(390, 700);
            const context = canvas.getContext("2d");
            context.fillStyle = "#51ffb4";
            context.fillRect(0, 0, 390, 700);
            const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
            return { mime: "image/png", size: bytes.length, offset: 0, content_b64: btoa(String.fromCharCode(...bytes)) };
          },
          catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {},
        });
      }, longTask());

      const field = page.locator("#task-comment");
      await field.waitFor();
      const empty = await composerLayout(field);
      expect(empty.inline).toBe(true);
      expect(empty.stacked).toBe(false);
      // Every screenshot has its bytes and its height before the scroll is read.
      await page.waitForFunction(() => {
        const shots = [...document.querySelectorAll("img.thread-attachment-image")];
        return shots.length === 8 && shots.every((shot) => shot.complete && shot.naturalHeight > 0);
      });
      // Park in the timeline, with the bar still in reach.
      await page.evaluate(() => {
        const pane = document.querySelector("#task-pane");
        pane.scrollTop = (pane.scrollHeight - pane.clientHeight) / 2;
      });
      await field.focus();
      // Using the field opens it above its controls; the opening ends first.
      await settleMotion(page.locator(".task-composer .composer-row"));
      const open = await composerLayout(field);
      expect(open.stacked).toBe(true);
      expect(open.height).toBeGreaterThan(empty.height);
      // The scroll above announces itself a frame later; let it, before listening.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      const node = await field.elementHandle();
      const controls = await field.evaluateHandle((element) => {
        const form = element.form;
        const attach = form.querySelector(".composer-attach .caret");
        const send = form.querySelector('button[type="submit"]');
        const tray = form.querySelector(".composer-tray");
        const panel = element.closest(".composer");
        const relaid = [];
        new MutationObserver((records) => relaid.push(...records)).observe(panel, { attributeFilter: ["class"] });
        return { form, attach, send, tray, relaid };
      });
      // A jump the page later scrolls back from is still a jump: every scroll
      // event while typing is recorded, not just where the pane settles.
      await page.evaluate(() => {
        window.__scrolled = [];
        const pane = document.querySelector("#task-pane");
        pane.addEventListener("scroll", () => window.__scrolled.push(pane.scrollTop));
      });
      const before = await scrollerTops(page);
      await captureLayout(page, `task-comment-typing-${label}-1-before.png`);
      expect(before.pane, "the pane has to be scrolled for the check to mean anything").toBeGreaterThan(200);

      for (const key of "abc") {
        await page.keyboard.type(key);
        await page.waitForTimeout(400); // past the 180 ms draft debounce and its echo
        const after = await scrollerTops(page);
        expect(after, `after typing ${key}`).toEqual(before);
        expect(await page.evaluate(() => window.__scrolled), `scrolls while typing ${key}`).toEqual([]);
        expect(await node.evaluate((element) => element.isConnected && document.activeElement === element)).toBe(true);
      }
      expect(await node.evaluate((element) => [element.value, element.selectionStart])).toEqual(["abc", 3]);
      const typed = await composerLayout(field);
      expect(typed).toEqual(open);
      expect(await controls.evaluate(({ relaid }) => relaid.length), "typing re-laid the composer").toBe(0);
      await captureLayout(page, `task-comment-typing-${label}-2-typed.png`);

      // An agent comments while the reader is mid-sentence. The row lands
      // above the box; the box stays where it is on screen, with its caret.
      const boxTop = () => node.evaluate((element) => element.getBoundingClientRect().top);
      const top = await boxTop();
      await page.evaluate(async (record) => {
        record.timeline.push({
          type: "comment", id: "tc-pushed", author: { kind: "user" }, body: "Pushed while typing.",
          created_at: "2026-09-19T11:00:00Z",
          attachments: [{ name: "shot-pushed.png", path: "/store/shot-pushed.png", mime: "image/png", size: 1 }],
        });
        await window.__layoutModules.cache.writeTaskRecord("dev-1", "proj-1", record.task.id, record);
      }, longTask());
      await page.waitForFunction(() => document.querySelector("#comment-tc-pushed img")?.naturalHeight > 0);
      await page.waitForTimeout(200);
      expect(Math.abs(await boxTop() - top), "the box moved under the reader").toBeLessThan(1);
      await captureLayout(page, `task-comment-typing-${label}-3-pushed.png`);
      expect(await node.evaluate((element) => [element.isConnected, document.activeElement === element,
        element.value, element.selectionStart])).toEqual([true, true, "abc", 3]);
      await field.fill("");
      expect(await composerLayout(field)).toEqual(open);
      await field.blur();
      await passCollapseDelay(page);
      await expect.poll(() => composerLayout(field)).toEqual(empty);

      // Start an upload at rest. Composition in the same live editor goes on
      // above the same controls while the upload is still waiting on a reply.
      await page.locator(".task-composer input[type=file]").setInputFiles({
        name: "pending.txt", mimeType: "text/plain", buffer: Buffer.from("an attachment"),
      });
      const chip = page.locator(".composer-chip.uploading");
      await chip.waitFor();
      const pending = await chip.elementHandle();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await field.focus();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
      expect((await composerLayout(field)).stacked).toBe(true);
      expect(await controls.evaluate(({ form, attach, send, tray }) =>
        form.querySelector(".composer-attach .caret") === attach && form.querySelector('button[type="submit"]') === send
        && form.querySelector(".composer-tray") === tray)).toBe(true);
      expect(await pending.evaluate((element) => element.isConnected)).toBe(true);
      expect(await node.evaluate((element) => [element.isConnected, document.activeElement === element, element.value])).toEqual([true, true, "に"]);
      await cdp.send("Input.imeSetComposition", { text: "日本", selectionStart: 2, selectionEnd: 2 });
      await cdp.send("Input.insertText", { text: "日本" });
      expect(await node.evaluate((element) => [element.value, element.selectionStart])).toEqual(["日本", 2]);
      await page.waitForFunction(() => window.__finishAttachment);
      await page.evaluate(() => window.__finishAttachment({
        name: "pending.txt", path: "/store/pending.txt", mime: "text/plain", size: 13,
      }));
      await page.locator(".composer-chip.ready").waitFor();
      expect(errors).toEqual([]);
      await page.evaluate(() => window.__typingPage.dispose());
    }, { width, height, plugins: [deviceShim] });
  }, 30_000);
}
