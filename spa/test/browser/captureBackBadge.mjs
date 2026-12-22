// Pictures of the chat's Back badge (#303): the page at 0, 5 and 99, and the
// change in both directions as a strip of held frames.
//   node test/browser/captureBackBadge.mjs [directory]
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { inboxChatRow, mountSidePanel, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const directory = process.argv[2] || "/tmp/build-back-badge-303";
const modules = { attention: "src/core/inboxAttention.js" };
const BACK = "#conversation-host #rail-panel [data-chat-back]";
const FRAMES = [0, 40, 80, 120, 160, 200, 280];
await mkdir(directory, { recursive: true });

const publish = (page, count, at) => page.evaluate(({ selector, count, at }) => {
  window.__layoutModules.attention.publishUnreadConversations(count);
  for (const effect of document.querySelector(selector).getAnimations({ subtree: true })) {
    if (at === undefined) effect.finish();
    else { effect.pause(); effect.currentTime = at; }
  }
}, { selector: BACK, count, at });

/** One frame per time, each a change made afresh from the settled other end. */
async function strip(page, from, to) {
  const { x, y, height } = await page.locator(BACK).boundingBox();
  const shots = [];
  for (const at of FRAMES) {
    await publish(page, from);
    await publish(page, to, at);
    const png = await page.screenshot({ clip: { x: Math.max(0, x - 6), y: y - 4, width: 90, height: height + 8 } });
    shots.push(`<figure><img src="data:image/png;base64,${png.toString("base64")}" width="270"><figcaption>${from} to ${to}, ${at} ms</figcaption></figure>`);
    await publish(page, to);
  }
  return `<div>${shots.join("")}</div>`;
}

async function capture(session, name, size, theme) {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath, { preferred: "one", modules });
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
    await (await inboxChatRow(page)).click();
    await page.locator(`${BACK} .back-badge`).waitFor({ state: "visible" });
    await page.evaluate(() => Promise.all(document.getAnimations().map((effect) => effect.finished.catch(() => {}))));
    for (const count of [0, 5, 100]) {
      await publish(page, count);
      await page.screenshot({ path: join(directory, `${name}-${theme}-${count}.png`) });
    }
    const strips = [await strip(page, 0, 5), await strip(page, 12, 0)];
    const sheet = await page.context().newPage();
    await sheet.setViewportSize({ width: 2000, height: 340 });
    await sheet.setContent(`<style>body{margin:12px;font:14px sans-serif}div{display:flex;gap:8px}figure{margin:0 0 12px}</style>${strips.join("")}`);
    await sheet.screenshot({ path: join(directory, `${name}-${theme}-frames.png`) });
  }, { ...size, deviceScaleFactor: 3 });
}

const session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups(modules) });
try {
  await Promise.all([["desktop", { width: 1180, height: 840 }], ["phone", { width: 390, height: 844 }]]
    .flatMap(([name, size]) => ["light", "dark"].map((theme) => capture(session, name, size, theme))));
} finally {
  await session.close();
}
