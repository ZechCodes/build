import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { MIXED, mountProgress, progressOf, progressTask } from "./taskProgressSeed.mjs";

// The rows of a task's progress (#577) in Chromium, painted from the cache: the
// columns line up, the label stays whole, and what does not fit is counted.

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [deviceShim] }); });
afterAll(() => session?.close());

const rowBoxes = (page) => page.locator(".task-progress").evaluateAll((rows) => rows.map((row) => {
  const box = (name) => row.querySelector(name).getBoundingClientRect();
  const label = row.querySelector(".task-progress-label");
  const drawn = [...row.querySelectorAll(".task-progress-dash")].map((dash) => dash.getBoundingClientRect()).filter((dash) => dash.width);
  const overflow = box(".task-progress-overflow");
  const room = box(".task-progress-dashes");
  return {
    height: row.getBoundingClientRect().height,
    icon: box(".task-progress-icon").left, count: box(".task-progress-count").left,
    dashes: room.left, labelEnd: label.getBoundingClientRect().right,
    labelWhole: label.scrollWidth <= label.clientWidth + 1 && label.getBoundingClientRect().right <= innerWidth,
    drawn: drawn.length, narrowest: Math.min(...drawn.map((dash) => dash.width)),
    lines: new Set(drawn.map((dash) => dash.top)).size,
    last: Math.max(drawn.at(-1).right, overflow.right), room: room.right, marked: overflow.width > 0,
  };
}));

const columnsOf = (rows, key) => new Set(rows.map((row) => Math.round(row[key] * 10)));

/** What each row's mark reads: generated content, so only the snapshot has it,
 *  with the plus and the counter as two texts. */
async function overflowMarks(page) {
  const client = await page.context().newCDPSession(page);
  const { documents, strings } = await client.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
  await client.detach();
  const texts = documents[0].layout.text.map((index) => strings[index]);
  return texts.flatMap((text, index) => text === "+" ? [`+${texts[index + 1]}`] : []);
}

describe.each([["board", 320], ["board", 390], ["board", 1280], ["dashboard", 320], ["dashboard", 1280]])("on a %s at %ipx", (view, width) => {
  it("lines the three rows up, on one line each with whole labels", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountProgress(page, basePath, { view, tasks: [progressTask(1, "Mixed rows", MIXED)] });
      const rows = await rowBoxes(page);
      expect(rows).toHaveLength(3);
      for (const key of ["icon", "count", "dashes", "labelEnd"]) expect(columnsOf(rows, key).size, key).toBe(1);
      for (const row of rows) {
        expect(row).toMatchObject({ labelWhole: true, lines: 1 });
        expect(row.narrowest).toBeGreaterThanOrEqual(4);
        expect(row.last).toBeLessThanOrEqual(row.room + 0.5);
        expect(row.height).toBeLessThan(20);
      }
    }, { width, height: 800 });
  });
});

it("draws every dash that fits and counts the rest, at any width", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const totals = [5, 15, 49, 50, 63, 999];
    await mountProgress(page, basePath, { view: "dashboard",
      tasks: totals.map((total) => progressTask(total, `${total} tasks`, { subtasks: progressOf({ done: 1, open: total - 1 }) })) });
    const totalsDrawn = await page.locator(".task-progress-count").evaluateAll((counts) => counts.map((one) => Number(one.textContent.split("/")[1])));
    expect([...totalsDrawn].sort((a, b) => a - b)).toEqual(totals);
    const everShort = new Set();
    for (const width of [...Array.from({ length: 24 }, (_value, step) => 260 + step * 13), 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const rows = await rowBoxes(page);
      const left = rows.map((row, index) => totalsDrawn[index] - row.drawn);
      expect(await overflowMarks(page), `${width}px`).toEqual(left.filter(Boolean).map((number) => `+${number}`));
      rows.forEach((row, index) => {
        const where = `${totalsDrawn[index]} at ${width}px`;
        expect(row.marked, where).toBe(left[index] > 0);
        expect(row.labelWhole, where).toBe(true);
        expect(row.narrowest, where).toBeGreaterThanOrEqual(4);
        expect(row.last, where).toBeLessThanOrEqual(row.room + 0.5);
        if (left[index]) everShort.add(totalsDrawn[index]);
      });
    }
    expect([...everShort].sort((a, b) => a - b)).toEqual([15, 49, 50, 63, 999]);
    expect((await rowBoxes(page)).map((row) => row.drawn)).toEqual(totalsDrawn.map((total) => Math.min(total, 50)));
  }, { width: 1280, height: 900 });
}, 60_000);

it("pulses every dash in step, those drawn later included", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const drawnWhole = { ...MIXED, subtasks: progressOf({ done: 2, in_progress: 2, in_review: 1 }) };
    const first = progressTask(1, "First", drawnWhole);
    await mountProgress(page, basePath, { tasks: [first] });
    await page.waitForTimeout(400);
    await page.evaluate((tasks) => window.__writeTasks(tasks), [first, progressTask(2, "Later", drawnWhole)]);
    await page.locator('.task-card[data-task="t-2"] .task-progress').first().waitFor();
    const starts = () => page.locator('[data-progress-state="under-way"]').evaluateAll((dashes) =>
      dashes.flatMap((dash) => dash.getAnimations().map((animation) => [animation.startTime, animation.effect.getTiming().duration])));
    await expect.poll(starts).toEqual(Array(10).fill([0, 1500]));
  }, { width: 1280, height: 800 });
});

it("opens the task from a tap on a Dashboard row's progress", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProgress(page, basePath, { view: "dashboard", tasks: [progressTask(1, "Mixed rows", MIXED)] });
    const href = await page.locator(".task-progress-label").first().evaluate((label) => label.closest("a").getAttribute("href"));
    expect(href).toContain("t-1");
  }, { width: 390, height: 800 });
});
