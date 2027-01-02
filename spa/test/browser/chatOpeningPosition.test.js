import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { expectNewHeadroom } from "./chatLandingAssertions.mjs";
import { mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { OPENING_READ_WAIT_MS } from "../../src/core/openingPosition.js";

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const viewport = { width: 1180, height: 840 };
const firstUnread = 12;
let session;
// The app's own boot of the side panel (core/inboxShell.js): the layout, the
// conversation host and the inbox list, as main.js stands them (#1667).
const chatOpeningModules = { sync: "src/core/threadSync.js", contexts: "src/core/deviceContexts.js", inboxShell: "src/core/inboxShell.js" };
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: chatOverviewModuleGroups(chatOpeningModules).map(Object.values) }); });
afterAll(async () => { await session?.close(); });

async function loadShell(page, basePath) {
  await mountLayout(page, shell, { basePath, styles: ".thread-message{min-height:160px}" });
  await loadChatOverviewModules(page, basePath, chatOpeningModules);
}

// Device sync journals sequences as decimal strings (bridge device_producers).
async function seedChat({ readThrough, journalCursor, unread = 30 - readThrough, activity = false, folded = false }) {
  const { cache } = window.__layoutModules;
  const deviceId = "opening-device", projectId = "opening-project", entityId = "project-run";
  const now = new Date().toISOString();
  const agent = { id: "coordinator", name: "Build", topic: "Chat landing", ordinal: 1, provider: "codex",
    watched: true, unread_count: unread,
    surfaces: activity ? { subagents: [{ id: "review", label: "Review", state: "running" }] } : undefined, read_through_sequence: journalCursor ? String(readThrough) : readThrough };
  // Stamped as cacheSync writes feed rows (feedMerge.stampRow).
  const row = { kind: "project", entity_id: entityId, project_id: projectId, pinned_agent_id: agent.id,
    anchor: now, last_activity: now, agents: [agent], deviceId, projectKey: `${deviceId}/${projectId}` };
  const address = { deviceId, entityId, kind: "thread", sub: agent.id };
  const message = (sequence, body = `Chat message ${sequence}`) => ({ type: "message", data: { sequence, role: "agent", body } });
  const items = Array.from({ length: 29 }, (_, index) => message(index + 2));
  if (folded) for (let sequence = 10; sequence < 20; sequence += 1) {
    items[sequence - 2] = { type: "message", data: { sequence, role: "agent",
      task_action: { action: "moved", task_id: "work", number: 1, to: "in_progress" } } };
  }
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Cached computer" }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [{ id: projectId, project_id: projectId,
    deviceId, projectKey: `${deviceId}/${projectId}`, name: "Build", entity_id: entityId }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], runs: [row] });
  await cache.writeCached({ deviceId, entityId, kind: "row" }, row);
  await cache.writeCached(address, { items, deliveredSequence: 30 });
}

async function publishCachedRows(page, { older, newer }) {
  await page.evaluate(async ({ older, newer }) => {
    const { readCached, writeCached } = window.__layoutModules.cache;
    const address = { deviceId: "opening-device", entityId: "project-run", kind: "thread", sub: "coordinator" };
    const { items } = (await readCached(address)).value;
    const message = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });
    if (older) {
      items.unshift(message(1, "Older page"));
      const amended = items.findIndex((item) => item.data.sequence === 8);
      const code = "Older reply with code\n\n```js\n" + "const value = 1;\n".repeat(42) + "```";
      items[amended] = message(8, code);
    }
    items.push(message(newer, `New message ${newer}`));
    await writeCached(address, { items, deliveredSequence: newer });
  }, { older, newer });
}

async function startCachedShell(hash) {
  const { app, cache, contexts, feed, inboxShell } = window.__layoutModules;
  app.App.devices = (await cache.readCached(cache.DEVICES_ADDRESS)).value;
  app.App.selectedDeviceId = app.App.devices[0].id;
  contexts.knownDeviceContext(app.App.selectedDeviceId);
  app.App.gated = false;
  if (hash) history.replaceState(null, "", hash);
  await inboxShell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  app.render();
}

/** The grouped Inbox lists the coordinator as its own chat row (#1610); a
 *  read chat sits in a folded group the reader opens first. */
