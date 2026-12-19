import { expect } from "vitest";
import { mountAgentHeader } from "./agentHeaderSeed.mjs";

const panelIsOpen = (page) => page.evaluate(() => document.body.classList.contains("panel-open"));

/** Put the floating panel where a case wants it, with the toolbar's own inbox
 *  button. Open, the conversation's head sits right under the toolbar, where
 *  the pinned rail's used to (#1667); closed, the page is clear. A phone's open
 *  chat fills the screen over that button, so its own X puts it away (#1720). */
export async function standPanel(page, panel) {
  if (await panelIsOpen(page) !== (panel === "open")) {
    const fills = await page.evaluate(() => document.body.hasAttribute("data-panel-fills"));
    await page.locator(fills ? "#side-panel [data-panel-close]:visible" : "#inbox-open").click();
  }
  await page.locator(panel === "open" ? "body.panel-open" : "body:not(.panel-open)").waitFor({ state: "attached" });
}

/** A phone's open chat fills the screen (#1720): the switcher lies under it,
 *  out of reach of a tap and of the keyboard, until the chat's X puts it away. */
export async function assertCoveredByChat(page, switcher) {
  const covered = await switcher.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    button.focus();
    return { fills: document.body.hasAttribute("data-panel-fills"), inert: Boolean(button.closest("[inert]")),
      tapLandsInChat: Boolean(hit?.closest("#side-panel")), focused: document.activeElement === button };
  });
  expect(covered).toEqual({ fills: true, inert: true, tapLandsInChat: true, focused: false });
}

export async function mountWorkspaceSwitcher(page, basePath, { panel = "open", badge = false, kind } = {}) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountAgentHeader(page, basePath, { kind });
  await standPanel(page, panel);
  await page.locator("#inbox-open").evaluate((button, badge) => {
    button.classList.toggle("has-attention", badge);
    button.querySelector(".inbox-open-count").textContent = badge ? "99+" : "";
  }, badge);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return page.locator(".tb-workspace");
}

export async function targetPixels(switcher) {
  return switcher.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(button).borderTopLeftRadius);
    const misses = [];
    let sampled = 0;
    for (let y = 0.5; y < rect.height; y++) for (let x = 0.5; x < rect.width; x++) {
      sampled++;
      const cornerX = Math.max(0, radius - Math.min(x, rect.width - x));
      const cornerY = Math.max(0, radius - Math.min(y, rect.height - y));
      if (Math.hypot(cornerX, cornerY) > radius) continue;
      const hit = document.elementFromPoint(rect.left + x, rect.top + y);
      if (!button.contains(hit)) misses.push({ x, y, hit: hit?.id || hit?.className || hit?.tagName });
    }
    return { width: rect.width, height: rect.height, sampled, misses };
  });
}

function edgeSamples({ width, height }, input) {
  // Native touch uses an adjusted contact area. The separate pixel check
  // measures the full DOM target, including the shared toolbar boundary.
  const edge = input === "touch" ? 5 : 1;
  const corner = 5; // Inside the switcher's rounded corners.
  return [
    ["bottom-right", width - corner, height - corner], ["bottom-left", corner, height - corner],
    ["top-left", corner, corner], ["top-right", width - corner, corner],
    ["bottom", width / 2, height - edge], ["top", width / 2, edge],
    ["left", edge, height / 2], ["right", width - edge, height / 2],
  ];
}

async function recordInput(page) {
  await page.evaluate(() => {
    window.__switcherInput = [];
    for (const type of ["pointerdown", "pointerup", "click"]) {
      document.addEventListener(type, (event) => window.__switcherInput.push({
        type, switcher: Boolean(event.target.closest(".tb-workspace")),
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

/** Every tap starts from `panel`: a press on the toolbar is a press on the
 *  page, which puts an open floating panel away as it opens the workspace picker. */
export async function assertEdgeInput(page, switcher, input, panel = "open") {
  const target = await switcher.boundingBox();
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBe(44);
  await recordInput(page);
  const cdp = await page.context().newCDPSession(page);
  for (const [edge, x, y] of edgeSamples(target, input)) {
    await standPanel(page, panel);
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.__switcherInput = [];
    });
    await dispatchTap(cdp, input, target.x + x, target.y + y);
    await page.waitForFunction(() => window.__switcherInput.some((event) => event.type === "click"));
    const { events, expanded, filters, panelOpen } = await switcher.evaluate((button) => ({
      events: window.__switcherInput, panelOpen: document.body.classList.contains("panel-open"),
      expanded: button.getAttribute("aria-expanded"),
      filters: Array.from(document.querySelectorAll(".tb-filter"), (field) => {
        const rect = field.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(field).visibility === "visible";
      }),
    }));
    expect.soft(events.map((event) => event.type), edge).toEqual(["pointerdown", "pointerup", "click"]);
    expect.soft(events.map(({ switcher, railHead }) => ({ switcher, railHead })), edge)
      .toEqual(Array(3).fill({ switcher: true, railHead: false }));
    expect.soft(expanded, edge).toBe("true");
    expect.soft(await page.locator('.tb-picker[data-list="workspaces"]').count(), edge).toBe(1);
    expect.soft(panelOpen, edge).toBe(false);
    expect.soft(filters.length, edge).toBeLessThanOrEqual(1);
    expect.soft(filters.includes(true), edge).toBe(true);
    await page.keyboard.press("Escape");
    expect(await switcher.getAttribute("aria-expanded")).toBe("false");
  }
  await standPanel(page, panel);
  expect((await targetPixels(switcher)).misses).toEqual([]);
  await cdp.detach();
}
