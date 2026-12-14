import { expect } from "vitest";
import { mountAgentHeader } from "./agentHeaderSeed.mjs";

export async function mountJump(page, basePath, { pinned, badge = false, kind } = {}) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountAgentHeader(page, basePath, { pinned, kind });
  await page.locator("#inbox-open").evaluate((button, badge) => {
    button.classList.toggle("has-attention", badge);
    button.querySelector(".inbox-open-count").textContent = badge ? "99+" : "";
  }, badge);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.locator(".tb-jump");
}

export async function targetPixels(switcher) {
  return switcher.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const misses = [];
    let sampled = 0;
    for (let y = 0.5; y < rect.height; y++) for (let x = 0.5; x < rect.width; x++) {
      sampled++;
      const hit = document.elementFromPoint(rect.left + x, rect.top + y);
      if (!button.contains(hit)) misses.push({ x, y, hit: hit?.id || hit?.className || hit?.tagName });
    }
    return { width: rect.width, height: rect.height, sampled, misses };
  });
}

function edgeSamples({ width, height }) {
  return [
    ["bottom-right", width - 1, height - 1], ["bottom-left", 1, height - 1],
    ["top-left", 1, 1], ["top-right", width - 1, 1],
    ["bottom", width / 2, height - 1], ["top", width / 2, 1],
    ["left", 1, height / 2], ["right", width - 1, height / 2],
  ];
}

async function recordInput(page) {
  await page.evaluate(() => {
    window.__chevronInput = [];
    for (const type of ["pointerdown", "pointerup", "click"]) {
      document.addEventListener(type, (event) => window.__chevronInput.push({
        type, chevron: Boolean(event.target.closest(".tb-jump")),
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

export async function assertEdgeInput(page, switcher, input, pinnedPhone = false) {
  const target = await switcher.boundingBox();
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBe(44);
  await recordInput(page);
  const cdp = await page.context().newCDPSession(page);
  for (const [edge, x, y] of edgeSamples(target)) {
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
    // Chromium sometimes adjusts a tap at the boundary toward the pinned
    // conversation below. Still require the entire DOM target to hit Jump.
    const adjustedToPanel = pinnedPhone && edge.startsWith("bottom") && events.every((event) => event.railHead);
    expect.soft(events.map((event) => event.type), edge).toEqual(["pointerdown", "pointerup", "click"]);
    expect.soft(events.map(({ chevron, railHead }) => ({ chevron, railHead })), edge)
      .toEqual(Array(3).fill({ chevron: !adjustedToPanel, railHead: adjustedToPanel }));
    expect.soft(expanded, edge).toBe(String(!adjustedToPanel));
    expect.soft(filters.length, edge).toBeLessThanOrEqual(1);
    expect.soft(filters.includes(true), edge).toBe(!adjustedToPanel);
    await page.keyboard.press("Escape");
    expect(await switcher.getAttribute("aria-expanded")).toBe("false");
  }
  expect((await targetPixels(switcher)).misses).toEqual([]);
  await cdp.detach();
}
