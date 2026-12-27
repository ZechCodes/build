// The same row survives both an Inbox patch and a fresh markup render.
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const modules = { rows: "src/core/inboxRowView.js", patch: "src/core/patchList.js", groups: "src/core/inboxGroupView.js" };
const viewport = { width: 320, height: 600, moduleGroups: [Object.values(modules)] };

it("animates just the visible row's changes and carries on through redraw and interruption", () =>
  withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div class="conversation-rows"></div>', { basePath, styles: `
      body { display:block; overflow:auto; }
      :root { --motion-panel:1000ms; --motion-ease:linear; }
    ` });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(() => {
      const { rows, patch } = window.__layoutModules;
      const host = document.querySelector(".conversation-rows");
      window.draw = (state = {}, replace = false, reverse = false) => {
        const entry = (key, { asks, updates, unread = 0 } = {}) => rows.inboxRowPresentation({
          kind: "chat", key, name: "A long conversation title ".repeat(10), unreadCount: unread, alerts: { asks, updates },
        }, { group: "idle" });
        const entries = [entry("one", state), entry("two", { unread: 7 })];
        if (reverse) entries.reverse();
        if (replace) host.replaceChildren();
        patch.patchList(host, entries, { keyOf: row => row.key, render: rows.inboxRowHtml });
      };
      window.frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      window.moving = () => document.getAnimations().filter(a => a.effect.target.closest("attention-pill"));
      window.draw();
    });
    const draw = (state, replace, reverse) => page.evaluate(async (args) => {
      window.draw(...args);
      await window.frame();
      return window.moving().length;
    }, [state, replace, reverse]);
    const still = () => page.evaluate(async () => { await window.frame(); return window.moving().length; });
    expect(await still()).toBe(0);
    expect(await draw({}, false, true)).toBe(0);
    expect(await draw({}, true)).toBe(0);
    const row = page.locator('[data-conversation-key="one"]');
    const pill = row.locator("attention-pill");
    const width = () => pill.evaluate(el => el.getBoundingClientRect().width);
    const finish = () => page.evaluate(async () => { window.moving().forEach(a => a.finish()); await window.frame(); });
    const ask = { asks: 1 }, both = { ...ask, unread: 12 }, news = { updates: 1, unread: 12 };
    expect(await draw(ask)).toBeGreaterThan(0);
    await finish();
    const small = await width();
    const markX = () => pill.locator("span").first().evaluate(el => el.getBoundingClientRect().x);
    const left = await markX();
    expect(await draw(both, true)).toBeGreaterThan(0);
    const pause = () => page.evaluate(() => window.moving().forEach(a => { a.pause(); a.currentTime = 400; }));
    await page.evaluate(() => window.moving().forEach(a => { a.pause(); a.currentTime = 0; }));
    expect(await markX()).toBeCloseTo(left, 0);
    await pause();
    const middle = await width();
    expect(middle).toBeGreaterThan(small);
    expect(await draw(both, true)).toBeGreaterThan(0);
    expect(await width()).toBeCloseTo(middle, 0);
    await page.evaluate(async () => {
      window.draw({ asks: 1 });
      await window.frame();
      window.moving().forEach(a => { a.pause(); a.currentTime = 0; });
    });
    expect(await width()).toBeCloseTo(middle, 0);
    await finish();
    for (const state of [both, news, both, { unread: 12 }, { unread: 13 }, news, { updates: 1 }, {}, { unread: 100000 }, {}]) {
      expect(await draw(state), JSON.stringify(state)).toBeGreaterThan(0);
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await finish();
      expect(await draw(state, true)).toBe(0);
    }
    await draw(ask);
    await pause();
    expect(await draw({})).toBeGreaterThan(0);
    await finish();
    expect(await pill.count()).toBe(1);
    await page.evaluate(() => { document.querySelector(".conversation-rows").style.marginTop = "900px"; });
    await still();
    expect(await draw(both)).toBe(0);
    await row.scrollIntoViewIfNeeded();
    expect(await still()).toBe(0);
    await page.evaluate(async () => {
      const host = document.querySelector(".conversation-rows");
      host.replaceChildren();
      await window.frame();
      window.draw({ updates: 1 });
    });
    expect(await still()).toBe(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await draw(news)).toBe(0);
    expect(await pill.textContent()).toBe("!12");
  }, viewport), 40_000);

it("keeps long task titles in place through a change in a list and on a board at 320px", () =>
  withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<ul class="task-rows"></ul><ul class="task-column-cards"></ul>', { basePath, preserveDocument: true,
      styles: `@import url("${basePath}src/styles/tasks.css"); body { display:block; } .task-column-cards { padding:0; }` });
    await loadBrowserModules(page, { list: "src/core/trackerListRender.js", board: "src/core/trackerBoardRender.js" }, basePath);
    const paint = (counts) => page.evaluate(async counts => {
      const { list, board } = window.__layoutModules;
      const task = { id: "task", number: 4523, title: "Make the accessibility labels fit on even the narrowest of phones ".repeat(2),
        status: "in_progress", state: "open", priority: "high", labels: [] };
      const context = { columns: [{ id: "in_progress", name: "In progress" }], href: () => "#details",
        alertsOf: () => counts, unreadOf: () => counts.unread };
      document.querySelector(".task-rows").innerHTML = list.taskRowHtml(task, context);
      document.querySelector(".task-column-cards").innerHTML = board.taskCardHtml(task, context);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const effects = document.getAnimations().filter(a => a.effect.target.closest("attention-pill"));
      const sizes = [0, 80, 190].map(t => {
        for (const a of effects) { a.pause(); a.currentTime = t; }
        return [...document.querySelectorAll(".task-title,.task-card-title")].map(el => el.getBoundingClientRect().toJSON());
      });
      return { sizes, effects: effects.length, badges: Array.from(document.querySelectorAll(".task-unread"), el => el.textContent),
        width: document.documentElement.scrollWidth };
    }, counts);
    const before = await paint({ asks: 1 });
    const after = await paint({ updates: 1, unread: 12345 });
    expect(before.effects).toBe(0);
    expect(after.effects).toBeGreaterThan(1);
    expect(after.badges).toEqual(["!12345", "!12345"]);
    expect(after.sizes).toEqual(before.sizes);
    expect(after.width).toBeLessThanOrEqual(320);
    expect(await page.locator(".task-row-open").evaluate(el => {
      const title = el.querySelector(".task-title").getBoundingClientRect();
      const pill = el.querySelector(".task-unread").getBoundingClientRect();
      return pill.left > title.right && pill.top < title.bottom;
    })).toBe(true);
    await page.locator(".task-row-open").tap();
    expect(await page.evaluate(() => location.hash)).toBe("#details");
  }, { width: 320, height: 800, hasTouch: true }), 30_000);
