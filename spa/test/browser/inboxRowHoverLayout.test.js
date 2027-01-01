// #830: the action icons replace the second line of an Inbox row on hover.
import { afterAll, beforeAll, expect, it } from "vitest";
import { actionsAreReachable, revealActions, rowAction } from "./inboxRowPress.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountQuietInbox, quietInboxModules, rowNamed } from "./quietInboxSeed.mjs";

const viewport = { width: 1280, height: 900 };
const cases = [
  { name: "Quieter Inbox rows", kind: "chat", hasBubble: true },
  { name: "Drafts", kind: "chat", hasBubble: false },
  { name: "Admin financial dashboard", kind: "task", hasBubble: true },
  { name: "Fix inbox ordering on devices with long project names", kind: "task", hasBubble: false },
];

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(quietInboxModules)] }); }, 60_000);
afterAll(() => session?.close());

async function mount(page, basePath, theme) {
  await mountQuietInbox(page, basePath, { ...viewport, theme });
  await page.evaluate(() => window.__layoutModules.layout.setLayoutPreference("two"));
  await page.locator('body[data-layout="two"]').waitFor({ state: "attached" });
}

const look = (row) => row.evaluate((node) => {
  const main = node.querySelector("[data-conversation-key]");
  const name = main.querySelector(".conversation-name");
  const context = main.querySelector(".conversation-context");
  const bubble = main.querySelector(".conversation-count");
  const strip = node.querySelector(".row-actions");
  const icons = [...strip.querySelectorAll(".row-action svg")];
  const icon = icons[0];
  const drawing = icon.getBBox();
  const { x: inkLeft, y: inkTop } = new DOMPoint(drawing.x, drawing.y).matrixTransform(icon.getScreenCTM());
  const { y: inkBottom } = new DOMPoint(drawing.x, drawing.y + drawing.height).matrixTransform(icon.getScreenCTM());
  const rect = (element) => element.getBoundingClientRect().toJSON();
  const visible = (element) => element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const title = rect(name);
  const second = rect(context);
  const entry = rect(main);
  const iconCenters = icons.map((glyph) => {
    const { left, width } = rect(glyph);
    return left + width / 2;
  });
  const points = [title, second].map(({ top, height }) => ({ x: entry.right - 6, y: top + height / 2 }));
  return {
    title, entry, row: rect(node), inkLeft, inkTop, inkBottom, iconCenters,
    titleShown: visible(name),
    bubble: bubble ? { box: rect(bubble), value: bubble.textContent.trim(), shown: visible(bubble) } : null,
    selected: main.hasAttribute("aria-current"),
    contextShown: visible(context),
    stripShown: Number(getComputedStyle(strip).opacity) === 1,
    points,
    rightHits: points.map(({ x, y }) => main.contains(document.elementFromPoint(x, y))),
  };
});

it.each(["light", "dark"])("replaces the entire second line of chat and task rows in %s", (theme) => session.withPage(async ({ page, basePath }) => {
  await mount(page, basePath, theme);
  for (const { name, kind, hasBubble } of cases) {
    const row = rowNamed(page, name);
    const main = row.locator("[data-conversation-key]");
    await row.scrollIntoViewIfNeeded();
    expect(await row.getAttribute("data-kind")).toBe(kind);

    for (const selected of [false, true]) {
      await page.mouse.move(viewport.width - 1, 1);
      const before = await look(row);
      const label = `${name}, selected=${selected}`;
      expect(before.selected, label).toBe(selected);
      expect(Boolean(before.bubble), label).toBe(hasBubble);
      expect(before.contextShown, label).toBe(true);
      expect(before.stripShown, label).toBe(false);

      await revealActions(page, row, viewport);
      const after = await look(row);
      expect.soft(after.title, label).toEqual(before.title);
      expect.soft(after.titleShown, label).toBe(true);
      expect.soft(after.entry, label).toEqual(before.entry);
      expect.soft(after.row, label).toEqual(before.row);
      expect.soft(after.bubble, label).toEqual(before.bubble);
      expect.soft(after.contextShown, label).toBe(false);
      expect.soft(after.stripShown, label).toBe(true);
      expect.soft(Math.abs(after.inkLeft - before.title.left), label).toBeLessThanOrEqual(2);
      expect.soft(after.inkTop, label).toBeGreaterThanOrEqual(before.title.bottom);
      expect.soft(after.inkBottom, label).toBeLessThanOrEqual(before.row.bottom);
      expect.soft(after.iconCenters.length, label).toBeGreaterThan(1);
      after.iconCenters.slice(1).forEach((center, index) => {
        expect.soft(center - after.iconCenters[index], label).toBeCloseTo(28);
      });
      expect.soft(after.rightHits, label).toEqual([true, true]);
      expect.soft(await actionsAreReachable(row), label).toBe(true);

      if (!selected) {
        await row.locator(".conversation-name").click();
        await expect.poll(() => main.getAttribute("aria-current"), { message: label }).toBe("page");
      }
    }
  }
}, viewport), 60_000);