async function openInboxChat(page) {
  const chat = page.locator('#inbox-list .conversation-row[data-kind="chat"] button[data-conversation-key]');
  await page.locator('#inbox-list [data-inbox-group] > button').first().waitFor();
  const folded = page.locator('#inbox-list [data-inbox-group]:visible > button[aria-expanded="false"]');
  while (!(await chat.count()) && await folded.count()) await folded.first().click();
  expect(await chat.count()).toBe(1);
  await chat.locator(".conversation-name").click();
}

// Start sampling before navigation. Box geometry comes from the first visible
// frame with transcript rows, even when opening and cache reads span frames.
async function recordFirstTranscriptFrame(page) {
  await page.evaluate(() => {
    window.__firstChatFrame = new Promise((resolve) => {
      const sample = () => {
        const scroller = document.querySelector("#rail-body");
        const panel = document.querySelector("#rail-panel");
        const last = scroller?.querySelector('.thread-message[data-sequence="30"]');
        if (!scroller?.querySelector(".thread-message") || getComputedStyle(panel).visibility === "hidden" || Number(getComputedStyle(panel).opacity) === 0) {
          requestAnimationFrame(sample);
          return;
        }
        const viewport = scroller.getBoundingClientRect();
        const head = panel.querySelector(".rail-head").getBoundingClientRect();
        const top = Math.max(viewport.top, head.bottom);
        const divider = scroller.querySelector(".thread-unread-line");
        const line = divider?.getBoundingClientRect();
        const newest = last?.getBoundingClientRect();
        resolve({
          scrollTop: scroller.scrollTop,
          bottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          lineVisible: Boolean(line && line.top >= top && line.bottom <= viewport.bottom),
          lineBefore: Number(divider?.nextElementSibling?.dataset.sequence),
          newestVisible: Boolean(newest && newest.top >= top && newest.bottom <= viewport.bottom),
        });
      };
      requestAnimationFrame(sample);
    });
  });
}

const projectHash = "#/device/opening-device/project/opening-project";
const chatHash = `${projectHash}?agent=coordinator`;
const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function currentPosition(page) {
  return page.locator("#rail-body").evaluate((scroller) => {
    const viewport = scroller.getBoundingClientRect();
    const head = document.querySelector(".rail-head").getBoundingClientRect();
    // Reading starts below the head and the activity pill's room under it (#261).
    const readingTop = viewport.top + parseFloat(getComputedStyle(scroller).scrollPaddingTop);
    const line = scroller.querySelector(".thread-unread-line")?.getBoundingClientRect();
    return { lineOffset: line && line.top - Math.max(readingTop, head.bottom),
      bottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      scrollTop: scroller.scrollTop };
  });
}

async function growCachedImage(page, basePath, unread) {
  await page.route("**/opening-image.svg", (route) => route.fulfill({ contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="760"><rect width="80" height="760"/></svg>' }));
  await page.evaluate(async ({ src, unread }) => {
    const sequence = unread ? 8 : 28;
    const message = document.querySelector(`#rail-body .thread-message[data-sequence="${sequence}"] .thread-body`);
    const image = new Image();
    message.append(image);
    image.src = src;
    await image.decode();
  }, { src: `${basePath}opening-image.svg`, unread });
  await frames(page);
}

async function expectLanding(page, unread) {
  const position = await currentPosition(page);
  if (unread) expectNewHeadroom(position.lineOffset, JSON.stringify(position));
  else expect(position.bottomGap).toBeLessThanOrEqual(1);
  return position.scrollTop;
}

it.each([
  { route: "inbox", unread: true },
  { route: "inbox", unread: false },
  // The project's own page, its conversation not asked for: the reader opens
  // it from the inbox beside the page. (Before #1667 this was the unpinned
  // rail's face on the page; that face is gone with the pin.)
  { route: "project page", unread: true },
  { route: "project page", unread: false },
  { route: "direct reload", unread: true },
  { route: "direct reload", unread: false },
  { route: "direct reload", unread: true, journalCursor: true },
  { route: "direct reload", unread: false, journalCursor: true },
  { route: "inbox", unread: true, journalCursor: true },
])("lands cached chat on its first visible frame via $route (unread=$unread, journal cursor=$journalCursor) and holds through late layout", async ({ route, unread, journalCursor = false }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedChat, { readThrough: unread ? firstUnread - 1 : 30, journalCursor });
    if (route === "direct reload") {
      await page.evaluate((hash) => history.replaceState(null, "", hash), chatHash);
      await page.reload();
      await loadShell(page, basePath);
    }
    if (route === "project page") await page.evaluate(startCachedShell, projectHash);
    if (route === "inbox") await page.evaluate(startCachedShell, "#/inbox");
    await recordFirstTranscriptFrame(page);
    if (route === "direct reload") await page.evaluate(startCachedShell);
    if (route !== "direct reload") await openInboxChat(page);
    await page.waitForSelector('#rail-body .thread-message[data-sequence="30"]');
    const first = await page.evaluate(() => window.__firstChatFrame);
    expect(first.scrollTop).toBeGreaterThan(0);
    if (unread) {
      expect(first.lineVisible).toBe(true);
      expect(first.lineBefore).toBe(firstUnread);
    } else {
      expect(first.bottomGap).toBeLessThanOrEqual(1);
      expect(first.newestVisible).toBe(true);
    }

    await frames(page);
    await growCachedImage(page, basePath, unread);
    await expectLanding(page, unread);
    await publishCachedRows(page, { older: true, newer: 31 });
    await page.waitForSelector('#rail-body .thread-message[data-sequence="31"]');
    expect(await page.locator("#rail-body .thread-earlier").count()).toBe(1);
    expect(await page.locator('#rail-body [data-sequence="8"] pre').count()).toBe(1);
    const landedTop = await expectLanding(page, unread);
    const body = page.locator("#rail-body");
    await body.hover();
    await page.mouse.wheel(0, -400);
    await page.waitForFunction((top) => document.querySelector("#rail-body").scrollTop < top, landedTop);
    await frames(page);
    const readerTop = (await currentPosition(page)).scrollTop;
    await publishCachedRows(page, { older: false, newer: 32 });
    await page.waitForSelector('#rail-body .thread-message[data-sequence="32"]');
    await frames(page);
    expect((await currentPosition(page)).scrollTop).toBe(readerTop);
  }, viewport);
}, 30_000);

