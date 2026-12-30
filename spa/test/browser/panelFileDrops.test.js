// Trusted external file drags. Chromium hit-tests again after the shade lifts,
// including when the last dragenter was on one of its buttons.
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  LAPTOP, IPAD_UPRIGHT, NAV, onPage, openChat, openTask, pageShade, chatShade,
  note, expectGreyed, focusIn, settled, hashOf,
} from "./mismatchShadeSeed.mjs";

let directory;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "panel-drop-"));
  await writeFile(join(directory, "draft.txt"), "A sample");
  const large = join(directory, "large.bin");
  await writeFile(large, "");
  await truncate(large, 2 ** 30 + 1);
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const center = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return { x: x + width / 2, y: y + height / 2 };
};

async function startDrag(page, point, name = "draft.txt") {
  const client = await page.context().newCDPSession(page);
  const data = name ? { files: [join(directory, name)], items: [], dragOperationsMask: 1 }
    : { items: [{ mimeType: "text/plain", data: "A link" }], dragOperationsMask: 1 };
  const send = (type, at) => client.send("Input.dispatchDragEvent", { type, ...at, data });
  await send("dragEnter", point);
  const over = (at) => send("dragOver", at);
  await over(point);
  return { over, cancel: () => send("dragCancel", point), drop: (at = point) => send("drop", at) };
}

const cases = [LAPTOP, IPAD_UPRIGHT].flatMap(size => ["light", "dark"].map(theme => ({ ...size, theme })));
const chips = "#conversation-host .composer-chip[data-index]";
const dropping = "#conversation-host .composer.is-dropping";

it.each(cases)("previews, leaves and drops on the chat in $layoutMode / $theme", async (size) => {
  await onPage(size, async (page) => {
    await openChat(page, "Builder");
    const input = page.locator("#railinput");
    await input.fill("Keep this draft");
    await note(pageShade(page)).click();
    await settled(page);
    const before = await hashOf(page);
    const button = chatShade(page).locator("[data-shade-choice]").first();
    await button.focus();
    const start = await center(button);
    const nav = await center(page.locator(NAV.agent));
    const away = { x: size.width - 25, y: 120 };
    const text = await startDrag(page, start, null);
    await expectGreyed(page, "chat");
    expect(await chatShade(page).evaluate(el => getComputedStyle(el).opacity)).toBe("1");
    await text.cancel();
    const drag = await startDrag(page, start);
    expect(await page.locator(dropping).count()).toBe(1);
    expect(await input.evaluate(el => el.closest("[inert]") === null)).toBe(true);
    expect(await chatShade(page).evaluate(el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))).toBe(false);
    await drag.over(nav);
    expect(await page.locator(dropping).count()).toBe(1);
    await drag.over(away);
    await expectGreyed(page, "chat");
    expect(await page.locator(dropping).count()).toBe(0);
    await drag.over(start);
    await drag.over({ x: -5, y: start.y });
    expect(await input.evaluate(el => Boolean(el.closest("[inert]")))).toBe(true);
    await drag.over(start);
    await drag.cancel();
    // CDP dragCancel, unlike a native drag leaving the window, sends no
    // DOM event. Resume normal pointer input at the same point.
    await page.mouse.move(start.x, start.y);
    await expectGreyed(page, "chat");
    expect(await input.evaluate(el => Boolean(el.closest("[inert]")))).toBe(true);
    expect(await page.locator(dropping).count()).toBe(0);
    expect(await button.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await input.inputValue()).toBe("Keep this draft");
    expect(await page.locator(chips).count()).toBe(0);
    const back = await startDrag(page, start);
    await back.drop();
    await expectGreyed(page, "page");
    expect(await focusIn(page, "#railinput")).toBe(true);
    expect(await input.inputValue()).toBe("Keep this draft");
    expect(await page.locator(chips).count()).toBe(1);
    // This cached conversation has no live device. A retryable file and its
    // reason stay with the draft even after the next composer sync.
    await expect.poll(() => page.locator("#railhint").innerText()).toMatch(/draft.txt.*offline/i);
    expect(await page.locator(chips + ".failed").count()).toBe(1);
    expect(await page.locator(dropping).count()).toBe(0);
    const live = await startDrag(page, nav);
    await live.drop();
    expect(await page.locator(chips).count()).toBe(2);
    const pageNav = { x: size.width - 25, y: 20 };
    await (await startDrag(page, pageNav)).drop();
    await expectGreyed(page, "chat");
    expect(await page.locator(".notice-summary").allTextContents()).toContain("You can’t drop files here.");
    expect(await page.locator(chips).count()).toBe(2);
    expect(await hashOf(page)).toBe(before);
  });
}, 30_000);

