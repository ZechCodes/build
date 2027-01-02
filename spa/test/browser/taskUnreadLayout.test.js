import { expect, it } from "vitest";
import { captureLayout, mountLayout, loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";

const fixture = (readThrough = "tc-0016") => {
  const timeline = [{
    type: "event", id: "te-0000", kind: "created", at: "2026-09-23T12:00:00Z",
    actor: { kind: "user" }, payload: {},
  }];
  for (let number = 1; number <= 24; number += 1) {
    timeline.push({
      type: "comment",
      id: `tc-${String(number).padStart(4, "0")}`,
      task_id: "layout-task",
      author: number % 3 ? { kind: "agent", id: "layout-agent" } : { kind: "user" },
      body: `Comment ${number}. ${"A short discussion of this task. ".repeat(2)}`,
      created_at: `2026-09-23T12:${String(number).padStart(2, "0")}:00Z`,
    });
  }
  return {
    task: {
      id: "layout-task", project_id: "layout-project", number: 99,
      title: "Task comments with unread activity", body: "A reader returns to this task after several replies.",
      state: "open", status: "in_progress", labels: [], priority: "none", assignee: null,
      links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
      created_by: { kind: "user" }, created_at: "2026-09-23T12:00:00Z", updated_at: "2026-09-23T12:24:00Z",
      read_through: readThrough, watched: true, trackers: [],
    },
    timeline,
  };
};

const mountTaskFixture = async (page, basePath, { width = "100vw", height = "100vh", readThrough, shell = false } = {}) => {
  const task = '<main class="task-surface" id="task-layout"></main>';
  const markup = shell ? `<div id="shell"><aside id="inbox-rail" aria-label="Inbox">Inbox</aside>
    <div id="view"><div id="toolbar">Task</div><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush">${task}</div></main>
    <aside id="agent-rail" aria-label="Chat"><div class="rail-panel"><div class="rail-body">Chat open</div></div></aside></div><div id="console-region"></div></div></div>` : task;
  await mountLayout(page, markup, {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css");
      #task-layout{height:${height};width:${width};max-width:none}
      ${shell ? "#shell{height:100%;box-sizing:border-box} #root{min-height:0} #tabbody{height:100%;box-sizing:border-box}" : "body{display:block;margin:0;width:100vw;height:100vh}"}`,
  });
  if (shell && (await page.evaluate(() => innerWidth)) <= 900) {
    await page.evaluate(() => {
      document.body.classList.add("inbox-collapsed");
      document.querySelector("#agent-rail").classList.add("rail-collapsed");
      document.querySelector(".rail-panel").setAttribute("aria-hidden", "true");
    });
  }
  await loadBrowserModules(page, {
    taskRender: "src/core/trackerTaskRender.js",
    timeline: "src/core/trackerTimeline.js",
    unread: "src/core/trackerUnread.js",
    marker: "src/core/unreadAnchor.js",
    pill: "src/core/newMessagesPill.js",
    reading: "src/core/taskTimelineReading.js",
    commentBar: "src/core/taskCommentBar.js",
  }, basePath);
  await page.evaluate((answer) => {
    const host = document.querySelector("#task-layout");
    const { taskRender, timeline, unread, marker, pill, commentBar, reading } = window.__layoutModules;
    const rows = timeline.timelineRows(answer.timeline);
    const unreadFrom = marker.createUnreadMarker(() => {}, unread.taskUnreadRules)
      .update(unread.taskUnreadReading(rows, answer.task.read_through));
    host.innerHTML = taskRender.taskPageHtml(answer.task, {
      rows, unreadFrom, columns: [
        { id: "backlog", name: "Backlog" }, { id: "in_progress", name: "In progress" },
      ],
      agentLabels: {}, agentProviders: {}, projectName: "Build",
      links: [], watch: null, draft: "", labelsDraft: "", busy: false,
      sending: false, attachable: false, hasFiles: false,
    });
    const bar = host.querySelector("[data-task-comment-bar]");
    const composer = commentBar.mountTaskCommentBar(host, bar, bar.querySelector("textarea"),
      () => host.scrollHeight - host.clientHeight);
    for (const row of host.querySelectorAll(".task-comment")) row.dataset.key = row.id.slice("comment-".length);
    host.style.setProperty("--task-page-head-height", `${host.querySelector(".task-page-head").offsetHeight}px`);
    const navigation = pill.mountNewMessagesPill(host, {
      toolbar: () => host.querySelector("[data-task-comment-navigation]"),
      scrollEnd: () => host.scrollHeight - host.clientHeight - reading.taskTimelineLandingSpace(host),
      unreadBelow: () => reading.unreadJumpBelow(host, answer.task, rows),
    });
    navigation.sync();
    composer.sync();
    window.__layoutPill = { dispose() { navigation.dispose(); composer.dispose(); } };
  }, fixture(readThrough));
};

for (const { label, width, height } of [
  { label: "desktop", width: 1440, height: 800 },
  { label: "mobile", width: 390, height: 760 },
]) {
  it(`shows the task unread line and pill, then jumps on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      await mountTaskFixture(page, basePath, { shell: true, width: "100%", height: "100%" });

      await page.waitForSelector(".task-comment", { state: "visible" });
      await page.waitForSelector(".thread-unread-line", { state: "attached" });
      await page.waitForSelector(".timeline-edge-pill", { state: "visible" });
      const beforeScroll = await page.evaluate(() => ({
        page: document.scrollingElement.scrollTop, shell: document.querySelector("#shell").scrollTop,
        shellOverflow: getComputedStyle(document.querySelector("#shell")).overflowY,
      }));
      expect(beforeScroll).toEqual({ page: 0, shell: 0, shellOverflow: "clip" });
      expect(await page.locator(".task-comment").count()).toBe(24);
      const gaps = await page.locator(".task-unread-line").evaluate((divider) => {
        const line = divider.getBoundingClientRect();
        return {
          above: line.top - divider.previousElementSibling.getBoundingClientRect().bottom,
          below: divider.nextElementSibling.getBoundingClientRect().top - line.bottom,
        };
      });
      expect(gaps.above).toBeGreaterThanOrEqual(10);
      expect(gaps.below).toBeGreaterThanOrEqual(10);
      const dock = await page.locator(".timeline-edge-pill").evaluate((pill) => {
        const pane = document.querySelector("#task-layout").getBoundingClientRect();
        const bar = document.querySelector("[data-task-comment-bar]");
        const panel = bar.getBoundingClientRect();
        const button = pill.getBoundingClientRect();
        return { inBar: bar.contains(pill), barBottom: panel.bottom, paneBottom: pane.bottom,
          buttonBottom: button.bottom, barTop: panel.top };
      });
      expect(dock.inBar).toBe(false);
      expect(dock.barBottom).toBeCloseTo(dock.paneBottom, 0);
      expect(dock.buttonBottom).toBeLessThanOrEqual(dock.barTop - 6);
      await captureLayout(page, `task-unread-${label}-before.png`);

      await page.locator(".timeline-edge-pill").click();
      await page.waitForFunction(() => {
        const host = document.querySelector("#task-layout");
        const first = document.querySelector(".task-unread-line");
        const header = host.querySelector(".task-page-head");
        return Math.abs(first.getBoundingClientRect().top - header.getBoundingClientRect().bottom) <= 8;
      });
      const after = await page.evaluate(() => {
        const host = document.querySelector("#task-layout");
        const firstUnread = document.querySelector("#comment-tc-0017");
        const pill = document.querySelector(".timeline-edge-pill");
        const bounds = host.getBoundingClientRect();
        const row = firstUnread.getBoundingClientRect();
        return {
          firstUnreadTop: row.top, surfaceTop: bounds.top, surfaceBottom: bounds.bottom,
          label: pill?.textContent, scrollTop: host.scrollTop,
          pageScrollTop: document.scrollingElement.scrollTop, shellScrollTop: document.querySelector("#shell").scrollTop,
        };
      });
      expect(after.firstUnreadTop, JSON.stringify(after)).toBeGreaterThanOrEqual(after.surfaceTop);
      expect(after.firstUnreadTop, JSON.stringify(after)).toBeLessThan(after.surfaceBottom);
      expect(after.label).toMatch(/^Jump to (unread|bottom)/);
      expect(after.pageScrollTop).toBe(0);
      expect(after.shellScrollTop).toBe(0);
      await page.locator(".task-unread-line").evaluate((divider) => {
        const surface = divider.closest(".task-surface");
        const line = divider.getBoundingClientRect();
        surface.scrollTop += line.top - surface.getBoundingClientRect().top - surface.clientHeight / 2;
      });
      await captureLayout(page, `task-unread-${label}-divider.png`);
      await page.evaluate(() => window.__layoutPill.dispose());
    }, { width, height });
  }, 30_000);
}

