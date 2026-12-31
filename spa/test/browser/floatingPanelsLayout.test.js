// A task conversation's header line and its floating relationship panels in a
// real browser (#231): where the pill and the panel stand, that the
// conversation under them does not move, and how they open, turn round and
// behave without motion. test/floatingPanels.test.js and
// test/taskChatRelations.test.js hold the behaviour.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { comment as wireComment, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = {
  chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js", devices: "src/devices.js", app: "src/app.js",
};
const DEVICE = "chat-device", PROJECT = "chat-project", TASK = "chat-task", PROJECT_KEY = `${DEVICE}|${PROJECT}`;
const AGENT = { kind: "agent", agent_id: "chat-agent" };
const COLUMNS = [
  { id: "ready", name: "Ready" }, { id: "in_progress", name: "In progress" }, { id: "in_review", name: "In review" },
  { id: "qa", name: "Waiting for a second pair of eyes" }, { id: "done", name: "Done" },
];
const STYLES = `
  html, body { height:100%; margin:0; }
  #frame { display:flex; height:100vh; }
  #list { flex:1 1 0; min-width:0; }
  #task-chat { min-height:0; }
`;
const markup = (width) => `<div id="frame">${width ? '<div id="list"></div>' : ""}
  <div id="task-chat" style="${width ? `flex:0 0 ${width}px` : "flex:1 1 auto"}"></div></div>`;
const id = (number) => `tc-01M37FGQD48628P29BG1A4B${String(number).padStart(3, "0")}`;
const timeline = (count = 24) => Array.from({ length: count }, (_, index) => wireComment({
  id: id(index + 1), task_id: TASK, created_at: new Date(Date.UTC(2026, 7, 21, 9, index)).toISOString(),
  body: `Note ${index + 1}. The list keeps its place while the conversation opens beside it, and the reply box stays where it is.`,
  ...(index % 2 ? { author: AGENT } : {}),
}));
const links = (over = {}) => ({ workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null, ...over });
const edge = (number, title, status, over = {}) => ({ task_id: `task-${number}`, number, title, status, state: "open", resolved: false, ...over });
const child = (number, title, over = {}) => wireTask({
  id: `child-${number}`, project_id: PROJECT, number, title, status: "ready", links: links({ parent_task_id: TASK }), ...over,
});
const CHILDREN = [
  child(301, "Draw the pill"), child(302, "Write the panel's heading and its menu of categories", { status: "in_progress" }),
  ...Array.from({ length: 12 }, (_, index) => child(303 + index, `Step ${index + 3} of the panel`, { status: index % 3 ? "ready" : "done" })),
];
const RELATED = {
  subtasks: { required: 14, required_done: 4, later_open: 0, reviews_open: 0, asks_open: 0 },
  dependencies: {
    waiting_on: [edge(207, "Composer controls shared by both conversations", "in_review"), edge(208, "Keep a draft", "ready", { state: "closed" })],
    blocks: [edge(212, "Agent chat activity panels, with a title that takes more than one line on a phone", "qa")], blocks_count: 1,
  },
};
const task = (over = {}) => wireTask({
  id: TASK, project_id: PROJECT, number: 217, title: "Match agent activity panels to the Paper design",
  status: "in_progress", assignee: AGENT, read_through: id(24), unread_count: 0, links: links(), ...RELATED, ...over,
});
const feed = {
  projects: [{ deviceId: DEVICE, projectKey: PROJECT_KEY, project_id: PROJECT, name: "Build" }],
  workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "inbox-chat", projectKey: PROJECT_KEY, entity_id: "run-1" }],
  items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "chat-agent", ordinal: 1 }] }],
};

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(async () => { await session?.close(); });

const settle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function openChat(page, basePath, { over = {}, header = "single", width = 0, reducedMotion = "reduce" } = {}) {
  await page.emulateMedia({ reducedMotion });
  await mountLayout(page, markup(width), { basePath, styles: STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ ids, header, record, feed, children, columns }) => {
    document.body.dataset.layout = header === "compact" ? "two" : "workspace";
    document.body.dataset.panelFace = "detail";
    const { chat, tracker, app } = window.__layoutModules;
    // A project names its device only on an account with more than one (#482).
    app.App.devices = [{ id: ids.DEVICE, name: "Studio" }, { id: "other-device", name: "Laptop" }];
    await tracker.writeTasksRecord(ids.DEVICE, ids.PROJECT, tracker.tasksRecord(children, columns));
    window.__writeTask = (next) => tracker.writeTaskRecord(ids.DEVICE, ids.PROJECT, ids.TASK, next);
    await window.__writeTask(record);
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: ids.DEVICE, projectId: ids.PROJECT, projectKey: ids.PROJECT_KEY, taskId: ids.TASK,
      callRpc: (method) => (method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({})),
      feed: () => feed, header, backLabel: "Inbox",
    });
  }, { ids: { DEVICE, PROJECT, TASK, PROJECT_KEY }, header, record: { task: task(over), timeline: timeline() }, feed, children: CHILDREN, columns: COLUMNS });
  await page.locator(".task-chat-message").first().waitFor();
  await settle(page);
}

