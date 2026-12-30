// The icons in the alert card's navigation stand in the middle of their buttons
// (#654), measured in the release's own stylesheets: their order decides it.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { buildProductionCss, wearProductionCss } from "./productionCss.mjs";

const modules = { chat: "src/core/taskChat.js", cache: "src/core/alertCache.js" };
const PROJECT = "proj-1", TASK = "task-alerts";
const STYLES = "html, body { height:100%; margin:0; } #task-chat { height:100vh; }";
const alerts = ["tc-1", "tc-2"].map((comment, index) => alertOf({
  id: `al-${comment}`, place: { project_id: PROJECT, task_ids: [TASK] }, created_at: `2026-12-23T09:0${index}:00.000Z`,
  source: { kind: "task", task_id: TASK, number: 425, comment_id: comment }, text: "Should the preview keep its own database?",
}));
const SCREENS = [
  ["320px phone", { width: 320, height: 640, hasTouch: true }, 44], ["390px phone", { width: 390, height: 844, hasTouch: true }, 44],
  ["320px window", { width: 320, height: 640 }, 30], ["390px window", { width: 390, height: 844 }, 30], ["desktop", { width: 1100, height: 800 }, 30],
];

let session;
let css;
beforeAll(async () => {
  [css, session] = await Promise.all([buildProductionCss(), openLayoutSession({ moduleGroups: [Object.values(modules)] })]);
  expect(css).toContain(".alert-panel-nav");
}, 120_000);
afterAll(() => session?.close());

async function open(page, basePath, theme) {
  await mountLayout(page, '<div id="task-chat"></div>', { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ PROJECT, TASK, alerts, theme }) => {
    document.documentElement.dataset.theme = theme;
    const { chat, cache } = window.__layoutModules;
    await cache.rememberAlertSupport("device", { alerts: { v1: true } });
    await cache.writeOpenAlerts("device", { alerts, revision: 1 });
    chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: "device", projectId: PROJECT, projectKey: `device|${PROJECT}`, taskId: TASK, callRpc: () => new Promise(() => {}),
      feed: () => ({ projects: [], workspaces: [], items: [] }), header: "single", backLabel: "Inbox",
    });
  }, { PROJECT, TASK, alerts, theme });
  await page.locator(".alert-panel:not([hidden])").waitFor();
  await wearProductionCss(page, css + STYLES);
}

/** Each button of the navigation: its size, its icon's, and how far apart their centres are. */
const navButtons = (page) => page.locator("[data-alert-step], [data-alert-go]").evaluateAll((buttons) => buttons.map((button) => {
  const box = button.getBoundingClientRect(), icon = button.querySelector("svg").getBoundingClientRect();
  return {
    name: button.title, size: [box.width, box.height], icon: [icon.width, icon.height],
    across: icon.left + icon.width / 2 - box.left - box.width / 2, down: icon.top + icon.height / 2 - box.top - box.height / 2,
  };
}));

describe.each(SCREENS)("on a %s", (name, size, side) => {
  it.each(["light", "dark"])("each icon is in the middle of its button, %s", async (theme) => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, theme);
      await captureLayout(page, `alert-icons-${name.replace(" ", "-")}-${theme}.png`);
      const buttons = await navButtons(page);
      expect(buttons.map((button) => button.name)).toEqual(["Go to comment", "Previous alert", "Next alert"]);
      for (const button of buttons) {
        expect.soft(button.size, button.name).toEqual(button.name === "Go to comment" ? [side, side] : [26, 26]);
        expect.soft(button.icon, button.name).toEqual([16, 16]);
        expect.soft(button.across, `${button.name}, across`).toBeCloseTo(0, 1);
        expect.soft(button.down, `${button.name}, down`).toBeCloseTo(0, 1);
      }
    }, size);
  }, 60_000);
});
