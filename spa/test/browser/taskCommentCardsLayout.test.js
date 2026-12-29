import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const session = await useLayoutSession([deviceShim]);
const row = (id) => `#comment-tc-cards-${id}`;
const list = ".task-timeline";

function threadRecord() {
  const task = structuredClone(answer.result.task);
  task.number = 1431;
  task.created_at = "2026-12-10T14:45:00Z";
  task.title = "Keep task comments readable on phones";
  task.body = "Use the available width for conversation.";
  task.watched = false;
  task.created_by = task.assignee;
  Object.assign(task.identities[task.assignee.agent_id], { name: "Morgan", workspace_name: "" });
  delete task.linked_reviews;
  const comment = (id, author, body, extra = {}) => ({
    type: "comment", id: `tc-cards-${id}`, author, body,
    created_at: "2026-12-10T15:00:00Z", ...extra,
  });
  const user = { kind: "user" };
  return { task, timeline: [
    comment("user", user, "Could we give the comments more room on a phone?"),
    comment("agent", task.assignee, "I’ll put the author icon beside the name so the card can use the full column."),
    // A reply directly under its parent omits the quote and its jump button.
    { ...answer.result.timeline[1], at: "2026-12-10T15:00:00Z", payload: { from: "ready", to: "in_progress" } },
    comment("reply", user, "That also leaves more room for replies.", { reply_to: "tc-cards-agent" }),
  ] };
}

async function mountThread(page, basePath) {
  page.setDefaultTimeout(5_000);
  await page.clock.setFixedTime(new Date("2026-12-10T15:10:00Z"));
  await mountLayout(page, '<div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css");
      @import url("${basePath}src/styles/surfaces.css");
      html,body{height:100%;margin:0} body{display:block} #tabbody{height:100%}`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", events: "src/core/changeEvents.js",
    review: "src/core/taskReviewCache.js", support: "src/core/taskReviewSupport.js",
  }, basePath);
  await page.evaluate(async (record) => {
    const { cache, events, support, taskPage } = window.__layoutModules;
    const scope = { deviceId: "cards-device", projectId: record.task.project_id, taskId: record.task.id };
    const workspaceId = record.task.identities[record.task.assignee.agent_id].workspace_id;
    const projectKey = `${scope.deviceId}/${scope.projectId}`;
    const feed = { projects: [{ id: scope.projectId, deviceId: scope.deviceId, projectKey, name: "Build" }],
      workspaces: [{ id: workspaceId, projectKey, deviceId: scope.deviceId }], items: [] };
    const publish = () => cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
    await cache.writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [record.task], columns: [] });
    await publish();
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, pullRequests: true, comments: true } });
    events.armChangeEvents({ push_events: true }, scope.deviceId);
    const calls = [];
    const mounted = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      ...scope, projectKey, feed: () => feed, navigate: () => {},
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      callRpc: async (method, params) => {
        calls.push(method);
        if (method === "tasks.get") return structuredClone(record);
        if (method === "tasks.comment") {
          record.timeline.push({ type: "comment", id: "tc-cards-posted", author: { kind: "user" },
            body: params.body, created_at: "2026-12-10T15:01:00Z" });
          return {};
        }
        return new Promise(() => {});
      },
    });
    window.__cards = { record, scope, workspaceId, publish, mounted, calls };
  }, threadRecord());
  await page.locator(row("reply")).waitFor();
  await page.evaluate(() => document.fonts.ready);
}

async function measureThread(page) {
  return page.locator(list).evaluate((timeline) => {
    const bounds = (node) => node?.getBoundingClientRect().toJSON();
    const entry = (row) => {
      const header = row.querySelector(".task-entry-head");
      const icon = row.querySelector(".task-avatar");
      const name = header.querySelector(".task-actor-name");
      return {
        card: bounds(row.querySelector(".task-comment-card")),
        icon: bounds(icon), name: bounds(name), inline: header.contains(icon),
        rail: parseFloat(getComputedStyle(row).borderInlineStartWidth),
      };
    };
    const [user, agent, reply] = Array.from(timeline.querySelectorAll(":scope > .task-comment"), entry);
    return { column: bounds(timeline), user, agent, reply, event: bounds(timeline.querySelector(".task-event-dot")) };
  });
}