const pill = (page, name) => page.locator(`[data-floating-panel="${name}"]`);

/** Runs in the page: where everything stands, and what the reader had. */
function seen() {
  const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON();
  const scroller = document.querySelector("[data-task-chat-scroll]");
  const edge = box("[data-floating-panels-clip]").bottom;
  const pinned = [...scroller.querySelectorAll(".task-entry-head")].map(el => el.getBoundingClientRect())
    .find(rect => rect.top <= edge + 0.5 && rect.bottom > edge);
  const list = document.querySelector("[data-floating-panels-body]");
  const field = document.querySelector("[data-task-composer] textarea");
  return {
    pinned: pinned?.toJSON(), chat: box("#task-chat"), header: box(".task-chat-header"), controls: box("[data-task-chat-meta]"),
    bar: box("[data-floating-panels-bar]"), clip: box("[data-floating-panels-clip]"), panel: box(".floating-panels-panel"),
    scroll: box("[data-task-chat-scroll]"), composer: box("[data-task-composer]"),
    first: box("[data-task-chat-message]:not([hidden]), .task-chat-transcript > li"), scrollTop: scroller.scrollTop,
    listScrolls: list.scrollHeight > list.clientHeight, sideways: document.documentElement.scrollWidth > innerWidth
      || list.scrollWidth > list.clientWidth,
    cutStatuses: [...document.querySelectorAll(".task-relation .task-status")]
      .filter((chip) => chip.scrollWidth > chip.clientWidth).map((chip) => chip.textContent),
    draft: field.value, writing: document.activeElement === field, caret: field.selectionStart,
  };
}
const conversation = ({ scrollTop, scroll, composer, draft, writing, caret }) => ({ scrollTop, scroll, composer, draft, writing, caret });

describe.each([
  ["a 320px phone", { width: 320, height: 640 }, {}],
  ["a 390px phone", { width: 390, height: 844 }, {}],
  ["a narrow split", { width: 1280, height: 800 }, { header: "compact", width: 360 }],
  ["a desktop", { width: 1280, height: 800 }, {}],
])("on %s", (name, viewport, options) => {
  const file = name.replace(/^an? /, "").replaceAll(" ", "-");

  it("opens a panel over the conversation and leaves it, the draft and the caret where they were", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath, options);
      const field = page.locator("[data-task-composer] textarea");
      await field.fill("Half a reply");
      await page.evaluate(() => { document.querySelector("[data-task-chat-scroll]").scrollTop = 300; });
      await settle(page);
      const before = await page.evaluate(seen);
      await captureLayout(page, `task-relations-closed-${file}.png`);

      expect(before.bar.top).toBeCloseTo(before.header.bottom, 0);
      expect(before.bar.width).toBeCloseTo(before.chat.width, 0);
      if (before.pinned) expect(before.pinned.top).toBeLessThanOrEqual(before.bar.bottom + 0.5);
      expect((before.bar.left + before.bar.right) / 2).toBeCloseTo((before.chat.left + before.chat.right) / 2, 0);
      expect(before.clip.height).toBe(0);
      expect(before.controls.right).toBeLessThanOrEqual(before.chat.right);
      expect(before.scroll.top).toBeCloseTo(before.header.bottom, 0);

      await pill(page, "subtasks").click();
      await page.locator(".task-relation").first().waitFor();
      await settle(page);
      const open = await page.evaluate(seen);
      await captureLayout(page, `task-relations-subtasks-${file}.png`);

      expect(conversation(open)).toEqual(conversation(before));
      expect(open.writing).toBe(true);
      expect(open.bar).toEqual(before.bar);
      expect(open.panel.top).toBeCloseTo(open.bar.bottom, 0);
      if (open.pinned) expect(open.pinned.top).toBeLessThanOrEqual(open.panel.bottom + 0.5);
      expect(open.panel.bottom).toBeLessThan(open.composer.top);
      expect(open.panel.left).toBeGreaterThanOrEqual(open.chat.left);
      expect(open.panel.right).toBeLessThanOrEqual(open.chat.right);
      expect(open.listScrolls).toBe(true);
      expect(open.sideways).toBe(false);
      expect(open.cutStatuses).toEqual([]);

      await page.keyboard.type(" and more");
      expect(await field.inputValue()).toBe("Half a reply and more");
      expect(await pill(page, "subtasks").getAttribute("aria-expanded")).toBe("true");
      await pill(page, "blocked").click();
      await settle(page);
      await captureLayout(page, `task-relations-blocked-${file}.png`);
      const short = await page.evaluate(seen);
      expect(short.panel.height).toBeLessThan(open.panel.height);
      expect(short.sideways).toBe(false);
      expect(await page.locator(".task-relation-link").getAttribute("href")).toContain("task-212");

      await pill(page, "blocked").click();
      const closed = await page.evaluate(seen);
      expect(closed.clip.height).toBe(0);
      expect(closed.bar).toEqual(before.bar);
      expect(closed.scrollTop).toBe(before.scrollTop);
    }, viewport);
  }, 60_000);
});