it.each(cases)("finds a Files row under the page shade in $layoutMode / $theme", async (size) => {
  await onPage(size, async (page) => {
    await openChat(page, "Builder");
    await page.evaluate(() => {
      const tree = document.createElement("div");
      tree.style.cssText = "position:absolute;right:20px;top:40%;width:200px;z-index:10";
      tree.innerHTML = '<div class="frow" data-kind="dir" data-path="art"><span>Art</span></div>';
      document.querySelector("#view").append(tree);
      window.drops = [];
      window.__layoutModules.files.mountFilesUploadActions(tree, {
        roots: [{ id: "demo", label: "Demo" }], capabilities: { uploads: true },
        uploads: { enqueueDrop: async ({ parent, dataTransfer }) => window.drops.push([parent, dataTransfer.files[0].name]) },
      });
    });
    const row = page.locator('[data-path="art"]');
    const point = await center(row);
    const drag = await startDrag(page, point);
    expect(await row.getAttribute("data-upload-hint")).toContain("art");
    await page.keyboard.press("Escape");
    expect(await row.evaluate(el => Boolean(el.closest("[inert]")))).toBe(true);
    await drag.cancel();
    await expectGreyed(page, "page");
    expect(await row.getAttribute("data-upload-hint")).toBeNull();
    expect(await page.evaluate(() => window.drops)).toEqual([]);
    await (await startDrag(page, point)).drop();
    await expectGreyed(page, "chat");
    expect(await page.evaluate(() => window.drops)).toEqual([["art", "draft.txt"]]);
    expect(await page.locator(chips).count()).toBe(0);
    expect(await page.locator(".notice-summary").count()).toBe(0);
  });
}, 30_000);

async function cacheTask(page) {
  await page.evaluate(async () => {
    const { tracker, cache } = window.__layoutModules;
    const { value } = await cache.readCached({ deviceId: "dev", kind: "tracker-tasks", entityId: "build" });
    for (const id of ["spare", "fix-login"]) {
      const task = { ...value.tasks.find(row => row.id === id), project_id: "build" };
      await tracker.writeTaskRecord("dev", "build", id, { task, timeline: [] });
    }
  });
}

it.each(cases)("distinguishes a discussion from a page comment in $layoutMode / $theme", async (size) => {
  await onPage({ ...size, hash: "#/device/dev/project/build/tasks/spare" }, async (page) => {
    await cacheTask(page);
    await page.locator("#task-comment").fill("Page draft");
    await openChat(page, "Editor");
    const box = await page.locator("#task-comment").boundingBox();
    const comment = { x: box.x + box.width - 8, y: box.y + box.height / 2 };
    const drag = await startDrag(page, comment);
    expect(await page.locator("#view .composer.is-dropping").count()).toBe(1);
    await drag.drop();
    expect(await page.locator("#view .composer-chip[data-index]").count()).toBe(1);
    expect(await page.locator("#task-comment").inputValue()).toBe("Page draft");
    expect(await page.locator(chips).count()).toBe(0);
    await page.evaluate(() => { location.hash = "#/device/dev/project/site"; });
    await settled(page);
    await openTask(page, "fix-login");
    const reply = "#task-chat [data-task-composer] textarea";
    await page.locator(reply).fill("Task draft");
    await note(pageShade(page)).click();
    await settled(page);
    await (await startDrag(page, await center(page.locator(NAV.task)))).drop();
    await expectGreyed(page, "page");
    expect(await focusIn(page, reply)).toBe(true);
    expect(await page.locator(reply).inputValue()).toBe("Task draft");
    expect(await page.locator("#task-chat .composer-chip[data-index]").count()).toBe(1);
  });
}, 30_000);

it.each(cases)("explains refused files and preserves the draft in $layoutMode / $theme", async (size) => {
  await onPage(size, async (page) => {
    await openChat(page, "Builder");
    const field = page.locator("#railinput");
    await field.fill("Keep me");
    const nav = await center(page.locator(NAV.agent));
    const drop = async (name) => (await startDrag(page, nav, name)).drop();
    await drop("large.bin");
    expect(await page.locator("#railhint").innerText()).toContain("1 GiB");
    await field.evaluate(el => { el.readOnly = true; });
    await drop();
    expect(await page.locator("#railhint").innerText()).toMatch(/read.only/i);
    await field.evaluate(el => { el.readOnly = false; });
    // Mount a paused task composer under the page shade. A new file must
    // never fall through to the open chat or replace the page draft.
    await page.evaluate(() => {
      const { composer } = window.__layoutModules;
      const form = document.createElement("form");
      form.style.cssText = "position:absolute;top:50%;right:16px;width:260px;z-index:10";
      form.innerHTML = composer.composerHtml({ inputId: "paused", sendId: "post", attachable: true });
      document.querySelector("#view").append(form);
      composer.mountComposerAttachments(form, {
        ids: { input: "paused" }, accepting: () => false,
        onError: (message) => { document.querySelector("#paused").placeholder = message; },
      });
    });
    await (await startDrag(page, await center(page.locator("#paused")))).drop();
    expect(await page.locator("#paused").getAttribute("placeholder")).toMatch(/temporarily/i);
    expect(await page.locator("#view .composer-chip").count()).toBe(0);
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const address = { deviceId: "dev", entityId: "", kind: "projects" };
      const { value } = await cache.readCached(address);
      await cache.writeCached(address, value.map(p => p.id === "build" ? { ...p, archived_at: new Date().toISOString() } : p));
    });
    await expect.poll(() => field.isDisabled()).toBe(true);
    await drop();
    await expectGreyed(page, "page");
    expect(await page.locator(".notice-summary").allTextContents()).toContainEqual(expect.stringMatching(/archived/i));
    expect(await page.locator(chips).count()).toBe(0);
    expect(await field.inputValue()).toBe("Keep me");
  });
}, 30_000);

