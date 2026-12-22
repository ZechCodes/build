import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { mountChatMenu } from "./chatMenuSeed.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountVerdictReviewTask } from "./taskReviewVerdictsFixture.mjs";

const session = await useLayoutSession([deviceShim]);
const field = "#task-comment";
const bar = "[data-task-comment-bar]";
const last = "#comment-bar-17";
const draft = "A draft from the old composer.\nIt already spans two lines.";
const message = "I checked the narrow layout.\nThe composer stays in reach.\nThe last comment still has room.";

function threadRecord() {
  const task = structuredClone(answer.result.task);
  Object.assign(task, { number: 1434, title: "Keep the comment composer in reach",
    body: "Make it easy to reply while reading a long task.", watched: false, read_through: null,
    created_at: "2026-12-10T16:00:00Z" });
  Object.assign(task.identities[task.assignee.agent_id], { name: "Morgan", workspace_name: "" });
  return { task, timeline: Array.from({ length: 18 }, (_, i) => ({
    type: "comment", id: `bar-${i}`, author: i % 2 ? task.assignee : { kind: "user" },
    body: [
      "I checked this on a narrow screen. The writing area needs to stay within reach.",
      "The bottom of the task still needs space for the last comment.",
      "I’m checking how long drafts wrap and how the reading position holds up.",
    ][i % 3],
    created_at: `2026-12-10T16:${String(i).padStart(2, "0")}:00Z`,
  })) };
}

