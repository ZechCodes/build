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
  selection: "single", snooze: { until: null },
  // Enough choices to scroll even on desktop.
  options: Array.from({ length: 30 }, (_, i) => ({ id: String(i), label: `Suggested layout number ${i + 1}` })),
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

async function checkIconCentre(page, name) {
  const button = control(page, name);
  const box = await button.boundingBox();
  const icon = await button.locator("svg").boundingBox();
  expect(icon, name).not.toBeNull();
  expect(icon.x + icon.width / 2, `${name} horizontal centre`).toBeCloseTo(box.x + box.width / 2, 1);
  expect(icon.y + icon.height / 2, `${name} vertical centre`).toBeCloseTo(box.y + box.height / 2, 1);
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

// A computed shadow can survive even when the scroll container clips its
// last pixel. Compare all three painted pixels to the card just beyond them.
async function checkFieldRing(page, field) {
  const png = await page.screenshot({ animations: "disabled", scale: "css" });
  const edges = await field.evaluate(async (node, data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const { left, right, top, bottom } = node.getBoundingClientRect();
    const x = (left + right) / 2, y = (top + bottom) / 2;
    function contrast(startX, startY, dx, dy) {
      const pixel = (i) => ctx.getImageData(Math.round(startX) + i * dx, Math.round(startY) + i * dy, 1, 1).data;
      const bg = pixel(3);
      return [0, 1, 2].map((i) => {
        const [r, g, b] = pixel(i);
        return Math.hypot(r - bg[0], g - bg[1], b - bg[2]);
      });
    }
    return {
      top: contrast(x, top - 1, 0, -1), bottom: contrast(x, bottom, 0, 1),
      left: contrast(left - 1, y, -1, 0), right: contrast(right, y, 1, 0),
    };
  }, png.toString("base64"));
  for (const [side, contrasts] of Object.entries(edges)) {
    expect(Math.min(...contrasts), `visible focus on the ${side} edge`).toBeGreaterThan(12);
  }
}

async function checkPrompt(page) {
  const pill = page.getByRole("button", { name: "Say something" });
  expect(await pill.evaluate((node) => getComputedStyle(node).cursor)).toBe("text");
  await pill.click();
  const field = page.getByRole("textbox", { name: "Say something" });
  expect(await field.getAttribute("placeholder")).toBe("Say something");
  await checkFieldRing(page, field);
  expect(await field.evaluate((node) => getComputedStyle(node).paddingInlineStart)).toBe("10px");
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
        await checkIconCentre(page, "go");
        if (width === 320) await checkIconCentre(page, "send");
        if (!hasTouch) await checkArrow(page);

        await page.evaluate((alerts) => window.__footerAlerts(alerts), [update, fromChild]);
        const prev = page.getByRole("button", { name: "Previous alert" });
        await prev.click();
        await page.getByRole("link", { name: "On #812" }).waitFor();
        expect(await page.locator(".alert-panel.is-snoozed").isVisible()).toBe(true);
        expect(await page.locator("[data-alert-step='1']").isVisible()).toBe(true);
        await checkPrompt(page);
        const sourceActions = ["source", "snooze", "clear", "send"];
        expect(await checkRow(page, sourceActions, hasTouch)).toBeCloseTo(arrowAt, 0);
        if (width === 320) await checkIconCentre(page, "send");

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
