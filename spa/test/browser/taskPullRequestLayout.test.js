import { afterAll, beforeAll, expect, it } from "vitest";
import opened from "../../../fixtures/api/v1/tasks.review.open.json";
import pushed from "../../../fixtures/api/v1/tasks.review.push.json";
import merged from "../../../fixtures/api/v1/tasks.review.merge.json";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [deviceShim] }); }, 30_000);
afterAll(async () => { await session?.close(); });

const viewports = [
  { label: "mobile", width: 390, hasTouch: true },
  { label: "desktop", width: 1280, hasTouch: false },
];

async function assertNoPageOverflow(page) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
  expect(size.page, JSON.stringify(size)).toBeLessThanOrEqual(size.viewport + 1);
}

async function activate(page, selector, hasTouch) {
  const control = page.locator(selector);
  if (hasTouch) await control.tap();
  else {
    await control.scrollIntoViewIfNeeded();
    await control.focus();
    await control.press("Enter");
  }
}

async function openMore(page, hasTouch) {
  if (await page.locator("details[data-review-more]").evaluate((details) => details.open)) return;
  await activate(page, "details[data-review-more] > summary", hasTouch);
}

async function closeMore(page, hasTouch) {
  if (!(await page.locator("details[data-review-more]").evaluate((details) => details.open))) return;
  await activate(page, "details[data-review-more] > summary", hasTouch);
}

async function mountPullRequest(page, basePath, { holdReads = true, hasTouch = false } = {}) {
  await mountLayout(page, '<div id="shell"><div id="view"><header id="toolbar">Build · PR review</header><div id="view-body"><main id="root" class="surface"><div id="tabbody" class="flush"><div id="task-header"></div><div id="review"></div><div id="review-comments"></div></div></main></div></div></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); #shell{height:100vh;box-sizing:border-box} #view-body,#root,#tabbody{min-width:0} #task-header{padding:var(--pane-top) var(--pane-gutter) 0} #review{width:100%;box-sizing:border-box;padding:1rem}`,
  });
  await page.evaluate(() => {
    document.head.prepend(Object.assign(document.createElement("meta"), {
      name: "viewport", content: "width=device-width, initial-scale=1",
    }));
  });
  await loadBrowserModules(page, {
    review: "src/core/taskReviewPage.js",
    support: "src/core/taskReviewSupport.js",
    cache: "src/core/taskReviewCache.js",
    local: "src/core/localCache.js",
    drafts: "src/core/taskReviewDrafts.js",
    ui: "src/core/localUiStore.js",
    taskRender: "src/core/trackerTaskRender.js",
    tasks: "src/core/trackerCache.js",
    timeline: "src/core/trackerTimeline.js",
  }, basePath);
  await page.evaluate(async ({ answer, holdReads }) => {
    const { review, support, cache, local, taskRender, tasks, timeline } = window.__layoutModules;
    document.querySelector("#task-header").innerHTML = taskRender.taskHeadHtml(answer.task);
    const scope = { deviceId: "pr-layout-device", projectId: "pr-layout-project", taskId: "task-1" };
    const saved = structuredClone(answer.review);
    const snapshot = saved.snapshots[0];
    saved.destinations = saved.bindings.map((binding) => ({
      snapshot_id: snapshot.id, directory_id: binding.directory_id,
      source_path: binding.source_repository, branches: ["main"],
      remotes: [{ name: "origin", branches: ["main"] }], live_head: "1".repeat(40),
    }));
    const workspaceAddress = { deviceId: scope.deviceId, entityId: "", kind: "workspaces" };
    const workspace = { id: "workspace-1", workspace_id: "workspace-1", project_id: scope.projectId,
      name: "review-api-and-ui", locked: true, directories: snapshot.directories };
    const sync = saved.bindings.map((binding) => ({ directory_id: binding.directory_id,
      working_head: snapshot.directories.find((row) => row.id === binding.directory_id).head,
      received_head: binding.last_received_head, target_head: "1".repeat(40),
      health: "current", pending_commits: 0 }));
    const patch = "diff --git a/changed.txt b/changed.txt\n--- a/changed.txt\n+++ b/changed.txt\n@@ -1 +1 @@\n-before\n+Reviewed API change\n";
    const calls = [];
    const rpcState = { holdReads, reply: { ...answer, review: saved, sync }, mergeRefusal: null, mergeReply: null };
    const callRpc = async (method, params) => {
      calls.push({ method, params });
      // Default reads remain outstanding: lifecycle facts must paint from
      // the seeded or subsequently updated cache before any RPC resolves.
      if (method === "tasks.review.get") return rpcState.holdReads ? new Promise(() => {}) : structuredClone(rpcState.reply);
      if (method === "tasks.review.diff") return {
        stat: { files_changed: 1, insertions: 1, deletions: 1 },
        files: [{ path: "changed.txt", status: "Modified", additions: 1, deletions: 1, content_key: `${params.snapshot_id}:change` }],
        files_truncated: false, patch: params.paths ? patch : null, truncated: false,
      };
      if (method === "tasks.review.merge" && rpcState.mergeRefusal) {
        throw Object.assign(new Error(rpcState.mergeRefusal.message), { code: rpcState.mergeRefusal.code });
      }
      if (method === "tasks.review.merge" && rpcState.mergeReply) return structuredClone(rpcState.mergeReply);
      throw new Error(`Unexpected layout RPC ${method}`);
    };
    await support.rememberReviewSupport(scope.deviceId, { reviews: {
      get: true, diff: true, comments: true, pullRequests: true,
      update: true, merge: true, close: true, reopen: true, refresh: true,
    } });
    await local.writeCached(workspaceAddress, [workspace]);
    await cache.writeReviewReply(scope, { ...answer, review: saved, sync }, 1);
    const anchoredComment = { type: "comment", id: "reviewed-line", author: { kind: "user" },
      created_at: snapshot.created_at, body: "Check this reviewed line.",
      anchor: { snapshot_id: snapshot.id, directory_id: "dir-api", path: "changed.txt", side: "new", line: 1 } };
    await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, { task: answer.task, timeline: [anchoredComment] });
    document.querySelector("#review-comments").innerHTML = taskRender.timelineHtml(timeline.timelineRows([anchoredComment]), {
      ...scope, identities: answer.task.identities || {}, reviewSnapshots: saved.snapshots,
    });
    const mountOptions = {
      ...scope, callRpc, task: () => answer.task, workspaces: () => [workspace],
      markReviewRoute: ({ review }) => { mountOptions.reviewRoute = review; },
    };
    const mounted = review.mountTaskReviewPage(document.querySelector("#review"), mountOptions);
    document.querySelector('[data-review-reply="reviewed-line"]').onclick = () => void mounted.reply(anchoredComment);
    window.__pullRequestLayout = { mounted, mountOptions, scope, calls, rpcState, workspaceAddress, workspace };
    await mounted.ready;
  }, { answer: opened.result, holdReads });
  await page.waitForSelector('[data-review-pr-status]');
  await page.waitForSelector('[data-review-path="changed.txt"]');
  await openMore(page, hasTouch);
}

