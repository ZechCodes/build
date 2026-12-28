import { expect, it } from "vitest";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountVerdictReviewTask, path } from "./taskReviewVerdictsFixture.mjs";

const session = await useLayoutSession([deviceShim]);

async function assertNoOverflow(page) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
  expect(size.page, JSON.stringify(size)).toBeLessThanOrEqual(size.viewport + 1);
}

async function repaintWhileTyping(page) {
  await page.locator('[data-review-inline-composer] textarea').evaluate((field) => field.setSelectionRange(12, 12));
  await page.evaluate(async () => {
    const { reviews, reads, local } = window.__layoutModules;
    const scope = { deviceId: 'review-layout', projectId: 'p1', taskId: 'task-1' };
    const review = (await local.readCached(reviews.reviewAddress(scope))).value.review;
    const snapshot = review.snapshots.at(-1);
    const identity = { ...scope, snapshot, directory: snapshot.directories[0] };
    const address = reads.reviewDiffAddress(identity, {});
    const held = (await local.readCached(address)).value;
    await local.writeCached(address, { ...held, files: held.files.map((file) => ({ ...file, additions: 3 })) });
  });
  await page.waitForFunction(() => document.querySelector('.task-review-file-head .task-review-count')?.textContent.includes('+3'));
  const focus = await page.locator('[data-review-inline-composer] textarea').evaluate((field) => ({ focused: field === document.activeElement, caret: field.selectionStart }));
  expect(focus).toEqual({ focused: true, caret: 12 });
  await page.evaluate(async () => {
    const { tasks } = window.__layoutModules;
    const held = await tasks.readTaskRecord('review-layout', 'p1', 'task-1');
    held.timeline.push({ type: 'comment', id: 'concurrent-comment', body: 'A concurrent comment', author: { kind: 'user' },
      anchor: { snapshot_id: 'revision-2', directory_id: 'dir-api', path: 'src/review.js', side: 'new', line: 1 } });
    await tasks.writeTaskRecord('review-layout', 'p1', 'task-1', held);
  });
  await page.waitForSelector('[data-review-inline-comment="concurrent-comment"]');
  const refreshed = await page.locator('[data-review-inline-composer] textarea').evaluate((field) => ({ focused: field === document.activeElement, caret: field.selectionStart }));
  expect(refreshed).toEqual({ focused: true, caret: 12 });
}

async function addDraft(page, side, line, body) {
  const previous = await page.locator("[data-review-draft]").count();
  await page.locator(`[data-review-path="${path}"] [data-review-comment][data-side="${side}"][data-line="${line}"]`).click();
  const composer = page.locator("form[data-review-inline-composer]");
  await composer.locator("textarea").fill(body);
  await composer.locator('[type="submit"]').click();
  await page.waitForFunction((count) => document.querySelectorAll("[data-review-draft]").length === count, previous + 1);
}