// Probe the last integer pointer position inside the title, including rows
// whose title ends on a fractional CSS pixel directly above an action.
it.each([13, 11])("opens a %ipx title all the way down to its last pixel", (size) => session.withPage(async ({ page, basePath }) => {
  await mount(page, basePath, "light");
  await page.addStyleTag({ content: `.conversation-name { font-size:${size}px; }` });
  for (const { name } of cases) {
    const row = rowNamed(page, name);
    await revealActions(page, row, viewport);
    const point = await row.evaluate((node) => {
      const main = node.querySelector("[data-conversation-key]");
      const title = node.querySelector(".conversation-name").getBoundingClientRect();
      const y = Math.ceil(title.bottom) - 1;
      for (let x = Math.ceil(title.left); x < title.right; x++) {
        if (!main.contains(document.elementFromPoint(x, y))) return { x, y, blocked: true };
      }
      const action = node.querySelector(".row-action:last-child").getBoundingClientRect();
      return { x: action.left + action.width / 2, y, blocked: false };
    });
    expect(point.blocked, name).toBe(false);
    await page.mouse.click(point.x, point.y);
    await expect.poll(() => row.locator("[data-conversation-key]").getAttribute("aria-current")).toBe("page");
  }
}, viewport), 60_000);

it("opens each entry from the right end of either hovered line", () => session.withPage(async ({ page, basePath }) => {
  await mount(page, basePath, "light");
  const reset = rowNamed(page, "Library scan").locator("[data-conversation-key]");
  for (const { name } of cases) {
    const row = rowNamed(page, name);
    const main = row.locator("[data-conversation-key]");
    for (const line of [0, 1]) {
      await reset.click({ position: { x: 12, y: 12 } });
      await expect.poll(() => main.getAttribute("aria-current")).toBeNull();
      await row.scrollIntoViewIfNeeded();
      const { points } = await look(row);
      await page.mouse.move(points[line].x, points[line].y);
      await expect.poll(() => row.getAttribute("data-actions-shown")).not.toBeNull();
      await page.mouse.click(points[line].x, points[line].y);
      await expect.poll(() => main.getAttribute("aria-current"), { message: `${name}, line ${line + 1}` }).toBe("page");
    }
  }
}, viewport), 60_000);

it.each([
  { action: "close", label: "Close task", snooze: true },
  { action: "close", label: "Close task", snooze: false },
  { action: "done", label: "Mark done", snooze: true },
  { action: "done", label: "Mark done", snooze: false },
  { action: "done", label: "Mark done", snooze: false, wide: true },
])("fits $label and Cancel in the narrow dock with Snooze=$snooze (case %#)", ({ action, label, snooze, wide }) => session.withPage(async ({ page, basePath }) => {
  await mount(page, basePath, "light");
  if (wide) await page.addStyleTag({ content: ".row-answer { font-family:monospace; }" });
  expect((await page.locator("#inbox-rail").boundingBox()).width).toBe(272);
  const row = rowNamed(page, "Fix inbox ordering on devices with long project names");
  if (snooze) {
    await page.evaluate(() => window.__layoutModules.cache.writeCached(
      { kind: "device-method-support", deviceId: "device", entityId: "" }, { methods: ["inbox.pin", "inbox.snooze"] }));
    await rowAction(row, "pin").waitFor({ state: "attached", timeout: 3000 });
  } else {
    await page.evaluate(() => window.__layoutModules.cache.writeCached(
      { kind: "device-method-support", deviceId: "device", entityId: "" }, { methods: [] }));
    await rowAction(row, "snooze").waitFor({ state: "detached" });
  }
  const before = await look(row);
  await revealActions(page, row, viewport);
  const pressed = await rowAction(row, action).boundingBox();
  const x = pressed.x + pressed.width / 2;
  const y = pressed.y + pressed.height / 2;
  await page.mouse.click(x, y);
  expect(await rowAction(row, "confirm").textContent()).toBe(label);
  expect(await rowAction(row, "cancel").textContent()).toBe("Cancel");
  expect(await actionsAreReachable(row)).toBe(true);

  const boxes = await row.locator(".row-answer").evaluateAll((buttons) => buttons.map((button) => {
    const label = document.createRange();
    label.selectNodeContents(button);
    return { box: button.getBoundingClientRect().toJSON(), text: label.getBoundingClientRect().toJSON() };
  }));
  const after = await row.boundingBox();
  expect(after.height).toBe(before.row.height);
  const cancel = boxes[1].box;
  expect(cancel.left).toBeLessThanOrEqual(pressed.x);
  expect(cancel.right).toBeGreaterThanOrEqual(pressed.x + pressed.width);
  for (const { box, text } of boxes) {
    expect(text.left).toBeGreaterThanOrEqual(box.left);
    expect(text.right).toBeLessThanOrEqual(box.right);
    expect(text.top).toBeGreaterThanOrEqual(box.top);
    expect(text.bottom).toBeLessThanOrEqual(box.bottom);
    expect(box.left).toBeGreaterThanOrEqual(before.row.left);
    expect(box.right).toBeLessThanOrEqual(before.row.right);
    expect(box.top).toBeGreaterThanOrEqual(before.title.bottom);
    expect(box.bottom).toBeLessThanOrEqual(before.row.bottom);
  }
  await page.mouse.click(x, y);
  await rowAction(row, "confirm").waitFor({ state: "detached" });
  expect(await rowAction(row, action).count()).toBe(1);
}, viewport), 60_000);