it("updates the pill when only the task panel changes width", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountTaskFixture(page, basePath, { width: "900px", height: "550px" });
    // Keep the scroll offset fixed. Wrapping the earlier comments pushes the
    // divider below the composer and widening the panel reveals it again.
    await page.evaluate(() => {
      const host = document.querySelector("#task-layout");
      host.style.overflowAnchor = "none";
      const line = host.querySelector(".task-unread-line").getBoundingClientRect();
      const bar = host.querySelector("[data-task-comment-bar]").getBoundingClientRect();
      host.scrollTop += line.top - bar.top + 120;
    });
    const jump = page.getByRole("button", { name: /Jump to unread/ });
    await expect.poll(() => jump.isVisible()).toBe(false);
    const windowWidth = await page.evaluate(() => innerWidth);
    await page.evaluate(() => { document.querySelector("#task-layout").style.width = "300px"; });
    await expect.poll(() => jump.isVisible()).toBe(true);
    expect(await page.evaluate(() => innerWidth)).toBe(windowWidth);
    await page.evaluate(() => { document.querySelector("#task-layout").style.width = "900px"; });
    await expect.poll(() => jump.isVisible()).toBe(false);
    await page.evaluate(() => window.__layoutPill.dispose());
  }, { width: 1200, height: 800 });
}, 30_000);