// #1211 review: a long thread whose read cursor sits below the cached window.
// The cache holds 98961–99000 and more history remains on the bridge.
const LONG_FLOOR = 98961, LONG_NEWEST = 99000, LONG_CURSOR = 98900;
const longAddress = { deviceId: "opening-device", entityId: "project-run", kind: "thread", sub: "coordinator" };

async function seedLongChat({ cursor }) {
  const { cache } = window.__layoutModules;
  const deviceId = "opening-device", projectId = "opening-project", entityId = "project-run";
  const now = new Date().toISOString();
  const agent = { id: "coordinator", name: "Build", topic: "Chat landing", ordinal: 1, provider: "codex",
    watched: true, unread_count: 100, ...(cursor === undefined ? {} : { read_through_sequence: cursor }) };
  const row = { kind: "project", entity_id: entityId, project_id: projectId, pinned_agent_id: agent.id,
    anchor: now, last_activity: now, agents: [agent] };
  const items = Array.from({ length: 40 }, (_, index) =>
    ({ type: "message", data: { sequence: 98961 + index, role: "agent", body: `Chat message ${98961 + index}` } }));
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Cached computer" }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [{ id: projectId, project_id: projectId,
    deviceId, projectKey: `${deviceId}/${projectId}`, name: "Build", entity_id: entityId }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], runs: [row] });
  await cache.writeCached({ deviceId, entityId, kind: "row" }, row);
  await cache.writeCached({ deviceId, entityId, kind: "thread", sub: agent.id },
    { items, deliveredSequence: 99000, olderItemsRemain: true });
}

// The page the bridge would serve below the window, written as a pull would.
async function publishOlderLongPage(page) {
  await page.evaluate(async (address) => {
    const { readCached, writeCached } = window.__layoutModules.cache;
    const held = (await readCached(address)).value;
    const older = Array.from({ length: 81 }, (_, index) =>
      ({ type: "message", data: { sequence: 98880 + index, role: "agent", body: `Older message ${98880 + index}` } }));
    await writeCached(address, { ...held, items: [...older, ...held.items], olderItemsRemain: true });
  }, longAddress);
}

async function recordFirstLongFrame(page) {
  await page.evaluate((newest) => {
    window.__firstChatFrame = new Promise((resolve) => {
      const sample = () => {
        const scroller = document.querySelector("#rail-body");
        const panel = document.querySelector("#rail-panel");
        if (!scroller?.querySelector(".thread-message") || getComputedStyle(panel).visibility === "hidden" || Number(getComputedStyle(panel).opacity) === 0) {
          requestAnimationFrame(sample);
          return;
        }
        resolve({
          scrollTop: scroller.scrollTop,
          bottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          hasNewest: Boolean(scroller.querySelector(`.thread-message[data-sequence="${newest}"]`)),
          lines: scroller.querySelectorAll(".thread-unread-line").length,
        });
      };
      requestAnimationFrame(sample);
    });
  }, LONG_NEWEST);
}

