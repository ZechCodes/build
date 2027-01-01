// Everything between two messages is one folded line (#463): task notices,
// Build's own notices, task actions, lifecycle events and tool calls alike,
// across however many digests the bridge cut them into.

import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  events: "src/core/changeEvents.js", ...hostedLayoutModule,
};
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

const VIEWPORTS = [{ width: 1180, height: 840 }, { width: 390, height: 844 }];

async function seedStatusThread() {
  const { app: { App }, cache: { writeCached }, events: { greetBridge }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "status-device", entityId = "status-run", projectId = "status-project", agentId = "status-agent";
  const address = { deviceId, entityId, kind: "thread", sub: agentId };
  const created_at = new Date(2026, 8, 6, 18, 3, 11, 412).toISOString();
  const message = (sequence, data) => ({ type: "message", data: { sequence, role: "agent", created_at, ...data } });
  const event = (sequence, kind, summary) => ({ type: "event", data: { sequence, event: kind, summary, created_at } });
  const call = (sequence) => event(sequence, "tool_use", `Read a${sequence}.js`);
  const from_task = (number) => ({ task_id: `task-${number}`, number, title: "Render pending messages" });
  const notice = (sequence, number, action, detail) => message(sequence, {
    role: "user", from_build: true, from_task: from_task(number),
    task_notice: { action, actor: { kind: "agent", agent_id: "agent-2", name: "Render pending" }, ...detail },
  });
  const digest = (from_sequence, through_sequence) => {
    const rows = through_sequence - from_sequence + 1;
    return { from_sequence, through_sequence, rows, tool_calls: rows };
  };
  const activityDigests = [digest(2, 10), digest(12, 20), digest(23, 30), digest(32, 40)];
  const items = [
    message(1, { role: "user", body: "Start the next two tasks and tell me when the review is ready." }),
    call(10),
    notice(11, 459, "commented", { comment_id: "tc-459", mentions_user: true }),
    call(20),
    message(21, { role: "user", from_task: from_task(448), operation_id: "task-dependency-notice-te-1-agent-1",
      body: "Task #448 — Render pending messages (task-448) is unblocked." }),
    event(22, "blocked", "Waiting for the merge gate."),
    call(30),
    message(31, { role: "user", from_build: true, body: "Approved review #459 is waiting to be merged. Merge it when the gate is free." }),
    call(40),
    message(41, { body: "The review is ready, and both tasks are under way." }),
    call(42),
    notice(43, 460, "moved", { to: "in_review" }),
  ];
  const paint = () => writeCached(address, { items: [...items], deliveredSequence: items.at(-1).data.sequence, activityDigests });
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["threads.leanActivity"], push_events: false }), { deviceId });
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: projectId,
    agents: [{ id: agentId, ordinal: 1, topic: "Project chat", provider: "claude_adk", state: "idle", unread_count: 0 }],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: "Build fixture" }]);
  await paint();
  await startFeed();
  window.__reads = [];
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId, openAgentId: agentId, hosted: true,
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method !== "thread.activity") return {};
      const { from_sequence: from, through_sequence: through } = params;
      window.__reads.push([from, through]);
      return { items: Array.from({ length: through - from + 1 }, (_, index) => call(from + index)), has_more: false, oldest_sequence: from };
    },
  });
  const arrive = (...rows) => { items.push(...rows); return paint(); };
  window.__statusFold = {
    // Ends the second group with a blocker, a failed run and a notice that was
    // not delivered inside it.
    trouble: () => arrive(
      event(44, "review_blocked", "The review needs another look."),
      event(45, "run_failed", "The run ended early."),
      message(46, { role: "user", from_task: from_task(448), operation_id: "task-dependency-notice-te-2-agent-1",
        body: "Task #448 — Render pending messages (task-448) could not be delivered: agent missing." }),
      call(47),
      message(48, { body: "I need a hand with the review." }),
    ),
    status: () => arrive(event(44, "review_blocked", "The review needs another look.")),
    notice: () => arrive(notice(45, 461, "commented", { comment_id: "tc-461", mentions_user: true })),
    many: () => arrive(...Array.from({ length: 12 }, (_, index) => call(46 + index))),
    last: () => arrive(notice(58, 462, "moved", { to: "done" })),
  };
}

async function mountStatusThread(page, basePath, viewport, { showActivity = true } = {}) {
  await mountLayout(page, shellHtml(viewport.width <= 760 ? "phone" : "desktop"), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedStatusThread);
  page.setDefaultTimeout(5000);
  await page.getByText("The review is ready, and both tasks are under way.").waitFor();
  if (!showActivity) return;
  // A project chat opens at "Agent only", which draws no activity.
  await page.locator(".rail-surface-menu .caret").click();
  await page.locator('.rail-surface-menu [data-action="detail:activity"]').click();
  await page.locator('.rail-surface-menu [data-action="detail:otherAgents"]').click();
  await page.keyboard.press("Escape");
  await page.locator('.thread-items > [data-key="42"]').waitFor();
}

