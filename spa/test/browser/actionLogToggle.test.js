import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", feed: "src/core/taskFeed.js", rail: "src/core/agentRail.js",
  ...hostedLayoutModule,
};
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

async function seedActionLog({ count, earlierRun }) {
  const { app: { App }, cache: { writeCached }, feed: { startFeed }, rail: { mountAgentRail } } = window.__layoutModules;
  const deviceId = "action-device", entityId = "action-run", projectId = "action-project", agentId = "action-agent";
  const address = { deviceId, entityId, kind: "thread", sub: agentId };
  const createdAt = new Date(Date.now() - 120_000).toISOString();
  const post = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });
  const action = (sequence, kind, detail = {}) => ({ type: "message", data: {
    sequence, role: "agent", created_at: createdAt,
    task_action: { action: kind, task_id: `task-${sequence}`, number: 1400 + sequence, ...detail },
  } });
  const items = [
    ...Array.from({ length: 24 }, (_, index) => post(index + 1, `Earlier conversation message ${index + 1}.`)),
    post(25, "The action log now has the latest assignment and review updates."),
    ...[
      action(26, "created"), action(27, "assigned", { assignee: { kind: "user" } }),
      action(28, "commented_on", { comment_id: "comment-28" }), action(29, "moved", { to: "in_progress" }),
      action(30, "commented_on", { comment_id: "comment-30" }), action(31, "moved", { to: "in_review" }),
      action(32, "commented_on", { comment_id: "comment-32" }),
    ].slice(-count),
  ];
  if (earlierRun) items[23] = action(24, "moved", { to: "in_progress" });
  const paint = () => writeCached(address, { items, deliveredSequence: items.at(-1).data.sequence });
  const agent = { id: agentId, ordinal: 1, topic: "Action log", provider: "codex_app_server", state: "idle", unread_count: 0 };
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: projectId, agents: [agent],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, name: "Build fixture" }]);
  await paint();
  await startFeed();
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId, openAgentId: agentId, hosted: true,
    call: async (method) => method === "models.list" ? { providers: [] } : {},
  });
  window.repaintActionLog = () => {
    items[24] = post(25, "The action log was repainted from the local cache.");
    return paint();
  };
  window.appendAction = () => {
    items.push(action(33, "moved", { to: "done" }));
    return paint();
  };
}

function measureToggle(head) {
  function textMetrics(element) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode();
    while (!text.textContent.trim()) text = walker.nextNode();
    const start = text.textContent.search(/\S/);
    const glyph = new Range();
    glyph.setStart(text, start);
    glyph.setEnd(text, start + 1);
    const { fontSize, fontWeight, lineHeight, color } = getComputedStyle(text.parentElement);
    return { left: glyph.getBoundingClientRect().left, fontSize, fontWeight, lineHeight, color };
  }
  const button = head.querySelector("button");
  const action = head.closest(".thread-activity-run").querySelector(".thread-task-action");
  const icon = action.closest(".thread-activity-line").querySelector(".thread-event-icon");
  const time = head.querySelector("time");
  return {
    // The disclosure label follows a rotating chevron. Its box, rather
    // than the first letter after it, lines up with the actions' icons below.
    button: { ...textMetrics(button), left: button.getBoundingClientRect().left }, action: { ...textMetrics(action), left: icon.getBoundingClientRect().left },
    timestampAtRight: time.getBoundingClientRect().right === head.getBoundingClientRect().right,
    marker: getComputedStyle(head, "::before").content,
  };
}

function keptState() {
  const { scroller, head, toggle, rows } = window.actionLogNodes;
  const run = head.closest(".thread-activity-run");
  return {
    sameToggle: run.querySelector("button") === toggle,
    focused: document.activeElement === toggle,
    sameRows: rows.every((row) => run.querySelector(`[data-sequence="${row.dataset.sequence}"]`) === row),
    // The disclosure chevron rotates on a press. No transcript row should move.
    animations: run.getAnimations({ subtree: true }).filter((animation) =>
      !(animation.effect.target === toggle && animation.effect.pseudoElement === "::before"
        && animation.transitionProperty === "transform")).length,
    scroll: scroller.scrollTop,
    top: head.getBoundingClientRect().top,
  };
}