const midline = (box) => box.top + box.height / 2;

function expectThreadLayout({ column, user, agent, reply, event }) {
  for (const { card } of [user, agent]) {
    expect.soft(card.left, "top-level card starts at the timeline edge").toBeCloseTo(column.left, 1);
    expect.soft(card.width, "top-level card uses the timeline column's full width").toBeCloseTo(column.width, 1);
  }
  for (const { icon, name, inline } of [user, agent, reply]) {
    expect.soft(inline, "icon belongs to the author header").toBe(true);
    expect.soft(icon.width).toBeGreaterThanOrEqual(16);
    expect.soft(icon.width).toBeLessThanOrEqual(18);
    expect.soft(icon.height).toBe(icon.width);
    expect.soft(icon.right).toBeLessThanOrEqual(name.left);
    expect.soft(Math.abs(midline(icon) - midline(name)), "icon and name share a line").toBeLessThanOrEqual(2);
  }
  expect.soft(reply.card.left - agent.card.left).toBeGreaterThan(0);
  expect.soft(reply.card.left - agent.card.left).toBeLessThanOrEqual(12);
  expect.soft(reply.rail, "reply shows a two-pixel rail").toBe(2);
  expect.soft(reply.card.right).toBeCloseTo(column.right, 1);
  expect.soft(event.left).toBeCloseTo(column.left, 1);
}

async function rememberNodes(page) {
  await page.locator(list).evaluate((timeline) => {
    window.__cards.saved = [timeline, ...timeline.querySelectorAll(".task-comment, .task-comment-card")];
  });
}

async function expectSameNodes(page) {
  expect(await page.locator(list).evaluate((timeline) =>
    window.__cards.saved.every((node) => node === timeline || (node.isConnected && timeline.contains(node))))).toBe(true);
}

async function publishReview(page) {
  await page.evaluate(async () => {
    const { record, scope, workspaceId } = window.__cards;
    await window.__layoutModules.review.writeReviewRecord(scope, {
      task_id: scope.taskId, workspace_id: workspaceId, mode: "pull_request", state: "open", version: 1,
      snapshots: [{ id: "snapshot-cards", number: 1, created_at: "2026-12-10T14:59:00Z",
        author: record.task.assignee, directories: [{ id: "src", is_git: true, status: "git", name: "Source" }] }],
      actions: [], destinations: [], completion: null,
    }, 1);
  });
  await page.locator(".task-review-comments .task-timeline").waitFor({ state: "attached" });
  // Leave the preserved reading width, then return to the normal Conversation column.
  await page.locator('button[data-review-view="changes"]').click();
  await page.locator('button[data-review-view="comments"]').click();
}

it.each([390, 1280])("uses the full task and review timeline width at %ipx", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountThread(page, basePath);
    await captureLayout(page, `task-1431-${width}.png`);
    expectThreadLayout(await measureThread(page));
    await rememberNodes(page);
    await publishReview(page);
    expectThreadLayout(await measureThread(page));
    await expectSameNodes(page);
  }, { width, height: 844 });
}, 30_000);