async function cachePartialMerge(page) {
  await page.evaluate(async (answer) => {
    const { cache, local } = window.__layoutModules;
    const { scope, rpcState } = window.__pullRequestLayout;
    const held = (await local.readCached(cache.reviewAddress(scope))).value;
    const partial = structuredClone(answer);
    const branches = { "dir-api": "release/api-fixed", "dir-ui": "release/ui-fixed" };
    for (const source of partial.merge_intents[0].request.sources) source.push.branch = branches[source.directory_id];
    for (const action of partial.review.actions) {
      const push = action.steps.find((step) => step.kind === "push");
      push.branch = branches[action.directory_id];
      if (action.directory_id !== "dir-api") continue;
      action.status = "failed";
      push.status = "failed";
      push.error = "Remote rejected the API publication.";
    }
    partial.review = { ...held.review, version: 7, actions: partial.review.actions };
    partial.sync = held.sync.map((row) => ({ ...row, target_head: row.directory_id === "dir-api" ? "3".repeat(40) : "1".repeat(40) }));
    await cache.writeReviewReply(scope, partial, 7);
    // The explicit stale retry asks for the newest record. It has the same
    // published snapshot and saved results, with newer receiving target heads.
    rpcState.reply = { ...partial, review: { ...partial.review, version: 8 },
      sync: partial.sync.map((row) => ({ ...row, target_head: row.directory_id === "dir-api" ? "4".repeat(40) : "5".repeat(40) })) };
    rpcState.mergeRefusal = { code: "stale_version", message: "The review changed while retrying the saved merge." };
  }, merged.examples[0].result);
  await page.waitForSelector('[data-pr-merge-result="merge-review-1"]');
}

