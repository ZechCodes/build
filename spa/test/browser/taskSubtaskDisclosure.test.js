import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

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
        deviceId, projectId, projectKey: projectId,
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
