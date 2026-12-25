// Every row in a group of past actions is one line of one layout (#630):
// icon, text, outcome mark, time. This puts every kind in one group and
// measures them against each other.

import { expect, it } from "vitest";
import { pastActionItems } from "../fixtures/pastActionItems.js";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { thread: "src/core/thread.js", theme: "src/core/theme.js", index: "src/core/referenceIndex.js" };
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

const ROW = ".thread-activity-line";
const PHONE = { width: 390, height: 1240, hasTouch: true };
const DESKTOP = { width: 1180, height: 1240 };
const SIZES = [{ width: 320, height: 1240, hasTouch: true }, PHONE, DESKTOP];

function paint({ source, theme, open, items: chosen }) {
  const { thread: { threadHtml }, theme: { applyTheme }, index: { holdReferenceSources } } = window.__layoutModules;
  applyTheme(theme);
  // The tasks Build's notices name in their own words, as the tracker lists them.
  holdReferenceSources({ tasks: { "dev-1/proj-1": [1952, 1953, 38, 34].map((number) => ({ id: `task-${number}`, number, title: "Voice offer" })) } });
  const items = new Function(`return (${source})`)()(Date.now());
  document.querySelector(".rail-body").innerHTML = threadHtml({ id: "past-actions", items: chosen ? items.slice(...chosen) : items }, {
    place: { deviceId: "dev-1", projectId: "proj-1", projectName: "Build" },
    openRuns: { has: () => open }, runItemsOf: () => undefined,
  });
  for (const details of document.querySelectorAll("details:has(.thread-activity-children)")) details.open = open;
}