async function mountTask(page, basePath, savedDraft = "") {
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date("2026-12-10T16:30:00Z"));
  await mountLayout(page, '<div id="shell"><div id="view"><header id="toolbar">Build · Task</header><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div></main></div></div></div>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css");
      @import url("${basePath}src/styles/surfaces.css");`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", ui: "src/core/localUiState.js",
    reading: "src/core/taskTimelineReading.js",
  }, basePath);
  await page.evaluate(async ({ record, savedDraft }) => {
    const { cache, taskPage, ui } = window.__layoutModules;
    const { project_id: projectId, id: taskId } = record.task;
    const deviceId = "floating-bar-device";
    const publish = () => cache.writeTaskRecord(deviceId, projectId, taskId, structuredClone(record));
    const comment = (id, body, author = { kind: "user" }) => ({
      type: "comment", id, body, author, created_at: "2026-12-10T16:25:00Z",
    });
    const sent = [];
    let acceptSend;
    const callRpc = (method, params) => {
      if (method === "tasks.get") return Promise.resolve(structuredClone(record));
      if (method !== "tasks.comment") return new Promise(() => {});
      sent.push(params);
      return new Promise((resolve) => { acceptSend = () => {
        record.timeline.push(comment("bar-sent", params.body));
        resolve({});
      }; });
    };
    await cache.writeTasksRecord(deviceId, projectId, { tasks: [record.task], columns: [] });
    await publish();
    if (savedDraft) {
      const address = ui.uiAddress({ deviceId, entityId: taskId, view: "tracker-task", kind: "draft", sub: projectId });
      await ui.updateUiState(address, () => ({ body: savedDraft }));
    }
    const mounted = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      deviceId, projectId, taskId, projectKey: `${deviceId}|${projectId}`, callRpc,
      feed: () => ({ projects: [], workspaces: [], items: [] }), catalog: () => ({ providers: [] }),
      refreshCatalog: async () => ({ providers: [] }), navigate() {},
    });
    window.__floatingBar = { record, publish, sent, accept: () => acceptSend(), mounted,
      push: async () => {
        record.timeline.push(comment("bar-pushed", "I verified the last comment clears the bar.", record.task.assignee));
        await publish();
      },
    };
  }, { record: threadRecord(), savedDraft });
  await page.locator(last).waitFor();
  await page.evaluate(() => document.fonts.ready);
}

function measure(page) {
  return page.evaluate(({ bar, field, last }) => {
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
    return { bar: rect(bar), field: rect(field), last: rect(last), timeline: rect(".task-timeline"),
      pane: rect("#task-pane"), top: document.querySelector("#task-pane").scrollTop };
  }, { bar, field, last });
}

const settleMotion = (locator) => locator.evaluate((node) =>
  Promise.all(node.getAnimations().map((animation) => animation.finished.catch(() => {}))));

async function parkAtTail(page) {
  await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop = 0; });
  await page.getByRole("button", { name: "Jump to bottom" }).click();
  await page.getByRole("button", { name: "Jump to bottom" }).waitFor({ state: "hidden" });
}

for (const width of [390, 1280]) {
  it(`pins a compact composer to the reading column at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountTask(page, basePath);
      await parkAtTail(page);
      const resting = await measure(page);
      expect(resting.bar.height).toBeLessThanOrEqual(64);
      expect(resting.bar.bottom).toBeCloseTo(resting.pane.bottom, 0);
      expect(resting.bar.left).toBeCloseTo(resting.timeline.left, 0);
      expect(resting.bar.right).toBeCloseTo(resting.timeline.right, 0);
      expect(resting.last.bottom).toBeLessThanOrEqual(resting.bar.top + 1);
      await settleMotion(page.locator(".task-page-head"));
      await captureLayout(page, `task-floating-bar-${width}-rest.png`);

      await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop = 0; });
      const jump = page.getByRole("button", { name: "Jump to bottom" });
      expect(await jump.evaluate((button, bar) => {
        const panel = document.querySelector(bar);
        return !panel.contains(button)
          && button.getBoundingClientRect().bottom <= panel.getBoundingClientRect().top - 6;
      }, bar)).toBe(true);
      const withJump = await measure(page);
      expect(withJump.bar).toEqual(resting.bar);
      expect(withJump.field).toEqual(resting.field);
      await captureLayout(page, `task-floating-bar-${width}-jump.png`);
      await jump.click();
      await page.getByRole("button", { name: "Jump to bottom" }).waitFor({ state: "hidden" });
      const text = page.locator(field);
      await text.fill(message);
      expect((await measure(page)).field.height).toBeGreaterThan(resting.field.height + 20);
      await expect.poll(async () => (await measure(page)).top).toBeGreaterThan(resting.top);
      const focused = await measure(page);
      expect(focused.last.bottom).toBeLessThanOrEqual(focused.bar.top + 1);
      await settleMotion(page.locator(".task-composer .composer-inline"));
      await captureLayout(page, `task-floating-bar-${width}-focused.png`);
      await text.fill("Line\n".repeat(100));
      // At 844px the shared 320px composer ceiling would be too short.
      expect((await measure(page)).field.height).toBeCloseTo(844 * 0.4, 0);
      expect(await text.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
      await text.fill(message);
      await text.blur();
      expect((await measure(page)).field.height).toBeGreaterThan(resting.field.height + 20);
      await text.fill("");
      await text.blur();
      await expect.poll(async () => (await measure(page)).bar.height).toBeCloseTo(resting.bar.height, 0);

      const reading = await page.locator("#task-pane").evaluate((pane) => {
        pane.scrollTop = pane.scrollTop / 2;
        return pane.scrollTop;
      });
      await text.fill(message);
      await page.waitForFunction((bar) => {
        const pane = document.querySelector("#task-pane");
        return Math.abs(parseFloat(pane.style.getPropertyValue("--task-comment-clearance"))
          - pane.querySelector(bar).getBoundingClientRect().height) < 1;
      }, bar);
      expect((await measure(page)).top).toBe(reading);
    }, { width, height: 844 });
  }, 25_000);
}

function measureComposer(panel) {
  return panel.evaluate((node) => {
    const rect = (selector) => node.querySelector(selector).getBoundingClientRect();
    const frame = node.getBoundingClientRect();
    const toolbar = rect(".composer-bar");
    const button = rect(".composer-send");
    const clip = rect(".composer-attach .caret");
    const field = rect("textarea");
    return {
      top: button.top - frame.top,
      toolbarOffset: (button.top - toolbar.top) - (toolbar.bottom - button.bottom),
      right: frame.right - button.right,
      bottom: frame.bottom - button.bottom,
      clipOffset: (clip.top + clip.bottom - button.top - button.bottom) / 2,
      fieldHeight: field.height,
      draftGap: button.top - field.bottom,
    };
  });
}

