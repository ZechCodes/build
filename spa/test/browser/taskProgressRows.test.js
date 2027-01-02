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
  const clip = box(".task-progress-fit");
  const drawn = [...row.querySelectorAll(".task-progress-dash")].map((dash) => dash.getBoundingClientRect()).filter((dash) => dash.top < clip.bottom);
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

/** What each mark in view reads: generated content, so only the snapshot has it,
 *  with the plus and the counter as two texts. A mark with no room has no width. */
async function overflowMarks(page) {
  const client = await page.context().newCDPSession(page);
  const { documents, strings } = await client.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
  await client.detach();
  const texts = documents[0].layout.text.map((index) => strings[index]);
  const marks = texts.flatMap((text, index) => text === "+" ? [`+${texts[index + 1]}`] : []);
  const shown = await page.locator(".task-progress-overflow").evaluateAll((all) => all.map((mark) => mark.getBoundingClientRect().width > 0));
  expect(marks).toHaveLength(shown.length);
  return marks.filter((_mark, index) => shown[index]);
}

/** The sub-task row's lines: what each draws, and where. */
const lineBoxes = (page) => page.locator('[data-progress-kind="subtasks"] .task-progress-line').evaluateAll((lines) => lines.map((line) => {
  const clip = line.querySelector(".task-progress-fit").getBoundingClientRect();
  const dashes = [...line.querySelectorAll(".task-progress-dash")].filter((dash) => dash.getBoundingClientRect().top < clip.bottom);
  const row = line.closest(".task-progress");
  const middle = (element) => { const box = element.getBoundingClientRect(); return box.top + box.height / 2; };
  return {
    states: [...new Set(dashes.map((dash) => dash.dataset.progressState))], drawn: dashes.length,
    total: Number(line.style.getPropertyValue("--line-total")), middle: middle(dashes[0]),
    level: ["icon", "count", "label"].map((part) => Math.abs(middle(row.querySelector(`.task-progress-${part}`)) - middle(dashes[0]))),
    marked: line.querySelector(".task-progress-overflow").getBoundingClientRect().width > 0,
    right: Math.max(...dashes.map((dash) => dash.getBoundingClientRect().right)), room: line.closest("[role=progressbar]").getBoundingClientRect().right,
  };
}));
const linesDown = (lines) => new Set(lines.map((line) => Math.round(line.middle))).size;

// Its 21 sub-tasks are one line from 390px. At 320px they take one a status.
describe.each([[320, 3], [390, 1], [1280, 1]])("on the dashboard at %ipx", (width, subtaskLines) => {
  it("lines the three rows up, with whole labels and a line each where all fits", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountProgress(page, basePath, { tasks: [progressTask(1, "Mixed rows", MIXED)] });
      const rows = await rowBoxes(page);
      expect(rows).toHaveLength(3);
      for (const key of ["icon", "count", "dashes", "labelEnd"]) expect(columnsOf(rows, key).size, key).toBe(1);
      expect(linesDown(await lineBoxes(page))).toBe(subtaskLines);
      for (const [index, row] of rows.entries()) {
        expect(row).toMatchObject({ labelWhole: true, lines: 1 });
        expect(row.narrowest).toBeGreaterThanOrEqual(4);
        expect(row.last).toBeLessThanOrEqual(row.room + 0.5);
        expect(row.height).toBeLessThan(index === 1 ? 20 * subtaskLines : 20);
      }
    }, { width, height: 800 });
  });
});

