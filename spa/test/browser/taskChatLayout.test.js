// The task conversation in a real browser (#1665, under #1661): where its
// parts stand in the two headers, where the transcript opens, and that the
// reader's place is theirs when a run opens or a comment arrives. The jsdom
// suite (test/taskChat.test.js) holds the behaviour; this holds the geometry.

import { afterAll, beforeAll, expect, it } from "vitest";
import { comment as wireComment, event as wireEvent, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { events: "src/core/changeEvents.js", chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js" };
const DEVICE = "chat-device", PROJECT = "chat-project", TASK = "chat-task", PROJECT_KEY = `${DEVICE}|${PROJECT}`;
const AGENT = { kind: "agent", agent_id: "chat-agent" };
const STYLES = `
  html, body { height:100%; margin:0; }
  #frame { display:flex; height:100vh; }
  #list { flex:1 1 0; min-width:0; }
  #conversation-host { display:flex; flex-direction:column; min-width:0; min-height:0; }
  #task-chat { flex:1 1 auto; min-height:0; }
`;
const markup = (width) => `<div id="frame">${width ? '<div id="list"></div>' : ""}
  <div id="conversation-host" data-conversation="task" style="${width ? `flex:0 0 ${width}px` : "flex:1 1 auto"}"><div id="task-chat"></div></div></div>`;

const id = (prefix, number) => `${prefix}-01M37FGQD48628P29BG1A4B${String(number).padStart(3, "0")}`;
const at = (number) => new Date(Date.UTC(2026, 7, 21, 9, number)).toISOString();
const said = (number, over = {}) => wireComment({
  id: id("tc", number), task_id: TASK, created_at: at(number),
  body: `Note ${number}. The list keeps its place while the conversation opens beside it, and the reply box stays where it is.`,
  ...over,
});
const did = (number, over = {}) => wireEvent({ id: id("te", number), task_id: TASK, at: at(number), actor: AGENT, ...over });

/** Twenty-four comments, alternating between the reader and the agent, with
 *  three of the agent's own actions in a row after the eighth. */
function timeline(count = 24) {
  const rows = [wireEvent({ id: id("te", 0), task_id: TASK, at: at(0), kind: "created", actor: { kind: "user" } })];
  for (let number = 1; number <= count; number += 1) {
    rows.push(said(number * 2, number % 2 ? {} : { author: AGENT }));
    if (number === 8) {
      rows.push(did(17, { kind: "moved", payload: { from: "backlog", to: "in_progress" } }));
      rows.push(did(18, { kind: "labelled", payload: { added: ["inbox"] }, at: new Date(Date.UTC(2026, 7, 21, 9, 17, 40)).toISOString() }));
      rows.push(did(19, { kind: "labelled", payload: { added: ["chat"] }, at: new Date(Date.UTC(2026, 7, 21, 9, 18, 42)).toISOString() }));
    }
  }
  return rows;
}
const task = (over = {}) => wireTask({
  id: TASK, project_id: PROJECT, number: 1639, title: "Open a task from the inbox without leaving the list",
  status: "in_progress", assignee: AGENT, read_through: id("tc", 48), unread_count: 0,
  links: { workspace_ids: [], branches: ["build/inbox-chat"], commits: [], conversation_ids: [], parent_task_id: null },
  ...over,
});
const feed = {
  projects: [{ deviceId: DEVICE, projectKey: PROJECT_KEY, project_id: PROJECT, name: "Build" }],
  workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "inbox-chat", projectKey: PROJECT_KEY, entity_id: "run-1" }],
  items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "chat-agent", ordinal: 1 }] }],
};

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

