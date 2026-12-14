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

function edgeSamples({ width, height }, input) {
  // Native touch uses an adjusted contact area. The separate pixel check
  // measures the full DOM target, including the shared toolbar boundary.
  const inset = input === "touch" ? 5 : 1;
  return [
    ["bottom-right", width - inset, height - inset], ["bottom-left", inset, height - inset],
    ["top-left", inset, inset], ["top-right", width - inset, inset],
    ["bottom", width / 2, height - inset], ["top", width / 2, inset],
    ["left", inset, height / 2], ["right", width - inset, height / 2],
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

export async function assertEdgeInput(page, switcher, input) {
  const target = await switcher.boundingBox();
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBe(44);
  await recordInput(page);
  const cdp = await page.context().newCDPSession(page);
  for (const [edge, x, y] of edgeSamples(target, input)) {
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
    expect.soft(events.map((event) => event.type), edge).toEqual(["pointerdown", "pointerup", "click"]);
    expect.soft(events.map(({ chevron, railHead }) => ({ chevron, railHead })), edge)
      .toEqual(Array(3).fill({ chevron: true, railHead: false }));
    expect.soft(expanded, edge).toBe("true");
    expect.soft(filters.length, edge).toBeLessThanOrEqual(1);
    expect.soft(filters.includes(true), edge).toBe(true);
    await page.keyboard.press("Escape");
    expect(await switcher.getAttribute("aria-expanded")).toBe("false");
  }
  expect((await targetPixels(switcher)).misses).toEqual([]);
  await cdp.detach();
}
