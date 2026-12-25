// The task's own message and its controls in a real browser (#467): one row of
// controls that wraps, menus nothing covers, a long body folded, and where the
// conversation opens with the message above it.

import { afterAll, beforeAll, expect, it } from "vitest";
import { columns, comment, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { copyIconInsets, misplacedCopyIcons } from "./copyButtonsFixture.mjs";

const modules = { chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js", support: "src/core/taskChecklistSupport.js",
  alerts: "src/core/alertCache.js" };
const DEVICE = "chat-device", PROJECT = "chat-project", TASK = "chat-task", PROJECT_KEY = `${DEVICE}|${PROJECT}`;
const AGENT = { kind: "agent", agent_id: "chat-agent" };
const STYLES = `html, body { height:100%; margin:0; } #frame { display:flex; height:100vh; }
  #conversation-host { display:flex; flex-direction:column; min-width:0; min-height:0; } #task-chat { flex:1 1 auto; min-height:0; }`;
const markup = (width) => `<div id="frame"><div id="conversation-host" data-conversation="task"
  style="${width ? `flex:0 0 ${width}px; margin-left:auto` : "flex:1 1 auto"}"><div id="task-chat"></div></div></div>`;
const id = (prefix, number) => `${prefix}-01M37FGQD48628P29BG1A4B${String(number).padStart(3, "0")}`;
const BODY = "Tasks are missing many of their controls in the chat panel. There is no way to edit **status**, priority, etc.";
const LONG = Array.from({ length: 40 }, (_, line) => `Paragraph ${line + 1} of a long brief.`).join("\n\n");
const said = (count) => Array.from({ length: count }, (_, index) => comment({
  id: id("tc", index + 1), task_id: TASK, created_at: new Date(Date.UTC(2026, 7, 21, 9, index)).toISOString(),
  body: `Note ${index + 1}. The list keeps its place while the conversation opens beside it.`,
  ...(index % 2 ? { author: AGENT } : {}),
}));
const task = (over = {}) => wireTask({
  id: TASK, project_id: PROJECT, number: 467, title: "Full task controls in the chat panel", status: "in_progress",
  priority: "high", labels: ["alpha", "chat"], assignee: AGENT, body: BODY, read_through: id("tc", 20), unread_count: 0,
  links: { workspace_ids: [], branches: ["build/task-controls"], commits: [], conversation_ids: [], parent_task_id: null },
  ...over,
});
const feed = {
  projects: [{ deviceId: DEVICE, projectKey: PROJECT_KEY, project_id: PROJECT, name: "Build" }],
  workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "controls", projectKey: PROJECT_KEY, entity_id: "run-1" }],
  items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "chat-agent", ordinal: 1 }] }],
};
const PHONE = { width: 390, height: 844 }, DESKTOP = { width: 1280, height: 800 };

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

async function openChat(page, basePath, { width = 0, record, levels = false }) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, markup(width), { basePath, styles: STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ ids, header, record, feed, columns, levels }) => {
    document.body.dataset.layout = header === "compact" ? "two" : "workspace";
    document.body.dataset.panelFace = "detail";
    const { chat, tracker, support, alerts } = window.__layoutModules;
    await tracker.writeTasksRecord(ids.DEVICE, ids.PROJECT, tracker.tasksRecord([record.task], columns));
    await tracker.writeTaskRecord(ids.DEVICE, ids.PROJECT, ids.TASK, record);
    await support.rememberTaskChecklistSupport(ids.DEVICE, { tasks: { bodyPrecondition: true } });
    if (levels) await alerts.rememberAlertSupport(ids.DEVICE, { alerts: { v1: true } });
    window.__bar = [];
    new MutationObserver(() => {
      const [crumb, more] = [".task-chat-crumb", "[data-task-more]"].map((part) => document.querySelector(part)?.getBoundingClientRect());
      window.__bar.push({ crumb: crumb.width, more: more ? more.left : null, bell: Boolean(document.querySelector("[data-level-bell]")) });
    }).observe(document.querySelector("#task-chat"), { childList: true, subtree: true });
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: ids.DEVICE, projectId: ids.PROJECT, projectKey: ids.PROJECT_KEY, taskId: ids.TASK,
      callRpc: (method) => (/^tasks\.(get|update)$/.test(method) ? new Promise(() => {}) : Promise.resolve({})),
      feed: () => feed, header, hosted: true, backLabel: "Inbox",
    });
  }, { ids: { DEVICE, PROJECT, TASK, PROJECT_KEY }, header: width ? "compact" : "single", record, feed, columns: columns(), levels });
  await page.locator("[data-task-chat-message]:not([hidden]) .task-page-body").waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // The record replaces the preview in the header, whose sizes land a frame late
  // even with reduced motion (styles.css, the .01ms fallback).
  await page.waitForFunction(() => document.querySelector(".task-chat-header").getAnimations({ subtree: true }).length === 0);
}
const box = (page, selector) => page.locator(selector).first().evaluate((el) => {
  const { left, right, top, bottom, height } = el.getBoundingClientRect();
  return { left, right, top, bottom, height };
});
const scroller = (page) => page.locator("[data-task-chat-scroll]").evaluate((el) => ({
  top: el.scrollTop, end: el.scrollHeight - el.clientHeight, sideways: el.scrollWidth > el.clientWidth,
}));
const onTop = (page, selector) => page.locator(selector).evaluate((el) => {
  const { left, right, top, bottom } = el.getBoundingClientRect();
  const inside = top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth;
  return inside && el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
});