async function openChat(page, basePath, { header = "single", width = 0, record, earlier, reducedMotion = "reduce" }) {
  await page.emulateMedia({ reducedMotion });
  await mountLayout(page, markup(width), { basePath, styles: STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ ids, header, record, feed, earlier }) => {
    // Mirror the shell's visible detail pane when mounting the chat on its own.
    document.body.dataset.layout = header === "compact" ? "two" : "workspace";
    document.body.dataset.panelFace = "detail";
    const { chat, tracker, events } = window.__layoutModules;
    if (earlier) await events.greetBridge(async () => ({
      api_version: "3.24.0", capabilities: ["tasks.timelinePaged"], push_events: false,
    }), { deviceId: ids.DEVICE });
    const released = new Promise(resolve => { window.releaseEarlier = resolve; });
    window.olderReads = [];
    await tracker.writeTaskRecord(ids.DEVICE, ids.PROJECT, ids.TASK, record);
    window.__writeTask = (next) => tracker.writeTaskRecord(ids.DEVICE, ids.PROJECT, ids.TASK, next);
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: ids.DEVICE, projectId: ids.PROJECT, projectKey: ids.PROJECT_KEY, taskId: ids.TASK,
      callRpc: async (method, params) => {
        if (method !== "tasks.get") return {};
        if (!earlier || !params.before) return new Promise(() => {});
        window.olderReads.push(params.before);
        await released;
        return { task: record.task, timeline: earlier, has_more: false };
      },
      feed: () => feed, header, backLabel: "Inbox",
    });
  }, { ids: { DEVICE, PROJECT, TASK, PROJECT_KEY }, header, record, feed, earlier });
  await page.locator(".task-chat-message").first().waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** Runs in the page: the boxes the checks compare. */
function boxes() {
  const box = (selector) => {
    const element = document.querySelector(selector);
    if (!element || !element.getClientRects().length) return null;
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  };
  const scroller = document.querySelector("[data-task-chat-scroll]");
  return {
    host: box("#task-chat"), header: box(".task-chat-header"), back: box("[data-task-chat-back]"),
    crumb: box("[data-task-chat-crumb]"), title: box("[data-task-chat-title]"), identity: box("[data-task-chat-identity]"),
    open: box("a.task-chat-crumb-number"), scroll: box("[data-task-chat-scroll]"), composer: box("[data-task-composer]"),
    card: box(".task-chat-message > .task-comment-card"),
    avatar: box(".task-chat-message .task-comment-author > :is(.task-avatar, .chat-avatar)"),
    name: box(".task-chat-message .task-actor-name"),
    body: box(".task-chat-message .task-chat-body"), send: box("[data-task-chat-send]"),
    unread: box("[data-task-chat-unread]"), unreadLabel: box("[data-task-chat-unread] span"),
    scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
    overflowsSideways: scroller.scrollWidth > scroller.clientWidth || document.documentElement.scrollWidth > innerWidth,
    viewport: { width: innerWidth, height: innerHeight },
  };
}

it("replaces a focused reply in a narrow side panel and restores its selection", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const record = { task: task(), timeline: timeline() };
    await openChat(page, basePath, { header: "compact", width: 320, record });
    const field = page.locator("[data-task-composer] textarea");
    await field.fill("Finish this thought");
    await field.evaluate(node => node.setSelectionRange(7, 11));
    const write = (status) => page.evaluate(next => window.__writeTask(next), { ...record, task: task({ status }) });
    await write("closed");
    const button = page.getByRole("button", { name: "Change status", exact: true });
    await button.waitFor();
    expect(await button.evaluate(node => node === document.activeElement)).toBe(true);
    expect(await field.isVisible()).toBe(false);
    const bounds = await page.evaluate(boxes);
    expect(bounds.send).toBeNull();
    const action = await button.boundingBox();
    expect(action.x + action.width).toBeLessThanOrEqual(bounds.host.right);
    await write("ready");
    await field.waitFor();
    expect(await field.evaluate(node => [node === document.activeElement, node.value, node.selectionStart, node.selectionEnd]))
      .toEqual([true, "Finish this thought", 7, 11]);
  }, { width: 1280, height: 800 });
}, 30_000);