async function reloadLongChat(page, basePath, cursor) {
  await loadShell(page, basePath);
  await page.evaluate(seedLongChat, { cursor });
  await page.evaluate((hash) => history.replaceState(null, "", hash), chatHash);
  await page.reload();
  await loadShell(page, basePath);
  await recordFirstLongFrame(page);
  await page.evaluate(startCachedShell);
  await page.waitForSelector(`#rail-body .thread-message[data-sequence="${LONG_NEWEST}"]`);
  const first = await page.evaluate(() => window.__firstChatFrame);
  expect(first.hasNewest).toBe(true);
  expect(first.scrollTop).toBe(0);
  expect(first.lines).toBe(0);
}

const longPosition = (page) => page.locator("#rail-body").evaluate((scroller) => ({
  bottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
  lines: scroller.querySelectorAll(".thread-unread-line").length,
  lineBefore: Number(scroller.querySelector(".thread-unread-line")?.nextElementSibling?.dataset.sequence),
}));

it.each([
  { cursor: String(LONG_CURSOR), label: "journal string" },
  { cursor: LONG_CURSOR, label: "number" },
  { cursor: undefined, label: "absent" },
])("shows the cached start with no guessed line while the $label cursor is below the cached window, and stays there", async ({ cursor }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await page.clock.install();
    await reloadLongChat(page, basePath, cursor);
    await page.clock.fastForward(OPENING_READ_WAIT_MS + 500);
    const settled = await longPosition(page);
    expect(settled.bottomGap).toBeGreaterThan(300);
    expect(settled.lines).toBe(0);
  }, viewport);
}, 30_000);

it.each([
  { cursor: String(LONG_CURSOR), scrolled: false },
  { cursor: LONG_CURSOR, scrolled: false },
  { cursor: String(LONG_CURSOR), scrolled: true },
  { cursor: LONG_CURSOR, scrolled: true },
])("moves to the true New line once a page covers the cursor (cursor=$cursor, reader scrolled=$scrolled)", async ({ cursor, scrolled }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await reloadLongChat(page, basePath, cursor);
    await frames(page);
    const marker = '#rail-body .thread-message[data-sequence="98990"]';
    if (scrolled) {
      await page.locator("#rail-body").hover();
      await page.mouse.wheel(0, 600);
      await page.waitForFunction(() => {
        const scroller = document.querySelector("#rail-body");
        return scroller.scrollTop > 300;
      });
      // A reader at rest: past paintKeepingPlace's scroll-settle window.
      await page.waitForTimeout(400);
      await frames(page);
    }
    const offsetOf = () => page.locator(marker).evaluate((message) =>
      message.getBoundingClientRect().top - document.querySelector("#rail-body").getBoundingClientRect().top);
    const before = await offsetOf();
    await publishOlderLongPage(page);
    await page.waitForSelector('#rail-body .thread-unread-line');
    await frames(page);
    const after = await longPosition(page);
    expect(after.lines).toBe(1);
    expect(after.lineBefore).toBe(LONG_CURSOR + 1);
    if (scrolled) {
      expect(Math.abs((await offsetOf()) - before)).toBeLessThanOrEqual(1);
    } else {
      expectNewHeadroom((await currentPosition(page)).lineOffset, JSON.stringify(after));
    }
  }, viewport);
}, 30_000);

async function activityBar(page, expand = false) {
  await page.evaluate(() => window.__layoutModules.cache.mergeCachedAtomically(
    { deviceId: "opening-device", entityId: "project-run", kind: "row" }, row => ({
      ...row, agents: [{ ...row.agents[0], surfaces: { subagents: [{ id: "review", label: "Review", state: "running" }] } }],
    })));
  const button = page.locator('[data-floating-panel="subagents"]');
  await button.waitFor();
  if (expand) {
    await button.click();
    await page.locator(".floating-panels-layer .surface-row").first().waitFor();
  }
  await frames(page);
}