async function mountActionLog(page, basePath, count, earlierRun = false) {
  page.setDefaultTimeout(5000);
  const shell = shellHtml().replaceAll("chat-menu-groups", "Action log");
  await mountLayout(page, shell, { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedActionLog, { count, earlierRun });
}

const viewports = [{ width: 390, height: 844 }, { width: 1280, height: 844 }];

it.each(viewports)("keeps the action log inline and stable at $width px", async (viewport) => {
  await withPage(async ({ page, basePath }) => {
    await mountActionLog(page, basePath, 7);

    const head = page.locator(".thread-activity-group-head");
    const preview = page.locator(".thread-activity-run-preview > [data-sequence]");
    const full = page.locator(".thread-activity-group-list > [data-sequence]");
    const toggle = head.locator("button");
    await preview.last().waitFor();
    const before = await head.evaluate((head) => {
      const scroller = document.querySelector("#rail-body");
      scroller.scrollTop = scroller.scrollHeight;
      const rows = [...document.querySelectorAll(".thread-activity-run-preview > [data-sequence]")];
      window.actionLogNodes = { scroller, head, toggle: head.querySelector("button"), rows };
      return { scroll: scroller.scrollTop, top: head.getBoundingClientRect().top };
    });
    const collapsed = await head.evaluate(measureToggle);
    const label = await toggle.textContent();
    const closed = await toggle.getAttribute("aria-expanded");
    await captureLayout(page, `action-log-${viewport.width}-collapsed.png`);
    await toggle.hover();
    expect(await toggle.evaluate((button) => getComputedStyle(button).textDecorationLine)).toBe("underline");
    await page.mouse.move(0, 0);
    // A dispatched click has no pointer default to focus the button for us.
    expect(await toggle.evaluate((button) => document.activeElement === button)).toBe(false);
    await toggle.dispatchEvent("click");
    await full.first().waitFor();
    expect(await toggle.evaluate((button) => document.activeElement === button)).toBe(true);
    await captureLayout(page, `action-log-${viewport.width}-expanded.png`);

    expect(label).toBe("See 2 past actions");
    expect(closed).toBe("false");
    expect(collapsed.button).toEqual(collapsed.action);
    expect(collapsed.timestampAtRight).toBe(true);
    expect(collapsed.marker).toBe("none");
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await toggle.textContent()).toBe("Show fewer past actions");
    expect(await full.evaluateAll((rows) => rows.map((row) => Number(row.dataset.sequence)))).toEqual([26, 27, 28, 29, 30, 31, 32]);
    const expanded = await head.evaluate(measureToggle);
    expect(expanded.button).toEqual(expanded.action);
    expect(expanded.timestampAtRight).toBe(true);
    expect(expanded.marker).toBe("none");
    expect(await page.evaluate(keptState)).toEqual({ ...before, sameToggle: true, sameRows: true, focused: true, animations: 0 });
    await full.evaluateAll((rows) => { window.actionLogNodes.rows = rows; });

    await page.evaluate(() => window.repaintActionLog());
    await page.getByText("The action log was repainted from the local cache.").waitFor();
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await page.evaluate(keptState)).toMatchObject({ sameToggle: true, sameRows: true, focused: true, animations: 0 });

    await page.evaluate(() => window.appendAction());
    await page.locator('.thread-activity-group-list > [data-sequence="33"]').waitFor();
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    expect(await toggle.textContent()).toBe("Show fewer past actions");
    expect(await full.count()).toBe(8);
    expect(await page.evaluate(keptState)).toMatchObject({ sameToggle: true, sameRows: true, focused: true, animations: 0 });

    await full.evaluateAll((rows) => { window.actionLogNodes.rows = rows.slice(-5); });
    const beforeCollapse = await page.evaluate(keptState);
    await toggle.press("Space");
    await preview.last().waitFor();
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    expect(await toggle.textContent()).toBe("See 3 past actions");
    expect(await toggle.evaluate((button) => getComputedStyle(button).outlineStyle)).toBe("solid");
    expect(await page.evaluate(keptState)).toEqual(beforeCollapse);
  }, viewport);
}, 30_000);