it.each([["390", PHONE, 0], ["1280", DESKTOP, 560]])("opens a new task on its own message, controls above it, at %s", async (name, viewport, width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { width, record: { task: task({ read_through: null }), timeline: said(20) } });
    await captureLayout(page, `task-chat-message-${name}.png`);
    const [scroll, header, card, first] = [await scroller(page), await box(page, ".task-chat-header"),
      await box(page, "[data-task-chat-message] .task-comment-card"), await box(page, ".task-chat-message .task-comment-card")];
    expect(scroll.top).toBe(0);
    expect(scroll.sideways).toBe(false);
    expect(card.top).toBeGreaterThanOrEqual(header.bottom);
    expect(first.top).toBeGreaterThan(card.bottom);
    expect([card.left, card.right]).toEqual([first.left, first.right]);
    // The header stays a header.
    expect(header.height).toBeLessThan(190);
    const status = await box(page, "[data-task-status-chip]"), priority = await box(page, "[data-task-priority-chip]");
    expect(Math.abs(status.top - priority.top)).toBeLessThanOrEqual(2);
  }, viewport);
}, 60_000);

it.each([["390", PHONE, 0], ["1280", DESKTOP, 560]])("opens its menus over the conversation, whole, at %s", async (name, viewport, width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { width, record: { task: task(), timeline: said(20) } });
    await page.locator("[data-task-status-chip]").click();
    await captureLayout(page, `task-chat-status-${name}.png`);
    expect(await onTop(page, '.task-meta [data-action="done"]')).toBe(true);
    await page.locator('.task-meta [data-action="in_review"]').click();
    await expect.poll(() => page.locator("[data-task-status-chip]").getAttribute("aria-label")).toBe("Status: In review");
    await page.locator("[data-task-more]").click();
    await captureLayout(page, `task-chat-more-${name}.png`);
    expect(await onTop(page, '[data-action="edit-body"]')).toBe(true);
    expect(await onTop(page, '[data-action="copy-link"]')).toBe(true);
    await page.locator('[data-action="info"]').click();
    await captureLayout(page, `task-chat-info-${name}.png`);
    expect(await page.locator("#task-info-scrim [role=dialog]").isVisible()).toBe(true);
  }, viewport);
}, 60_000);

// The short branch fits beside the chips with little to spare, so a control that
// took width from their row would push it to another line.
const LONG_BRANCH = "build/task-controls", SHORT_BRANCH = "build/chat-app";
it.each([
  ["390", PHONE, 0, LONG_BRANCH], ["1280", DESKTOP, 560, LONG_BRANCH], ["1280-short-branch", DESKTOP, 560, SHORT_BRANCH],
])("offers the task's level beside More in the bar, moving nothing, at %s", async (name, viewport, width, branch) => {
  const links = { ...task().links, branches: [branch] };
  const record = { task: task({ level: "messages", watched: true, links }), timeline: said(20) };
  const headerHeight = async (page) => (await box(page, ".task-chat-header")).height;
  let without;
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { width, record });
    await captureLayout(page, `task-chat-level-before-${name}.png`);
    without = await headerHeight(page);
    expect(await page.locator("[data-level-bell]").count()).toBe(0);
  }, viewport);
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { width, record, levels: true });
    const button = page.locator("[data-level-bell]");
    await button.waitFor();
    expect(await headerHeight(page)).toBe(without);
    // The bell comes later than the rest of the bar, into a place kept for it.
    const seen = await page.evaluate(() => window.__bar);
    expect(new Set(seen.map(({ bell }) => bell))).toEqual(new Set([false, true]));
    expect(new Set(seen.map(({ crumb }) => crumb)).size, JSON.stringify(seen)).toBe(1);
    expect(new Set(seen.map(({ more }) => more).filter((left) => left !== null)).size, JSON.stringify(seen)).toBe(1);
    const [level, more] = [await box(page, "[data-level-bell]"), await box(page, "[data-task-more]")];
    expect(level.top).toBeCloseTo(more.top, 0);
    expect(level.right).toBeLessThanOrEqual(more.left);
    expect(level.height).toBe(more.height);
    expect(await page.locator(".task-chat-details").locator("[data-level-bell], [data-task-more]").count()).toBe(0);
    const chips = await box(page, "[data-task-status-chip]");
    expect(more.bottom).toBeLessThanOrEqual(chips.top);
    expect((await scroller(page)).sideways).toBe(false);
    await captureLayout(page, `task-chat-level-${name}.png`);
    await button.click();
    await captureLayout(page, `task-chat-level-open-${name}.png`);
    for (const choice of ["messages", "alerts", "muted"]) expect(await onTop(page, `[data-action="level:${choice}"]`)).toBe(true);
  }, viewport);
}, 60_000);

