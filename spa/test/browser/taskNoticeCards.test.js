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
      body: `Task #1693 Ship the redesign to dev — Ship the redesign to dev (${task.task_id}), which you hold and stopped on its prerequisites, has none unresolved now. Pick it up again: read it with get_task, move it to In progress with move_task, and continue the work.`,
      from_task: task, operation_id: "task-dependency-notice-te-1-agent-1", delivery_status: "seen",
    }),
    message(3, {
      body: "Can you confirm that #1693 includes the inbox changes?",
    }),
  ];
  document.querySelector(".rail-body").innerHTML = threadHtml({ id: "conversation-1", items }, {
    place: { deviceId: "dev-1", projectId: "proj-1" },
  });
}

it.each(cases)("renders and opens the cached resume card at $width px in $theme", async (options) => {
  await withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main class="rail-panel"><div class="rail-body"></div></main>', {
      basePath,
      styles: `@import url("${basePath}src/styles/tasks.css");
        body { display:block; margin:0; }
        .rail-panel { display:flex; flex-direction:column; width:min(100%, 520px); margin-inline:auto; }`,
    });
    await loadBrowserModules(page, modules, basePath);
    await page.evaluate(paintThread, options.theme);

    const card = page.getByRole("link", { name: "Unblocked #1693 Ship the redesign to dev" });
    expect(await card.count()).toBe(1);
    expect(await page.locator('[data-sequence="2"]').innerText()).not.toMatch(/You|Seen|get_task|task-01MA/);
    expect(await page.getByText("includes the inbox changes?", { exact: false }).count()).toBe(1);
    expect(await card.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return document.documentElement.dataset.theme === getComputedStyle(el).colorScheme
        && box.left >= 0 && box.right <= innerWidth && box.height >= 24
        && el.scrollWidth <= el.clientWidth;
    })).toBe(true);
    await captureLayout(page, `task-notice-${options.theme}-${options.width}.png`);
    for (let index = 0; index < 5; index += 1) {
      await page.keyboard.press("Tab");
      if (await card.evaluate((el) => document.activeElement === el)) break;
    }
    expect(await card.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle === "solid")).toBe(true);
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => url.hash === "#/device/dev-1/project/proj-1/tasks/task-01MA4W1KG2889BXV5JHWJ5EW29");
  }, options);
}, 30_000);
