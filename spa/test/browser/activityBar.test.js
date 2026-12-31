import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { surfacesSnapshot } from "../surfacesFixture.js";
import { longChatModules, mountLongChat } from "./longChatSeed.mjs";

const session = await useLayoutSession([], [Object.values(longChatModules)]);
const text = [
  "The header keeps its height while you scroll, so nothing jumps when a new message arrives.",
  "Next I’ll check this on a phone, then on a tablet with the side panel open.",
  "The panel should stay aligned with the header even when a long command wraps onto a second line.",
  "I’ll also check what happens when a running shell finishes and the list gets shorter.",
].join("\n\n") + "\n\n";
const replies = {
  2: { role: "agent", body: text.repeat(6) },
  3: { role: "user", body: "Please check this on a phone and a tablet.\n\n" + text.repeat(5) },
  4: { role: "user", created_at: "2026-01-01T01:04:00Z", body: "Can we keep the same spacing with the panel open?\n\n" + text.repeat(5) },
};
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

async function seed(page, basePath) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLongChat(page, basePath, { total: 9, every: 10, replies, projectWorkers: true });
  await page.evaluate(async () => {
    const { cache } = window.__layoutModules;
    const address = { deviceId: "mark-device", entityId: "mark-run", kind: "row", sub: "" };
    const shells = ["npm test -- header-layout", "npm run build", "npm ci"].map((description, index) =>
      ({ id: String(index), description, state: index === 2 ? "done" : "running", tail: [] }));
    const tasks = [{ id: "layout", number: 12, title: "Check tablet layout", state: "in_review" }];
    await cache.mergeCachedAtomically(address, row => ({ ...row, agents: [{ ...row.agents[0], surfaces: { shells, tasks } }] }));
  });
  await page.locator('[data-floating-panel="shells"]').waitFor({ timeout: 5000 });
  await settle(page);
}

// Move both ways through the outgoing speaker's last pixels and the incoming
// speaker's first. Hit-test the entire seam, including the space between rows.
async function handover(incoming) {
  const box = el => el.getBoundingClientRect();
  const scroller = incoming.closest(".rail-body");
  const outgoing = scroller.querySelector('[data-sequence="3"].thread-message');
  const bar = document.querySelector("[data-floating-panels-bar]");
  const clip = document.querySelector("[data-floating-panels-clip]");
  const head = document.querySelector(".rail-head");
  const edge = box(clip).bottom;
  const start = box(outgoing).bottom - edge + scroller.scrollTop;
  const end = box(incoming).top - edge + scroller.scrollTop;
  const failures = [];
  const speakers = new Set();
  for (const step of [1, -1]) {
    for (let y = start - 37; y <= end + 37; y += 2) {
      scroller.scrollTop = step === 1 ? y : start + end - y;
      await new Promise(requestAnimationFrame);
      const label = scroller.querySelector(".thread-speaker[data-pinned]");
      if (label) speakers.add(label.parentElement.dataset.sequence);
      if (Math.abs(box(bar).top - box(head).bottom) > 0.5 || Math.abs(box(clip).top - box(bar).bottom) > 0.5)
        return ["bar detached"];
      const bottom = label ? box(label).bottom : Math.min(edge + 1, box(incoming).top);
      for (let line = box(head).bottom + 0.5; line < bottom - 0.5; line++) {
        const hit = document.elementFromPoint(box(bar).left + 64, line);
        if (hit?.closest(".thread-body, .thread-comment-card")) failures.push([scroller.scrollTop, line]);
      }
    }
  }
  if (!speakers.has("3") || !speakers.has("4")) failures.push("missing pinned author");
  return failures;
}