async function cacheHistoricalPublication(page) {
  return page.evaluate(async (answer) => {
    const { cache, local, drafts, ui } = window.__layoutModules;
    const fixture = window.__pullRequestLayout;
    const { scope, rpcState } = fixture;
    const held = (await local.readCached(cache.reviewAddress(scope))).value;
    const partial = structuredClone(answer);
    const heads = { "dir-api": "4".repeat(40), "dir-ui": "5".repeat(40) };
    const targets = { "dir-api": "6".repeat(40), "dir-ui": "7".repeat(40) };
    const branches = { "dir-api": "release/historical-api", "dir-ui": "release/historical-ui" };
    const latest = { ...structuredClone(held.review.snapshots[0]), id: "snapshot-2", number: 2 };
    for (const directory of latest.directories) if (heads[directory.id]) directory.head = heads[directory.id];
    for (const source of partial.merge_intents[0].request.sources) source.push.branch = branches[source.directory_id];
    for (const action of partial.review.actions) {
      const push = action.steps.find((step) => step.kind === "push");
      push.branch = branches[action.directory_id];
      if (action.directory_id === "dir-api") {
        action.status = "failed";
        push.status = "failed";
        push.error = "Historical API publication was rejected.";
      }
    }
    partial.review = { ...held.review, version: 8, snapshots: [...held.review.snapshots, latest], actions: partial.review.actions,
      bindings: held.review.bindings.map((binding) => ({ ...binding, last_received_head: heads[binding.directory_id] })),
      destinations: held.review.destinations.map((destination) => ({ ...destination, snapshot_id: latest.id })),
      pull_request: { ...held.review.pull_request, status: "open", latest_published_snapshot_id: latest.id } };
    partial.sync = held.sync.map((row) => ({ ...row, revision: 8, target_head: targets[row.directory_id],
      received_head: heads[row.directory_id], working_head: heads[row.directory_id], snapshot_head: heads[row.directory_id] }));
    const currentDraft = { selected: {
      "dir-api": { push: true, remote: "origin", branch: "release/snapshot-two-api" },
      "dir-ui": { push: false, remote: "origin", branch: "release/snapshot-two-ui" },
    }, submitted: null };
    await ui.writeUiRecord(drafts.reviewActionDraftAddress({ ...scope, snapshotId: latest.id }, "merge"), currentDraft);
    await cache.writeReviewReply(scope, partial, 8);
    const settled = structuredClone(partial);
    settled.review.version = 9;
    const api = settled.review.actions.find((action) => action.directory_id === "dir-api");
    api.status = "succeeded";
    const push = api.steps.find((step) => step.kind === "push");
    push.status = "succeeded";
    push.result_head = push.input_head;
    delete push.error;
    rpcState.mergeReply = settled;
    rpcState.reply = settled;
    fixture.currentDraft = currentDraft;
    return {
      currentDraft, heads, targets,
      historicalRequest: { task_id: scope.taskId, expected_version: 8, snapshot_id: "snapshot-1",
        sources: partial.merge_intents[0].request.sources.map((source) => ({ directory_id: source.directory_id,
          expected_base_head: source.expected_base_head, push: source.push })) },
      currentRequest: { task_id: scope.taskId, expected_version: 9, snapshot_id: latest.id, sources: [
        { directory_id: "dir-api", expected_base_head: targets["dir-api"], push: { remote: "origin", branch: "release/snapshot-two-api" } },
        { directory_id: "dir-ui", expected_base_head: targets["dir-ui"] },
      ] },
    };
  }, merged.examples[0].result);
}

async function readMergeDrafts(page) {
  return page.evaluate(async () => {
    const { drafts, ui } = window.__layoutModules;
    const { scope } = window.__pullRequestLayout;
    const read = async (snapshotId) => (await ui.readUiRecord(drafts.reviewActionDraftAddress({ ...scope, snapshotId }, "merge")))?.value;
    return { historical: await read("snapshot-1"), current: await read("snapshot-2") };
  });
}