it("resolves the current sides through a cache repaint, navigation and a chat change", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    await note(pageShade(page)).click();
    await settled(page);
    const drag = await startDrag(page, await center(note(chatShade(page))));
    await page.evaluate(async () => {
      const cache = window.__layoutModules.cache;
      const address = { deviceId: "dev", entityId: "payments-run", kind: "thread", sub: "builder" };
      const { value } = await cache.readCached(address);
      value.items.push({ type: "message", data: { sequence: 2, role: "agent", body: "New from cache" } });
      await cache.writeCached(address, value);
    });
    await page.getByText("New from cache").first().waitFor();
    await drag.cancel();
    await page.mouse.move(420, 400);
    await expectGreyed(page, "chat");
    expect(await page.locator("#railinput").evaluate(el => Boolean(el.closest("[inert]")))).toBe(true);
    const point = await center(page.locator(NAV.agent));
    const moving = await startDrag(page, point);
    await page.evaluate(() => { location.hash = "#/device/dev/project/build/workspace/payments/changes"; });
    await settled(page);
    await expectGreyed(page, null);
    await openChat(page, "Writer");
    await moving.over(point);
    await moving.drop(point);
    await expectGreyed(page, "page");
    expect(await page.locator(chips).count()).toBe(1);
    expect(await focusIn(page, "#railinput")).toBe(true);
    await openChat(page, "Builder");
    expect(await page.locator(chips).count()).toBe(0);
    await expectGreyed(page, null);
  });
}, 30_000);

it("catches a file as the chat shade fades, without activating the button below it", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    const point = await center(page.locator(NAV.agent));
    const before = await hashOf(page);
    await page.evaluate(() => {
      const repository = window.__layoutModules.contexts.contextFor("dev").chatRepository;
      const upstream = repository.currentCall();
      window.uploaded = [];
      repository.retarget(async (method, params) => {
        if (method !== "thread.attach") return upstream(method, params);
        const body = atob(params.content_b64);
        window.uploaded.push([params.filename, body]);
        return { path: "uploads/draft.txt", name: params.filename, size: body.length, mime: "text/plain" };
      });
    });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await note(pageShade(page)).click();
    await (await startDrag(page, point)).drop();
    await settled(page);
    await expectGreyed(page, "page");
    expect(await hashOf(page)).toBe(before);
    expect(await page.evaluate(() => window.uploaded)).toEqual([["draft.txt", "A sample"]]);
    expect(await page.locator(chips + ".ready").count()).toBe(1);
    expect(await focusIn(page, "#railinput")).toBe(true);
  });
}, 30_000);

it("keeps an embedded preview from swallowing the page drop or opening the file", async () => {
  await onPage(LAPTOP, async (page) => {
    await openChat(page, "Builder");
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.id = "preview";
      frame.srcdoc = "<p>Sample preview</p>";
      frame.style.cssText = "position:absolute;right:40px;top:40%;z-index:10";
      document.querySelector("#view").append(frame);
    });
    const point = await center(page.locator("#preview"));
    const drag = await startDrag(page, point);
    await drag.over(point);
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).tagName, point)).not.toBe("IFRAME");
    await drag.drop();
    await expectGreyed(page, "chat");
    expect(await page.frameLocator("#preview").locator("p").innerText()).toBe("Sample preview");
    expect(await page.locator(".notice-summary").allTextContents()).toContain("You can’t drop files here.");

    // The preview is now live. Cross straight from the greyed chat to it.
    const back = await startDrag(page, await center(note(chatShade(page))));
    await back.over(point);
    await back.drop(point);
    expect(await page.locator(".notice-summary").count()).toBe(2);
    expect(await page.frameLocator("#preview").locator("p").innerText()).toBe("Sample preview");
  });
}, 30_000);
