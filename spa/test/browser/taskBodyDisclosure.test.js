import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const session = await useLayoutSession([deviceShim]);
const body = ".task-page-body";
const showMore = (page) => page.getByRole("button", { name: "Show more", exact: true });
const showLess = (page) => page.getByRole("button", { name: "Show less", exact: true });
const paragraphs = [
  "Keep the task description easy to scan while the discussion stays close by.",
  "Use the saved description on every device. The full brief is available from the same card.",
  "Check the narrow layout with actual content and allow the reader to open the full description.",
  "The discussion should stay close enough to reach without passing several screens of notes.",
];
const longBody = [
  "## Task description",
  "Read the [release notes](https://example.com/release) and the layout note.[^layout]",
  "- [ ] Verify the first checklist item",
  ...Array.from({ length: 6 }, (_, i) => paragraphs[i % paragraphs.length]),
  "[^layout]: Hidden layout details use a recognizable search phrase.",
].join("\n\n");
const shortBody = "A short task description.";

async function mountBody(page, basePath, { text = longBody, comments = 1, forceExpanded = false, commentText } = {}) {
  page.setDefaultTimeout(5_000);
  await page.clock.setFixedTime(new Date("2026-12-10T15:10:00Z"));
  await mountLayout(page, '<div id="tabbody" class="flush"><main id="pane" class="task-surface"></main></div>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css");
      @import url("${basePath}src/styles/surfaces.css");
      html,body{height:100%;margin:0} body{display:block} #tabbody{height:100%}`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", events: "src/core/changeEvents.js",
    checklist: "src/core/taskChecklistSupport.js", markdown: "src/core/markdownNavigation.js",
  }, basePath);
  await page.evaluate(async ({ record, text, comments, forceExpanded, commentText }) => {
    const { cache, events, checklist, markdown, taskPage } = window.__layoutModules;
    const { task } = record;
    Object.assign(task, { number: 1435, title: "Collapse long task body", body: text, watched: false, attachments: [], created_at: "2026-12-10T14:45:00Z" });
    delete task.linked_reviews;
    const comment = (index) => ({ type: "comment", id: `tc-body-${index}`, author: { kind: "user" },
      body: index === 1 ? (commentText ?? "The description and discussion now fit in the same reading view.") : `New comment ${index}.`,
      created_at: new Date(Date.UTC(2026, 11, 10, 15, index)).toISOString(),
    });
    record.timeline = [{ ...record.timeline[0], at: task.created_at }, ...Array.from({ length: comments }, (_, index) => comment(index + 1))];
    task.read_through = record.timeline.at(-1).id;
    const scope = { deviceId: "body-device", projectId: task.project_id, taskId: task.id };
    const pane = document.querySelector("#pane");
    const projectKey = `${scope.deviceId}/${scope.projectId}`;
    const publish = () => cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
    await cache.writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [task], columns: [] });
    await checklist.rememberTaskChecklistSupport(scope.deviceId, { tasks: { bodyPrecondition: true } });
    await publish();
    events.armChangeEvents({ push_events: true }, scope.deviceId);
    markdown.installMarkdownNavigation();
    const mount = (options = {}) => taskPage.mountTaskPage(pane, {
      ...scope, projectKey, feed: () => ({ projects: [{ id: task.project_id, projectKey, name: "Build" }], items: [], workspaces: [] }),
      navigate: () => {}, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      async callRpc(method, params) {
        if (method === "tasks.get") return structuredClone(record);
        if (method === "tasks.update") {
          task.body = params.body;
          return { task: structuredClone(task) };
        }
        return {};
      },
      ...options,
    });
    let view = mount({ forceBodyExpanded: forceExpanded });
    window.__body = {
      record, publish,
      reopen(options) { view.dispose(); pane.replaceChildren(); view = mount(options); },
      push(index) {
        record.timeline.push(comment(index));
        return events.dispatchChangeEvent({
          type: "changes", items: [{ entity_id: scope.projectId, tasks: { task_ids: [scope.taskId] } }],
        }, scope.deviceId);
      },
    };
  }, { record: structuredClone(answer.result), text, comments, forceExpanded, commentText });
  await page.locator(body).waitFor();
}

