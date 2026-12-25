import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

// The board's sub-task disclosure (#1224), mounted in Chromium and painted
// from the cache alone: opening a parent's card keeps every other card's
// node and the reader's focus, and the children it shows are links.

const shot = async (locator, name) => {
  const directory = process.env.BUILD_LAYOUT_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await locator.screenshot({ path: join(directory, name) });
};

it("keeps an ask title to one line in the Dashboard and task page", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await mountLayout(page, '<main id="asks"></main>', {
      basePath, styles: `@import url("${basePath}src/styles/tasks.css"); #asks { width:260px; }`,
    });
    await loadBrowserModules(page, { render: "src/core/taskSubtaskAskRender.js" }, basePath);
    await page.evaluate(() => {
      const { subtaskAskRowsHtml } = window.__layoutModules.render;
      const rows = subtaskAskRowsHtml([{
        task: { id: "client-plan", number: 172, title: "Review the Mac iMessage sync client plan and confirm the changes for rollout" },
        labels: ["Mentioned you"], preview: "Can you approve the rollout order?", hasRequest: true, unread: 2,
      }], () => "#client-plan");
      document.querySelector("#asks").innerHTML =
        `<div class="task-dashboard-row">${rows}</div><section class="task-subtasks" data-subtasks-strip>${rows}</section>`;
    });
    const links = page.locator("a[data-subtask-ask]");
    expect(await links.count()).toBe(2);
    const layout = await links.locator(".subtask-ask-title").evaluateAll((titles) => titles.map((title) => ({
      clips: title.scrollWidth > title.clientWidth,
      wraps: getComputedStyle(title).whiteSpace !== "nowrap",
      ellipsis: getComputedStyle(title).textOverflow,
    })));
    expect(layout).toEqual(Array.from({ length: 2 }, () => ({ clips: true, wraps: false, ellipsis: "ellipsis" })));
    await shot(page.locator("#asks"), "subtask-ask-title-overflow.png");
  });
}, 30_000);

