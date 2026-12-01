import { expect } from "vitest";
import { mountAgentHeader } from "./agentHeaderSeed.mjs";

export async function mountChevron(page, basePath, { pinned, badge = false, kind } = {}) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountAgentHeader(page, basePath, { pinned, kind });
  await page.locator("#inbox-open").evaluate((button, badge) => {
    button.classList.toggle("has-attention", badge);
    button.querySelector(".inbox-open-count").textContent = badge ? "99+" : "";
  }, badge);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.locator(".tb-switch");
}

export async function targetPixels(switcher) {
  return switcher.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const misses = [];
    let sampled = 0;
    for (let y = 0.5; y < 44; y++) for (let x = 0.5; x < 24; x++) {
      sampled++;
      const hit = document.elementFromPoint(rect.left + x, rect.top + y);
      if (!button.contains(hit)) misses.push({ x, y, hit: hit?.id || hit?.className || hit?.tagName });
    }
    return { width: rect.width, height: rect.height, sampled, misses };
  });
}

const edgeSamples = [
  ["reported bottom-right", 23, 43],
  ["bottom-right", 23.5, 43.5], ["bottom-left", 0.5, 43.5],
  ["top-left", 0.5, 0.5], ["top-right", 23.5, 0.5],
  ["bottom", 12, 43.5], ["top", 12, 0.5],
  ["left", 0.5, 22], ["right", 23.5, 22],
];

// #673 tracks these native edge misses, reproduced on main 32aeb1e15's 44×44
// chevron beside a pinned phone panel at DPR 1/2 with either badge state.
// Scrolled activity also takes the bottom midpoint. Preserve the glass and
// assert the existing gap explicitly; all other samples must open the switcher.
export const mainCornerMisses = ["reported bottom-right", "bottom-right", "bottom-left"];

async function recordInput(page) {
  await page.evaluate(() => {
    window.__chevronInput = [];
    for (const type of ["pointerdown", "pointerup", "click"]) {
      document.addEventListener(type, (event) => window.__chevronInput.push({
        type, chevron: Boolean(event.target.closest(".tb-switch")),
        railHead: Boolean(event.target.closest(".rail-head")),
        target: event.target.id || event.target.className || event.target.tagName,
      }), { capture: true });
    }
  });
}

async function dispatchTap(cdp, input, x, y) {
  if (input === "touch") {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 1, radiusY: 1 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
}

export async function assertEdgeInput(page, switcher, input, expectedHeaderEdges = []) {
  const target = await switcher.boundingBox();
  expect([target.width, target.height]).toEqual([24, 44]);
  await recordInput(page);
  const cdp = await page.context().newCDPSession(page);
  for (const [edge, x, y] of edgeSamples) {
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.__chevronInput = [];
    });
    await dispatchTap(cdp, input, target.x + x, target.y + y);
    await page.waitForFunction(() => window.__chevronInput.some((event) => event.type === "click"));
    const { events, expanded, filters } = await switcher.evaluate((button) => ({
      events: window.__chevronInput,
      expanded: button.getAttribute("aria-expanded"),
      filters: Array.from(document.querySelectorAll(".tb-filter"), (field) => {
        const rect = field.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(field).visibility === "visible";
      }),
    }));
    const headerOwnsInput = expectedHeaderEdges.includes(edge);
    expect.soft(events.map((event) => event.type), edge).toEqual(["pointerdown", "pointerup", "click"]);
    expect.soft(events.map(({ chevron, railHead }) => ({ chevron, railHead })), edge)
      .toEqual(Array(3).fill({ chevron: !headerOwnsInput, railHead: headerOwnsInput }));
    expect.soft(expanded, edge).toBe(String(!headerOwnsInput));
    expect.soft(filters.length, edge).toBeLessThanOrEqual(1);
    expect.soft(filters.includes(true), edge).toBe(!headerOwnsInput);
    await page.keyboard.press("Escape");
    expect(await switcher.getAttribute("aria-expanded")).toBe("false");
  }
  expect((await targetPixels(switcher)).misses).toEqual([]);
  await cdp.detach();
}