it("stands the single-panel header, transcript and reply box in one column on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { record: { task: task(), timeline: timeline() } });
    const seen = await page.evaluate(boxes);
    await captureLayout(page, "task-chat-single-390.png");

    // The number stays in the breadcrumb with a full-height target.
    expect(seen.back.left).toBeGreaterThanOrEqual(seen.host.left);
    expect(seen.crumb.left).toBeGreaterThan(seen.back.right);
    expect(await page.locator("[data-task-chat-crumb]").innerText()).toMatch(/^Build\s*\/\s*#1639$/);
    expect(seen.open.right).toBeLessThanOrEqual(seen.crumb.right);
    expect(seen.open.height).toBeGreaterThanOrEqual(seen.back.height);
    expect(Math.abs((seen.open.top + seen.open.bottom) / 2 - (seen.back.top + seen.back.bottom) / 2)).toBeLessThanOrEqual(1);
    const number = page.getByRole("link", { name: "Open #1639 in project" });
    const decoration = () => number.evaluate((link) => getComputedStyle(link).textDecorationLine);
    expect(await decoration()).toBe("none");
    await number.hover();
    expect(await decoration()).toBe("underline");
    await page.locator("a.chat-head-project").focus();
    await page.keyboard.press("Tab");
    expect(await number.evaluate((link) => link === document.activeElement && getComputedStyle(link).outlineStyle === "solid")).toBe(true);
    // The title is its own block beneath that row, then who it is with.
    expect(seen.title.top).toBeGreaterThanOrEqual(seen.back.bottom);
    expect(seen.identity.top).toBeGreaterThanOrEqual(seen.title.bottom);
    // The transcript scrolls between the header and the reply box.
    expect(seen.scroll.top).toBeCloseTo(seen.header.bottom, 0);
    expect(seen.composer.top).toBeCloseTo(seen.scroll.bottom, 0);
    expect(seen.composer.bottom).toBeCloseTo(seen.viewport.height, 0);
    expect(seen.scrollHeight).toBeGreaterThan(seen.clientHeight);
    expect(seen.overflowsSideways).toBe(false);
    // Everything is read: it opens at the end.
    expect(seen.scrollTop + seen.clientHeight).toBeGreaterThanOrEqual(seen.scrollHeight - 2);
    expect([seen.avatar.width, seen.avatar.height]).toEqual([18, 18]);
    expect(seen.card.left).toBeCloseTo(seen.title.left, 0);
    expect(seen.avatar.left).toBeCloseTo(seen.card.left + 13, 0);
    expect(seen.name.left).toBeCloseTo(seen.avatar.right + 6, 0);
    expect(seen.body.left).toBeCloseTo(seen.avatar.left, 0);
    expect([seen.send.width, seen.send.height]).toEqual([36, 36]);
    // An empty reply box is one line, its controls beside it.
    expect(seen.composer.height).toBeLessThan(80);
    expect(await page.getByPlaceholder(/reply to task/i).count()).toBe(1);
  }, { width: 390, height: 844 });
}, 60_000);

it("keeps the title and the icons on one row in two columns, with only the number from the breadcrumb", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { header: "compact", width: 560, record: { task: task(), timeline: timeline() } });
    const seen = await page.evaluate(boxes);
    await captureLayout(page, "task-chat-compact-1280.png");

    expect(seen.back).toBeNull();
    expect(await page.locator("[data-task-chat-crumb]").innerText()).toBe("#1639");
    expect(seen.host.width).toBe(560);
    expect(seen.title.left).toBeCloseTo(seen.host.left + 20, 0);
    expect(seen.open.right).toBeCloseTo(seen.host.right - 20, 0);
    expect(seen.title.top).toBeLessThan(seen.open.bottom);
    expect(seen.title.right).toBeLessThanOrEqual(seen.open.left);
    expect(seen.composer.bottom).toBeCloseTo(seen.viewport.height, 0);
    expect(seen.overflowsSideways).toBe(false);

    // The shell changes layout without remounting: the same chat, the other header.
    await page.evaluate(() => {
      document.body.dataset.layout = "one";
      window.__chat.setHeader("single");
    });
    const single = await page.evaluate(boxes);
    expect(single.back).not.toBeNull();
    expect(single.title.top).toBeGreaterThanOrEqual(single.back.bottom);
  }, { width: 1280, height: 800 });
}, 60_000);

