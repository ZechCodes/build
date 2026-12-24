import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { thread: "src/core/thread.js", theme: "src/core/theme.js" };
const { withPage } = await useLayoutSession([], [Object.values(modules)]);

const cases = [
  { theme: "dark", width: 390, height: 600, hasTouch: true },
  { theme: "light", width: 390, height: 600, hasTouch: true },
  { theme: "dark", width: 1180, height: 650 },
  { theme: "light", width: 1180, height: 650 },
];

function paintThread(theme) {
  const { thread: { threadHtml }, theme: { applyTheme } } = window.__layoutModules;
  applyTheme(theme);
  const task = { task_id: "task-01MA4W1KG2889BXV5JHWJ5EW29", number: 1693, title: "Ship the redesign to dev" };
  const message = (sequence, properties) => ({
    type: "message",
    data: { id: `message-${sequence}`, sequence, role: "user", ...properties },
  });
  const items = [
    message(1, { role: "agent", body: "I’m waiting on the rollout prerequisites." }),
    message(2, {
      body: "Can you confirm that #1693 includes the inbox changes?",
    }),
    message(3, {
      body: `Task #1693 Ship the redesign to dev — Ship the redesign to dev (${task.task_id}), which you hold and stopped on its prerequisites, has none unresolved now. Pick it up again: read it with get_task, move it to In progress with move_task, and continue the work.`,
      from_task: task, operation_id: "task-dependency-notice-te-1-agent-1", delivery_status: "seen",
    }),
  ];
  document.querySelector(".rail-body").innerHTML = threadHtml({ id: "conversation-1", items }, {
    place: { deviceId: "dev-1", projectId: "proj-1" },
  });
}

it.each(cases)("renders and opens the cached resume notice at $width px in $theme", async (options) => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main class="rail-panel"><div class="rail-body"></div></main>', {
      basePath,
      styles: `@import url("${basePath}src/styles/tasks.css");
        body { display:block; margin:0; }
        .rail-panel { display:flex; flex-direction:column; width:min(100%, 520px); margin-inline:auto; }`,
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(paintThread, options.theme);

    const link = page.getByRole("link", { name: "#1693 unblocked" });
    expect(await link.count()).toBe(1);
    expect(await page.locator('[data-sequence="3"]').innerText()).not.toMatch(/You|Seen|get_task|task-01MA/);
    expect(await page.getByText("includes the inbox changes?", { exact: false }).count()).toBe(1);
    expect(await link.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return document.documentElement.dataset.theme === getComputedStyle(el).colorScheme
        && box.left >= 0 && box.right <= innerWidth && box.height < 24
        && el.scrollWidth <= el.clientWidth;
    })).toBe(true);
    await captureLayout(page, `task-notice-${options.theme}-${options.width}.png`);
    for (let index = 0; index < 5; index += 1) {
      await page.keyboard.press("Tab");
      if (await link.evaluate((el) => document.activeElement === el)) break;
    }
    expect(await link.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle === "solid")).toBe(true);
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.hash === "#/device/dev-1/project/proj-1/tasks/task-01MA4W1KG2889BXV5JHWJ5EW29");
  }, options);
}, 30_000);


function paintExample() {
  const { thread: { threadHtml }, theme: { applyTheme } } = window.__layoutModules;
  applyTheme("dark");
  const created_at = new Date().toISOString();
  const task = (number, title) => ({ task_id: `task-${number}`, number, title });
  const task3 = task(3, "Inbox row alignment");
  const task4 = task(4, "Fix and test plus alignment");
  const message = (sequence, data) => ({ type: "message", data: { sequence, created_at, role: "agent", ...data } });
  const created = (sequence, number, title) => message(sequence, { task_action: { action: "created", ...task(number, title) } });
  const items = [
    created(1, 5, "Keep creation inputs focused during updates"),
    message(2, { task_action: { ...task4, action: "commented_on", comment_id: "tc-four" } }),
    message(3, {
      role: "user", from_build: true, from_task: task4,
      task_notice: { action: "commented", comment_id: "tc-four", actor: { kind: "agent", agent_id: "agent-1", name: "Build reviewer" } },
    }),
    message(4, { task_action: { ...task3, action: "commented_on", comment_id: "tc-three" } }),
    created(5, 6, "Stabilize creation forms during cache updates"),
  ];
  document.querySelector(".notice-example").innerHTML = threadHtml({ id: "conversation-1", items }, {
    place: { deviceId: "dev-1", projectId: "proj-1" },
  });
}

it("matches the quiet rhythm of the example and keeps #4 and #3 independently keyboard reachable", async () => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main class="notice-example"></main>', {
      basePath,
      styles: `@import url("${basePath}src/styles/tasks.css");
        body { display:block; margin:0; }
        .notice-example .thread-timeline { --chat-gutter:0px; padding:12px 19px; }
        .notice-example :is(.thread-title, .thread-date-line) { display:none !important; }`,
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(paintExample);
    const links = page.locator(".thread-activity-run-preview a");
    expect(await links.count()).toBe(4);
    expect(await links.allTextContents()).toEqual([
      "Created #5 Keep creation inputs focused during updates",
      "#4 comment from Build reviewer",
      "Commented on #3",
      "Created #6 Stabilize creation forms during cache updates",
    ]);
    const heights = await links.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1);
    expect(await links.evaluateAll((nodes) => nodes.every((node) => node.getBoundingClientRect().bottom <= innerHeight))).toBe(true);
    await captureLayout(page, "task-notice-example.png");
    await page.keyboard.press("Tab");
    expect(await links.nth(0).evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Tab");
    expect(await links.nth(1).evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Tab");
    expect(await links.nth(2).evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.hash.endsWith("/tasks/task-4#comment-tc-four"));
  }, { width: 393, height: 112 });
}, 30_000);