it("draws every dash that fits and counts the rest, at any width", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const totals = [5, 15, 49, 50, 63, 999];
    await mountProgress(page, basePath, {
      tasks: totals.map((total) => progressTask(total, `${total} tasks`, { dependents: progressOf({ done: 1, open: total - 1 }) })) });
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

describe("sub-tasks that do not fit one line", () => {
  const LONG = progressOf({ in_progress: 2, done: 58 });
  const mount = (page, basePath, subtasks) => mountProgress(page, basePath, { tasks: [progressTask(1, "Long", { ...MIXED, subtasks })] });
  const marksOf = (lines) => lines.filter((line) => line.marked).map((line) => `+${line.total - line.drawn}`);

  it.each([
    ["58 of 60", LONG, ["done", "under-way"]],
    ["all three statuses", progressOf({ done: 30, in_progress: 10, in_review: 5, open: 35 }), ["done", "under-way", "not-started"]],
    ["only waiting", progressOf({ open: 70 }), ["not-started"]],
    ["over 50 in two statuses", progressOf({ in_progress: 50, open: 60, done: 120 }), ["done", "under-way", "unknown"]],
  ])("give %s a line each, level with the row and counted exactly", async (_case, subtasks, expected) => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, subtasks);
      const lines = await lineBoxes(page);
      expect(lines.map((line) => line.states[0])).toEqual(expected);
      expect(linesDown(lines)).toBe(expected.length);
      for (const distance of lines[0].level) expect(distance).toBeLessThanOrEqual(1);
      for (const line of lines) {
        expect(line.marked).toBe(line.drawn < line.total);
        expect(line.right).toBeLessThanOrEqual(line.room + 0.5);
      }
      expect(await overflowMarks(page)).toEqual(marksOf(lines));
      const others = await page.locator('.task-progress:not([data-progress-kind="subtasks"])').evaluateAll((rows) => rows.map((row) => row.clientHeight));
      for (const height of others) expect(height).toBeLessThan(20);
    }, { width: 390, height: 800 });
  });

  it("become one line at exactly the width that holds every dash", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, LONG);
      const whole = 60 * 6 - 2;
      const at = async (width) => {
        await page.locator('[data-progress-kind="subtasks"] [role=progressbar]').evaluate((bar, px) => { bar.style.width = `${px}px`; }, width);
        return lineBoxes(page);
      };
      for (const width of [whole, whole + 0.5, whole + 200]) {
        const lines = await at(width);
        expect(linesDown(lines), `${width}px`).toBe(1);
        expect(lines.map((line) => [line.drawn, line.marked]), `${width}px`).toEqual([[58, false], [2, false]]);
      }
      for (const width of [whole - 0.05, whole - 1, 346, 345]) expect(linesDown(await at(width)), `${width}px`).toBe(2);
      // 58 dashes fit from 346px. One pixel less leaves room for the mark and 52.
      expect((await at(346)).map((line) => [line.drawn, line.marked])).toEqual([[58, false], [2, false]]);
      expect((await at(345)).map((line) => [line.drawn, line.marked])).toEqual([[52, true], [2, false]]);
      expect(await overflowMarks(page)).toEqual(["+6"]);
    }, { width: 1280, height: 800 });
  });

  it("count exactly at every width", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, progressOf({ done: 90, in_progress: 20, open: 30 }));
      for (let width = 100; width < 620; width += 7.3) {
        await page.locator('[data-progress-kind="subtasks"] [role=progressbar]').evaluate((bar, px) => { bar.style.width = `${px}px`; }, width);
        const lines = await lineBoxes(page);
        const where = `${width}px`;
        for (const line of lines) expect(line.marked, where).toBe(line.drawn < line.total);
        expect(await overflowMarks(page), where).toEqual(marksOf(lines));
      }
    }, { width: 1280, height: 800 });
  });
});

it("pulses every dash in step, those drawn later included", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const drawnWhole = { ...MIXED, subtasks: progressOf({ done: 2, in_progress: 2, in_review: 1 }) };
    const first = progressTask(1, "First", drawnWhole);
    await mountProgress(page, basePath, { tasks: [first] });
    await page.waitForTimeout(400);
    await page.evaluate((tasks) => window.__writeTasks(tasks), [first, progressTask(2, "Later", drawnWhole)]);
    await page.locator('.task-dashboard-row[data-task="t-2"] .task-progress').first().waitFor();
    const starts = () => page.locator('[data-progress-state="under-way"]').evaluateAll((dashes) =>
      dashes.flatMap((dash) => dash.getAnimations().map((animation) => [animation.startTime, animation.effect.getTiming().duration])));
    await expect.poll(starts).toEqual(Array(10).fill([0, 1500]));
  }, { width: 1280, height: 800 });
});

it("opens the task from a tap on a Dashboard row's progress", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountProgress(page, basePath, { tasks: [progressTask(1, "Mixed rows", MIXED)] });
    const href = await page.locator(".task-progress-label").first().evaluate((label) => label.closest("a").getAttribute("href"));
    expect(href).toContain("t-1");
  }, { width: 390, height: 800 });
});