it.each([
  ["a long custom column nobody holds", { status: "qa", assignee: null }, ["Waiting for a second pair of eyes", "Unassigned"]],
  ["Done, with the user", { status: "done", assignee: { kind: "user" } }, ["Done", "You"]],
  ["Closed", { state: "closed", assignee: null }, ["Closed", "Unassigned"]],
])("says %s under the title, and the device once beside the project", async (name, over, words) => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { over });
    const controls = page.locator("[data-task-chat-meta]");
    expect(await controls.locator("[data-task-status-menu]").innerText()).toBe(words[0]);
    expect(await controls.locator("[data-task-assign]").innerText()).toContain(words[1]);
    expect(await page.locator(".task-chat-header").getByText("Studio", { exact: true }).count()).toBe(1);
    expect(await page.locator("[data-task-chat-crumb]").getByText("Studio", { exact: true }).count()).toBe(1);
    const { controls: row, chat } = await page.evaluate(seen);
    expect(row.right).toBeLessThanOrEqual(chat.right);
    await captureLayout(page, `task-header-${words[0].split(" ")[0].toLowerCase()}-320.png`);
  }, { width: 320, height: 640 });
}, 60_000);

it.each(["light", "dark"])("stands the pill out from the conversation behind it, %s", async (theme) => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath);
    // Colours still in transition report the theme being left.
    await page.evaluate(async (theme) => {
      document.documentElement.dataset.theme = theme;
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      await Promise.allSettled(document.getAnimations().filter((each) => each instanceof CSSTransition).map((each) => each.finished));
    }, theme);
    const read = await page.evaluate(() => {
      const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
      const pixel = (colour) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = colour;
        context.fillRect(0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data];
      };
      const luminance = (colour) => {
        const [r, g, b] = pixel(colour).map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (one, other) => {
        const [low, high] = [luminance(one), luminance(other)].sort((a, b) => a - b);
        return (high + 0.05) / (low + 0.05);
      };
      const bar = getComputedStyle(document.querySelector("[data-floating-panels-bar]"));
      const chat = getComputedStyle(document.documentElement).getPropertyValue("--chat");
      return {
        alpha: pixel(bar.backgroundColor)[3], edge: ratio(bar.borderBottomColor, chat), border: bar.borderBottomWidth,
        ink: [...document.querySelectorAll(".floating-pill")].map((pill) => ratio(getComputedStyle(pill).color, bar.backgroundColor)),
      };
    });
    expect(read.alpha).toBe(255);
    expect(read.border).toBe("1px");
    expect(read.edge).toBeGreaterThan(1.5);
    expect(read.ink.length).toBeGreaterThan(1);
    for (const ratio of read.ink) expect(ratio).toBeGreaterThan(4.5);
  }, { width: 390, height: 844 });
}, 60_000);

it("keeps the first message clear of the pill", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath);
    await page.evaluate(() => { document.querySelector("[data-task-chat-scroll]").scrollTop = 0; });
    await settle(page);
    const { bar, first } = await page.evaluate(seen);
    expect(first.top).toBeGreaterThanOrEqual(bar.bottom);
  }, { width: 390, height: 844 });
}, 60_000);

