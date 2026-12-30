// A saved review must remain useful before any RPC answers.
import { expect, it } from "vitest";
import fixture from "../../../fixtures/api/v1/tasks.review.get.json";
import { task, comment, event } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const commit = "2".repeat(40);
const path = "src/review.js";
const saved = {
  ...fixture.result.review,
  snapshots: [1, 2].map((number) => ({
    ...fixture.result.review.snapshots[0], id: `revision-${number}`, number,
    directories: [fixture.result.review.snapshots[0].directories[0]],
  })),
};
const detail = {
  task: task({
    id: "task-1", number: 969, title: "Make review navigation useful", status: "in_review",
    review_summary: { task_id: "task-1", version: 1, status: "open" },
    links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: "task-parent" },
  }),
  timeline: [
    event({ id: "created", kind: "created" }),
    comment({ id: "baseline", body: "The first revision is a good start.", opinion: { snapshot_id: "revision-1", verdict: "request_changes" } }),
    comment({ id: "anchored", body: "Keep the selected file when changing commits.", anchor: {
      snapshot_id: "revision-2", directory_id: "dir-api", commit, path, side: "new", line: 2,
    } }),
  ],
};

async function mountReviewTask(page, basePath, { legacy = false, status = "open", lines = 2, review = saved, taskDetail = detail } = {}) {
  await mountLayout(page, '<div id="shell"><div id="view"><header id="toolbar">Build · Review</header><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div></main></div></div></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); #shell{height:100vh;box-sizing:border-box} #view-body,#root,#tabbody,#task-pane{min-width:0} #task-pane{height:100%;overflow:auto}`,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.head.prepend(Object.assign(document.createElement("meta"), { name: "viewport", content: "width=device-width, initial-scale=1" }));
  });
  await loadBrowserModules(page, {
    page: "src/core/trackerTaskPage.js", copy: "src/core/copyControls.js", tasks: "src/core/trackerCache.js", reviews: "src/core/taskReviewCache.js",
    reads: "src/core/taskReviewReads.js", files: "src/core/taskReviewFiles.js",
    support: "src/core/taskReviewSupport.js", local: "src/core/localCache.js",
  }, basePath);
  await page.evaluate(async ({ saved, detail, commit, path, legacy, status, lines }) => {
    const { page: taskPage, tasks, reviews, reads, files, support, local } = window.__layoutModules;
    window.__layoutModules.copy.installCopyControls(document, {
      clipboard: () => ({ writeText: async text => { window.__copied = text; } }),
    });
    const scope = { deviceId: "review-layout", projectId: "p1", taskId: "task-1" };
    const snapshot = saved.snapshots[1];
    const directory = snapshot.directories[0];
    const identity = { ...scope, snapshot, directory };
    const changed = [{ path, status: "Modified", additions: lines, deletions: 1, content_key: "code-v2" }];
    const patch = `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${lines} @@\n-export const review = null;\n+export const review = "ready";\n+export const selection = "preserved";\n` + "+// Review changes\n".repeat(lines - 2);
    const listing = { files: changed, stat: { files_changed: 1, insertions: lines, deletions: 1 }, diff_key: "base:head", files_truncated: false };
    detail.task.review_summary.status = status;
    await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, detail);
    await reviews.writeReviewRecord(scope, { ...saved, mode: legacy ? "snapshot" : "pull_request",
      pull_request: { ...saved.pull_request, status } }, 1);
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, comments: true, pullRequests: true, complete: true, open: true, forTask: true, snapshotRetired: true, commits: true, commit: true, since: true, anchorCommit: true } });
    await local.writeCached(reads.reviewCommitsAddress(identity), { commits: [
      { oid: commit, parents: ["1".repeat(40)], subject: "Preserve review selection", author_name: "Ada", time: 1789012345, insertions: 2, deletions: 1, files_changed: 1 },
    ], commits_truncated: false });
    for (const comparison of [{}, { mode: "commit", commit }, { mode: "since", from_snapshot_id: "revision-1" }]) {
      await local.writeCached(reads.reviewDiffAddress(identity, comparison), listing);
      await local.writeCached(reads.reviewDiffAddress(identity, comparison, path), { patch, content_key: "code-v2", truncated: false });
    }
    const tree = (name) => files.taskReviewFileAddress(identity, "task-review-tree", name);
    await local.writeCached(tree(""), { path: "", entries: [{ name: "src", kind: "dir" }] });
    await local.writeCached(tree("src"), { path: "src", entries: [{ name: "review.js", kind: "file", size: 75 }] });
    const text = 'export const review = "ready";\nexport const selection = "preserved";\n';
    await local.writeCached(files.taskReviewFileAddress(identity, "task-review-file", path), { file: {
      path, size: text.length, mime: "text/plain", content_b64: btoa(text), editable: false, truncated: false,
    } });
    window.__reviewNavigation = [];
    const unanswered = new Promise(() => {});
    window.__reviewTaskPage = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      ...scope, projectKey: `${scope.deviceId}|${scope.projectId}`,

      callRpc: (method) => {
        if (method === "tasks.comment") window.__reviewSending = true;
        if (method === "tasks.get" && window.__taskAnswers) return Promise.resolve(detail);
        return unanswered;
      }, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      feed: () => ({ projects: [{ id: "p1", projectKey: `${scope.deviceId}|p1`, name: "Build" }], items: [], workspaces: [] }),
      navigate: (route) => { window.__reviewNavigation.push(route); },
      markReviewRoute: (route) => { window.__reviewNavigation.push(route); },
    });
  }, { saved: review, detail: taskDetail, commit, path, legacy, status, lines });
  await page.waitForSelector(".review-task-template");
  await page.waitForSelector(`[data-review-commit="${commit}"]`, { state: "attached" });
  await page.waitForSelector(`[data-review-path="${path}"]`, { state: "attached" });
}