const topOfBody = (page) => page.locator(body).evaluate((element) => element.getBoundingClientRect().top);
const shownHeight = (page) => page.locator(body).evaluate((element) =>
  (element.closest("[data-task-body-clip]") || element).getBoundingClientRect().height);

const settle = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

function expectUnclipped(page) {
  return page.locator(body).evaluate((element) => {
    const document = element.querySelector(":scope > .md-document") || element;
    const last = document.lastElementChild;
    const clip = element.closest("[data-task-body-clip]") || element;
    return last.getBoundingClientRect().bottom <= clip.getBoundingClientRect().bottom + 1;
  }).then((unclipped) => expect(unclipped).toBe(true));
}

it.each([0, 1])("shows a short body in full with %i comments", async (comments) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath, { text: shortBody, comments });
    await settle(page);
    expect(await showMore(page).count()).toBe(0);
    expect(await showLess(page).count()).toBe(0);
    await expectUnclipped(page);
  });
}, 30_000);

it("keeps a long brief open when the first comment is pushed, then clamps on the next visit", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath, { comments: 0 });
    const height = await shownHeight(page);
    await expectUnclipped(page);
    expect(await showMore(page).count()).toBe(0);
    await page.locator(body).evaluate((node) => { window.__keptBody = node; });
    expect(await page.evaluate(() => window.__body.push(1))).toBe(true);
    await page.locator("#comment-tc-body-1").waitFor();
    expect(await showMore(page).count()).toBe(0);
    expect(await shownHeight(page)).toBe(height);
    expect(await page.locator(body).evaluate((node) => node === window.__keptBody)).toBe(true);
    await page.evaluate(() => window.__body.reopen());
    await showMore(page).waitFor();
    expect(await shownHeight(page)).toBeLessThan(height);
  });
}, 30_000);

it.each([390, 1280])("clamps rendered Markdown, preserves the body top, and remembers expansion at %ipx", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath);
    const more = showMore(page);
    await more.waitFor();
    expect(await more.getAttribute("aria-expanded")).toBe("false");
    expect(await more.evaluate((button) => ({
      tag: button.tagName,
      controls: document.getElementById(button.getAttribute("aria-controls"))?.contains(document.querySelector(".task-page-body")),
    }))).toEqual({ tag: "BUTTON", controls: true });
    const previewHeight = await shownHeight(page);
    expect(previewHeight).toBeGreaterThan(140);
    expect(previewHeight).toBeLessThan(245);
    await page.locator("#pane").evaluate((pane) => { pane.scrollTop = 0; });
    await captureLayout(page, `task-1435-collapsed-${width}.png`);
    await more.click();
    expect(await showLess(page).getAttribute("aria-expanded")).toBe("true");
    expect(await shownHeight(page)).toBeGreaterThan(previewHeight);
    await expectUnclipped(page);
    await page.locator("#pane").evaluate((pane) => { pane.scrollTop = 0; });
    await captureLayout(page, `task-1435-expanded-${width}.png`);
    const before = await topOfBody(page);
    await showLess(page).evaluate((button) => button.click());
    await settle(page);
    expect(await topOfBody(page)).toBeCloseTo(before, 0);
    expect(await shownHeight(page)).toBeCloseTo(previewHeight, 0);
    await more.click();
    await page.evaluate(() => window.__body.reopen());
    await showLess(page).waitFor();
    await expectUnclipped(page);
  }, { width, height: width === 390 ? 844 : 800 });
}, 30_000);