/// Where a group's line puts its parts, and whether they stay on one line
/// without running into each other.
const lineOf = (run) => run.locator(".thread-activity-group-head").evaluate((head) => {
  const parts = [...head.children].filter((part) => part.getClientRects().length)
    .map((part) => ({ part, box: part.getBoundingClientRect() }));
  const toggle = head.querySelector(".thread-activity-group-toggle");
  const mark = head.querySelector(".thread-activity-trouble");
  const preview = head.querySelector(".thread-activity-preview");
  // Measure the text itself. A date can have a slot but wrap out of view.
  const time = head.querySelector("time");
  const range = document.createRange();
  range.selectNodeContents(time);
  const date = range.getBoundingClientRect();
  const slot = time.getBoundingClientRect();
  const probe = head.appendChild(Object.assign(document.createElement("i"), { style: "color:var(--red)" }));
  const red = getComputedStyle(probe).color;
  probe.remove();
  return {
    height: head.getBoundingClientRect().height,
    inOrder: parts.every(({ box }, index) => !index || parts[index - 1].box.right <= box.left + 0.5),
    inside: parts.at(-1).box.right <= head.getBoundingClientRect().right + 0.5,
    toggleCut: toggle.scrollWidth > toggle.clientWidth,
    markCut: mark.scrollWidth > mark.clientWidth,
    preview: Boolean(preview?.getClientRects().length),
    date: date.width > 0 && (date.top < slot.bottom || getComputedStyle(time).overflowY === "visible"),
    dateCut: date.top < slot.bottom && (date.left < slot.left || date.right > slot.right || date.top < slot.top || date.bottom > slot.bottom),
    red: getComputedStyle(mark).color === red,
  };
});

const sequencesOf = (rows) => rows.evaluateAll((nodes) => nodes.map((node) => Number(node.dataset.sequence)));

it.each(VIEWPORTS)("folds every status line between two messages into one line at $width pixels", async (viewport) => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountStatusThread(page, basePath, viewport);
    await captureLayout(page, `status-fold-closed-${viewport.width}.png`);

    const entries = page.locator(".thread-items > :is(.thread-message, .thread-activity-run, .thread-event)");
    expect(await entries.evaluateAll((rows) => rows.map((row) => row.dataset.key))).toEqual(["1", "10", "41", "42"]);
    const run = page.locator('.thread-items > [data-key="10"]');
    const toggle = run.locator(".thread-activity-group-toggle");
    expect(await toggle.textContent()).toBe("See 39 past actions");

    await toggle.click();
    await run.locator('.thread-activity-group-list > [data-sequence="2"]').waitFor();
    await run.locator('.thread-activity-group-list > [data-sequence="32"]').waitFor();
    expect(await sequencesOf(run.locator(".thread-activity-group-list > [data-sequence]")))
      .toEqual(Array.from({ length: 39 }, (_, index) => index + 2));
    expect((await page.evaluate(() => window.__reads)).filter(([from]) => from < 41).sort((a, b) => a[0] - b[0]))
      .toEqual([[2, 10], [12, 20], [23, 30], [32, 40]]);
    await run.locator('[data-sequence="22"]').evaluate((row) => row.scrollIntoView({ block: "center" }));
    await captureLayout(page, `status-fold-open-${viewport.width}.png`);

    const edges = await run.evaluate((node) => ["11", "22", "31"].map((sequence) => {
      const row = node.querySelector(`[data-sequence="${sequence}"]`);
      return { left: row.getBoundingClientRect().left, wide: row.scrollWidth > row.clientWidth + 1 };
    }));
    expect(new Set(edges.map(({ left }) => Math.round(left))).size).toBe(1);
    expect(edges.some(({ wide }) => wide)).toBe(false);
    const [icon, label] = await Promise.all([".thread-event-icon", ".thread-activity-text"]
      .map((part) => run.locator(`[data-sequence="22"] ${part}`).boundingBox()));
    expect(icon.x + icon.width).toBeLessThanOrEqual(label.x);
    expect(icon.y).toBeLessThan(label.y + label.height);
    expect(label.y).toBeLessThan(icon.y + icon.height);
  }, viewport);
}, 30_000);

const DATE_CASES = VIEWPORTS.flatMap((viewport) => [2026, 2027].map((year) => ({ ...viewport, year })));