it("opens at the Unread divider, drawn as one rule with its label at the right", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const rows = timeline();
    await openChat(page, basePath, { record: { task: task({ read_through: id("tc", 18), unread_count: 8 }), timeline: rows } });
    const seen = await page.evaluate(boxes);
    await captureLayout(page, "task-chat-unread-390.png");

    expect(seen.unread.top).toBeGreaterThanOrEqual(seen.scroll.top);
    expect(seen.unread.bottom).toBeLessThan(seen.scroll.top + seen.scroll.height / 2);
    expect(seen.unreadLabel.right).toBeCloseTo(seen.unread.right, 0);
    expect(seen.unreadLabel.left).toBeGreaterThan(seen.unread.left + seen.unread.width / 2);
    // The first message from someone else after the mark is the one under it.
    expect(await page.locator("[data-task-chat-unread] + li .task-chat-body").textContent()).toContain("Note 20.");
  }, { width: 390, height: 844 });
}, 60_000);

it("opens a run where it is pressed, at once under reduced motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { record: { task: task(), timeline: timeline() } });
    const run = page.locator("[data-task-chat-run]");
    await run.scrollIntoViewIfNeeded();
    const place = () => page.evaluate(() => ({
      top: document.querySelector("[data-task-chat-run]").getBoundingClientRect().top,
      clip: document.querySelector(".task-chat-run-clip").getBoundingClientRect().height,
      list: document.querySelector(".task-chat-run-list").scrollHeight,
      scrollTop: document.querySelector("[data-task-chat-scroll]").scrollTop,
    }));
    const press = () => run.click();
    expect(await page.locator(".task-chat-run-clip").evaluate(el => getComputedStyle(el).transitionDuration)).toBe("0s");
    const closed = await place();
    expect(await run.textContent()).toContain("3 actions · 1m 42s");
    expect(closed.clip).toBe(0);

    await press();
    const opened = await place();
    expect(await run.getAttribute("aria-expanded")).toBe("true");
    await captureLayout(page, "task-chat-run-open-390.png");
    expect(Math.abs(opened.clip - opened.list)).toBeLessThan(1);
    expect(opened.clip).toBeGreaterThan(40);
    expect(opened.top).toBe(closed.top);
    expect(opened.scrollTop).toBe(closed.scrollTop);

    await press();
    expect(await run.getAttribute("aria-expanded")).toBe("false");
    expect(await place()).toEqual(closed);
  }, { width: 390, height: 844 });
}, 60_000);

it("animates only the arriving reply on the shared motion tokens", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { reducedMotion: "no-preference", record: { task: task(), timeline: timeline() } });
    // Nothing moves at first paint, and nothing loops.
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    const motion = await page.evaluate(() => ({
      clip: getComputedStyle(document.querySelector(".task-chat-run-clip")).transitionDuration,
      chevron: getComputedStyle(document.querySelector(".task-chat-run-chevron")).transitionDuration,
    }));
    expect(motion).toEqual({ clip: "0.19s", chevron: "0.12s" });

    await page.evaluate(() => {
      window.__arrivals = [];
      document.addEventListener("animationstart", (event) => {
        if (event.animationName === "chat-enter") window.__arrivals.push(event.target.dataset.taskChatRows);
      });
    });
    const updated = [...timeline(), said(60, { body: "One more." })];
    await page.evaluate((record) => window.__writeTask(record), { task: task(), timeline: updated });
    await page.locator(".task-chat-body", { hasText: "One more." }).waitFor();
    await page.waitForFunction(() => window.__arrivals.length && !document.querySelector(".chat-enter"), null, { timeout: 3000 });
    const renamed = task({ title: "Updated title" });
    await page.evaluate((record) => window.__writeTask(record), { task: renamed, timeline: updated });
    await page.getByText("Updated title", { exact: true }).waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate((record) => window.__writeTask(record), { task: renamed, timeline: [...updated, said(61, { body: "Quiet." })] });
    await page.locator(".task-chat-body", { hasText: "Quiet." }).waitFor();
    expect(await page.evaluate(() => window.__arrivals)).toEqual([id("tc", 60)]);
    expect(await page.locator(".chat-enter").count()).toBe(0);
  }, { width: 390, height: 844 });
}, 60_000);