async function assertReviewLayout(page, phone) {
  const tabs = page.locator(".task-review-views");
  const labelCentres = await tabs.locator("button:visible").evaluateAll(buttons => buttons.map(button => {
    const range = document.createRange();
    range.selectNodeContents([...button.childNodes].find(node => node.nodeType === Node.TEXT_NODE));
    const rect = range.getBoundingClientRect();
    return rect.y + rect.height / 2;
  }));
  expect(labelCentres).toHaveLength(3);
  expect(Math.max(...labelCentres) - Math.min(...labelCentres)).toBeLessThanOrEqual(1);
  expect(await tabs.locator('[aria-pressed="true"]').textContent()).toContain("Files changed");
  expect(await page.locator("[data-review-open-feedback]").isVisible()).toBe(true);
  expect(await page.locator("[data-task-comment-bar]").isVisible()).toBe(false);
  const line = page.getByRole("button", { name: "Comment on new line 1" });
  const gutter = await line.evaluate(el => ({
    border: getComputedStyle(el).borderWidth,
    font: getComputedStyle(el).fontFamily,
    code: getComputedStyle(el.closest("tr").querySelector(".code")).fontFamily,
    height: el.getBoundingClientRect().height,
  }));
  expect(gutter.border).toBe("0px");
  expect(gutter.font).toBe(gutter.code);
  expect(gutter.height).toBeGreaterThanOrEqual(phone ? 32 : 24);
  const marker = () => line.evaluate(el => getComputedStyle(el, "::before").opacity);
  expect(await marker()).toBe("0");
  await line.hover();
  expect(await marker()).toBe("1");
  await page.mouse.move(0, 0);
  await page.getByRole("button", { name: "Comment on old line 1" }).focus();
  await page.keyboard.press("Tab");
  expect(await marker()).toBe("1");
  await page.keyboard.press("Enter");
  await page.locator("[data-review-inline-composer] textarea").waitFor();
  await page.locator("[data-review-composer-close]").click();
}

async function assertNoOverflow(page) {
  const size = await page.locator("#task-pane").evaluate(el => ({ viewport: el.clientWidth, page: el.scrollWidth }));
  expect(size.page, JSON.stringify(size)).toBeLessThanOrEqual(size.viewport + 1);
}

async function assertStickyTabs(tabs) {
  const { frame, strip, column, first } = await tabs.evaluate(nav => {
    const pane = nav.closest("#task-pane");
    const { x, y } = pane.getBoundingClientRect();
    return {
      frame: { x: x + pane.clientLeft, y: y + pane.clientTop, width: pane.clientWidth },
      strip: nav.getBoundingClientRect().toJSON(),
      column: nav.closest(".task-page-main").getBoundingClientRect().left,
      first: nav.querySelector("button").getBoundingClientRect().left,
    };
  });
  expect(strip.y).toBeCloseTo(frame.y, 0);
  expect(strip.x).toBeCloseTo(frame.x, 0);
  expect(strip.width).toBeCloseTo(frame.width, 0);
  expect(first).toBeCloseTo(column, 0);
  return strip;
}

