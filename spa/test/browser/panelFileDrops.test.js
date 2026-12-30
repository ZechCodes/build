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
    await drag.cancel();
    await expectGreyed(page, "chat");
    expect(await button.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await input.inputValue()).toBe("Keep this draft");
    expect(await page.locator(chips).count()).toBe(0);
    const back = await startDrag(page, start);
    await back.drop();
    await expectGreyed(page, "page");
    expect(await focusIn(page, "#railinput")).toBe(true);
    expect(await input.inputValue()).toBe("Keep this draft");
    expect(await page.locator(chips).count()).toBe(1);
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
    const task = value.tasks.find(row => row.id === "spare");
    await tracker.writeTaskRecord("dev", "build", "spare", { task, timeline: [] });
  });
}

it("keeps a task discussion draft separate from the page comment under the pointer", async () => {
  await onPage({ ...LAPTOP, hash: "#/device/dev/project/build/tasks/spare" }, async (page) => {
    await cacheTask(page);
    await page.locator("#task-comment").fill("Page draft");
    await openChat(page, "Editor");
    const comment = await center(page.locator("#task-comment"));
    const drag = await startDrag(page, comment);
    expect(await page.locator("#view .composer.is-dropping").count()).toBe(1);
    await drag.drop();
    expect(await page.locator("#view .composer-chip[data-index]").count()).toBe(1);
    expect(await page.locator("#task-comment").inputValue()).toBe("Page draft");
    expect(await page.locator(chips).count()).toBe(0);
    await page.evaluate(() => { location.hash = "#/device/dev/project/site"; });
    await settled(page);
    await openTask(page, "spare");
    const reply = "#task-chat [data-task-composer] textarea";
    await page.locator(reply).fill("Task draft");
    await note(pageShade(page)).click();
    await settled(page);
    await (await startDrag(page, await center(page.locator(NAV.task)))).drop();
    await expectGreyed(page, "page");
    expect(await focusIn(page, reply)).toBe(true);
    expect(await page.locator(reply).inputValue()).toBe("Task draft");
    expect(await page.locator("#task-chat .composer-chip[data-index]").count()).toBeGreaterThan(0);
  });
}, 30_000);

it("explains refused files without replacing the draft or leaving the page", async () => {
  await onPage(LAPTOP, async (page) => {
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
    await page.evaluate(async () => {
      const { cache } = window.__layoutModules;
      const address = { deviceId: "dev", entityId: "", kind: "projects" };
      const { value } = await cache.readCached(address);
      await cache.writeCached(address, value.map(p => p.id === "build" ? { ...p, archived_at: new Date().toISOString() } : p));
    });
    await expect.poll(() => field.isDisabled()).toBe(true);
    await note(pageShade(page)).click();
    await settled(page);
    await drop();
    await expectGreyed(page, "page");
    expect(await page.locator(".notice-summary").allTextContents()).toContainEqual(expect.stringMatching(/archived/i));
    expect(await page.locator(chips).count()).toBe(0);
    expect(await field.inputValue()).toBe("Keep me");
  });
}, 30_000);