async function mountRows(page, basePath, options = {}) {
  await mountLayout(page, '<main class="rail-panel"><div class="rail-body"></div></main>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css");
      body { display:block; margin:0; ${options.css || ""} }
      .rail-panel { display:flex; flex-direction:column; width:min(100%, 620px); margin-inline:auto; }
      .thread-activity-group-list, .thread-activity-children { max-height:none !important; }`,
  });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(paint, { source: pastActionItems.toString(), theme: "dark", open: true, ...options });
}

/** Each row's parts, measured from its own list's edges, since a subagent's
 *  rows are indented under the call that made them. */
function measure(selector) {
  return [...document.querySelectorAll(selector)].map((line) => {
    const holder = line.closest(".thread-activity-children, .thread-activity-run-list");
    const list = holder.getBoundingClientRect();
    const start = list.left + parseFloat(getComputedStyle(holder).paddingLeft) * holder.currentCSSZoom;
    const box = (element) => element?.getBoundingClientRect();
    const [icon, text, time] = [".thread-event-icon", ".thread-activity-text", "time"].map((part) => line.querySelector(`:scope > ${part}`));
    const inner = text.firstElementChild || text;
    const style = getComputedStyle(inner);
    // A line with one place to go is a link whole; its number is a part of it.
    const numbers = [...line.querySelectorAll(".thread-task-number, .md-ref-number")].filter((number) => number.closest("a"));
    const round = (value) => Math.round(value * 10) / 10;
    return {
      says: text.textContent.replace(/\s+/g, " ").trim(),
      height: round(box(line).height),
      lines: Math.round(box(text).height / (parseFloat(getComputedStyle(text).lineHeight) * text.currentCSSZoom)),
      iconLeft: round(box(icon).left - start), iconWidth: round(box(icon).width),
      iconCentre: round((box(icon).top + box(icon).bottom) / 2 - box(line).top),
      drawn: Boolean(icon.querySelector("svg")), circle: getComputedStyle(icon).backgroundColor,
      textLeft: round(box(text).left - start),
      timeRight: time && round(list.right - box(time).right),
      timeText: time?.textContent, fullTime: time?.title,
      overlaps: Boolean(time) && box(text).right > box(time).left,
      look: [style.fontSize, style.fontFamily, style.color, style.opacity, style.fontWeight].join("|"),
      numbers: numbers.map((number) => [getComputedStyle(number).fontWeight, getComputedStyle(number).color].join("|")),
      unlinked: (text.textContent.match(/#\d+/g) || []).length - numbers.length,
      ellipsis: [text, ...text.querySelectorAll("*")].filter((part) => part.scrollWidth > part.clientWidth && getComputedStyle(part).display !== "inline")
        .every((part) => getComputedStyle(part).textOverflow === "ellipsis"),
    };
  });
}

const only = (rows, key) => [...new Set(rows.map((row) => row[key]))];

function expectOneLayout(rows) {
  expect(rows.filter((row) => row.lines !== 1).map((row) => row.says)).toEqual([]);
  for (const key of ["height", "iconLeft", "iconWidth", "iconCentre", "textLeft", "look"]) {
    expect([key, only(rows, key)]).toEqual([key, [rows[0][key]]]);
  }
  expect(rows.filter((row) => !row.drawn || row.circle !== "rgba(0, 0, 0, 0)").map((row) => row.says)).toEqual([]);
  expect(only(rows.filter((row) => row.timeText), "timeRight")).toEqual([0]);
  expect(rows.filter((row) => row.overlaps || !row.ellipsis).map((row) => row.says)).toEqual([]);
  const numbers = [...new Set(rows.flatMap((row) => row.numbers))];
  expect(numbers.length).toBeLessThan(2);
  expect(numbers.every((number) => number.startsWith("400|"))).toBe(true);
  expect(rows.filter((row) => row.unlinked).map((row) => row.says)).toEqual([]);
}

it.each(SIZES)("draws every kind of past action as one line of one layout at $width px", async (size) => {
  await withPage(async ({ page, basePath }) => {
    await mountRows(page, basePath);
    const rows = await page.evaluate(measure, ROW);
    expect(rows).toHaveLength(pastActionItems(0).length);
    expectOneLayout(rows);
    expect(rows.every((row) => /^(Now|\d+[mhd])$/.test(row.timeText) && /\d{4}/.test(row.fullTime))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // Rows are evenly spaced as well as evenly tall.
    const gaps = await page.evaluate(() => {
      const tops = [...document.querySelectorAll(".thread-activity-run-list > [data-sequence]")].slice(1).map((row) => row.getBoundingClientRect().top);
      return [...new Set(tops.slice(1).map((top, index) => Math.round((top - tops[index]) * 10) / 10))];
    });
    expect(gaps).toHaveLength(1);
  }, size);
}, 30_000);

it("stays one line each when the reader's text is twice the size", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountRows(page, basePath, { css: "zoom:2;" });
    expectOneLayout(await page.evaluate(measure, ROW));
  }, PHONE);
}, 30_000);

it("draws the rows under a closed group the same way", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountRows(page, basePath, { open: false });
    const rows = await page.evaluate(measure, `.thread-activity-run-list > * > ${ROW}, .thread-activity-run-list > * > details > ${ROW}`);
    expect(rows.length).toBeGreaterThan(1);
    expectOneLayout(rows);
  }, PHONE);
}, 30_000);

it("opens a cut-off notice onto its full original text, by keyboard", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountRows(page, basePath);
    const row = page.locator("details", { has: page.locator("summary", { hasText: "Voice offer fixer: The offer now survives" }) });
    await row.locator("summary").focus();
    expect(await row.locator("summary").evaluate((line) => getComputedStyle(line).outlineStyle)).toBe("solid");
    await page.keyboard.press("Enter");
    const body = row.locator(".thread-notice-body");
    await body.waitFor({ state: "visible" });
    expect(await body.innerText()).toContain("where the user has turned messages off, so this comes to you as its owner:");
    expect(await body.innerText()).toContain("Nobody needs a reply.");
  }, PHONE);
}, 30_000);

for (const [name, size] of [["phone", PHONE], ["desktop", DESKTOP]]) {
  it.runIf(process.env.BUILD_LAYOUT_SCREENSHOTS).each(["light", "dark"])(`pictures every row on a ${name} in %s`, async (theme) => {
    await withPage(async ({ page, basePath }) => {
      await mountRows(page, basePath, { theme });
      await captureLayout(page, `past-actions-${name}-${theme}.png`);
    }, size);
  }, 30_000);
}