it("opens a read task at the end and an unread one at the Unread line, with a long message above", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { record: { task: task({ body: LONG }), timeline: said(20) } });
    const read = await scroller(page);
    expect(read.top).toBeGreaterThanOrEqual(read.end - 2);
  }, PHONE);
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { record: { task: task({ body: LONG, read_through: id("tc", 9), unread_count: 5 }), timeline: said(20) } });
    const [unread, scroll] = [await box(page, "[data-task-chat-unread]"), await box(page, "[data-task-chat-scroll]")];
    expect(unread.top).toBeGreaterThanOrEqual(scroll.top);
    expect(unread.bottom).toBeLessThan(scroll.top + scroll.height / 2);
  }, PHONE);
}, 60_000);

it("folds a long message behind Show more", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { record: { task: task({ body: LONG, read_through: null }), timeline: said(4) } });
    await page.waitForTimeout(300); // what the bridge can do has been read, and painted
    await captureLayout(page, "task-chat-message-folded-390.png");
    expect((await scroller(page)).top).toBe(0);
    const toggle = page.locator("[data-task-chat-message] [data-task-body-toggle]");
    expect(await toggle.textContent()).toBe("Show more");
    const folded = (await box(page, "[data-task-chat-message]")).height;
    expect(folded).toBeLessThan(PHONE.height);
    await toggle.click();
    expect((await box(page, "[data-task-chat-message]")).height).toBeGreaterThan(folded * 2);
    await toggle.click();
    expect((await box(page, "[data-task-chat-message]")).height).toBeCloseTo(folded, 0);
  }, PHONE);
}, 60_000);

it("keeps a reader on the message when it grows under them", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const opened = { read_through: null, body: "A short brief." };
    await openChat(page, basePath, { record: { task: task(opened), timeline: said(20) } });
    await page.evaluate(({ ids, record }) => window.__layoutModules.tracker.writeTaskRecord(ids.DEVICE, ids.PROJECT, ids.TASK, record), {
      ids: { DEVICE, PROJECT, TASK }, record: { task: task({ ...opened, body: LONG, version: 9 }), timeline: said(20) },
    });
    await page.locator("[data-task-chat-message] [data-task-body-toggle]").waitFor();
    expect((await scroller(page)).top).toBe(0);
  }, PHONE);
}, 60_000);

// A finger's button is wider than the card's own margin leaves room for, and a
// folded brief cuts off whatever passes its edge (#545).
it.each([["390", { ...PHONE, hasTouch: true }, 0], ["1280", DESKTOP, 560]])("sets the copy icon as far in as the sender's icon, folded or not, at %s", async (name, viewport, width) => {
  await session.withPage(async ({ page, basePath }) => {
    const body = `> A quote at the head of a long brief.\n\n\`\`\`js\nsave();\n\`\`\`\n\n${LONG}`;
    await openChat(page, basePath, { width, record: { task: task({ body, read_through: null }), timeline: said(4) } });
    await page.locator("[data-task-body-clip][data-collapsed]").waitFor();
    await page.locator(".task-comment-card:has(.message-copy)").last().hover();
    await captureLayout(page, `task-chat-copy-${name}.png`);
    const insets = await copyIconInsets(page);
    expect(insets.map(({ button }) => button)).toEqual(expect.arrayContaining(["Copy quote in md-quote", "Copy code in md-code-block"]));
    expect(insets.filter(({ avatar }) => avatar).length).toBeGreaterThan(1);
    expect(misplacedCopyIcons(insets)).toEqual([]);
    expect(new Set(insets.map(({ size }) => size))).toEqual(new Set([viewport.hasTouch ? 44 : 24]));
  }, viewport);
}, 60_000);
