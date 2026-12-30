import { expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = { panel: "src/core/alertPanel.js", cache: "src/core/alertCache.js" };
const { withPage } = await useLayoutSession([], [Object.values(modules)]);
const taskId = "footer-task";
const source = { kind: "task", task_id: taskId, number: 850, comment_id: "comment-1" };
const question = alertOf({
  source,
  place: { project_id: "footer-project", task_ids: [taskId] },
  text: "Which layout should we use?",
});
const update = alertOf({
  source, place: question.place, kind: "update", text: "Done.",
  created_at: "2026-12-23T08:00:00Z",
});
const fromChild = alertOf({
  selection: "single", options: [{ id: "a", label: "The compact layout" }], snooze: { until: null },
  source: { ...source, task_id: "footer-child", number: 812 },
  place: { ...question.place, task_ids: ["footer-child", taskId] },
});

async function mountPanel(page, basePath, theme) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<div id="footer-fixture"></div>', {
    basePath,
    styles: "body{display:block;margin:0}#footer-fixture{margin:48px 14px}",
  });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ theme, question, taskId }) => {
    document.documentElement.dataset.theme = theme;
    const deviceId = "footer-device";
    const { panel, cache } = window.__layoutModules;
    await cache.rememberAlertSupport(deviceId, { alerts: { v1: true, snooze: true } });
    await cache.writeOpenAlerts(deviceId, { alerts: [question], revision: question.revision });
    panel.createAlertPanelSlot({ deviceId }).show(document.querySelector("#footer-fixture"), { kind: "task", taskId });
    window.__footerAlerts = (alerts) => cache.writeAlerts(deviceId, alerts);
  }, { theme, question, taskId });
  await page.getByText(question.text).waitFor();
}

const footer = (page) => page.locator(".alert-card-actions");
const control = (page, name) => footer(page).locator(`[data-alert-${name}]`);

async function checkRow(page, names, hasTouch) {
  const geometry = await footer(page).evaluate((row, names) => {
    const box = (node) => {
      const { x, y, width, height, right, bottom } = node.getBoundingClientRect();
      return { x, y, width, height, right, bottom, middle: y + height / 2 };
    };
    const mark = row.querySelector("[data-alert-mark]");
    const { borderTopLeftRadius, borderTopRightRadius, borderBottomLeftRadius, borderBottomRightRadius } = getComputedStyle(mark);
    const actions = names.map((name) => {
      const node = row.querySelector(`[data-alert-${name}]`);
      return { name, ...box(node) };
    });
    return {
      panel: box(row.closest(".alert-panel")), row: box(row), mark: box(mark), actions,
      corners: [borderTopLeftRadius, borderTopRightRadius, borderBottomLeftRadius, borderBottomRightRadius].map(parseFloat),
    };
  }, names);
  const { panel, row, mark, actions, corners } = geometry;
  expect(mark.width).toBe(28);
  expect(mark.x - panel.x).toBeCloseTo(1, 0);
  expect(panel.bottom - mark.bottom).toBeCloseTo(1, 0);
  expect(corners[0]).toBe(0);
  expect(corners[1]).toBeGreaterThan(0);
  expect(corners[2]).toBeGreaterThan(0);
  expect(corners[3]).toBe(0);
  expect(row.height).toBeLessThanOrEqual(hasTouch ? 56 : 44);
  let previous = mark;
  for (const action of actions) {
    expect(action.height, action.name).toBeGreaterThan(0);
    if (hasTouch) {
      expect(action.width, action.name).toBeGreaterThanOrEqual(44);
      expect(action.height, action.name).toBeGreaterThanOrEqual(44);
    }
    expect(Math.abs(action.middle - mark.middle), action.name).toBeLessThan(1);
    expect(action.x, action.name).toBeGreaterThanOrEqual(previous.right - 1);
    expect(action.right, action.name).toBeLessThanOrEqual(panel.right);
    previous = action;
  }
  return actions[0].x;
}

async function checkArrow(page) {
  const arrow = control(page, "go");
  const style = () => arrow.evaluate((node) => {
    const css = getComputedStyle(node);
    return { background: css.backgroundColor, shadow: css.boxShadow, border: css.borderTopWidth,
      outline: css.outlineStyle, outlineWidth: parseFloat(css.outlineWidth) };
  });
  expect(await style()).toMatchObject({
    background: "rgba(0, 0, 0, 0)", shadow: "none", border: "0px",
  });
  await arrow.hover();
  await expect.poll(async () => (await style()).background).not.toBe("rgba(0, 0, 0, 0)");
  await page.mouse.move(0, 0);
  await page.keyboard.press("Tab");
  await arrow.focus();
  expect(await arrow.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
  const focused = await style();
  expect(focused.outline).not.toBe("none");
  expect(focused.outlineWidth).toBeGreaterThan(0);
}

async function checkPrompt(page) {
  const pill = page.getByRole("button", { name: "Say something" });
  const label = await pill.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node.lastChild);
    const rect = range.getBoundingClientRect();
    return { x: rect.x, middle: rect.y + rect.height / 2, cursor: getComputedStyle(node).cursor };
  });
  expect(label.cursor).toBe("text");
  await pill.click();
  const field = page.getByRole("textbox", { name: "Say something" });
  expect(await field.getAttribute("placeholder")).toBe("Say something");
  const position = await field.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { x: rect.x + node.clientLeft + parseFloat(getComputedStyle(node).paddingLeft), middle: rect.y + rect.height / 2 };
  });
  expect(position.x).toBeCloseTo(label.x, 0);
  expect(Math.abs(position.middle - label.middle)).toBeLessThan(2);
  await field.press("Escape");
}

for (const width of [1100, 390, 320]) {
  for (const theme of ["light", "dark"]) {
    it(`aligns the alert footer at ${width}px in ${theme}`, async () => {
      const hasTouch = width < 500;
      await withPage(async ({ page, basePath }) => {
        page.setDefaultTimeout(5000);
        await mountPanel(page, basePath, theme);
        const askActions = ["go", "snooze", "clear", "send"];
        await checkPrompt(page);
        const arrowAt = await checkRow(page, askActions, hasTouch);
        if (!hasTouch) await checkArrow(page);

        await page.evaluate((alerts) => window.__footerAlerts(alerts), [update, fromChild]);
        const prev = page.getByRole("button", { name: "Previous alert" });
        await prev.click();
        await page.getByRole("link", { name: "On #812" }).waitFor();
        expect(await page.locator(".alert-panel.is-snoozed").isVisible()).toBe(true);
        expect(await page.locator("[data-alert-step='1']").isVisible()).toBe(true);
        const sourceActions = ["source", "snooze", "clear", "send"];
        expect(await checkRow(page, sourceActions, hasTouch)).toBeCloseTo(arrowAt, 0);

        await prev.click();
        await page.getByText(update.text).waitFor();
        const updateActions = ["go", "snooze", "clear"];
        await checkRow(page, updateActions, hasTouch);
        const [mark, previous] = await Promise.all([
          control(page, "mark").boundingBox(),
          prev.boundingBox(),
        ]);
        expect(previous.y + previous.height).toBeLessThanOrEqual(mark.y);
        expect(await control(page, "send").isVisible()).toBe(false);
      }, { width, height: 800, hasTouch });
    }, 30_000);
  }
}