it("keeps a reader's place when the pill arrives with the first related task", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { over: { subtasks: undefined, dependencies: { waiting_on: [], blocks: [] } } });
    expect(await page.locator("[data-task-chat-panels]").isHidden()).toBe(true);
    await page.evaluate(() => { document.querySelector("[data-task-chat-scroll]").scrollTop = 400; });
    await settle(page);
    const place = () => page.evaluate(() => {
      const top = document.querySelector("[data-task-chat-scroll]").getBoundingClientRect().top;
      const row = [...document.querySelectorAll(".task-chat-message")].find((item) => item.getBoundingClientRect().top >= top);
      return [row.id, Math.round(row.getBoundingClientRect().top)];
    });
    const before = await place();
    await page.evaluate((record) => window.__writeTask(record), { task: task(), timeline: timeline() });
    await pill(page, "subtasks").waitFor();
    await settle(page);
    expect(await place()).toEqual(before);
  }, { width: 390, height: 844 });
}, 60_000);

it("is worked from the keyboard: pill, panel, title menu, Escape", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath);
    await pill(page, "subtasks").focus();
    await page.keyboard.press("Enter");
    await page.locator(".task-relation").first().waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    const title = page.locator("[data-floating-panels-switch]");
    expect(await title.evaluate((button) => document.activeElement === button)).toBe(true);
    await page.keyboard.press("Enter");
    await page.locator(".floating-panels-menu").waitFor();
    await captureLayout(page, "task-relations-menu-390.png");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    expect(await title.innerText()).toBe("Prerequisites");
    expect(await page.locator(".task-relation").allInnerTexts()).toHaveLength(2);
    await page.keyboard.press("Escape");
    expect(await pill(page, "prerequisites").evaluate((button) => document.activeElement === button)).toBe(true);
    expect(await pill(page, "prerequisites").getAttribute("aria-expanded")).toBe("false");
    // Closed, nothing in the panel takes focus.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => Boolean(document.activeElement.closest("[data-floating-panels-clip]")))).toBe(false);
  }, { width: 390, height: 844 });
}, 60_000);

it("returns focus when the bar grows wide enough to replace the compact menu", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath);
    await pill(page, "subtasks").click();
    await page.locator("[data-floating-panels-switch]").click();
    await page.locator(".floating-panels-menu").waitFor({ timeout: 3000 });
    await page.setViewportSize({ width: 1024, height: 840 });
    await settle(page);
    expect(await page.locator(".floating-panels-menu").count()).toBe(0);
    expect(await pill(page, "subtasks").evaluate(button => document.activeElement === button)).toBe(true);
  }, { width: 320, height: 720, hasTouch: true });
}, 30_000);

it("opens on the shared motion, turns round part way, and stands still without motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openChat(page, basePath, { reducedMotion: "no-preference" });
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    const turn = await pill(page, "prerequisites").evaluate((button) => {
      const clip = document.querySelector("[data-floating-panels-clip]");
      const height = () => clip.getBoundingClientRect().height;
      const rows = () => clip.getAnimations().find((moving) => moving.transitionProperty === "grid-template-rows");
      button.click();
      height();
      const opening = rows();
      const { duration } = opening.effect.getTiming();
      opening.pause();
      opening.currentTime = 60;
      const partial = height();
      button.click();
      const reversed = height();
      return { duration, partial, reversed, full: clip.firstElementChild.scrollHeight };
    });
    expect(turn.duration).toBe(190);
    expect(turn.partial).toBeGreaterThan(0);
    expect(turn.partial).toBeLessThan(turn.full);
    expect(Math.abs(turn.reversed - turn.partial)).toBeLessThan(1);
    await page.waitForFunction(() => !document.getAnimations().length, null, { timeout: 3000 });
    expect((await page.evaluate(seen)).clip.height).toBe(0);

    // Only the panel changes height between categories.
    await pill(page, "subtasks").click();
    await page.locator(".task-relation").first().waitFor();
    await page.waitForFunction(() => !document.getAnimations().length, null, { timeout: 3000 });
    const ride = await pill(page, "blocked").evaluate((button) => {
      const top = () => document.querySelector("[data-floating-panels-bar]").getBoundingClientRect().top;
      const from = top();
      button.click();
      return { from, now: top() };
    });
    expect(Math.abs(ride.now - ride.from)).toBeLessThan(2);
    await page.waitForFunction(() => !document.getAnimations().length, null, { timeout: 3000 });
    expect((await page.evaluate(seen)).bar.top).toBe(ride.from);

    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await pill(page, "blocked").evaluate((button) => {
      button.click();
      // The page's own fallback still gives every colour a .01ms transition.
      const moving = document.getAnimations().filter((animation) => animation.effect.getTiming().duration > 1);
      return { height: document.querySelector("[data-floating-panels-clip]").getBoundingClientRect().height, moving: moving.length };
    });
    expect(still).toEqual({ height: 0, moving: 0 });
  }, { width: 390, height: 844 });
}, 60_000);