async function openCommit(page, phone) {
  await page.locator('button[data-review-view="commits"]').click();
  const copy = page.getByRole("button", { name: "Copy head commit ID" });
  if (phone) await copy.tap();
  else await copy.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__copied)).toBe(commit);
  await page.locator(`[data-review-commit="${commit}"]`).click();
  await page.waitForFunction(() => window.__reviewNavigation.at(-1)?.review?.mode === "commit");
}

for (const { label, width } of [{ label: "desktop", width: 1440 }, { label: "phone", width: 390 }]) {
  it(`lays out cached review changes, commits, Files and anchor jumps on ${label}`, async () => {
    const phone = width <= 640;
    await withLayoutPage(async ({ page, basePath }) => {
      await mountReviewTask(page, basePath);
      expect(await page.locator(".task-review-title").textContent()).toContain("Make review navigation useful");
      const bar = page.locator("[data-task-comment-bar]");
      await bar.locator("[data-task-composer]").waitFor();
      const primary = page.getByRole("button", { name: "Approve", exact: true });
      expect(await primary.count()).toBe(1);
      expect(await bar.getByRole("button", { name: "Approve" }).count()).toBe(0);
      expect(await page.locator(".task-review-views [aria-pressed=true]").textContent()).toContain("Conversation");
      expect(await page.locator(".review-tools").isVisible()).toBe(false);
      expect(await page.locator(".task-review-description .task-page-body").isVisible()).toBe(true);
      expect(await page.locator(".task-review-comments").isVisible()).toBe(true);
      await primary.click();
      const confirmation = page.locator("#confirm-scrim");
      await confirmation.getByRole("button", { name: "Approve", exact: true }).waitFor();
      expect(await page.locator('[data-review-verdict="approve"]').isDisabled()).toBe(true);
      await confirmation.locator("[data-confirm-cancel]").click();
      await confirmation.waitFor({ state: "detached" });
      expect(await page.locator("[data-review-pending]").count()).toBe(1);
      const sidebar = page.locator("[data-review-sidebar]");
      if (phone) {
        expect(await sidebar.isVisible()).toBe(false);
        await page.locator("[data-review-more] summary").first().click();
        expect(await sidebar.isVisible()).toBe(true);
        await page.locator("[data-review-more] summary").first().click();
      } else {
        const timeline = await page.locator(".task-review-comments .task-timeline").boundingBox();
        const composer = await page.locator(".task-comment-dock").boundingBox();
        expect(timeline.x + timeline.width).toBeLessThanOrEqual((await sidebar.boundingBox()).x);
        expect(composer.x).toBeCloseTo(timeline.x, 0);
        expect(composer.width).toBeCloseTo(timeline.width, 0);
      }
      await page.locator('button[data-review-view="changes"]').click();
      expect(await page.locator("[data-review-snapshot]").inputValue()).toBe("revision-2");
      const expansion = page.locator(`[data-review-path="${path}"] [data-review-expand]`);
      expect(await expansion.getAttribute("aria-expanded")).toBe("true");
      await page.waitForSelector('tr[data-side="new"]');
      await assertReviewLayout(page, phone);
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-all-${label}.png`);

      await openCommit(page, phone);
      await page.waitForSelector(`[data-review-path="${path}"]`);
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-commit-${label}.png`);

      await page.locator(`[data-open-file="${path}"]`).click();
      await page.waitForFunction(() => document.querySelector(".trf-preview")?.textContent.includes('selection = "preserved"'));
      await page.waitForSelector(".trf-preview .task-review-inline");
      expect(await page.locator(".trf-preview .task-review-inline").textContent()).toContain("Keep the selected file");
      expect(await page.locator("[data-review-comment], [data-review-file-comment]").count()).toBeGreaterThan(0);
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-files-${label}.png`);

      await page.locator('button[data-review-view="comments"]').click();
      await page.locator('#comment-anchored [data-review-anchor]').click();
      await page.waitForSelector("tr.task-review-anchor");
      expect(await page.locator("tr.task-review-anchor").getAttribute("data-new-line")).toBe("2");
      expect(await page.locator(".task-review-diff-scroll .task-review-inline").textContent()).toContain("Keep the selected file");
      const target = await page.evaluate(() => window.__reviewNavigation.at(-1).review);
      expect(target).toMatchObject({ revision: 2, mode: "commit", commit, directoryId: "dir-api", path, side: "new", line: 2 });
      await assertNoOverflow(page);
      await captureLayout(page, `review-page-anchor-${label}.png`);
      await page.evaluate(() => window.__reviewTaskPage.dispose());
    }, { width, height: 900, hasTouch: phone, plugins: [deviceShim] });
  }, 90_000);
}

it("keeps legacy review history read-only and the plain task composer available", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountReviewTask(page, basePath, { legacy: true, review: { ...saved, completion: { description: "Superseded by #777" } } });
    expect(await page.locator(".task-review-completion").textContent()).toContain("Superseded by #777");
    expect(await page.locator('[data-review-legacy-read-only]').textContent()).toBe('Legacy review (read-only)');
    expect(await page.locator('[data-review-comment-unavailable]').isVisible()).toBe(false);
    expect(await page.locator('[data-review-request-legacy]').count()).toBe(1);
    expect(await page.locator('[data-review-verdict], [data-review-pending], [data-review-comment], [data-review-file-comment], [data-review-reply]').count()).toBe(0);
    expect(await page.locator('[data-task-comment-bar] [data-task-composer]').count()).toBe(1);
    expect(await page.locator('[data-task-comment-bar]').getByRole("button", { name: "Approve", exact: true }).count()).toBe(0);
    await captureLayout(page, 'legacy-review-read-only-desktop.png');
  }, { width: 1440, height: 900 });
});

it("enables verdicts only on the latest revision and disables them during submission", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountReviewTask(page, basePath);
    const primary = page.locator('[data-review-verdict="approve"]');
    await primary.waitFor();
    expect(await primary.isEnabled()).toBe(true);
    await page.locator('button[data-review-view="changes"]').click();
    const revision = page.locator("[data-review-snapshot]");
    await revision.selectOption("revision-1");
    await expect.poll(() => primary.getAttribute("title")).toBe("Choose the latest revision to submit a verdict.");
    expect(await primary.isDisabled()).toBe(true);
    await revision.selectOption("revision-2");
    await expect.poll(() => primary.isEnabled()).toBe(true);

    await page.locator('button[data-review-view="comments"]').click();
    // The task's comments are read before the first one of a review is sent.
    await page.evaluate(() => { window.__taskAnswers = true; });
    await primary.click();
    await page.locator("#confirm-scrim [data-confirm-ok]").click();
    await page.waitForFunction(() => window.__reviewSending);
    expect(await primary.isDisabled()).toBe(true);
  }, { width: 390, height: 844, plugins: [deviceShim] });
}, 25_000);

it.each(["closed", "rejected", "merged"])("disables feedback on a %s review", async (status) => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountReviewTask(page, basePath, { status });
    const header = page.locator('[data-review-verdict="approve"]');
    expect(await header.isVisible()).toBe(false);
    expect(await header.isDisabled()).toBe(true);
    expect(await page.locator('[data-review-decision]').getAttribute("data-review-disposition")).toBe(status);
    expect(await page.locator("[data-review-summary]").isDisabled()).toBe(true);
    await header.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(await page.locator("#confirm-scrim").count()).toBe(0);
    expect(await page.evaluate(() => Boolean(window.__reviewSending))).toBe(false);
  }, { width: 390, height: 844, plugins: [deviceShim] });
}, 25_000);

it("keeps file actions and code visible between phone and desktop widths", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountReviewTask(page, basePath);
    await page.locator('button[data-review-view="changes"]').click();
    await page.locator("[data-review-tree-toggle]").click();
    const diff = await page.locator(".task-review-diff-scroll").boundingBox();
    const tree = await page.locator(".task-review-changed-tree").boundingBox();
    expect(diff.width).toBeGreaterThanOrEqual(280);
    expect(tree.y + tree.height).toBeLessThanOrEqual(diff.y);
    for (const button of await page.locator(".task-review-file-head button").all()) {
      const box = await button.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(diff.x + diff.width);
    }
    await assertNoOverflow(page);
  }, { width: 768, height: 900, plugins: [deviceShim] });
}, 30_000);


for (const width of [320, 390, 768, 1024, 1440]) {
  it(`keeps tabs accessible above long task comments and diffs at ${width}px`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(6000);
      await mountReviewTask(page, basePath, { lines: 60 });
      await page.evaluate(async () => {
        const { tasks } = window.__layoutModules;
        const scope = ["review-layout", "p1", "task-1"];
        const detail = await tasks.readTaskRecord(...scope);
        for (let i = 0; i < 22; i++) detail.timeline.push({
          type: "comment", author: { kind: "agent", agent_id: "helper" }, id: "long-" + i,
          created_at: new Date().toISOString(), body: "Keep the review accessible on the next revision. ".repeat(24),
        });
        await tasks.writeTaskRecord(...scope, detail);
      });
      const comment = page.locator("#comment-long-12");
      await comment.waitFor();
      await comment.evaluate(el => el.closest("#task-pane").scrollBy(0, el.getBoundingClientRect().top + 30));
      const tabs = page.locator(".task-review-views");
      const box = await assertStickyTabs(tabs);
      const author = await comment.locator(".task-entry-head").boundingBox();
      expect(author.y).toBeGreaterThanOrEqual(box.y + box.height - 1);
      const icons = await comment.locator(".message-copy, .message-reply").evaluateAll(nodes => nodes.map(node => {
        const rect = node.querySelector("svg").getBoundingClientRect();
        return rect.top + rect.height / 2;
      }));
      expect(icons).toHaveLength(2);
      expect(Math.abs(icons[0] - icons[1])).toBeLessThanOrEqual(1);
      await assertNoOverflow(page);
      // A locator click can scroll sticky elements to the centre first.
      // Use the visible tab, so the saved position is the reader's position.
      const pressTab = async view => {
        const rect = await tabs.locator(`[data-review-view="${view}"]`).boundingBox();
        await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
      };
      const before = await comment.boundingBox();
      await pressTab("changes");
      await page.waitForSelector("tr[data-new-line]");
      const gaps = await page.locator(".review-tools select").evaluateAll(selects => selects.map(select => {
        const style = getComputedStyle(select);
        const canvas = document.createElement("canvas").getContext("2d");
        canvas.font = style.font;
        const label = select.selectedOptions[0].firstChild.textContent;
        // The standard picker chevron starts 22px from the inside right edge.
        return select.clientWidth - parseFloat(style.paddingLeft) - canvas.measureText(label).width - 22;
      }));
      expect(gaps).toHaveLength(2);
      expect(Math.min(...gaps), "Space between the selected text and its chevron").toBeGreaterThanOrEqual(8);
      await page.locator(".task-review-file").evaluate(file => {
        const pane = file.closest("#task-pane");
        pane.scrollTop = pane.scrollHeight;
      });
      await assertStickyTabs(tabs);
      await assertNoOverflow(page);
      await pressTab("comments");
      expect((await comment.boundingBox()).y).toBeCloseTo(before.y, 0);
    }, { width, height: 844, hasTouch: width < 500, plugins: [deviceShim] });
  }, 45_000);
}

it("keeps long branch names copyable and directory navigation reachable without a reviewer", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    const review = structuredClone(saved);
    const [directory] = review.snapshots[1].directories;
    directory.branch = "review/" + "offline-maps-".repeat(12);
    directory.name = "maps-service-".repeat(12);
    review.snapshots[1].directories.push({ ...directory, id: "docs", branch: "docs", name: "Documentation" });
    const taskDetail = { ...detail, task: { ...detail.task, title: "Cache".repeat(25), assignee: null } };
    await mountReviewTask(page, basePath, { review, taskDetail });
    await assertNoOverflow(page);
    await page.getByRole("button", { name: "Copy head branch" }).click();
    expect(await page.evaluate(() => window.__copied)).toBe(directory.branch);
    await page.locator("[data-review-more] summary").first().click();
    expect(await page.locator("[data-review-reviewer]").textContent()).toContain("Choose reviewer");
    await page.keyboard.press("Escape");
    await page.locator('button[data-review-view="changes"]').click();
    await assertNoOverflow(page);
    await page.getByRole("tab", { name: "Documentation" }).click();
    await expect.poll(() => page.locator(".review-branch code").last().textContent()).toBe("docs");
    await assertNoOverflow(page);
  }, { width: 320, height: 844, hasTouch: true, plugins: [deviceShim] });
}, 30_000);