it("retains the body and the disclosure through cache paints and pushed comments in both states", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath);
    await showMore(page).waitFor();
    await page.locator(body).evaluate((node) => {
      window.__keptBody = node;
      window.__keptControl = document.querySelector('button[aria-controls][aria-expanded="false"]:not([hidden])');
    });
    for (const index of [2, 3]) {
      const expanded = index === 3;
      if (expanded) await showMore(page).click();
      const control = expanded ? showLess(page) : showMore(page);
      expect(await page.evaluate((index) => window.__body.push(index), index)).toBe(true);
      await page.locator(`#comment-tc-body-${index}`).waitFor();
      await page.evaluate(async (index) => {
        window.__body.record.task.title = `Cache-painted title ${index}`;
        await window.__body.publish();
      }, index);
      await page.getByRole("heading", { name: `Cache-painted title ${index}` }).waitFor();
      expect(await page.locator(body).evaluate((node) => node === window.__keptBody)).toBe(true);
      expect(await control.evaluate((button) => button === window.__keptControl)).toBe(true);
      expect(await control.getAttribute("aria-expanded")).toBe(String(expanded));
      expect(await page.locator(body).evaluate((node) => node.getAnimations({ subtree: true }).map((animation) => animation.playState))).toEqual([]);
    }
  });
}, 30_000);

it("opens the whole preview during an edit and restores the disclosure when it saves", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath);
    await showMore(page).waitFor();
    await page.getByRole("button", { name: "More task actions" }).click();
    await page.getByText("Edit body", { exact: true }).click();
    const field = page.getByRole("textbox", { name: "Task body" });
    expect(await field.inputValue()).toBe(longBody);
    await expectUnclipped(page);
    expect(await showMore(page).count()).toBe(0);
    await field.fill(longBody.replace("Task description", "Updated description"));
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await field.waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "Updated description" }).waitFor();
    await showMore(page).waitFor();
  });
}, 30_000);

it("lets visible links and checkboxes work, and opens a hidden footnote before navigating", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath);
    await showMore(page).waitFor();
    const release = page.getByRole("link", { name: "release notes" });
    expect(await release.getAttribute("href")).toBe("https://example.com/release");
    await release.evaluate((link) => link.addEventListener("click", (event) => {
      event.preventDefault();
      link.dataset.activated = "true";
    }));
    await release.click();
    expect(await release.getAttribute("data-activated")).toBe("true");
    const checkbox = page.locator(".task-page-body input[data-task-index]");
    await checkbox.check();
    expect(await checkbox.isChecked()).toBe(true);
    await showMore(page).waitFor();
    const ref = page.locator(".task-page-body .md-footnote-ref > a");
    await ref.click();
    await showLess(page).waitFor();
    const id = (await ref.getAttribute("href")).slice(1);
    expect(await page.evaluate(() => document.activeElement.id)).toBe(id);
  });
}, 30_000);

it.each(["in-page search", "a URL fragment"])("reveals text below the clip via %s", async (navigation) => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath);
    await showMore(page).waitFor();
    if (navigation === "in-page search") {
      expect(await page.evaluate(() => window.find("recognizable search phrase"))).toBe(true);
    } else {
      await page.locator(".task-page-body .md-footnote-ref > a").evaluate((link) => {
        location.hash = link.getAttribute("href");
      });
    }
    await showLess(page).waitFor();
    await expectUnclipped(page);
  });
}, 30_000);

it("supports expanding a first visit without changing the next visit's default", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath, { forceExpanded: true });
    await showLess(page).waitFor();
    await expectUnclipped(page);
    await page.evaluate(() => window.__body.reopen());
    await showMore(page).waitFor();
  });
}, 30_000);

it("rechecks rendered wrapping when the viewport width changes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const text = paragraphs.join(" ").repeat(3);
    await mountBody(page, basePath, { text });
    await settle(page);
    expect(await showMore(page).count()).toBe(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await showMore(page).waitFor();
    await page.setViewportSize({ width: 1280, height: 800 });
    await showMore(page).waitFor({ state: "hidden" });
    await expectUnclipped(page);
  }, { width: 1280, height: 800 });
}, 30_000);

