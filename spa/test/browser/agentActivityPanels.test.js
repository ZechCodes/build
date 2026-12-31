// Agent activity over the production chat. The bar stays against the header throughout each transition.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { clickInboxChatTitle, mountSidePanel, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const TRACKER = { tracker: "src/core/trackerCache.js" };
const AGENT = SIDE_PANEL_AGENTS[0];
const AGENTS = '[data-floating-panel="subagents"]', TASKS = '[data-floating-panel="tasks"]';
const HELD = Array.from({ length: 3 }, (_, index) => wireTask({
  id: `held-${index}`, project_id: SIDE_PANEL_PROJECT, number: 295 + index, title: `Held task ${index + 1}`,
  status: "in_progress", assignee: { kind: "agent", agent_id: AGENT },
}));

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups(TRACKER) }); }, 60_000);
afterAll(async () => { await session?.close(); });

/** Waits until nothing with an end is animating and the pills have stood still
 *  for ten frames. A transition that is replaced ends early, so waiting for the
 *  ones running at the start would measure a panel still on its way. */
const settle = (page) => page.evaluate(async () => {
  const moving = () => document.getAnimations().some((effect) => effect.effect.getTiming().iterations !== Infinity);
  const top = () => document.querySelector("[data-floating-panels-bar]")?.getBoundingClientRect().top;
  for (let still = 0, last = top(); still < 10;) {
    await new Promise(requestAnimationFrame);
    const now = top();
    still = !moving() && now === last ? still + 1 : 0;
    last = now;
  }
});

/** Runs in the page: a long conversation, seven sub-agents and three tasks. */
async function seedActivity({ deviceId, projectId, agentId, tasks }) {
  const { cache, tracker } = window.__layoutModules;
  const entityId = "panel-project-run";
  const { value: row } = await cache.readCached({ deviceId, entityId, kind: "row" });
  const subagents = Array.from({ length: 7 }, (_, index) => ({
    id: `sub-${index}`, label: `Sub-agent ${index + 1}`, state: "running", started_at: Date.now() - 30_000,
  }));
  const agents = row.agents.map((agent) => (agent.id === agentId ? { ...agent, surfaces: { subagents } } : agent));
  await cache.writeCached({ deviceId, entityId, kind: "row" }, { ...row, agents });
  await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(tasks, []));
  const body = "The conversation runs the whole width of its column, so there are words on both sides of the pills. ".repeat(4);
  await cache.writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, {
    items: Array.from({ length: 30 }, (_, index) => ({ type: "message", data: { sequence: index + 1, role: "agent", body } })),
    deliveredSequence: 30,
  });
}

async function openChat(page, basePath) {
  await mountSidePanel(page, basePath, { modules: TRACKER });
  await page.evaluate(seedActivity, { deviceId: SIDE_PANEL_DEVICE, projectId: SIDE_PANEL_PROJECT, agentId: AGENT, tasks: HELD });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  if (await page.locator("#inbox-open").isVisible()) await page.locator("#inbox-open").click();
  await clickInboxChatTitle(page);
  await page.locator(AGENTS).getByText("7", { exact: true }).waitFor();
  await page.locator(TASKS).getByText("3", { exact: true }).waitFor();
  await page.locator('.thread-message[data-sequence="20"]').waitFor({ state: "attached" });
  await settle(page);
  await page.evaluate(() => { document.querySelector("#rail-body").scrollTop = 600; });
  await settle(page);
}

/** Runs in the page: where the pills, the panel and its background stand. */
function seen() {
  const box = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
  return {
    bar: box("[data-floating-panels-bar]"), clip: box("[data-floating-panels-clip]"), header: box(".rail-head"),
    chat: box("#rail-body"), scrollTop: document.querySelector("#rail-body").scrollTop,
  };
}

function expectAttached({ bar, clip, header, chat }) {
  expect(bar.top).toBeCloseTo(header.bottom, 0);
  expect(clip.top).toBeCloseTo(bar.bottom, 0);
  expect(bar.left).toBeCloseTo(chat.left, 0);
  expect(bar.right).toBeCloseTo(chat.right, 0);
}

/** Presses the pill and reads every frame until the panel is at rest. */
const framesOf = (page, pill) => page.locator(pill).evaluate(async (button, readSource) => {
  const read = new Function(`return (${readSource})()`);
  const moving = () => document.querySelector(".floating-panels").getAnimations({ subtree: true })
    .some((effect) => effect.effect.getTiming().iterations !== Infinity);
  const frames = [];
  button.click();
  do {
    frames.push(read());
    await new Promise(requestAnimationFrame);
  } while (moving());
  frames.push(read());
  return frames;
}, seen.toString());

describe.each([
  ["phone", { width: 390, height: 844, hasTouch: true }],
  ["desktop", { width: 1440, height: 900 }],
])("on a %s", (name, viewport) => {
  it("holds the bar still above either panel", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath);
      const press = (pill) => (viewport.hasTouch ? page.locator(pill).tap() : page.locator(pill).click());
      const shut = await page.evaluate(seen);
      await captureLayout(page, `activity-pills-shut-${name}.png`);

      expectAttached(shut);
      for (const [tab, pill] of [["agents", AGENTS], ["tasks", TASKS]]) {
        await press(pill);
        await page.mouse.move(0, 0);
        await settle(page);
        const at = await page.evaluate(seen);
        expectAttached(at);
        expect(at.bar).toEqual(shut.bar);
        await captureLayout(page, `activity-pills-${tab}-${name}.png`);
        expect(at.clip.height).toBeGreaterThan(60);
        expect(at.scrollTop).toBe(shut.scrollTop);
        expect(await page.locator(pill).getAttribute("aria-expanded")).toBe("true");
      }
      await press(TASKS);
      await page.mouse.move(0, 0);
      await settle(page);
      expect((await page.evaluate(seen)).bar).toEqual(shut.bar);
    }, viewport);
  }, 60_000);

  it("keeps the bar and panel together in every frame of opening, switching and closing", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath);
      for (const pill of [AGENTS, TASKS, AGENTS, AGENTS]) {
        const frames = await framesOf(page, pill);
        expect(frames.length).toBeGreaterThan(2);
        frames.forEach(expectAttached);
      }
      expect((await page.evaluate(seen)).clip.height).toBe(0);
    }, viewport);
  }, 60_000);

  it("scrolls the conversation below the panel and leaves the panel open", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openChat(page, basePath);
      await page.locator(TASKS).focus();
      await page.keyboard.press("Enter");
      await settle(page);
      const before = await page.evaluate(seen);
      await page.mouse.move(before.chat.left + 24, before.clip.bottom + 50);
      await page.mouse.wheel(0, 200);
      await expect.poll(async () => (await page.evaluate(seen)).scrollTop).toBeGreaterThan(before.scrollTop);
      await settle(page);
      const after = await page.evaluate(seen);
      expect(after.bar).toEqual(before.bar);
      expectAttached(after);
      await page.keyboard.press("Escape");
      await settle(page);
      expect(await page.locator(TASKS).evaluate((button) => document.activeElement === button)).toBe(true);
      expect((await page.evaluate(seen)).clip.height).toBe(0);
    }, viewport);
  }, 60_000);
});