function measureHitTarget(head) {
  const toggle = head.querySelector("button");
  const { left, top, width, height } = head.getBoundingClientRect();
  const hits = (x, y) => toggle.contains(document.elementFromPoint(x, y));
  function coversMiddle(selector) {
    const element = head.querySelector(selector);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return hits(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }
  let samples = 0;
  let misses = 0;
  for (let y = 0.5; y < height; y++) {
    for (let x = 0.5; x < width; x++) {
      samples++;
      if (!hits(left + x, top + y)) misses++;
    }
  }
  return { width, height, samples, misses, preview: coversMiddle(".thread-activity-preview"), timestamp: coversMiddle("time") };
}

async function clickCenter(page, locator) {
  const { x, y, width, height } = await locator.boundingBox();
  await page.mouse.click(x + width / 2, y + height / 2);
}

it.each(viewports)("makes the entire action disclosure row clickable at $width px", async (viewport) => {
  await withPage(async ({ page, basePath }) => {
    await mountActionLog(page, basePath, 6, true);
    const head = page.locator('[data-activity-run="24"] .thread-activity-group-head');
    const toggle = head.locator("button");
    // Compare the hit area with the actual transcript column in this layout.
    const rowWidth = await head.evaluate((element) => element.closest(".thread-activity-run").getBoundingClientRect().width);

    async function expectFullTarget(preview) {
      const target = await head.evaluate(measureHitTarget);
      expect(target).toMatchObject({ misses: 0, preview, timestamp: true });
      expect(target.width).toBeCloseTo(rowWidth, 0);
      expect(target.height).toBeGreaterThanOrEqual(18);
      expect(target.samples).toBeGreaterThanOrEqual(Math.floor(rowWidth) * 18);
    }

    await head.scrollIntoViewIfNeeded();
    await captureLayout(page, `action-log-older-${viewport.width}-collapsed.png`);
    await expectFullTarget(true);
    await clickCenter(page, head.locator(".thread-activity-preview"));
    await head.getByRole("button", { expanded: true }).waitFor();
    expect(await toggle.textContent()).toBe("Show fewer past actions");
    await expectFullTarget(null);
    await clickCenter(page, head.locator("time"));
    await head.getByRole("button", { expanded: false }).waitFor();
    expect(await toggle.textContent()).toBe("See 1 past action");
    expect(await toggle.evaluate((button) => document.activeElement === button)).toBe(true);
  }, viewport);
}, 30_000);

it("keeps all five actions and their times visible without a disclosure line", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountActionLog(page, basePath, 5);
    const run = page.locator(".thread-activity-run");
    const preview = run.locator(".thread-activity-run-preview > [data-sequence]");
    await preview.last().waitFor();
    await captureLayout(page, "action-log-short-390.png");
    expect(await run.locator(".thread-activity-group-head, .thread-activity-group-toggle").count()).toBe(0);
    expect(await preview.count()).toBe(5);
    expect(await run.locator("time:visible").count()).toBe(5);
  }, { width: 390, height: 844 });
}, 30_000);

it("makes room for the disclosure at seven actions without jumping the retained rows", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountActionLog(page, basePath, 6);
    const run = page.locator(".thread-activity-run");
    const preview = run.locator(".thread-activity-run-preview > [data-sequence]:not([data-exiting])");
    await preview.last().waitFor();
    await captureLayout(page, "action-log-six-390.png");
    expect(await run.locator(".thread-activity-group-head").count()).toBe(0);
    expect(await preview.count()).toBe(6);

    const measured = await run.evaluate(async (group) => {
      const scroller = document.querySelector("#rail-body");
      scroller.scrollTop = scroller.scrollHeight;
      const kept = [...group.querySelectorAll(".thread-activity-run-preview > [data-sequence]")].slice(2);
      const positions = () => kept.map((row) => row.getBoundingClientRect().top);
      const before = positions();
      const initialHeight = group.getBoundingClientRect().height;
      const animations = await new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (!group.querySelector('[data-sequence="33"]')) return;
          observer.disconnect();
          const transitions = group.getAnimations({ subtree: true });
          transitions.forEach((transition) => transition.pause());
          resolve(transitions);
        });
        observer.observe(group, { childList: true, subtree: true });
        window.appendAction().catch(reject);
      });
      const samples = [];
      for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
        animations.forEach((animation) => { animation.currentTime = animation.effect.getTiming().duration * fraction; });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        samples.push(positions());
      }
      animations.forEach((animation) => animation.finish());
      return {
        before, samples, initialHeight,
        finalHeight: group.getBoundingClientRect().height,
        retained: kept.every((row) => group.querySelector(`[data-sequence="${row.dataset.sequence}"]`) === row),
      };
    });
    await run.getByRole("button", { name: "See 2 past actions", expanded: false }).waitFor();
    expect(await preview.evaluateAll((rows) => rows.map((row) => Number(row.dataset.sequence)))).toEqual([29, 30, 31, 32, 33]);
    expect(measured.retained).toBe(true);
    expect(Math.abs(measured.finalHeight - measured.initialHeight)).toBeLessThanOrEqual(2);
    const { before, samples } = measured;
    for (const [index, start] of before.entries()) {
      expect(Math.abs(samples[0][index] - start)).toBeLessThanOrEqual(1);
      const remaining = samples.slice(1).map((sample, step) => samples[step][index] - sample[index]);
      expect(remaining.every((distance) => distance >= -1 && distance < 13)).toBe(true);
    }
    await captureLayout(page, "action-log-seven-after-arrival-390.png");
  }, { width: 390, height: 844 });
}, 30_000);