it("keeps the same body position when Show less is clicked in a scrolled page", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountBody(page, basePath, { comments: 16 });
    await showMore(page).waitFor();
    const previewHeight = await shownHeight(page);
    await showMore(page).click();
    // Make the moving toggle an anchor candidate even while the body fills the viewport.
    await page.addStyleTag({ content: ".task-page-head, [data-task-body-clip] { overflow-anchor: none }" });
    const less = showLess(page);
    await less.evaluate((button) => {
      const pane = button.closest(".task-surface");
      pane.scrollTop = 200;
      button.focus({ preventScroll: true });
    });
    await settle(page);
    const shrinkBy = await shownHeight(page) - previewHeight;
    const { top, bottom, headerBottom, barTop, scrollRoom } = await less.evaluate((button) => {
      const pane = button.closest(".task-surface");
      const { top, bottom } = button.getBoundingClientRect();
      return {
        top, bottom,
        headerBottom: document.querySelector(".task-page-head").getBoundingClientRect().bottom,
        barTop: document.querySelector("[data-task-comment-bar]").getBoundingClientRect().top,
        scrollRoom: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
      };
    });
    expect(shrinkBy).toBeGreaterThan(0);
    expect(scrollRoom).toBeGreaterThan(shrinkBy);
    expect(top - shrinkBy).toBeGreaterThan(headerBottom);
    expect(bottom).toBeLessThan(barTop);
    const before = await topOfBody(page);
    expect(before).toBeLessThan(0);
    // Activate directly to avoid Playwright's scroll-into-view step.
    await less.evaluate((button) => button.click());
    await settle(page);
    expect(await topOfBody(page)).toBeCloseTo(before, 0);
    expect(await showMore(page).count()).toBe(1);
  }, { width: 1280, height: 600 });
}, 30_000);

it("returns to the collapsed brief when its expanded end was several screens down", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const text = longBody + ("\n\n" + paragraphs.join(" ")).repeat(10);
    await mountBody(page, basePath, { text, comments: 14 });
    await showMore(page).click();
    await showLess(page).click();
    await settle(page);
    const position = await showMore(page).evaluate((button) => {
      const box = button.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, header: document.querySelector(".task-page-head").getBoundingClientRect().bottom,
        viewport: innerHeight, scrollTop: document.querySelector("#pane").scrollTop };
    });
    expect(position.top, JSON.stringify(position)).toBeGreaterThanOrEqual(position.header - 1);
    expect(position.bottom).toBeLessThanOrEqual(position.viewport);
  }, { width: 390, height: 844 });
}, 30_000);

it("reveals a linked heading in a collapsed task body and scopes identical comment headings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const text = ["[Jump to notes](#notes)", ...Array(16).fill(paragraphs[0]), "## Notes", "Body notes."].join("\n\n");
    await mountBody(page, basePath, { text, commentText: "[Jump to notes](#notes)\n\n## Notes\n\nComment notes." });
    await showMore(page).waitFor();
    await page.locator(body).getByRole("link", { name: "Jump to notes" }).click();
    expect(await showLess(page).getAttribute("aria-expanded")).toBe("true");
    expect(await page.locator(`${body} h2`).evaluate((heading) => {
      const bounds = heading.getBoundingClientRect();
      return document.activeElement === heading
        && bounds.top >= document.querySelector(".task-page-head").getBoundingClientRect().bottom
        && bounds.bottom <= document.querySelector("#pane").getBoundingClientRect().bottom;
    })).toBe(true);
    const comment = page.locator(".task-comment-body");
    await comment.getByRole("link", { name: "Jump to notes" }).click();
    expect(await comment.locator("h2").evaluate((heading) => document.activeElement === heading)).toBe(true);
  });
}, 30_000);
