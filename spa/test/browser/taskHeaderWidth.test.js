import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { headerViewport, mountTaskHeaderFixture } from "./taskHeaderFixture.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [deviceShim], nativeScrollbars: true }); });
afterAll(() => session?.close());

function measureCollapse(pane, theme) {
  document.documentElement.dataset.theme = theme;
  const head = pane.querySelector(".task-page-head");
  const box = (selector) => pane.querySelector(selector).getBoundingClientRect();
  const panel = pane.getBoundingClientRect();
  const column = box(".task-page-main");
  const measure = () => {
    const rect = head.getBoundingClientRect();
    return {
      height: rect.height,
      edges: [rect.left - panel.left, panel.left + pane.clientWidth - rect.right, rect.top - panel.top],
      alignment: [box(".task-page-title").left - column.left, box(".task-head-short-title").left - column.left,
        box(".task-page-marks").left - column.left, column.right - box(".task-meta-actions").right],
      overflow: pane.scrollWidth - pane.clientWidth,
      belowGlass: head.contains(document.elementFromPoint(panel.left + 4, rect.bottom + 4)),
      divider: getComputedStyle(head).boxShadow,
    };
  };
  // Sample the real transition synchronously, independent of frame timing.
  pane.scrollTop = 40;
  const open = measure();
  head.toggleAttribute("data-collapsed", true);
  const [transition] = head.getAnimations();
  transition.pause();
  transition.currentTime = transition.effect.getTiming().duration / 2;
  const mid = measure();
  transition.finish();
  const collapsed = measure();
  head.toggleAttribute("data-collapsed", false);
  head.getAnimations().forEach((animation) => animation.finish());
  return { gutter: pane.offsetWidth - pane.clientWidth, open, mid, collapsed };
}

it.each([320, 390, 720, 960, 1440, 1920])("fills a %spx task pane through collapse without moving its controls", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true });
    const pane = page.locator("#task-header-fixture");
    await page.addStyleTag({ content: `
      #root { width:${width}px; margin-left:auto; }
      .task-surface:not(.classic) { scrollbar-width:none; }
      .task-surface.classic::-webkit-scrollbar { width:13px; }
    ` });
    expect((await pane.boundingBox()).width).toBe(width);
    for (const classic of [false, true]) {
      await pane.evaluate((node, on) => node.classList.toggle("classic", on), classic);
      for (const theme of ["light", "dark"]) {
        const { gutter, open, mid, collapsed } = await pane.evaluate(measureCollapse, theme);
        expect(gutter).toBe(classic ? 13 : 0);
        expect(open.height).toBeGreaterThan(mid.height);
        expect(mid.height).toBeGreaterThan(collapsed.height);
        for (const sample of [open, mid, collapsed]) {
          expect(sample.edges).toEqual([0, 0, 0]);
          expect(sample.alignment).toEqual([0, 0, 0, 0]);
          expect(sample.overflow).toBe(0);
          expect(sample.belowGlass).toBe(false);
          expect(sample.divider).toContain("0px -1px 0px 0px inset");
        }
      }
    }
  }, headerViewport(width === 720 ? 1280 : width));
}, 30_000);

// mismatchShade returns keyboard focus to #root. Only a paint check can
// distinguish the panel's focus outline from one covered by the sticky glass.
it("keeps the page focus line visible over the scrolled header", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountTaskHeaderFixture(page, basePath, { longTimeline: true });
    await page.evaluate(() => {
      const root = document.querySelector("#root");
      root.tabIndex = -1;
      root.focus({ preventScroll: true });
      document.querySelector(".task-surface").scrollTop = 720;
    });
    await page.locator(".task-page-head[data-collapsed]").waitFor({ timeout: 3000 });
    const row = await page.screenshot({ clip: { x: 0, y: 0, width: 1280, height: 1 } });
    const colors = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const ctx = new OffscreenCanvas(image.width, 1).getContext("2d");
      ctx.drawImage(image, 0, 0);
      return [8, 640, 1272].map((x) => `rgb(${[...ctx.getImageData(x, 0, 1, 1).data].slice(0, 3).join(", ")})`);
    }, row.toString("base64"));
    const accent = await page.locator("#root").evaluate((node) => getComputedStyle(node).outlineColor);
    expect(colors).toEqual([accent, accent, accent]);
  }, headerViewport(1280));
}, 30_000);