for (const { label, width } of [{ label: "desktop", width: 1440 }, { label: "phone", width: 390 }]) {
  it(`composes a batch and confirms a review verdict on ${label}`, async () => {
    const phone = width <= 640;
    await session.withPage(async ({ page, basePath }) => {
      await mountVerdictReviewTask(page, basePath);
      const expansion = page.locator(`[data-review-path="${path}"] [data-review-expand]`);
      if (await expansion.getAttribute("aria-expanded") === "false") await expansion.click();
      await page.waitForSelector('[data-review-comment][data-side="new"]');
      await page.locator('[data-review-comment][data-side="new"][data-line="1"]').click();
      const composer = page.locator("form[data-review-inline-composer]");
      await composer.locator("textarea").fill("Explain how this state survives a reload.");
      expect(await composer.isVisible()).toBe(true);
      await repaintWhileTyping(page);
      const composerBox = await composer.boundingBox();
      expect(composerBox.width).toBeLessThanOrEqual(width);
      await assertNoOverflow(page);
      await captureLayout(page, `review-verdict-inline-${label}.png`);
      await composer.locator('[type="submit"]').click();
      await page.waitForFunction(() => document.querySelectorAll("[data-review-draft]").length === 1);
      await addDraft(page, "old", 1, "Keep the previous behavior covered by a regression test.");
      await addDraft(page, "new", 2, "Preserve the reading place when switching commits.");
      if (phone) {
        expect(await page.locator('button[data-review-view="comments"]').textContent()).toContain("3");
        await page.locator('button[data-review-view="comments"]').click();
      }
      await page.waitForFunction(() => document.querySelectorAll("[data-review-draft]").length === 3);
      expect(await page.locator("[data-review-pending]").textContent()).toContain("3");
      await page.locator("[data-review-pending]").scrollIntoViewIfNeeded();
      await assertNoOverflow(page);
      await captureLayout(page, `review-verdict-tray-${label}.png`);
      const primary = page.getByRole("button", { name: "Approve" });
      expect(await primary.isEnabled()).toBe(true);
      if (phone) {
        await page.locator("[data-task-comment-bar]").getByRole("button", { name: "More review actions" }).click();
        await page.getByRole("menuitem", { name: "Request changes" }).click();
      } else {
        await page.locator('[data-review-verdict="request_changes"]').click();
      }
      const confirmation = page.locator("#confirm-scrim");
      await confirmation.locator("[data-confirm-ok]").waitFor({ state: "visible" });
      await page.evaluate(() => Promise.all(document.querySelector("#confirm-scrim").getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))));
      expect(await confirmation.isVisible()).toBe(true);
      expect(await confirmation.textContent()).toContain("@Builder is told and continues");
      await assertNoOverflow(page);
      await captureLayout(page, `review-verdict-confirm-${label}.png`);
      await confirmation.locator("[data-confirm-ok]").click();
      await page.waitForFunction(() => window.__reviewCommentCalls.length === 4);
      await page.waitForFunction(() => document.querySelector('#comment-posted-4 [data-verdict="request_changes"]'));
      const calls = await page.evaluate(() => window.__reviewCommentCalls);
      expect(calls.slice(0, 3).every((params) => params.anchor?.snapshot_id === "revision-2")).toBe(true);
      expect(calls[3].opinion).toEqual({ snapshot_id: "revision-2", verdict: "request_changes" });
      expect(calls[3].body).toContain("[[#970:r2:");
      if (phone) await page.locator('button[data-review-view="comments"]').click();
      await page.locator("#comment-posted-4").scrollIntoViewIfNeeded();
      expect(await page.locator("#comment-posted-4 a.md-ref").count()).toBe(4);
      await assertNoOverflow(page);
      await captureLayout(page, `review-verdict-timeline-${label}.png`);
      await page.evaluate(() => { window.__reviewHeader = document.querySelector(".task-review-header"); });
      await page.locator('#comment-posted-4 a.md-ref[href*="side=old"]').click();
      await page.waitForSelector('tr.task-review-anchor[data-old-line="1"]');
      expect(await page.evaluate(() => window.__reviewNavigation.at(-1).review)).toMatchObject({ revision: 2, mode: "all", path, side: "old", line: 1 });
      expect(await page.evaluate(() => document.querySelector(".task-review-header") === window.__reviewHeader)).toBe(true);
      await page.evaluate(() => window.__reviewTaskPage.dispose());
    }, { width, height: 900 });
  }, 90_000);
}