async function lineGap(page) {
  return page.locator("#rail-body").evaluate(el => {
    const top = Math.max(el.getBoundingClientRect().top, ...[".rail-head", ".floating-panels-layer"]
      .map(sel => document.querySelector(sel).getBoundingClientRect().bottom));
    return el.querySelector(".thread-unread-line")?.getBoundingClientRect().top - top;
  });
}

async function openWith(page, basePath, seed) {
  page.setDefaultTimeout(4000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await loadShell(page, basePath);
  await page.evaluate(seedChat, seed);
  await page.evaluate(startCachedShell, chatHash);
  await page.locator('#rail-body [data-sequence="30"]').waitFor();
  await frames(page);
}

async function arrive(page, { sequence = 31, tall = true, unread = 1, role = "agent" } = {}) {
  await page.evaluate(async ({ sequence, tall, unread, role, address }) => {
    const { mergeCachedAtomically } = window.__layoutModules.cache;
    await mergeCachedAtomically({ deviceId: address.deviceId, entityId: address.entityId, kind: "row" }, row => ({
      ...row, agents: [{ ...row.agents[0], unread_count: unread }],
    }));
    const body = tall ? "First paragraph of the reply.\n\n" + "More details follow.\n\n".repeat(48) : "Ready for review.";
    await mergeCachedAtomically(address, thread => ({ ...thread, deliveredSequence: sequence,
      items: [...thread.items, { type: "message", data: { sequence, role, body } }] }));
  }, { sequence, tall, unread, role, address: longAddress });
  await page.locator(`#rail-body [data-sequence="${sequence}"]`).waitFor();
  await frames(page);
}

for (const size of [viewport, { width: 390, height: 844 }]) {
  const check = (label, run) => it(`${label} at ${size.width}px`, () => session.withPage(run, size), 30_000);
  for (const { read, newest, requests, first } of [
    { read: 5000, newest: 5200, requests: [5000, 5100], first: 5001 },
    { read: 5200, newest: 5200, requests: [30], first: 5101 },
    { read: 40, newest: 60, requests: [30], first: 2 },
  ]) {
    check(`opens after reading through ${read} elsewhere without walking read history`, async ({ page, basePath }) => {
      await openWith(page, basePath, { readThrough: read, unread: newest - read, activity: true });
      const result = await page.evaluate(async ({ address, newest, read }) => {
        const { sync, cache } = window.__layoutModules;
        const asked = [];
        const call = async (_, { after_sequence: after, limit, newest: tail }) => {
          asked.push(after);
          if (asked.length > 2) throw new Error("walked already-read history");
          const start = tail ? Math.max(newest - limit, after) : after;
          const items = Array.from({ length: Math.min(limit, newest - start) }, (_, i) => ({
            type: "message", data: { sequence: start + i + 1, role: "agent", body: "Another device" },
          }));
          return { items, has_more: newest - after > limit, thread_last_sequence: newest };
        };
        await sync.syncThreadWindow({ ...address, agentId: address.sub, unreadAfter: newest > read ? read : null, call });
        return { asked, floor: (await cache.readCached(address)).value.items[0].data.sequence };
      }, { address: longAddress, newest, read });
      expect(result).toEqual({ asked: requests, floor: first });
      await page.locator(`#rail-body [data-sequence="${newest}"]`).waitFor();
      await frames(page);
      const position = await longPosition(page);
      if (newest === read) {
        expect(position.lines).toBe(0);
        expect(position.bottomGap).toBeLessThanOrEqual(1);
      } else {
        expect(position.lineBefore).toBe(read + 1);
        expectNewHeadroom(await lineGap(page));
      }
    });
  }

  check("leaves room to open and jump to one short unread reply", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 29, activity: true });
    expectNewHeadroom(await lineGap(page));
    await page.locator("#rail-body").evaluate(el => { el.scrollTop = 600; });
    await page.getByRole("button", { name: "Jump to unread (1)" }).click();
    await frames(page);
    expectNewHeadroom(await lineGap(page));
  });

  check("keeps the very first message clear of expanded activity", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 1, activity: true });
    await activityBar(page, true);
    expectNewHeadroom(await lineGap(page));
  });

  check("keeps the first unread reply clear of expanded activity when later actions fold", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 1, activity: true, folded: true });
    await page.locator("#rail-body .thread-activity-run").first().waitFor();
    await activityBar(page, true);
    expectNewHeadroom(await lineGap(page));
  });

  check("keeps Unread visible when activity appears and grows", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 11 });
    await activityBar(page);
    expectNewHeadroom(await lineGap(page));
    await activityBar(page, true);
    expectNewHeadroom(await lineGap(page));
  });

  check("publishes the oldest page first, then holds its line as the rest arrive", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 30, unread: 202, activity: true });
    const first = await page.evaluate(async address => {
      const { sync, cache } = window.__layoutModules;
      const all = Array.from({ length: 202 }, (_, i) => ({ type: "message",
        data: { sequence: 31 + i, role: "agent", body: `Review update ${i + 1}` } }));
      const gate = new Promise(resolve => { window.continueSync = resolve; });
      let calls = 0;
      const call = async (_, params) => {
        if (calls++) await gate;
        const rows = all.filter(item => item.data.sequence > params.after_sequence);
        const items = params.newest ? rows.slice(-params.limit) : rows.slice(0, params.limit);
        return { items, has_more: items.length < rows.length, thread_last_sequence: 232 };
      };
      window.syncing = sync.syncThreadWindow({ ...address, agentId: address.sub, call });
      while ((await cache.readCached(address)).value.deliveredSequence === 30) await new Promise(requestAnimationFrame);
      const held = (await cache.readCached(address)).value;
      return [held.items.find(item => item.data.sequence > 30).data.sequence, held.deliveredSequence];
    }, longAddress);
    expect(first).toEqual([31, 130]);
    await page.locator('#rail-body [data-sequence="31"]').waitFor();
    await frames(page);
    expectNewHeadroom(await lineGap(page));
    await page.evaluate(() => { window.continueSync(); return window.syncing; });
    await page.locator('#rail-body [data-sequence="232"]').waitFor();
    await frames(page);
    expectNewHeadroom(await lineGap(page));
  });

  check("stops a long arrival at Unread and holds through later paints", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 30, activity: true });
    await arrive(page);
    expectNewHeadroom(await lineGap(page));
    await arrive(page, { sequence: 32, unread: 2 });
    expectNewHeadroom(await lineGap(page));
  });

  check("starts a new burst after the reader scrolls through the last one", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 30 });
    await arrive(page);
    await page.locator("#rail-body").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await frames(page);
    await page.evaluate(() => window.__layoutModules.cache.mergeCachedAtomically(
      { deviceId: "opening-device", entityId: "project-run", kind: "row" }, row => ({
        ...row, agents: [{ ...row.agents[0], unread_count: 0, read_through_sequence: 31 }],
      })));
    await frames(page);
    await arrive(page, { sequence: 32 });
    expect((await longPosition(page)).lineBefore).toBe(32);
    expectNewHeadroom(await lineGap(page));
  });

  check("follows short replies and stops before a tall one even before the count arrives", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 30 });
    expect((await currentPosition(page)).bottomGap).toBeLessThanOrEqual(1);
    await arrive(page, { tall: false, unread: 0 });
    expect((await currentPosition(page)).bottomGap).toBeLessThanOrEqual(1);
    await arrive(page, { sequence: 32, unread: 0 });
    expectNewHeadroom(await lineGap(page));
  });

  check("offers a mint jump above the composer without moving a reader in history", async ({ page, basePath }) => {
    await openWith(page, basePath, { readThrough: 30 });
    const body = page.locator("#rail-body");
    await body.evaluate(el => { el.scrollTop = 600; });
    await frames(page);
    const before = (await currentPosition(page)).scrollTop;
    await arrive(page);
    await arrive(page, { sequence: 32, unread: 2 });
    expect((await currentPosition(page)).scrollTop).toBe(before);
    const pill = page.getByRole("button", { name: "Jump to unread (2)" });
    await pill.waitFor();
    for (const theme of ["dark", "light"]) {
      const geometry = await pill.evaluate((el, theme) => {
        document.documentElement.dataset.theme = theme;
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        return { height: box.height, color: style.color, fill: style.backgroundColor,
          clear: box.bottom <= document.querySelector("#rail-footer").getBoundingClientRect().top };
      }, theme);
      expect(geometry).toMatchObject({ clear: true, fill: "rgb(90, 255, 194)", height: expect.any(Number) });
      expect(geometry.height).toBeGreaterThanOrEqual(44);
    }
    await pill.focus();
    await page.keyboard.press("Enter");
    await frames(page);
    expectNewHeadroom(await lineGap(page));
    expect(await pill.isVisible()).toBe(false);
    await activityBar(page, true);
    expectNewHeadroom(await lineGap(page));
  });
}
