import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { disposeInboxLayout, inboxLayoutModules, mountInboxLayout, showInboxLayoutFace } from "./inboxLayoutSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(inboxLayoutModules)] }); });
afterAll(() => session?.close());

it.each(["inbox", "projects"])("only rebuilds changed conversation rows in %s", async (face) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath);
    try {
      await showInboxLayoutFace(page, face);
      const result = await page.evaluate(async () => {
        const { app, cache, feed } = window.__layoutModules;
        const deviceId = app.App.devices[0].id;
        const otherDevice = "unrelated-inbox-device";
        const address = (id) => ({ deviceId: id, kind: "feed", entityId: "" });
        const board = (await cache.readCached(address(deviceId))).value;
        const agents = Array.from({ length: 250 }, (_, i) => ({
          id: `synthetic-chat-${i}`, name: `Synthetic chat ${i}`, watched: true, unread_count: 1,
          last_message_at: new Date(Date.now() - 15_000 - i * 1000).toISOString(),
        }));
        const items = [{ ...board.items[0], agents }];
        const sample = { ...board, items, runs: items };
        const writeBoard = async (id, value) => {
          let stop;
          let writing = false;
          const published = new Promise(resolve => {
            stop = feed.subscribeFeed(() => { if (writing) resolve(); });
          });
          try {
            writing = true;
            await cache.writeCached(address(id), value);
            await published;
          } finally {
            stop();
          }
        };

        app.App.devices = [...app.App.devices, { id: otherDevice, name: "Other machine" }];
        await feed.joinFeed({ deviceId: otherDevice });
        await writeBoard(deviceId, sample);
        const rows = () => [...document.querySelectorAll("#inbox-list .conversation-row")];
        const before = rows();
        const scroller = document.querySelector("#inbox-list .inbox-scroll");
        scroller.scrollTop = 300;
        const scrollTop = scroller.scrollTop;
        const focused = before[10].querySelector("button");
        focused.focus({ preventScroll: true });

        const html = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
        let parsed = 0;
        Object.defineProperty(Element.prototype, "innerHTML", { ...html, set(value) {
          if (this.tagName === "TEMPLATE" && value.startsWith('<div class="conversation-row"')) parsed += 1;
          html.set.call(this, value);
        } });
        const count = async (id, value) => {
          const previous = parsed;
          await writeBoard(id, value);
          return parsed - previous;
        };
        try {
          // A repeated write is handed to nobody: wait twice as long as the feed may.
          const parsedBefore = parsed;
          const repeated = await Promise.race([writeBoard(deviceId, sample).then(() => "handed on"),
            new Promise(resolve => setTimeout(resolve, 500, "kept"))]);
          const identical = parsed - parsedBefore;
          const changedAgents = [{ ...agents[0], name: "Updated synthetic chat" }, ...agents.slice(1)];
          const changedItems = [{ ...items[0], agents: changedAgents }];
          const visibleChange = await count(deviceId, { ...sample, items: changedItems, runs: changedItems });
          const unrelated = await count(otherDevice, { items: [], runs: [] });
          return { repeated, identical, visibleChange, unrelated, rows: before.length,
            stillSame: rows().every((row, index) => row === before[index]),
            updated: rows().filter(row => row.textContent.includes("Updated synthetic chat")).length,
            focusAndScroll: document.activeElement === focused && scrollTop > 0 && scroller.scrollTop === scrollTop };
        } finally {
          Object.defineProperty(Element.prototype, "innerHTML", html);
        }
      });
      expect(result).toEqual({ repeated: "kept", identical: 0, visibleChange: 1, unrelated: 0, rows: 252,
        stillSame: true, updated: 1, focusAndScroll: true });
    } finally {
      await disposeInboxLayout(page);
    }
  });
}, 30_000);