it.each(DATE_CASES)("marks trouble and drops the preview before the date at $width pixels in $year", async (viewport) => {
  const { year } = viewport;
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.clock.setFixedTime(new Date(Date.UTC(year, 11, 1)));
    await mountStatusThread(page, basePath, viewport);
    await page.evaluate(() => window.__statusFold.trouble());
    await page.getByText("I need a hand with the review.").waitFor();
    await captureLayout(page, `status-fold-trouble-${viewport.width}-${year}.png`);
    const lines = [
      { key: "10", words: "!1 blocked" },
      { key: "42", words: "!1 blocked, 2 failed" },
    ];
    for (const { key, words } of lines) {
      const run = page.locator(`.thread-items > [data-key="${key}"]`);
      expect(await run.locator(".thread-activity-trouble").textContent()).toBe(words);
      const date = await run.locator(".thread-activity-group-head time").textContent();
      expect(date).toBe(year === 2026 ? "September 6th" : "September 6th, 2026");
      // Measure the uncut labels and both gaps without the optional preview.
      const { given, needed } = await run.evaluate((node) => {
        const given = node.getBoundingClientRect().width;
        node.style.width = "640px";
        const head = node.querySelector(".thread-activity-group-head");
        const labels = head.querySelectorAll("button, .thread-activity-trouble, time");
        const gap = parseFloat(getComputedStyle(head).columnGap);
        return { given, needed: [...labels].reduce((sum, label) => sum + label.getBoundingClientRect().width, 2 * gap) };
      });
      // Include both phone layouts and the fractional width from production CI.
      for (const width of new Set([given, 640, 380, 337.1875, 332, 306, 274, 234])) {
        await run.evaluate((node, px) => { node.style.width = `${px}px`; }, width);
        expect(await lineOf(run), `${words} in ${width}px`).toEqual({
          height: 18, inOrder: true, inside: true, markCut: false, red: true,
          toggleCut: width < 274 ? expect.any(Boolean) : false, dateCut: false,
          preview: width > 420, date: width > 280 && width >= needed,
        });
      }
    }
  }, viewport);
}, 30_000);

it.each(VIEWPORTS)("ends every row of a short group with its time, in one column, at $width pixels", async (viewport) => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountStatusThread(page, basePath, viewport);
    const tail = page.locator('.thread-items > [data-key="42"]');
    const right = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().right));
    const [edge] = await right(tail);
    const times = await right(tail.locator("time:visible"));
    expect(times).toHaveLength(await tail.locator("[data-sequence]").count());
    for (const time of times) expect(Math.abs(edge - time)).toBeLessThanOrEqual(1);
  }, viewport);
}, 30_000);

it.each(VIEWPORTS)("counts and opens only what an Agent only chat shows at $width pixels", async (viewport) => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountStatusThread(page, basePath, viewport, { showActivity: false });
    await captureLayout(page, `status-fold-agent-${viewport.width}.png`);
    const run = page.locator('.thread-items > [data-key="11"]');
    const toggle = run.locator(".thread-activity-group-toggle");
    expect(await toggle.textContent()).toBe("See 3 past actions");
    await toggle.click();
    await run.locator('.thread-activity-group-list > [data-sequence="31"]').waitFor();
    expect(await sequencesOf(run.locator(".thread-activity-group-list > [data-sequence]"))).toEqual([11, 21, 31]);
    expect(await page.evaluate(() => window.__reads)).toEqual([]);
    await captureLayout(page, `status-fold-agent-open-${viewport.width}.png`);
  }, viewport);
}, 30_000);

it.each(VIEWPORTS)("keeps an open group open and the reader's place as status lines arrive at $width pixels", async (viewport) => {
  await withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mountStatusThread(page, basePath, viewport);
    const tail = page.locator('.thread-items > [data-key="42"]');
    const preview = tail.locator(".thread-activity-run-preview > [data-sequence]:not([data-exiting])");
    await page.evaluate(() => window.__statusFold.status());
    await tail.locator('[data-sequence="44"]').waitFor();
    await page.evaluate(() => window.__statusFold.notice());
    await tail.locator('[data-sequence="45"]').waitFor();
    expect(await sequencesOf(preview)).toEqual([42, 43, 44, 45]);
    await captureLayout(page, `status-fold-live-${viewport.width}.png`);

    await page.evaluate(() => window.__statusFold.many());
    await tail.locator(".thread-activity-group-toggle").click();
    const list = tail.locator(".thread-activity-group-list");
    await list.locator('[data-sequence="42"]').waitFor();
    await list.evaluate((node) => { node.scrollTop = 0; });
    const place = () => page.evaluate(() => ({
      list: document.querySelector('[data-key="42"] .thread-activity-group-list').scrollTop,
      rail: document.querySelector("#rail-body").scrollTop,
    }));
    // Scroll handlers settle on the next frame.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const before = await place();
    await page.evaluate(() => window.__statusFold.last());
    await tail.locator('.thread-activity-group-list > [data-sequence="58"]').waitFor({ state: "attached" });
    expect(await place()).toEqual(before);
    expect(await tail.locator(".thread-activity-group-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(await page.locator(".thread-items > .thread-activity-run").count()).toBe(2);
  }, viewport);
}, 30_000);
