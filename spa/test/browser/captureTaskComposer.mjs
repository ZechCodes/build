// Capture a task's reply box (#261) on the production task conversation, at
// phone and desktop widths, and fail when anything in it is wider than its
// panel.
// Run from spa/: node test/browser/captureTaskComposer.mjs <directory>
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { settled } from "./chatMenuSeed.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountTaskReply, taskReplyModules } from "./taskReplyFixture.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Name the directory the captures go to");
await mkdir(directory, { recursive: true });

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPhfDwAEhgGAm4h2WQAAAABJRU5ErkJggg==", "base64");
const FILES = [["whole page.png", "image/png"], ["trace.json", "application/json"], ["a report with a very long name.pdf", "application/pdf"],
  ["notes.md", "text/markdown"], ["build.zip", "application/zip"], ["composer.js", "text/javascript"], ["counts.csv", "text/csv"], ["log.txt", "text/plain"]]
  .map(([name, mimeType]) => ({ name, mimeType, buffer: PIXEL }));

const measure = (page) => page.evaluate(() => {
  const form = document.querySelector("[data-task-composer]");
  const edge = document.querySelector("#task-chat").getBoundingClientRect();
  const spilling = [...form.querySelectorAll("*")]
    .filter((item) => item.getClientRects().length && !item.closest(".visually-hidden, .composer-previews, svg"))
    .filter((item) => { const { left, right } = item.getBoundingClientRect(); return right > edge.right + 1 || left < edge.left - 1; })
    .map((item) => item.className || item.tagName);
  const { x, y, width, height } = form.querySelector(".composer").getBoundingClientRect();
  return { composer: [x, y, width, height].map(Math.round), spilling, sideways: document.documentElement.scrollWidth > innerWidth };
});

const session = await openLayoutSession({ moduleGroups: [Object.values(taskReplyModules)] });
const failures = [];
try {
  await Promise.all([[320, 640], [360, 740], [390, 844], [430, 932], [720, 850]].map(([width, height]) =>
    session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(8000);
      const say = async (state) => {
        await settled(page);
        const read = await measure(page);
        console.log(width, state, JSON.stringify(read));
        if (read.spilling.length || read.sideways) failures.push(`${width} ${state}: ${read.spilling.join(", ") || "scrolls sideways"}`);
        await page.screenshot({ path: join(directory, `task-${width}-${state}.png`) });
      };
      await page.addInitScript(useToneForMicrophone);
      await page.evaluate(useToneForMicrophone);
      await mountTaskReply(page, basePath, { theme: width === 360 ? "light" : "dark" });
      await say("rest");
      await page.locator("[data-task-composer] input[type=file]").setInputFiles(FILES);
      await page.locator("[data-task-composer] textarea:visible").first().click();
      await page.keyboard.type("A reply long enough to wrap on a phone, with several files above it.");
      await say("writing");
      await page.locator("[data-task-composer] .composer-mic").click();
      await page.waitForTimeout(1200);
      await say("recording");
      await page.locator("[data-task-composer] [data-voice=stop]").click();
      await page.waitForSelector("[data-task-composer] [data-voice=play]");
      await say("review");
    }, { width, height })));
} finally {
  await session.close();
}
if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; }