it("reverses a task action in place and settles immediately when reduced motion turns on", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { reducedMotion: "no-preference", record: { task: task(), timeline: timeline() } });
    const run = page.locator("[data-task-chat-run]");
    await run.scrollIntoViewIfNeeded();
    const reversal = await run.evaluate(button => {
      const clip = document.getElementById(button.getAttribute("aria-controls"));
      const height = () => clip.getBoundingClientRect().height;
      button.focus({ preventScroll: true });
      button.click();
      const [expand] = clip.getAnimations();
      expand.pause();
      expand.currentTime = 80;
      const partial = height();
      button.click();
      const reversed = height();
      const [collapse] = clip.getAnimations();
      collapse.pause();
      return { partial, reversed, full: clip.firstElementChild.scrollHeight };
    });
    expect(reversal.partial).toBeGreaterThan(0);
    expect(reversal.partial).toBeLessThan(reversal.full);
    expect(Math.abs(reversal.reversed - reversal.partial)).toBeLessThan(1);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector(".task-chat-run-clip").getAnimations().length, null, { timeout: 3000 });
    expect(await page.locator(".task-chat-run-clip").evaluate(el => el.getBoundingClientRect().height)).toBe(0);
    expect(await run.evaluate(button => document.activeElement === button)).toBe(true);
  }, { width: 390, height: 844 });
}, 60_000);

it("leaves the reader where they are when a comment arrives, and follows one who is at the end", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { record: { task: task(), timeline: timeline() } });
    const scrollTop = () => page.evaluate(() => document.querySelector("[data-task-chat-scroll]").scrollTop);
    const atEnd = () => page.evaluate(() => {
      const scroller = document.querySelector("[data-task-chat-scroll]");
      return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    });
    await page.locator("[data-task-chat-scroll]").hover();
    await page.mouse.wheel(0, -600);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const reading = await scrollTop();
    expect(await atEnd()).toBeGreaterThan(300);

    await page.evaluate((record) => window.__writeTask(record), { task: task(), timeline: [...timeline(), said(60, { author: AGENT, body: "Arrived while reading." })] });
    await page.locator(".task-chat-body", { hasText: "Arrived while reading." }).waitFor();
    expect(await scrollTop()).toBe(reading);

    await page.mouse.wheel(0, 5000);
    // A paint writes no scroll position while the list is still moving under
    // the reader (core/paintKeepingPlace.js): let the wheel settle.
    await page.waitForTimeout(400);
    expect(await atEnd()).toBeLessThanOrEqual(2);
    await page.evaluate((record) => window.__writeTask(record), { task: task(), timeline: [...timeline(), said(60, { author: AGENT, body: "Arrived while reading." }), said(61, { body: "Arrived at the end." })] });
    await page.locator(".task-chat-body", { hasText: "Arrived at the end." }).waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await atEnd()).toBeLessThanOrEqual(2);
  }, { width: 390, height: 844 });
}, 60_000);