it("wraps a long author name in the desktop review conversation beside its icon", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountThread(page, basePath);
    await publishReview(page);
    const name = "Morgan Chen from the Task Page Accessibility and Responsive Layout team working on comments, author names, inline replies and keyboard navigation";
    await page.evaluate(async (name) => {
      const { record, publish } = window.__cards;
      record.task.identities[record.task.assignee.agent_id].name = name;
      await publish();
    }, name);
    const link = page.locator(row("agent")).getByRole("link", { name, exact: true });
    const { lines, icon } = await link.evaluate((link) => {
      const range = document.createRange();
      range.selectNodeContents(link.querySelector(".task-actor-name"));
      const fragments = Array.from(range.getClientRects(), (line) => line.toJSON());
      const lines = Array.from(new Map(fragments.map((box) => [box.top, box])).values());
      return {
        lines,
        icon: link.closest(".task-entry-head").querySelector(".task-avatar").getBoundingClientRect().toJSON(),
      };
    });
    expect(lines.length).toBeGreaterThan(1);
    expect(Math.abs(midline(lines[0]) - midline(icon))).toBeLessThanOrEqual(2);
  }, { width: 1280, height: 844 });
}, 30_000);

it("keeps cards mounted through submission, a push and a cache repaint", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountThread(page, basePath);
    await rememberNodes(page);
    await page.locator("#task-comment").fill("Posted from the task composer.");
    await page.locator("#task-comment").press("Control+Enter");
    await page.locator(row("posted")).waitFor();
    expect(await page.evaluate(() => window.__cards.calls)).toContain("tasks.comment");
    await expectSameNodes(page);

    const received = await page.evaluate(() => {
      const { record, scope } = window.__cards;
      record.timeline.push({ type: "comment", id: "tc-cards-pushed", author: record.task.assignee,
        body: "Arrived via a task push.", created_at: "2026-12-10T15:02:00Z", reply_to: "tc-cards-user" });
      return window.__layoutModules.events.dispatchChangeEvent({
        type: "changes", items: [{ entity_id: scope.projectId, tasks: { task_ids: [scope.taskId] } }],
      }, scope.deviceId);
    });
    expect(received).toBe(true);
    await page.locator(row("pushed")).waitFor();
    await expectSameNodes(page);
    await rememberNodes(page);

    await page.evaluate(async () => {
      const { record, publish } = window.__cards;
      record.task.identities[record.task.assignee.agent_id].name = "Morgan Chen";
      await publish();
    });
    await page.locator(row("agent")).getByRole("link", { name: "Morgan Chen", exact: true }).waitFor();
    await expectSameNodes(page);
  }, { width: 390, height: 844 });
}, 30_000);

it("keeps the author link, timestamp, parent jump and review reply affordances", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountThread(page, basePath);
    const header = page.locator(`${row("agent")} .task-entry-head`);
    expect(await header.getByRole("link", { name: "Morgan", exact: true }).getAttribute("href")).toContain("ws-3f2a91c4");
    expect(await page.locator(`${row("agent")} .task-avatar`).evaluate((icon) => icon.closest("a, button"))).toBeNull();
    expect(await header.locator(".task-when").getAttribute("title")).toBe("2026-12-10T15:00:00Z");
    await page.locator(row("reply")).getByRole("button", { name: "Go to the comment by Morgan" }).click();
    await page.locator(`${row("agent")}.task-comment-target`).waitFor();

    await publishReview(page);
    await page.locator(row("reply")).getByRole("button", { name: "Reply", exact: true }).click();
    await page.getByRole("textbox", { name: "Review comment" }).waitFor();
  }, { width: 390, height: 844 });
}, 30_000);

it("centres copy and reply on a phone and keeps the opening Author badge clear", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountThread(page, basePath);
    await publishReview(page);
    const header = page.locator(`${row("agent")} .task-entry-head`);
    const copy = await header.locator(".message-copy svg.lucide-copy").boundingBox();
    const reply = await header.locator(".message-reply svg").boundingBox();
    expect(Math.abs(copy.y + copy.height / 2 - reply.y - reply.height / 2)).toBeLessThanOrEqual(1);
    const opening = page.locator(".task-review-description .task-entry-head");
    const author = await opening.locator(".review-opening-author").boundingBox();
    const action = await opening.locator(".message-copy").boundingBox();
    expect(action.x).toBeGreaterThanOrEqual(author.x + author.width);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