for (const width of [320, 467, 1440]) {
  it.each(["light", "dark"])(`keeps the activity bar and both speakers together at ${width}px in %s`, async theme => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await seed(page, basePath);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const bar = page.locator("[data-floating-panels-bar]");
      const button = bar.locator('[data-floating-panel="shells"]');
      const scroll = page.locator("#rail-body");
      const row = n => page.locator(`.thread-message[data-sequence="${n}"]`);
      const shot = state => captureLayout(page, `bar-${width}-${theme}-${state}.png`);
      expect(await button.innerText()).toMatch(/2\s*shells running/);
      expect((await button.boundingBox()).height).toBe(width < 500 ? 44 : 36);
      const bottom = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
      for (const state of [true, false]) {
        await button.click();
        await settle(page);
        expect(await button.getAttribute("aria-expanded")).toBe(String(state));
        expect(await bottom()).toBeLessThanOrEqual(1);
      }
      await scroll.dispatchEvent("wheel");
      const park = async (n, part, offset) => {
        await row(n).evaluate((el, { part, offset }) => {
          const edge = document.querySelector("[data-floating-panels-clip]").getBoundingClientRect().bottom;
          el.closest(".rail-body").scrollTop += el.getBoundingClientRect()[part] - edge + offset;
        }, { part, offset });
        await settle(page);
      };
      await park(2, "top", 200);
      expect(await page.locator(".rail-head time").innerText()).toBe(await row(2).locator("time").first().innerText());
      expect(await scroll.locator("[data-pinned]").count()).toBe(0);
      await page.mouse.move(0, 0);
      await shot("closed");
      await park(3, "top", 187);
      expect(await page.locator(".rail-head time").count()).toBe(0);
      const reading = await row(3).boundingBox();
      for (const open of [false, true]) {
        if (open) {
          await button.click();
          await settle(page);
          expect(await row(3).boundingBox()).toEqual(reading);
          await page.mouse.move(0, 0);
          await shot("open");
        }
        const speaker = await row(3).locator(".thread-speaker").boundingBox();
        const clip = await page.locator("[data-floating-panels-clip]").boundingBox();
        expect(speaker.y).toBeCloseTo(clip.y + clip.height, 0);
        expect(await row(4).evaluate(handover)).toEqual([]);
        await park(3, "bottom", -24);
        await shot(open ? "handover-open" : "handover");
        await park(3, "top", 187);
      }
      const beforeClose = await row(3).boundingBox();
      await bar.locator("[data-floating-panels-toggle]").click();
      await settle(page);
      expect(await row(3).boundingBox()).toEqual(beforeClose);
    }, { width, height: width === 320 ? 700 : 900, hasTouch: width < 500 });
  }, 60_000);
}

it("fits a busy bar on a narrow touch screen and restores words when there is room", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    await page.evaluate(surfaces => {
      const address = { deviceId: "mark-device", entityId: "mark-run", kind: "row", sub: "" };
      return window.__layoutModules.cache.mergeCachedAtomically(address, row =>
        ({ ...row, agents: [{ ...row.agents[0], surfaces }] }));
    }, surfacesSnapshot({ tasks: [{ id: "layout", number: 12, title: "Check layout", state: "in_review" }] }));
    await page.locator('[data-floating-panel="workflows"]').waitFor({ timeout: 5000 });
    const bar = page.locator("[data-floating-panels-bar]");
    const layout = () => bar.evaluate(el => ({
      overflow: el.scrollWidth > el.clientWidth || el.firstElementChild.scrollWidth > el.firstElementChild.clientWidth,
      labels: [...el.querySelectorAll(".floating-pill-words")].map(label => label.offsetWidth > 0),
      fits: [...el.querySelectorAll("button")].every(button => button.scrollWidth <= button.clientWidth && button.offsetHeight >= 44),
    }));
    await settle(page);
    expect(await layout()).toEqual({ overflow: false, labels: Array(5).fill(false), fits: true });
    await page.setViewportSize({ width: 820, height: 1080 });
    await settle(page);
    expect(await layout()).toEqual({ overflow: false, labels: Array(5).fill(false), fits: true });
    await page.evaluate(() => {
      const address = { deviceId: "mark-device", entityId: "mark-run", kind: "row", sub: "" };
      return window.__layoutModules.cache.mergeCachedAtomically(address, row =>
        ({ ...row, agents: [{ ...row.agents[0], surfaces: { shells: row.agents[0].surfaces.shells } }] }));
    });
    await expect.poll(layout).toEqual({ overflow: false, labels: [true], fits: true });
  }, { width: 320, height: 720, hasTouch: true });
}, 30_000);