it("opens the mention menu above its button, inside the chat", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { header: "compact", width: 560, record: { task: task(), timeline: timeline() } });
    await page.locator("[data-task-chat-mention]").click();
    const menu = page.locator("[data-task-chat-mention-menu]");
    await menu.locator("[data-task-chat-mention-option]").first().waitFor();
    const seen = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
      return { menu: rect("[data-task-chat-mention-menu]"), press: rect("[data-task-chat-mention]"), host: rect("#task-chat") };
    });
    await captureLayout(page, "task-chat-mention-1280.png");
    expect(seen.menu.bottom).toBeLessThanOrEqual(seen.press.top);
    expect(seen.menu.left).toBeGreaterThanOrEqual(seen.host.left);
    expect(seen.menu.right).toBeLessThanOrEqual(seen.host.right);
    expect(seen.menu.top).toBeGreaterThanOrEqual(0);

    await menu.locator("[data-task-chat-mention-option]").first().click();
    expect(await page.getByPlaceholder(/reply to task/i).inputValue()).toMatch(/^@\S+ $/);
    expect(await menu.isHidden()).toBe(true);
  }, { width: 1280, height: 800 });
}, 60_000);

for (const width of [560, 320]) for (const theme of ["light", "dark"]) {
  it(`keeps the task chat reply and draft on one line at ${width} in ${theme}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const first = said(2, { author: AGENT, body: "Should we keep the search box visible when you switch projects? It would save a click and make it easier to search again." });
      const record = { task: task({ title: "Project search", body: "Make search available from the project header." }), timeline: [
        first, said(4, { body: "Yes, clear the search when the project changes.", reply_to: first.id }),
        said(6, { author: AGENT, body: "Should the keyboard shortcut work in the file viewer too?" }),
      ] };
      await openChat(page, basePath, { record });
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      const field = page.getByPlaceholder(/reply to task/i);
      await field.fill("Yes, that sounds good.");
      const reply = page.locator(`[data-reply-to="${id("tc", 6)}"]`);
      await reply.click();
      expect(await field.evaluate(el => el === document.activeElement)).toBe(true);
      await page.locator(".composer-reply .reply-quote").waitFor({ timeout: 3000 });
      if (width === 560) await reply.hover();
      expect((await page.evaluate(boxes)).overflowsSideways).toBe(false);
      await captureLayout(page, `task-chat-reply-${width}-${theme}.png`);
      await field.press("Escape");
      expect(await field.inputValue()).toBe("Yes, that sounds good.");
      await page.locator("[data-quote-jump]").click();
      await page.locator(".task-comment-target").waitFor({ timeout: 3000 });
    }, { width, height: 840, hasTouch: width === 320 });
  }, 40_000);
}

const taskScreens = [{ width: 1280, height: 800 }, { width: 390, height: 844, hasTouch: true }];
const writeChat = (page, rows, fields = {}) => page.evaluate((next) => window.__writeTask(next),
  { task: task({ watched: true, ...fields }), timeline: rows });

it.each(taskScreens)("holds the beginning of a long task reply and offers a keyboard jump from history at $width", async (viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(4000);
    const rows = timeline();
    await openChat(page, basePath, { record: { task: task({ watched: true }), timeline: rows } });
    const scroller = page.locator("[data-task-chat-scroll]");
    const distance = () => scroller.evaluate((pane) => pane.scrollHeight - pane.clientHeight - pane.scrollTop);
    expect(await distance()).toBeLessThanOrEqual(1);
    rows.push(said(49, { author: AGENT, body: "Short answer." }));
    await writeChat(page, rows);
    await page.getByText("Short answer.", { exact: true }).waitFor();
    expect(await distance()).toBeLessThanOrEqual(1);
    const read = { read_through: id("tc", 49) };
    await writeChat(page, rows, read);
    rows.push(said(50, { author: AGENT, body: "The first paragraph.\n\n" + "The rest of the report.\n\n".repeat(80) }));
    await writeChat(page, rows, { ...read, unread_count: 1 });
    await page.getByText("The first paragraph.", { exact: true }).waitFor();
    const divider = page.locator("[data-task-chat-unread]");
    const offset = () => divider.evaluate((line) => {
      const layer = document.querySelector(".floating-panels:not([hidden]) .floating-panels-layer");
      const edge = layer?.getBoundingClientRect().bottom ?? document.querySelector("[data-task-chat-scroll]").getBoundingClientRect().top;
      return Math.round(line.getBoundingClientRect().top - edge);
    });
    expect(await divider.count()).toBe(1);
    await expect.poll(async () => Math.abs(await offset() - 12)).toBeLessThanOrEqual(1);
    expect(await page.locator("[data-task-chat-unread] + li").textContent()).toContain("The first paragraph.");
    const withRelations = { ...read, unread_count: 2, subtasks: { required: 1 } };
    rows.push(said(51, { author: AGENT, body: "And a follow-up." }));
    await writeChat(page, rows, withRelations);
    await page.getByText("And a follow-up.", { exact: true }).waitFor();
    await page.locator("[data-floating-panels-bar]").waitFor();
    await expect.poll(async () => Math.abs(await offset() - 12)).toBeLessThanOrEqual(1);
    await scroller.evaluate((pane) => { pane.scrollTop = 0; });
    const jump = page.locator("button[data-unread='2']");
    await jump.waitFor();
    expect(await scroller.evaluate((pane) => pane.scrollTop)).toBe(0);
    expect((await jump.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await jump.press("Enter");
    await expect.poll(async () => Math.abs(await offset() - 12)).toBeLessThanOrEqual(1);
    expect(await jump.isVisible()).toBe(false);
    await page.locator("[data-task-composer] textarea").fill("My reply from history.");
    await page.locator("[data-task-chat-send]").click();
    await page.getByText("My reply from history.", { exact: true }).waitFor();
    await expect.poll(distance).toBeLessThanOrEqual(1);
  }, viewport);
}, 30_000);

it.each(taskScreens)("keeps a partial task chat off the tail until its first unread comment is cached at $width", async (viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    const rows = timeline(90);
    const fields = { watched: true, read_through: id("tc", 48), unread_count: 33 };
    await openChat(page, basePath, {
      record: { task: task(fields), timeline: rows.slice(-30), has_more: true, next_cursor: "earlier" },
    });
    const first = await page.evaluate(boxes);
    expect(first.scrollTop).toBe(0);
    expect(first.unread).toBeNull();
    await writeChat(page, rows, fields);
    await page.locator("[data-task-chat-unread]").waitFor({ timeout: 4000 });
    await expect.poll(async () => {
      const seen = await page.evaluate(boxes);
      return Math.abs(seen.unread.top - seen.scroll.top - 12);
    }).toBeLessThanOrEqual(1);
    expect(await page.locator("[data-task-chat-unread] + li").textContent()).toContain("Note 52.");
  }, viewport);
}, 30_000);

it.each(taskScreens)("shows the conversation around a folded unread task run at $width", async (viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    const actions = Array.from({ length: 29 }, (_, index) =>
      did(49 + index, { kind: "moved", payload: { from: "ready", to: "in_progress" } }));
    const rows = [...actions, said(78, { author: AGENT, body: "Ready to review." })];
    await openChat(page, basePath, {
      record: { task: task({ watched: true, unread_count: 30, body: "" }), timeline: rows, has_more: true, next_cursor: "history" },
      earlier: timeline(),
    });
    const first = await page.evaluate(boxes);
    await expect.poll(() => page.evaluate(() => window.olderReads)).toEqual(["history"]);
    await page.evaluate(() => window.releaseEarlier());
    await page.getByText("Note 48.", { exact: false }).first().waitFor({ timeout: 4000 });
    await captureLayout(page, `task-folded-unread-${viewport.width}.png`);
    const { scroll, unread } = await page.evaluate(boxes);
    const prior = await page.locator(".task-chat-message").nth(-2).boundingBox();
    const last = await page.locator(".task-chat-message").last().boundingBox();
    expect(Math.abs(unread.top - first.unread.top)).toBeLessThan(2);
    expect(prior.y).toBeGreaterThanOrEqual(scroll.top);
    expect(unread.top).toBeGreaterThanOrEqual(prior.y + prior.height);
    expect(unread.bottom).toBeLessThan(last.y);
    expect(last.y + last.height).toBeLessThanOrEqual(scroll.bottom);
    expect(scroll.bottom - last.y - last.height).toBeLessThan(40);
  }, viewport);
}, 30_000);
