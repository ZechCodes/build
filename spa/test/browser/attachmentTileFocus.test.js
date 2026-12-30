import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mountComposer } from "./composerSurfaceHarness.mjs";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const session = await useLayoutSession([deviceShim]);
const clips = Array.from({ length: 10 }, (_, index) => ({
  path: `/store/recording-${index + 1}.mp4`,
  name: `recording-${index + 1}.mp4`,
  mime: "video/mp4",
  size: 15_000_000,
}));
const body = "The recordings show the desktop and phone layouts.";

async function mountChat(page, basePath) {
  await mountLayout(page, '<main id="conversation"></main>', {
    basePath, styles: "#conversation{width:100%;max-width:760px;margin-inline:auto}",
  });
  await loadBrowserModules(page, { thread: "src/core/thread.js" }, basePath);
  await page.evaluate(({ clips, body }) => {
    const { thread } = window.__layoutModules;
    const threadState = thread.createThreadState({ ownerId: "focus-conversation" });
    document.querySelector("#conversation").innerHTML = thread.threadHtml({
      items: [{ type: "message", data: { id: "agent-1", sequence: 1, role: "agent", body, attachments: clips } }],
    }, { threadState });
    thread.wireThreadAttachments(document.querySelector("#conversation"), () => new Promise(() => {}), threadState);
  }, { clips, body });
}

async function mountTask(page, basePath) {
  await mountComposer(page, basePath, "task comment", [{
    type: "comment", id: "focus-comment", task_id: "task-1", author: { kind: "user" }, body,
    created_at: "2026-09-23T21:40:00Z", attachments: clips,
  }], { body, attachments: clips });
}

async function stageFiles(page) {
  const picking = page.waitForEvent("filechooser");
  await page.locator(".composer-attach .caret").click();
  await page.locator('.composer-attach [data-action="files"]').click();
  await (await picking).setFiles(clips.map(({ name }) => ({
    name: name.replace(".mp4", ".txt"), mimeType: "text/plain", buffer: Buffer.from("draft attachment"),
  })));
  await page.locator(".composer-chip.ready").nth(clips.length - 1).waitFor();
}

function tileGeometry(tiles) {
  return tiles.map((tile) => {
    const row = tile.closest(".thread-attachments, .composer-previews");
    const bounds = row.getBoundingClientRect();
    const box = tile.getBoundingClientRect();
    return {
      tile: box.toJSON(), row: bounds.toJSON(),
      position: [box.left - bounds.left + row.scrollLeft, box.top - bounds.top, box.width, box.height],
    };
  });
}

async function ringEdges(page, shot, tile) {
  return page.evaluate(async ({ png, tile }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent");
    ctx.fillRect(0, 0, 1, 1);
    const expected = ctx.getImageData(0, 0, 1, 1).data;
    const centerX = (tile.left + tile.right) / 2;
    const centerY = (tile.top + tile.bottom) / 2;
    const samples = [
      [centerX, tile.top + 1], [tile.right - 1, centerY],
      [centerX, tile.bottom - 1], [tile.left + 1, centerY],
    ];
    // The compositor blends outlines on the floating, subpixel-positioned composer.
    return samples.map(([x, y]) => {
      const [red, green, blue] = ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
      return Math.hypot(red - expected[0], green - expected[1], blue - expected[2]);
    });
  }, { png: shot.toString("base64"), tile });
}

async function inspectRing(page, { tile, row }, filename) {
  const shot = await page.screenshot({ animations: "disabled" });
  const directory = process.env.BUILD_LAYOUT_SCREENSHOTS;
  if (directory) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `846-ring-${filename}.png`), shot);
  }
  expect(tile.left, `left edge of ${filename}`).toBeGreaterThanOrEqual(row.left - 0.5);
  expect(tile.right, `right edge of ${filename}`).toBeLessThanOrEqual(row.right + 0.5);
  for (const distance of await ringEdges(page, shot, tile)) {
    expect(distance, `focus paint on all four sides of ${filename}`).toBeLessThan(110);
  }
}

async function checkRow(page, row, name, text) {
  const tiles = row.locator("button");
  await tiles.last().waitFor();
  const starts = await tiles.evaluateAll(tileGeometry);
  if (text) {
    const first = await tiles.first().boundingBox();
    const line = await text.boundingBox();
    expect(first.x, "first tile lines up with the text").toBeCloseTo(line.x);
    expect(await row.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  }
  await page.keyboard.press("Tab");
  await tiles.first().focus();
  for (let index = 0; index < starts.length; index++) {
    const tile = tiles.nth(index);
    expect(await tile.evaluate((node) => node === document.activeElement && node.matches(":focus-visible"))).toBe(true);
    const focused = (await tiles.evaluateAll(tileGeometry))[index];
    expect(focused.position).toEqual(starts[index].position);
    if ([0, Math.floor(starts.length / 2), starts.length - 1].includes(index))
      await inspectRing(page, focused, `${name}-${index}`);
    await page.keyboard.press("Tab");
  }
}

const screens = [
  { width: 1440, height: 900 },
  { width: 390, height: 844, hasTouch: true },
  { width: 320, height: 720, hasTouch: true },
];
const cases = screens.flatMap((screen) => ["dark", "light"].map((theme) => ({ ...screen, theme })));

it.each(cases)("shows the complete keyboard focus ring in chat at $width ($theme)", async ({ theme, ...viewport }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountChat(page, basePath);
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    await checkRow(page, page.locator(".thread-attachments"), `chat-${viewport.width}-${theme}`, page.locator(".thread-body p"));
  }, viewport);
}, 20_000);

it.each(cases)("shows complete keyboard focus rings in the task and composer at $width ($theme)", async ({ theme, ...viewport }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTask(page, basePath);
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    const suffix = `${viewport.width}-${theme}`;
    await checkRow(page, page.locator(".task-page-attachments"), `task-body-${suffix}`, page.locator(".task-page-body"));
    await checkRow(page, page.locator(".task-comment-attachments:visible"), `task-comment-${suffix}`, page.locator(".task-comment-body p"));
    await stageFiles(page);
    await checkRow(page, page.locator(".composer-previews"), `composer-${suffix}`);
  }, viewport);
}, 25_000);