it("fits Reject and its required reason confirmation at 390px", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountVerdictReviewTask(page, basePath);
    const reject = page.locator('[data-review-verdict="reject"]');
    await page.locator('[data-task-comment-review] .caret').waitFor();
    expect(await reject.isVisible()).toBe(false);
    const buttons = await page.locator('[data-task-comment-review] :is(.btn, .caret)').evaluateAll((rows) => rows.map((row) => {
      const rect = row.getBoundingClientRect();
      return { left: rect.left, right: rect.right, height: rect.height, bottom: rect.bottom, viewport: innerWidth };
    }));
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.left).toBeGreaterThanOrEqual(0);
      expect(button.right).toBeLessThanOrEqual(button.viewport);
      expect(button.height).toBeGreaterThanOrEqual(44);
    }
    await assertNoOverflow(page);
    await page.locator("[data-task-comment-bar]").getByRole("button", { name: "More review actions" }).click();
    await page.getByRole("menuitem", { name: "Reject" }).click();
    const modal = page.locator('#confirm-scrim');
    await modal.locator('[data-review-reject-reason]').waitFor({ state: 'visible' });
    expect(await modal.locator('[data-confirm-ok]').isDisabled()).toBe(true);
    await modal.locator('[data-review-reject-reason]').fill('This approach should stop; retain the previous implementation.');
    expect(await modal.locator('[data-confirm-ok]').isEnabled()).toBe(true);
    expect(await modal.textContent()).toContain('is told to stop. You can reopen later.');
    await page.evaluate(() => Promise.all(document.querySelector('#confirm-scrim').getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))));
    await assertNoOverflow(page);
    await captureLayout(page, 'review-reject-confirm-phone.png');
    await page.setViewportSize({ width: 1440, height: 900 });
    await assertNoOverflow(page);
    await captureLayout(page, 'review-reject-confirm-desktop.png');
    await page.setViewportSize({ width: 390, height: 900 });
    await modal.locator('[data-confirm-ok]').click();
    await page.waitForFunction(() => window.__reviewCommentCalls.length === 1);
    expect(await page.evaluate(() => window.__reviewCommentCalls[0])).toMatchObject({
      body: expect.stringContaining('This approach should stop; retain the previous implementation.'), opinion: { snapshot_id: 'revision-2', verdict: 'reject' },
    });
    await page.evaluate(() => window.__reviewTaskPage.dispose());
  }, { width: 390, height: 900 });
}, 90_000);

it("keeps the phone verdict menu open and mounted through pointer presses and a cache repaint", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5_000);
    await mountVerdictReviewTask(page, basePath);
    const bar = page.locator("[data-task-comment-bar]");
    const opener = bar.getByRole("button", { name: "More review actions" });
    const menu = page.getByRole("menu", { name: "More review actions" });
    await opener.waitFor();
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop = 0; });
    await opener.click();
    const bounds = await bar.boundingBox();
    const pane = await page.locator("#task-pane").boundingBox();
    // The 50px composer row (#261), the verdict row above it and 4px below.
    expect(bounds.height).toBeLessThanOrEqual(104);
    expect(bounds.y + bounds.height).toBeCloseTo(pane.y + pane.height, 0);
    const choices = menu.getByRole("menuitem");
    expect(await choices.allTextContents()).toEqual(["Reject", "Request changes"]);
    await opener.evaluate((node) => { window.__verdictOpener = node; });
    await menu.evaluate((node) => { window.__verdictMenu = node; });
    await choices.first().evaluate((node) => { window.__verdictChoice = node; });

    await page.evaluate(async () => {
      const { tasks } = window.__layoutModules;
      const scope = ["review-layout", "p1", "task-1"];
      const held = await tasks.readTaskRecord(...scope);
      held.timeline.push({ type: "comment", id: "verdict-cache-repaint", body: "The cache updated while the menu was open.",
        author: { kind: "user" }, created_at: new Date().toISOString() });
      await tasks.writeTaskRecord(...scope, held);
    });
    await page.locator("#comment-verdict-cache-repaint").waitFor({ state: "attached" });
    expect(await opener.getAttribute("aria-expanded")).toBe("true");
    expect(await opener.evaluate((node) => node === window.__verdictOpener)).toBe(true);
    expect(await menu.evaluate((node) => node === window.__verdictMenu)).toBe(true);
    expect(await choices.first().evaluate((node) => node === window.__verdictChoice)).toBe(true);
    const button = await opener.boundingBox();
    const popup = await menu.boundingBox();
    expect(popup.y + popup.height).toBeLessThanOrEqual(button.y);
    await captureLayout(page, "task-floating-bar-390-review-menu.png");

    const choice = choices.first();
    await opener.press("ArrowDown");
    await page.waitForFunction(() => document.activeElement === window.__verdictChoice);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    expect(await opener.evaluate((node) => node === document.activeElement)).toBe(true);

    await opener.click();
    await menu.waitFor();
    await menu.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
    const row = await choice.boundingBox();
    const point = { x: row.x + row.width / 2, y: row.y + row.height / 2 };
    const underPointer = () => choice.evaluate((node, { x, y }) => node.contains(document.elementFromPoint(x, y)), point);
    await expect.poll(underPointer).toBe(true);
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    try {
      expect(await opener.getAttribute("aria-expanded")).toBe("true");
      expect(await underPointer()).toBe(true);
    } finally {
      await page.mouse.up();
    }
    await page.locator("#confirm-scrim [data-review-reject-reason]").waitFor();
    await page.locator("#confirm-scrim [data-confirm-cancel]").click();
    await page.locator("#confirm-scrim").waitFor({ state: "detached" });

    await bar.getByRole("button", { name: "Approve" }).click();
    await page.locator("#confirm-scrim [data-confirm-ok]").click();
    await page.waitForFunction(() => window.__reviewCommentCalls.length === 1);
    expect(await page.evaluate(() => window.__reviewCommentCalls[0].opinion)).toEqual({
      verdict: "approve", snapshot_id: "revision-2",
    });
  }, { width: 390, height: 844 });
}, 25_000);