for (const width of [390, 1280]) {
  for (const surface of ["task", "review", "thread"]) {
    it(`insets the ${surface} composer controls at ${width}px`, async () => {
      await session.withPage(async ({ page, basePath }) => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        const thread = surface === "thread";
        if (thread) {
          await mountChatMenu(page, basePath, width === 390 ? "phone" : "desktop", { theme: "dark" });
        } else if (surface === "review") {
          await mountVerdictReviewTask(page, basePath);
          if (width <= 640) await page.locator('[data-review-view="comments"]').click();
        } else {
          await mountTask(page, basePath);
          await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
        }
        const panel = page.locator(thread ? ".rail-composer .composer-glass" : `${bar} .composer-glass`);
        const input = panel.locator("textarea");
        await input.waitFor({ state: "visible" });
        expect(await input.inputValue()).toBe("");
        const empty = await measureComposer(panel);
        await captureLayout(page, `composer-inset-${surface}-${width}-empty.png`);

        await input.fill(message);
        await settleMotion(panel);
        const drafted = await measureComposer(panel);
        await captureLayout(page, `composer-inset-${surface}-${width}-draft.png`);

        // Thread inputs already have a full-width field over the toolbar when empty.
        const emptyOffset = thread ? empty.toolbarOffset : empty.top - empty.bottom;
        expect(Math.abs(emptyOffset), JSON.stringify(empty)).toBeLessThanOrEqual(1);
        expect(drafted.fieldHeight).toBeGreaterThan(empty.fieldHeight);
        expect(drafted.draftGap).toBeGreaterThan(0);
        expect(Math.abs(drafted.bottom - empty.bottom), JSON.stringify(drafted)).toBeLessThanOrEqual(1);
        for (const layout of [empty, drafted]) {
          expect(layout.bottom).toBeGreaterThan(1);
          expect(Math.abs(layout.bottom - layout.right), JSON.stringify(layout)).toBeLessThanOrEqual(1);
          expect(Math.abs(layout.clipOffset), JSON.stringify(layout)).toBeLessThanOrEqual(1);
        }
      }, { width, height: 844 });
    }, 30_000);
  }
}

async function composerState(page) {
  return page.evaluate(({ bar, field }) => {
    const node = document.querySelector(field);
    return { sameBar: window.__originalBar === document.querySelector(bar),
      sameField: window.__originalField === node, focused: document.activeElement === node,
      value: node.value, caret: node.selectionStart };
  }, { bar, field });
}

it("keeps the old draft, nodes, focus and caret through cache writes and sending", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTask(page, basePath, draft);
    const text = page.locator(field);
    await page.waitForFunction(({ field, draft }) => document.querySelector(field)?.value === draft, { field, draft });
    await text.focus();
    await text.evaluate((node, bar) => {
      window.__originalBar = document.querySelector(bar);
      window.__originalField = node;
      node.setSelectionRange(7, 7);
    }, bar);
    await page.keyboard.insertText("saved ");
    await page.evaluate(async () => {
      const fixture = window.__floatingBar;
      fixture.record.task.title = "Keep the floating comment open";
      await fixture.publish();
    });
    await page.getByRole("heading", { name: "Keep the floating comment open" }).waitFor();
    await page.evaluate(() => window.__floatingBar.push());
    await page.locator("#comment-bar-pushed").waitFor();
    const composed = draft.slice(0, 7) + "saved " + draft.slice(7);
    const expected = { sameBar: true, sameField: true, focused: true, value: composed, caret: 13 };
    expect(await composerState(page)).toEqual(expected);
    const dock = page.locator(bar);
    expect(await dock.isVisible()).toBe(true);
    expect(await dock.evaluate((node) => node.getAnimations().length)).toBe(0);

    await page.locator(`${bar} button[type="submit"]`).click();
    await page.waitForFunction(() => window.__floatingBar.sent.length === 1);
    expect(await composerState(page)).toEqual(expected);
    await page.evaluate(() => window.__floatingBar.accept());
    await page.locator("#comment-bar-sent").waitFor();
    await page.waitForFunction((field) => document.querySelector(field).value === "", field);
    expect(await composerState(page)).toEqual({ ...expected, value: "", caret: 0 });
  }, { width: 390, height: 844 });
}, 25_000);