async function publishNewerSnapshot(page) {
  await page.evaluate(async (answer) => {
    const { cache, local } = window.__layoutModules;
    const { scope } = window.__pullRequestLayout;
    const held = (await local.readCached(cache.reviewAddress(scope))).value;
    const latest = structuredClone(answer.review.snapshots.at(-1));
    latest.id = "snapshot-2";
    latest.number = 2;
    const review = { ...held.review, version: 2, snapshots: [...held.review.snapshots, latest],
      pull_request: { ...held.review.pull_request, status: "changes_requested", latest_published_snapshot_id: latest.id } };
    await cache.writeReviewReply(scope, { review, sync: held.sync }, 2);
  }, pushed.result);
  await page.waitForFunction(() => document.querySelector('[data-review-pr-status]')?.textContent.includes("Changes requested"));
}

async function setPrStatus(page, status, version) {
  await page.evaluate(async ({ status, version }) => {
    const { cache, local } = window.__layoutModules;
    const { scope } = window.__pullRequestLayout;
    const held = (await local.readCached(cache.reviewAddress(scope))).value;
    const review = { ...held.review, version, pull_request: { ...held.review.pull_request, status } };
    await cache.writeReviewReply(scope, { review }, version);
  }, { status, version });
}

for (const { label, width, hasTouch } of viewports) {
  it(`keeps PR lifecycle controls and historical feedback usable on ${label}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await mountPullRequest(page, basePath, { hasTouch });
      expect(await page.locator(".task-page-title").count()).toBe(1);
      expect(await page.locator(".task-page-title").textContent()).toBe(opened.result.task.title);
      expect(await page.locator('[data-review-pr-status]').textContent()).toContain("Open");
      expect(await page.locator('[data-review-save], [data-review-complete], [data-review-act]').count()).toBe(0);

      await activate(page, '[data-pr-merge-sheet] > summary', hasTouch);
      await page.locator('[data-pr-merge-push="dir-api"]').check();
      const branch = page.locator('[data-pr-merge-branch="dir-api"]');
      await branch.fill("release/review-api");
      await branch.evaluate((field) => field.setSelectionRange(8, 14));
      await branch.focus();
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-submit]')?.disabled === false);
      expect(await page.locator('[data-pr-merge-submit]').isEnabled()).toBe(true);
      await assertNoPageOverflow(page);
      await page.locator(".task-page-head").scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-open-${label}.png`);

      await closeMore(page, hasTouch);
      const expand = '[data-review-path="changed.txt"] [data-review-expand]';
      if (await page.locator(expand).getAttribute("aria-expanded") === "false") await activate(page, expand, hasTouch);
      await page.waitForSelector('[data-review-path="changed.txt"] tr[data-side="new"][data-new-line="1"]');
      const fileName = await page.locator('[data-review-path="changed.txt"] [data-review-expand]').boundingBox();
      expect(fileName.height).toBeLessThanOrEqual(48);
      await activate(page, '[data-review-reply="reviewed-line"]', hasTouch);
      const feedback = page.locator("[data-review-inline-composer] textarea");
      await feedback.fill("Keep this feedback attached to the snapshot I reviewed.");
      await page.waitForFunction(() => document.querySelector("[data-review-draft]")?.textContent.includes("Keep this feedback attached to the snapshot I reviewed."));
      await feedback.focus();
      await feedback.evaluate((field) => {
        field.setSelectionRange(10, 18);
        window.__historicalFeedback = field;
      });
      await publishNewerSnapshot(page);
      await page.waitForSelector('[data-review-newer-snapshot]');
      expect(await page.locator('[data-review-newer-snapshot]').textContent()).toBe(
        "Revision 2 is ready",
      );
      expect(await page.locator('[data-review-snapshot]').inputValue()).toBe("snapshot-1");
      expect(await page.locator("[data-review-inline-composer] label").textContent()).toContain("changed.txt · new line 1");
      expect(await page.locator("[data-review-draft]").textContent()).toContain("changed.txt:1");
      expect(await page.locator("[data-review-draft-revision]").textContent()).toContain("earlier revision 1");
      expect(await page.locator('[data-review-verdict="request_changes"]').isDisabled()).toBe(true);
      expect(await page.locator('[data-review-verdict="approve"]').isDisabled()).toBe(true);
      expect(await feedback.evaluate((field) => ({
        retained: field === window.__historicalFeedback, focused: document.activeElement === field,
        start: field.selectionStart, end: field.selectionEnd, body: field.value,
      }))).toEqual({ retained: true, focused: true, start: 10, end: 18,
        body: "Keep this feedback attached to the snapshot I reviewed." });
      expect(await page.locator('[data-pr-merge-submit]').isDisabled()).toBe(true);
      await assertNoPageOverflow(page);
      await page.locator(".task-page-head").scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-newer-snapshot-${label}.png`);

      await openMore(page, hasTouch);
      const closeSummary = page.locator("[data-review-close-sheet] > summary");
      if (hasTouch) await closeSummary.tap();
      else { await closeSummary.focus(); await closeSummary.press("Enter"); }
      const closeDescription = page.locator('[data-review-close-description]');
      await closeDescription.fill("Closing this review after the new publication.");
      await setPrStatus(page, "closed", 3);
      await page.waitForFunction(() => document.querySelector('[data-review-pr-status]')?.textContent.includes("Closed"));
      await page.waitForSelector('[data-review-reopen]');
      await activate(page, '[data-review-advanced] > summary', hasTouch);
      expect(await page.locator('[data-review-repair]').isVisible()).toBe(true);
      await assertNoPageOverflow(page);
      await page.locator(".task-page-head").scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-closed-${label}.png`);

      await page.evaluate(async (answer) => {
        const { cache, local } = window.__layoutModules;
        const { scope } = window.__pullRequestLayout;
        const held = (await local.readCached(cache.reviewAddress(scope))).value;
        await cache.writeReviewReply(scope, { ...answer,
          review: { ...held.review, version: 4, actions: answer.review.actions,
            pull_request: { ...held.review.pull_request, status: "merged" } },
        }, 4);
      }, merged.result);
      await page.waitForFunction(() => document.querySelector('[data-review-pr-status]')?.textContent.includes("Merged"));
      expect(await page.locator('[data-review-reopen]').count()).toBe(0);
      expect(await page.locator('[data-review-close]').count()).toBe(0);
      const reclaim = page.locator('[data-review-reclaim]');
      await page.waitForSelector('[data-review-reclaim]');
      expect(await reclaim.isDisabled()).toBe(true);
      expect(await reclaim.getAttribute("title")).toBe("Unlock the workspace to delete it");
      await page.evaluate(async () => {
        const { local } = window.__layoutModules;
        const fixture = window.__pullRequestLayout;
        window.__keptReclaim = document.querySelector('[data-review-reclaim]');
        await local.writeCached(fixture.workspaceAddress, [{ ...fixture.workspace, locked: false }]);
      });
      await page.waitForFunction(() => document.querySelector('[data-review-reclaim]')?.disabled === false);
      expect(await reclaim.isEnabled()).toBe(true);
      expect(await reclaim.evaluate((button) => button === window.__keptReclaim)).toBe(true);
      await reclaim.focus();
      await page.evaluate(async () => {
        const { local } = window.__layoutModules;
        const fixture = window.__pullRequestLayout;
        await local.writeCached(fixture.workspaceAddress, [{ ...fixture.workspace, locked: true }]);
      });
      await page.waitForFunction(() => document.querySelector('[data-review-reclaim]')?.disabled === true);
      expect(await reclaim.getAttribute("title")).toBe("Unlock the workspace to delete it");
      await assertNoPageOverflow(page);
      await page.locator(".task-page-head").scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-merged-locked-${label}.png`);
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => window.__pullRequestLayout.calls.every(({ method }) =>
        method === "tasks.review.get" || method === "tasks.review.diff"))).toBe(true);
      await page.evaluate(() => window.__pullRequestLayout.mounted.dispose());
    }, { width, height: 900, hasTouch });
  }, 60_000);

  it(`prepares a fresh partial-merge plan without dispatching Git on ${label}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await mountPullRequest(page, basePath, { holdReads: false, hasTouch });
      await cachePartialMerge(page);
      const result = page.locator('[data-pr-merge-result="merge-review-1"]');
      const retry = '[data-pr-merge-retry="merge-review-1"]';
      const prepare = '[data-pr-merge-prepare="merge-review-1"]';
      expect(await page.locator(retry).textContent()).toBe("Retry saved merge");
      expect(await result.textContent()).toContain("Partially merged: 1 of 2 included sources integrated");
      expect(await result.textContent()).toContain("push origin/release/api-fixed: failed");
      expect(await result.textContent()).toContain("Merge conflicts in src/app.js");

      await activate(page, retry, hasTouch);
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-error]')?.hidden === false);
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-prepare="merge-review-1"]')?.disabled === false);
      expect(await page.locator(prepare).textContent()).toBe("Prepare a new merge plan");
      expect(await page.evaluate(() => window.__pullRequestLayout.calls.filter(({ method }) => method === "tasks.review.merge"))).toEqual([
        { method: "tasks.review.merge", params: { task_id: "task-1", expected_version: 7, snapshot_id: "snapshot-1",
          sources: [
            { directory_id: "dir-api", expected_base_head: "1".repeat(40), push: { remote: "origin", branch: "release/api-fixed" } },
            { directory_id: "dir-ui", expected_base_head: "1".repeat(40), push: { remote: "origin", branch: "release/ui-fixed" } },
          ],
        } },
      ]);
      expect(await page.evaluate(async () => {
        const { cache, local } = window.__layoutModules;
        return (await local.readCached(cache.reviewAddress(window.__pullRequestLayout.scope))).value.review.version;
      })).toBe(8);

      await activate(page, prepare, hasTouch);
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-sheet]')?.open === true);
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-submit]')?.disabled === false);
      expect(await page.locator('[data-review-snapshot]').inputValue()).toBe("snapshot-1");
      for (const [directory, branch, target] of [
        ["dir-api", "release/api-fixed", "4".repeat(40)], ["dir-ui", "release/ui-fixed", "5".repeat(40)],
      ]) {
        expect(await page.locator(`[data-pr-merge-push="${directory}"]`).isChecked()).toBe(true);
        expect(await page.locator(`[data-pr-merge-push="${directory}"]`).isDisabled()).toBe(true);
        expect(await page.locator(`[data-pr-merge-remote="${directory}"]`).inputValue()).toBe("origin");
        expect(await page.locator(`[data-pr-merge-remote="${directory}"]`).isDisabled()).toBe(true);
        expect(await page.locator(`[data-pr-merge-branch="${directory}"]`).inputValue()).toBe(branch);
        expect(await page.locator(`[data-pr-merge-branch="${directory}"]`).isDisabled()).toBe(true);
        expect(await page.locator(`[data-pr-merge-source="${directory}"]`).textContent()).toContain(target);
      }
      expect(await result.textContent()).toContain("merge main: succeeded");
      expect(await result.textContent()).toContain("Remote rejected the API publication.");
      expect(await result.textContent()).toContain("Merge conflicts in src/app.js");
      expect(await page.evaluate(() => window.__pullRequestLayout.calls.filter(({ method }) => method === "tasks.review.merge").length)).toBe(1);
      expect(await page.locator('[data-pr-merge-sheet] > summary').evaluate((summary) => document.activeElement === summary)).toBe(true);
      await assertNoPageOverflow(page);
      await page.locator(".task-page-head").scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-prepared-recovery-${label}.png`);
      expect(errors).toEqual([]);
      await page.evaluate(() => window.__pullRequestLayout.mounted.dispose());
    }, { width, height: 1100, hasTouch });
  }, 60_000);

  it(`keeps the latest snapshot draft when historical publication settles on ${label}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await mountPullRequest(page, basePath, { hasTouch });
      const fixture = await cacheHistoricalPublication(page);
      await page.waitForSelector('[data-review-snapshot] option[value="snapshot-2"]', { state: "attached" });
      await page.locator('[data-review-snapshot]').selectOption("snapshot-2");
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-submit]')?.disabled === false);
      await activate(page, '[data-pr-merge-sheet] > summary', hasTouch);
      expect(await page.locator('[data-pr-merge-submit]').textContent()).toBe("Merge review");
      expect(await page.locator('[data-pr-merge-branch="dir-api"]').inputValue()).toBe("release/snapshot-two-api");
      expect(await page.locator('[data-pr-merge-push="dir-ui"]').isChecked()).toBe(false);
      expect(await page.locator('[data-pr-merge-source="dir-api"]').textContent()).toContain(fixture.heads["dir-api"]);
      expect(await page.locator('[data-pr-merge-source="dir-ui"]').textContent()).toContain(fixture.heads["dir-ui"]);
      expect((await readMergeDrafts(page)).current).toEqual(fixture.currentDraft);

      await activate(page, '[data-pr-merge-retry="merge-review-1"]', hasTouch);
      await page.waitForFunction(() => !document.querySelector('[data-pr-merge-retry="merge-review-1"]'));
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-submit]')?.disabled === false);
      expect(await page.evaluate(() => window.__pullRequestLayout.calls.filter(({ method }) => method === "tasks.review.merge"))).toEqual([
        { method: "tasks.review.merge", params: fixture.historicalRequest },
      ]);
      expect(await page.evaluate(async () => {
        const { cache, local } = window.__layoutModules;
        return (await local.readCached(cache.reviewAddress(window.__pullRequestLayout.scope))).value.review.version;
      })).toBe(9);
      const saved = await readMergeDrafts(page);
      expect(saved.current).toEqual(fixture.currentDraft);
      const historicalRequest = { ...fixture.historicalRequest };
      delete historicalRequest.task_id;
      expect(saved.historical).toMatchObject({ submitted: historicalRequest, submittedRequestId: "merge-review-1" });
      expect(await page.locator('[data-review-snapshot]').inputValue()).toBe("snapshot-2");
      expect(await page.locator('[data-pr-merge-submit]').textContent()).toBe("Merge review");
      expect(await page.locator('[data-pr-merge-result="merge-review-1"]').textContent()).toContain("push origin/release/historical-api: succeeded");

      const duplicate = await page.evaluate(async () => {
        const { cache, local } = window.__layoutModules;
        const fixture = window.__pullRequestLayout;
        const form = document.querySelector('[data-pr-merge-form]');
        const branch = document.querySelector('[data-pr-merge-branch="dir-api"]');
        branch.focus();
        branch.setSelectionRange(8, 14);
        const held = (await local.readCached(cache.reviewAddress(fixture.scope))).value;
        await cache.writeReviewReply(fixture.scope, structuredClone(fixture.rpcState.mergeReply), held.read_order + 1);
        await fixture.mounted.whenPainted();
        return { retained: form === document.querySelector('[data-pr-merge-form]'),
          focused: document.activeElement === branch, start: branch.selectionStart, end: branch.selectionEnd };
      });
      expect(duplicate).toEqual({ retained: true, focused: true, start: 8, end: 14 });
      await page.evaluate(async () => {
        const fixture = window.__pullRequestLayout;
        fixture.mounted.dispose();
        fixture.mounted = window.__layoutModules.review.mountTaskReviewPage(document.querySelector("#review"), fixture.mountOptions);
        await fixture.mounted.ready;
      });
      await page.waitForFunction(() => document.querySelector('[data-pr-merge-submit]')?.disabled === false);
      expect(await page.locator('[data-review-snapshot]').inputValue()).toBe("snapshot-2");
      expect(await page.locator('[data-pr-merge-submit]').textContent()).toBe("Merge review");
      expect(await page.evaluate(() => window.__pullRequestLayout.calls.filter(({ method }) => method === "tasks.review.merge").length)).toBe(1);
      expect((await readMergeDrafts(page)).current).toEqual(fixture.currentDraft);
      await openMore(page, hasTouch);
      await activate(page, '[data-pr-merge-sheet] > summary', hasTouch);
      expect(await page.locator('[data-pr-merge-push="dir-api"]').isChecked()).toBe(true);
      expect(await page.locator('[data-pr-merge-branch="dir-api"]').inputValue()).toBe("release/snapshot-two-api");
      expect(await page.locator('[data-pr-merge-push="dir-ui"]').isChecked()).toBe(false);
      expect(await page.locator('[data-pr-merge-branch="dir-ui"]').inputValue()).toBe("release/snapshot-two-ui");
      await assertNoPageOverflow(page);
      await page.locator(".task-page-head").scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-historical-publication-${label}.png`);
      await activate(page, '[data-pr-merge-submit]', hasTouch);
      await page.waitForFunction(() => window.__pullRequestLayout.calls.filter(({ method }) => method === "tasks.review.merge").length === 2);
      expect(await page.evaluate(() => window.__pullRequestLayout.calls.filter(({ method }) => method === "tasks.review.merge")[1])).toEqual({
        method: "tasks.review.merge", params: fixture.currentRequest,
      });
      expect(errors).toEqual([]);
      await page.evaluate(() => window.__pullRequestLayout.mounted.dispose());
    }, { width, height: 1100, hasTouch });
  }, 60_000);
}