it("keeps the mention row and the row below it in place when the request enters the cache", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await mountLayout(page, '<main id="tasks"></main>', {
      basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block}`,
    });
    await loadBrowserModules(page, {
      cache: "src/core/trackerCache.js", support: "src/core/taskSubtaskSupport.js",
      attention: "src/core/needsYouRule.js", tasksPane: "src/core/trackerTasksPane.js",
    }, basePath);
    await page.evaluate(async () => {
      const { cache, support, attention, tasksPane } = window.__layoutModules;
      const deviceId = "dev-1", projectId = "proj-1";
      const base = { project_id: projectId, state: "open", status: "ready",
        created_at: "2026-12-09T10:00:00Z", updated_at: "2026-12-09T10:00:00Z" };
      const parent = { ...base, id: "parent", number: 31, title: "Rebuild Do" };
      const child = { ...base, links: { parent_task_id: parent.id } };
      const mention = { ...child, id: "ask", number: 32, title: "Review the rollout", watched: true, unread_count: 1, unread_mentions: 1 };
      const assigned = { ...child, id: "assignment", number: 30, title: "Check the draft", assignee: { kind: "user" } };
      await cache.writeTasksRecord(deviceId, projectId, cache.tasksRecord([parent, mention, assigned], []));
      await support.rememberSubtaskSupport(deviceId, { tasks: { listSubtasks: true } });
      await attention.rememberNeedsYouRule(deviceId, { tasks: { commentUserNotifies: true } });
      window.__askPane = tasksPane.mountTasksPane(document.querySelector("#tasks"), {
        deviceId, projectId, projectKey: projectId, defaultView: "dashboard",
        feed: () => ({ items: [] }), callRpc: () => new Promise(() => {}), catalog: () => ({ providers: [] }),
      });
      window.__loadRequest = () => cache.writeTaskRecord(deviceId, projectId, mention.id, {
        task: mention, timeline: [{
          type: "comment", id: "tc-01A", task_id: mention.id,
          author: { kind: "agent", agent_id: "builder" }, mentions_user: true, created_at: base.updated_at,
          body: "Can you confirm whether the desktop rollout and iMessage sync should ship together after the Cloudflare cutover?",
        }],
      });
    });
    const mention = page.locator('[data-subtask-ask="ask"]');
    await mention.getByText("Mentioned you", { exact: true }).waitFor();
    const layout = () => page.evaluate(() => {
      const ask = document.querySelector('[data-subtask-ask="ask"]');
      const below = document.querySelector('[data-subtask-ask="assignment"]');
      const bounds = ask.getBoundingClientRect();
      return { height: bounds.height, top: bounds.top, below: below.getBoundingClientRect().top,
        assignmentHeight: below.getBoundingClientRect().height };
    });
    const before = await layout();
    expect(before.below).toBeGreaterThan(before.top + before.height);
    await mention.focus();
    await mention.evaluate((row) => { window.__askNodes = [row, ...row.querySelectorAll("*")]; });

    await page.evaluate(() => window.__loadRequest());
    await mention.getByText(/Can you confirm/).waitFor();

    expect(await layout()).toEqual(before);
    expect(before.height).toBeGreaterThan(before.assignmentHeight);
    expect(await mention.evaluate((row) => {
      const current = [row, ...row.querySelectorAll("*")];
      return document.activeElement === row && current.length === window.__askNodes.length &&
        current.every((node, index) => node === window.__askNodes[index]);
    })).toBe(true);
    await page.evaluate(() => window.__askPane.dispose());
  }, { plugins: [deviceShim] });
}, 30_000);

it("opens a parent's sub-tasks in place without moving focus or the other cards", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1100, height: 760 });
    await mountLayout(page, '<main id="tasks"></main>', {
      basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block}`,
    });
    await loadBrowserModules(page, {
      cache: "src/core/trackerCache.js", support: "src/core/taskSubtaskSupport.js", tasksPane: "src/core/trackerTasksPane.js",
    }, basePath);
    await page.evaluate(async () => {
      const { cache, support, tasksPane } = window.__layoutModules;
      document.documentElement.dataset.theme = "dark";
      const base = { project_id: "proj-1", state: "open", priority: "medium", labels: [], assignee: null,
        created_at: "2026-11-30T09:00:00Z", updated_at: "2026-11-30T09:00:00Z" };
      const counts = (over) => ({ required: 0, required_done: 0, later_open: 0, reviews_open: 0, asks_open: 0, ...over });
      const under = (parent) => ({ links: { parent_task_id: parent } });
      const tasks = [
        { ...base, id: "p-1", number: 1, title: "Sub-task progress on the board", status: "in_progress",
          subtasks: counts({ required: 5, required_done: 3, asks_open: 1 }),
          progress: {
            subtasks: { done: 3, total: 5, states: ["done", "done", "done", "in_progress", "open"].map((status) => ({ status })) },
            dependents: { done: 1, total: 5, states: [
              { status: "done" }, { status: "in_progress" }, { status: "open", blocked: "this" },
              { status: "open", blocked: "other" }, { status: "open" },
            ] },
            blockers: { done: 1, total: 3, states: ["done", "in_progress", "open"].map((status) => ({ status })) },
          } },
        { ...base, id: "c-2", number: 2, title: "Progress model", status: "done", ...under("p-1") },
        { ...base, id: "c-3", number: 3, title: "Card render", status: "done", ...under("p-1") },
        { ...base, id: "c-4", number: 4, title: "Pane wiring", status: "done", ...under("p-1") },
        { ...base, id: "c-5", number: 5, title: "Browser test", status: "in_progress", ...under("p-1") },
        { ...base, id: "c-6", number: 6, title: "Docs", status: "backlog", ...under("p-1") },
        { ...base, id: "c-7", number: 7, title: "Drag children between parents", status: "backlog", later: true, ...under("p-1") },
        { ...base, id: "p-8", number: 8, title: "Sub-task notices", status: "done",
          subtasks: counts({ required: 2, required_done: 2, later_open: 2 }) },
        { ...base, id: "c-9", number: 9, title: "Timeline events", status: "done", ...under("p-8") },
        { ...base, id: "c-10", number: 10, title: "Inbox digest", status: "done", ...under("p-8") },
        { ...base, id: "c-11", number: 11, title: "Quiet hours", status: "backlog", later: true, ...under("p-8") },
        { ...base, id: "c-12", number: 12, title: "Digest email", status: "backlog", later: true, ...under("p-8") },
        { ...base, id: "t-13", number: 13, title: "A task with no sub-tasks", status: "backlog" },
      ];
      const columns = [{ id: "backlog", name: "Backlog" }, { id: "in_progress", name: "In progress" },
        { id: "in_review", name: "In review" }, { id: "done", name: "Done" }];
      await cache.writeTasksRecord("dev-1", "proj-1", { tasks, columns });
      await support.rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
      window.__subtasks = tasksPane.mountTasksPane(document.querySelector("#tasks"), {
        deviceId: "dev-1", projectId: "proj-1", projectKey: "dev-1/proj-1", view: "board",
        feed: () => ({ projects: [], workspaces: [], items: [] }), callRpc: () => new Promise(() => {}),
        catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {},
      });
    });

    const parent = page.locator('#tasks .task-card[data-task="p-1"]');
    await parent.locator(".task-progress").first().waitFor();
    const cardIds = () => page.locator("#tasks .task-card").evaluateAll((cards) => cards.map((card) => card.dataset.task).sort());
    expect(await cardIds()).toEqual(["p-1", "p-8", "t-13"]);
    expect(await parent.locator(".task-progress-count").allTextContents()).toEqual(["1/3", "3/5", "1/5"]);
    const states = await parent.locator("[data-progress-state]").evaluateAll((dashes) =>
      dashes.map((dash) => ({
        color: getComputedStyle(dash).backgroundColor,
        animation: getComputedStyle(dash).animationName,
        width: dash.getBoundingClientRect().width,
      })));
    const green = "rgb(84, 232, 162)", red = "rgb(255, 92, 114)", yellow = "rgb(255, 212, 71)", grey = "rgb(153, 153, 153)";
    expect(states.map((dash) => dash.color)).toEqual(
      [green, red, red, green, green, green, yellow, grey, green, yellow, grey, grey, grey]);
    expect(states.every((dash) => dash.width >= 4 && dash.width <= 16)).toBe(true);
    expect(states.map((dash) => dash.animation !== "none")).toEqual(
      [false, true, false, false, false, false, true, false, false, true, false, false, false]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await parent.locator('[data-progress-kind="blockers"] .task-progress-dash').evaluateAll((dashes) =>
      dashes.map((dash) => ({ animation: getComputedStyle(dash).animationName, outline: getComputedStyle(dash).boxShadow })));
    expect(still.map((dash) => dash.animation)).toEqual(["none", "none", "none"]);
    expect(still.map((dash) => dash.outline !== "none")).toEqual([false, true, false]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    expect(await page.locator('#tasks .task-card[data-task="p-8"] .task-subtask-note').textContent())
      .toBe("Done · 2 left for later");
    await shot(parent, "subtasks-mid-progress.png");
    await shot(page.locator('#tasks .task-card[data-task="p-8"]'), "subtasks-done-with-later.png");

    // Tag every card node, then open the parent from the keyboard.
    await page.evaluate(() => document.querySelectorAll("#tasks .task-card").forEach((card) => { card.__kept = true; }));
    const toggle = parent.locator("[data-subtasks-toggle]");
    await toggle.focus();
    await page.keyboard.press("Enter");
    await parent.locator(".task-card-children li").first().waitFor();

    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await page.evaluate(() => document.activeElement?.dataset.subtasksToggle)).toBe("p-1");
    expect(await page.evaluate(() => [...document.querySelectorAll("#tasks .task-card")].every((card) => card.__kept))).toBe(true);
    const rows = await parent.locator(".task-card-children li").evaluateAll((items) => items.map((item) => ({
      href: item.querySelector("a")?.getAttribute("href") || "",
      text: item.textContent.replace(/\s+/g, " ").trim(),
    })));
    expect(rows.map((row) => row.text)).toEqual([
      "#2Progress modelDone", "#3Card renderDone", "#4Pane wiringDone",
      "#5Browser testIn progress", "#6DocsBacklog", "#7Drag children between parentsBacklogLater",
    ]);
    expect(rows.every((row) => row.href.includes("c-"))).toBe(true);
    // The children sit inside the card's own box.
    const inside = await parent.evaluate((card) => {
      const bounds = card.getBoundingClientRect();
      return [...card.querySelectorAll(".task-card-children *")].every((child) => {
        const rect = child.getBoundingClientRect();
        return !rect.width || (rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5);
      });
    });
    expect(inside).toBe(true);
    await shot(parent, "subtasks-expanded.png");

    // An arrow on the disclosure is the disclosure's: the card stays put.
    await page.keyboard.press("ArrowRight");
    expect(await parent.getAttribute("data-status")).toBe("in_progress");

    await page.keyboard.press("Enter");
    await parent.locator(".task-card-children").waitFor({ state: "detached" });
    expect(await page.evaluate(() => document.activeElement?.dataset.subtasksToggle)).toBe("p-1");
    expect(errors).toEqual([]);
    await page.evaluate(() => window.__subtasks.dispose());
  }, { plugins: [deviceShim] });
}, 30_000);