it.each([
  ["", false],
  [" during a feed repaint", true],
])("lifts above the visual viewport without moving the task's scroll position%s", async (_scenario, withFeedRepaint) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTask(page, basePath);
    await parkAtTail(page);
    await page.locator(field).fill("Line\n".repeat(100));
    await settleMotion(page.locator(".task-composer .composer-inline"));
    // The resize observer can apply the final composer height a frame after
    // the transition ends. The old clearance can already look like the tail.
    await page.waitForFunction((bar) => {
      const pane = document.querySelector("#task-pane");
      const clearance = parseFloat(pane.style.getPropertyValue("--task-comment-clearance"));
      return clearance === pane.querySelector(bar).getBoundingClientRect().height
        && Math.abs(pane.scrollHeight - pane.clientHeight - pane.scrollTop) <= 1;
    }, bar);
    const before = await measure(page);
    const changeViewport = (height) => page.evaluate(({ height, withFeedRepaint }) => {
      const viewport = window.visualViewport;
      Object.defineProperty(viewport, "height", { value: height, configurable: true });
      viewport.dispatchEvent(new Event("resize"));
      if (withFeedRepaint) window.__floatingBar.mounted.feedMoved();
    }, { height, withFeedRepaint });

    await changeViewport(530);
    await expect.poll(async () => (await measure(page)).bar.bottom).toBeCloseTo(530, 0);
    const lifted = await measure(page);
    expect(lifted.field.height).toBeCloseTo(530 * 0.4, 0);
    const readingBottom = await page.locator("#task-pane").evaluate((pane) =>
      window.__layoutModules.reading.taskReadingViewport(pane).bottom);
    expect(readingBottom).toBeCloseTo(lifted.bar.top, 0);
    expect(lifted.top).toBe(before.top);
    await changeViewport(844);
    await expect.poll(async () => (await measure(page)).bar.bottom).toBeCloseTo(before.bar.bottom, 0);
    expect((await measure(page)).top).toBe(before.top);

    await changeViewport(530);
    await expect.poll(async () => (await measure(page)).bar.bottom).toBeCloseTo(530, 0);
    await parkAtTail(page);
    const atEnd = await measure(page);
    expect(atEnd.last.bottom).toBeLessThanOrEqual(atEnd.bar.top + 1);
  }, { width: 390, height: 844 });
}, 25_000);

it("coalesces window and visual viewport events into one placement per frame", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountTask(page, basePath);
    await parkAtTail(page);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const reads = await page.locator(".task-timeline").evaluate(async (column) => {
      const measure = column.getBoundingClientRect;
      let calls = 0;
      column.getBoundingClientRect = function () { calls++; return measure.call(this); };
      try {
        const viewport = window.visualViewport;
        Object.defineProperty(viewport, "height", { value: 550, configurable: true });
        for (let i = 0; i < 4; i++) {
          viewport.dispatchEvent(new Event("scroll"));
          viewport.dispatchEvent(new Event("resize"));
          window.dispatchEvent(new Event("resize"));
        }
        const immediate = calls;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        return { immediate, afterFrame: calls };
      } finally {
        column.getBoundingClientRect = measure;
      }
    });
    expect(reads).toEqual({ immediate: 0, afterFrame: 1 });
    expect((await measure(page)).bar.bottom).toBeCloseTo(550, 0);
  }, { width: 390, height: 844 });
}, 25_000);