/** A review the durable outbox refused, as earlier app versions saved it. */
function refusedReview() {
  const anchor = { snapshot_id: "revision-2", directory_id: "dir-api", path, side: "new", line: 1 };
  const drafts = [{ id: "draft-1", body: "Explain how this state survives a reload.", anchor }];
  const operation = (operationId, params, after) => ({ operationId, method: "tasks.comment", params: { task_id: "task-1", ...params }, after,
    owner: { kind: "review-batch", taskId: "task-1", projectId: "p1", snapshotId: "revision-2" }, draft: { body: params.body } });
  return { drafts, summary: "Please fix this first.", submission: { id: "refused", drafts, priorAnchors: [], summary: "Please fix this first.",
    verdict: "request_changes", acknowledged: [], enqueueError: "This bridge does not support durable acceptance for this action",
    operations: [operation("old-1", { body: drafts[0].body, anchor }, []),
      operation("old-2", { body: "Please fix this first.", opinion: { snapshot_id: "revision-2", verdict: "request_changes" } }, ["old-1"])] } };
}

for (const { label, width } of [{ label: "desktop", width: 1440 }, { label: "phone", width: 390 }]) {
  it(`sends a review the outbox had refused, once, from Retry on ${label}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(10_000);
      await mountVerdictReviewTask(page, basePath, { savedDraft: refusedReview() });
      if (width <= 640) await page.locator('button[data-review-view="comments"]').click();
      const retry = page.locator("[data-review-retry]");
      await retry.waitFor({ state: "visible" });
      await retry.scrollIntoViewIfNeeded();
      expect(await page.locator("#task-pane").textContent()).not.toContain("durable acceptance");
      expect(await page.evaluate(() => window.__reviewCommentCalls)).toEqual([]);
      await assertNoOverflow(page);
      await captureLayout(page, `review-refused-${label}.png`);
      await retry.click();
      await page.locator('#comment-posted-2 [data-verdict="request_changes"]').waitFor({ state: "attached" });
      await retry.waitFor({ state: "hidden" });
      // The posted verdict shows before the saved draft is cleared.
      await page.locator("[data-review-draft]").waitFor({ state: "detached" });
      expect(await page.evaluate(() => window.__reviewCommentCalls)).toMatchObject([
        { body: "Explain how this state survives a reload.", anchor: { line: 1 } },
        { body: "Please fix this first.", opinion: { snapshot_id: "revision-2", verdict: "request_changes" } },
      ]);
      await captureLayout(page, `review-refused-sent-${label}.png`);
      await page.evaluate(() => window.__reviewTaskPage.dispose());
    }, { width, height: 900 });
  }, 60_000);
}
