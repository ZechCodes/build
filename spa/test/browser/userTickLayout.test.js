import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

it("reserves a lane for the grouped ticks only when there are user messages", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div class="rail-body" id="scroller"></div>', {
      basePath,
      styles: 'body{display:block;height:auto} #scroller{box-sizing:border-box;width:640px;height:540px;margin:20px auto;overflow:auto}',
    });
    await loadBrowserModules(page, { thread: "src/core/thread.js" }, basePath);
    const measurements = await page.evaluate(() => {
      const { threadHtml } = window.__layoutModules.thread;
      const scroller = document.querySelector("#scroller");
      scroller.innerHTML = threadHtml({ id: "layout-check", items: [
        { type: "message", data: { sequence: 1, role: "user", body: "First user message", created_at: "2026-09-22T12:00:00Z" } },
        { type: "message", data: { sequence: 2, role: "agent", body: "An agent reply" } },
        { type: "message", data: { sequence: 3, role: "user", body: "Second user message", created_at: "2026-09-22T13:00:00Z" } },
      ] });
      const nav = scroller.querySelector(".thread-user-nav");
      const timeline = scroller.querySelector(".thread-items");
      const message = scroller.querySelector(".thread-message.user .thread-comment-card");
      const geometry = () => {
        const container = scroller.getBoundingClientRect();
        const column = timeline.getBoundingClientRect();
        const bubble = message.getBoundingClientRect();
        return {
          scrollportRight: container.x + scroller.clientWidth,
          columnX: column.x,
          columnWidth: column.width,
          messageX: bubble.x,
          messageWidth: bubble.width,
        };
      };
      const present = geometry();
      nav.remove();
      const absent = geometry();
      timeline.before(nav);
      const pill = nav.querySelector(".thread-user-tick span").getBoundingClientRect();
      const tick = nav.querySelector(".thread-user-tick").getBoundingClientRect();
      return {
        present, absent,
        pillLeft: pill.left,
        pillRight: pill.right,
        tickLeft: tick.left,
        tickRight: tick.right,
      };
    });
    expect(measurements.present.columnWidth).toBeGreaterThan(0);
    expect(measurements.present.columnX).toBe(measurements.absent.columnX);
    expect(measurements.present.messageX).toBe(measurements.absent.messageX);
    expect(measurements.present.messageWidth).toBeLessThan(measurements.absent.messageWidth);
    expect(measurements.tickLeft).toBeGreaterThan(measurements.present.messageX + measurements.present.messageWidth);
    expect(measurements.tickRight).toBeLessThan(measurements.present.scrollportRight);
    expect(measurements.pillLeft).toBeGreaterThan(measurements.tickLeft);
    expect(measurements.pillRight).toBeLessThan(measurements.tickRight);
  });
}, 30_000);

it("renders twelve contiguous ticks at a mid-thread scroll position", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div class="rail-body" id="scroller"></div>', {
      basePath,
      styles: 'body{display:block;height:auto} #scroller{box-sizing:border-box;width:640px;height:320px;margin:20px auto;overflow:auto;scroll-padding-top:20px}',
    });
    await loadBrowserModules(page, { thread: "src/core/thread.js" }, basePath);
    const result = await page.evaluate(() => {
      const { threadHtml, syncUserMessageTicks } = window.__layoutModules.thread;
      const scroller = document.querySelector("#scroller");
      scroller.innerHTML = threadHtml({ id: "window-check", items: Array.from({ length: 24 }, (_, index) => ({
        type: "message", data: { sequence: index + 1, role: "user", body: `Message ${index + 1}` },
      })) });
      const rows = scroller.querySelectorAll(".thread-items > .thread-message.user");
      rows[12].scrollIntoView({ block: "start", behavior: "instant" });
      scroller.scrollTop += 2;
      syncUserMessageTicks(scroller);
      const ticks = [...scroller.querySelectorAll(".thread-user-tick")];
      return {
        count: ticks.length,
        indexes: ticks.map((tick) => Number(tick.dataset.userTickIndex)),
        active: Number(scroller.querySelector(".thread-user-tick.active")?.dataset.userTickIndex),
      };
    });
    expect(result.count).toBe(12);
    expect(result.active).toBe(12);
    expect(result.indexes).toEqual(Array.from({ length: 12 }, (_, index) => index + 7));
  });
}, 30_000);
